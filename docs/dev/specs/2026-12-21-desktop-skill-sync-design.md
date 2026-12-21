# Desktop Skill Sync & Environment-Aware `load_skill` — Design Spec

## Goal

Enable agents running in CubePlex's Desktop execution mode (`execution_target_type == "desktop_device"`) to read and execute sibling files (`references/`, `scripts/`, `templates/`, etc.) from cloud-hosted workspace skills by lazily syncing a skill's bundle into a read-only desktop cache directory when `load_skill` is called, and returning environment-aware path metadata in `LoadSkillOutput`.

## Context

CubePlex runs the agent harness (`cubeloop`, history, memory, skills) on the server for both Cloud Sandbox and Desktop (`This Mac` / Windows) turns. Currently:

- `load_skill(skill_name)` fetches `SKILL.md` directly from the cloud `SkillCatalogService`, so skill instructions load on both cloud and desktop turns.
- Cloud sandbox turns use `LazySandbox`, which runs `_sync_skills()` to unpack all enabled workspace skills into `/workspace/.skills/<safe_name>/<version>/`.
- Desktop turns bypass `LazySandbox` and construct `DesktopBridgeSandbox` directly, so no skill files are ever synced to the desktop machine.
- `load_skill` receives no sandbox context and always returns `path="/workspace/.skills/<safe_name>/<version>"`. On desktop turns (or when `sandbox is None`), the model tries to read or run files at `/workspace/.skills/...`, hitting `PATH_OUT_OF_SCOPE` or `FILE_NOT_FOUND` on the desktop `FsRunner` / `ShellRunner`.
- Because a single conversation can switch between `cloud_sandbox` and `desktop_device` across turns, a prior turn's `load_skill` tool result in history also lacks any marker indicating which execution environment its `path` belongs to.

## Approaches Considered

1. **Sync all enabled workspace skills on WebSocket connect**
   - *Pros:* Files are pre-warmed before the first tool call.
   - *Cons:* Downloads every skill in every workspace onto the user's disk even if never used; requires push invalidation when workspace bindings change; adds startup latency and bandwidth overhead.
2. **Add a separate cloud-only `read_skill_file` tool**
   - *Pros:* Zero disk writes on desktop.
   - *Cons:* Cannot execute `scripts/` or consume binary `templates/` locally; splits the agent's mental model between cloud (`read_file`) and desktop (`read_skill_file`); adds another tool to every run's prompt prefix.
3. **Lazy on-demand sync on `load_skill` into a desktop-managed read-only cache (chosen)**
   - *Pros:* Works for docs, binary templates, and local script execution; keeps a single unified `load_skill` → `path` contract across cloud and desktop; only transfers the specific skill the agent actually loads and short-circuits on `content_hash` cache hit; keeps prompt-cache tool schemas untouched.
   - *Cons:* First `load_skill` for a skill with sibling files on a desktop device incurs one extra round-trip over the Local Bridge.

## Design

### 1. Desktop-Managed Read-Only Skill Cache (`PolicyEngine` + `SkillCacheManager`)

- **Cache location:** `<dataDir>/skills-cache/<workspace_id>/<safe_name>/<version>/`, where `dataDir` is the desktop app's existing user-data directory (`path.join(app.getPath('userData'), 'cubeplex-desktop')`).
- **Policy isolation (`PolicyEngine`):**
  - Add an optional `managedReadOnlyRoots: string[]` constructor option to `PolicyEngine`, kept strictly separate from user-configured `authorizedRoots` (`listRoots()`, `listRootMetadata()`, and `evaluateShell` default `cwd` are unchanged).
  - In `evaluatePath(rawPath, riskLevel)`: if a canonical path is not inside `authorizedRoots` but is inside a `managedReadOnlyRoot` (and not a sensitive path or kill-switched):
    - Allow when `riskLevel === 'L0'` (`read_text`, `read_bytes`, `list_dir`, `stat_file`) with `requiresApproval: false`.
    - Deny when `riskLevel !== 'L0'` (`L1` writes, `L2` shell `cwd`) with `denyCode: 'PATH_OUT_OF_SCOPE'` and a clear read-only reason. This prevents prompt-injected writes from tampering with cached skill scripts.
  - Executing a cached script (e.g. `python3 "<skill_path>/scripts/run.py"`) runs with `cwd` inside a normal user-authorized folder and continues to go through `ShellRunner`'s standard L2 approval flow.
- **Cache manager (`SkillCacheManager`):**
  - Handles the new `skills` RPC namespace on `BridgeWsClient`:
    - `skills.check`: params `{ workspace_id, safe_name, version, content_hash }`. Validates path segments (no `/`, `\`, `..`, NUL, or empty strings; rejects if kill switch is active). Checks `<targetDir>/.skill-meta.json`; if `content_hash` matches, returns `{ cached: true, local_path: <canonical_dir> }`, otherwise `{ cached: false, local_path: null }`.
    - `skills.sync`: params `{ workspace_id, safe_name, version, content_hash, files: [{ path, content_b64 }] }`. Rejects if kill switch is active. Enforces safety limits (max 500 files, max 10 MB per file, max 50 MB total decoded bytes, no absolute paths, no `..` traversal, no symlinks, no `.skill-meta.json` overwrite). Writes into a sibling temp directory, writes `.skill-meta.json` (`{ content_hash, synced_at }`), atomically swaps into `<targetDir>`, and returns `{ local_path: <canonical_dir> }`.
  - Using JSON `{ path, content_b64 }[]` instead of `tar.gz` avoids external tar dependencies and works identically on macOS and Windows.

### 2. Local Bridge Protocol Extension

- Extend `RpcNamespace` in `backend/cubeplex/desktop/protocol.py` from `Literal["fs", "shell", "browser", "gui"]` to `Literal["fs", "shell", "browser", "gui", "skills"]`.
- Add `sync_skill(...)` helper method on `DesktopBridgeSandbox`:
  1. Calls `skills.check` over the bridge router. If `cached` is true and `local_path` is non-empty, returns `local_path` immediately without reading files from object storage.
  2. Otherwise calls the supplied async file-loader (`catalog.list_files_for_sandbox_sync`) to fetch the skill's files, encodes them as `{ path, content_b64 }`, calls `skills.sync`, and returns `local_path`.

### 3. Environment-Aware `load_skill` Tool & Prompt Cache Discipline

- **Tool schema stays static:** `load_skill` tool name, `LoadSkillInput`, and tool order remain unchanged so prompt-cache prefixes stay byte-identical across cloud and desktop turns.
- **DI:** `create_load_skill_tool` accepts an optional `sandbox: Any | None = None` parameter (passed from `run_manager.py`, matching `make_view_images_tool`).
- **`LoadSkillOutput` additions:**
  - `execution_target: Literal["cloud_sandbox", "desktop_device", "none"] = "cloud_sandbox"`
  - `files_available: bool = True`
- **Path resolution rules inside `load_skill._execute`:**
  - `sandbox is None`: `execution_target="none"`, `path=""`, `files_available=False`.
  - `getattr(sandbox, "provider_name", None) == "desktop_bridge"` (i.e. `DesktopBridgeSandbox`):
    - `execution_target="desktop_device"`.
    - Calls `sandbox.sync_skill(...)` with `workspace_id`, `safe_name=safe_skill_name(resolved.name)`, `version=resolved.version`, `content_hash=resolved.content_hash`, and a lazy file loader calling `catalog.list_files_for_sandbox_sync(...)`.
    - On success: `path=<local_path>`, `files_available=True`.
    - On failure (e.g. older desktop client without `skills` RPC, device offline, or kill switch active): logs a warning and degrades gracefully — still returns `loaded=True` with `SKILL.md` `content`, `path=""`, `files_available=False`.
  - Any other sandbox (`cloud_sandbox`, including `LazySandbox` / local / cubepod / opensandbox):
    - `execution_target="cloud_sandbox"`, `path=sandbox_skill_dir(resolved.name, resolved.version)`, `files_available=True`.
- **Prompt template (`backend/cubeplex/prompts/skills.py`):**
  - Keep the template static. Add one brief sentence noting that `path` is scoped to the current execution environment (if `path` is empty, sibling files are not mounted; if the execution environment changes on a later turn, call `load_skill(name)` again to refresh `path`).

### 4. Backward Compatibility & Edge Cases

- **Older desktop client:** `wsClient.ts` returns `INVALID_PARAMS` (`Unsupported RPC: skills.check`). `load_skill` catches `SandboxError` / `PermissionError` / `DesktopBridgeError` and degrades to `loaded=True, path="", files_available=False`.
- **Kill switch active:** `SkillCacheManager` rejects `skills.check` and `skills.sync` with `USER_ABORTED`, so `load_skill` degrades without writing to disk.
- **Registry skills with colons (`acme:my-skill`):** Normalized via `safe_skill_name()` (`acme__my-skill`) on the backend before sending `safe_name` over the bridge, ensuring Windows-safe directory names.
- **Re-published skill with same version but changed content:** `content_hash` mismatch on `skills.check` triggers a fresh `skills.sync` and atomic directory replacement.
- **Existing unit tests calling `create_load_skill_tool` without `sandbox`:** Keep default `sandbox=None`? Wait — existing tests in `test_load_skill.py` expect `/workspace/.skills/...` when calling `create_load_skill_tool(catalog=..., workspace_id=..., org_id=...)` without a sandbox argument. In `run_manager.py`, we always pass `sandbox=sandbox` explicitly; if `sandbox` is omitted (sentinel `_UNSET`), or we update `test_load_skill.py` to pass a cloud sandbox / test all three modes explicitly. Updating `test_load_skill.py` explicitly is cleaner and avoids hidden default behavior.

## Out of Scope

- Pruning or garbage-collecting old skill versions from the desktop cache (can be added later as an LRU/age sweep).
- Syncing skills proactively before `load_skill` is called.
- Desktop UI for browsing or manually clearing cached skills.
- Changes to cloud sandbox `_sync_skills()` tar-based sync.

## Success Criteria

1. On a desktop turn, calling `load_skill(name)` syncs the skill's files into `<dataDir>/skills-cache/<ws>/<safe_name>/<version>/` and returns `execution_target="desktop_device"`, `files_available=True`, and the real local `path`.
2. A second `load_skill(name)` with the same `content_hash` hits `skills.check` and returns the cached `local_path` without transferring file contents.
3. Desktop `FsRunner` allows L0 reads (`read_text`, `read_bytes`, `list_dir`, `stat_file`) inside the synced skill path without approval, and denies L1 writes (`write_bytes`) into the skill cache.
4. On a cloud sandbox turn, `load_skill(name)` continues returning `execution_target="cloud_sandbox"`, `files_available=True`, and `/workspace/.skills/<safe_name>/<version>`.
5. When `sandbox is None` or when the desktop client rejects/fails sync, `load_skill(name)` still returns `loaded=True` with `SKILL.md` content, `path=""`, and `files_available=False`.
6. `load_skill` tool name and parameter schema remain unchanged (prompt-cache safe).
