# Desktop Skill Sync & Environment-Aware `load_skill` — Implementation Plan

- **Goal:** Sync cloud skill bundles on demand to a read-only desktop cache directory during `load_skill` on desktop turns, and expose environment-aware `path`, `execution_target`, and `files_available` fields in `LoadSkillOutput`.
- **Architecture:** `PolicyEngine` gains a separate `managedReadOnlyRoots` allowlist (L0 read-only, no writes/shell cwd). A new desktop `SkillCacheManager` serves `skills.check` and `skills.sync` RPCs over `BridgeWsClient`, storing files under `<dataDir>/skills-cache/<workspace_id>/<safe_name>/<version>/`. On the backend, `DesktopBridgeSandbox.sync_skill()` checks the desktop cache first and transfers files only on a `content_hash` miss, and `create_load_skill_tool(..., sandbox=sandbox)` dispatches by execution target while degrading gracefully when sync is unavailable.
- **Tech stack:** TypeScript / Electron / Vitest (`frontend/packages/desktop`), Python 3.12 / FastAPI / Pydantic v2 / pytest (`backend`).

---

## Unit 1: Desktop `PolicyEngine` read-only managed roots

- **Files:**
  - Modify `frontend/packages/desktop/electron/bridge/policyEngine.ts`
  - Modify `frontend/packages/desktop/__tests__/policyEngine.test.ts`
- **Interfaces:**
  - `PolicyEngine` constructor `opts` adds `managedReadOnlyRoots?: string[]`.
  - `PolicyEngine.listRoots()`, `listRootMetadata()`, and `evaluateShell()` remain unchanged (managed read-only roots never appear as user-authorized roots or default shell `cwd`).
- **Core logic:**
  - Store normalized managed read-only root paths in `PolicyEngine`.
  - In `evaluatePath(rawPath, riskLevel)`: after checking kill switch, invalid path, canonical symlink resolution, unsafe Windows paths, and sensitive paths:
    - If inside `this.roots`, behave identically to today.
    - Otherwise, if inside `managedReadOnlyRoots`:
      - When `riskLevel === 'L0'`, return `{ allowed: true, requiresApproval: false, riskLevel: 'L0', canonicalPath }`.
      - When `riskLevel !== 'L0'`, return `{ allowed: false, requiresApproval: false, riskLevel, denyCode: 'PATH_OUT_OF_SCOPE', canonicalPath, reason: 'Path is inside read-only managed directory: ...' }`.
- **Tests (unit, Vitest):**
  - `evaluatePath(cacheFile, 'L0')` is allowed with `requiresApproval: false`.
  - `evaluatePath(cacheFile, 'L1')` and `evaluatePath(cacheFile, 'L2')` are denied with `PATH_OUT_OF_SCOPE`.
  - `evaluateShell(cacheDir)` is denied; `evaluateShell('.')` does not fall back to a managed read-only root when `authorizedRoots` is empty.
  - Symlink inside managed cache pointing outside the cache is denied.
  - Kill switch still denies L0 reads inside managed cache (`KILL_SWITCH_ACTIVE`).

## Unit 2: Desktop `SkillCacheManager` & `BridgeWsClient` wiring

- **Files:**
  - Create `frontend/packages/desktop/electron/bridge/skillCacheManager.ts`
  - Modify `frontend/packages/desktop/electron/bridge/wsClient.ts`
  - Modify `frontend/packages/desktop/electron/main/index.ts`
  - Create `frontend/packages/desktop/__tests__/skillCacheManager.test.ts`
- **Interfaces:**
  - `SkillCacheManager(cacheRoot: string, policy: PolicyEngine)`
  - `handle(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>`
    - `method === 'check'`: expects `{ workspace_id, safe_name, version, content_hash }` → returns `{ cached: boolean, local_path: string | null }`.
    - `method === 'sync'`: expects `{ workspace_id, safe_name, version, content_hash, files: Array<{ path: string; content_b64: string }> }` → returns `{ local_path: string }`.
  - `BridgeWsClientOptions` adds optional `skillCacheManager?: SkillCacheManager`; `handleRpcRequest` routes `namespace === 'skills'`.
  - `electron/main/index.ts` computes `skillsCacheRoot = path.join(dataDir, 'skills-cache')`, passes `managedReadOnlyRoots: [skillsCacheRoot]` to `PolicyEngine`, instantiates `SkillCacheManager(skillsCacheRoot, policy)`, and passes it to `BridgeWsClient`.
- **Core logic:**
  - Validate `workspace_id`, `safe_name`, `version` as single safe path segments (non-empty, max 128 chars, matching `/^[A-Za-z0-9._-]+$/`, not `.` or `..`).
  - Reject immediately with `USER_ABORTED` if `policy.isKillSwitchActive()`.
  - `check`: read `<targetDir>/.skill-meta.json`; if valid JSON with matching `content_hash`, return `{ cached: true, local_path: fs.realpathSync(targetDir) }`.
  - `sync`: enforce caps (≤ 500 files, ≤ 10 MB per file, ≤ 50 MB total decoded bytes); reject empty/absolute/`..`/backslash-traversal/NUL paths and `.skill-meta.json`; write all files + `.skill-meta.json` into a sibling staging dir `<version>.tmp-<random>`; replace `<targetDir>` (remove previous target dir if present, rename staging dir into `<targetDir>`, clean up staging dir on error); return `{ local_path: fs.realpathSync(targetDir) }`.
- **Tests (unit, Vitest):**
  - `check` returns `{ cached: false, local_path: null }` before sync, and `{ cached: true, local_path }` after sync with matching `content_hash`.
  - `check` returns `{ cached: false, local_path: null }` when `content_hash` changes.
  - `sync` writes nested files (`SKILL.md`, `references/guide.md`, `scripts/run.py`) and replaces stale files on re-sync with a new `content_hash`.
  - `sync` rejects path traversal (`../escape.txt`, `/abs/path`, `.skill-meta.json`), invalid segments, and oversized payloads.
  - Both `check` and `sync` reject with `USER_ABORTED` when kill switch is active.
  - Integration check with `PolicyEngine` + `FsRunner`: synced file is readable via `fsRunner.handle('read_text', ...)` without approval and rejected on `fsRunner.handle('write_bytes', ...)`.

## Unit 3: Backend Bridge Protocol & `DesktopBridgeSandbox.sync_skill`

- **Files:**
  - Modify `backend/cubeplex/desktop/protocol.py`
  - Modify `backend/cubeplex/sandbox/providers/desktop_bridge.py`
  - Modify `backend/tests/unit/test_desktop_bridge_sandbox.py`
- **Interfaces:**
  - `RpcNamespace = Literal["fs", "shell", "browser", "gui", "skills"]`
  - `DesktopBridgeSandbox.sync_skill(*, workspace_id: str, safe_name: str, version: str, content_hash: str, load_files: Callable[[], Awaitable[list[tuple[str, bytes]]]]) -> str`
- **Core logic:**
  - Call `self._call("skills", "check", {"workspace_id": ..., "safe_name": ..., "version": ..., "content_hash": ...})`.
  - If `res.get("cached")` is truthy and `res.get("local_path")` is a non-empty string, return it without calling `load_files()`.
  - Otherwise `raw_files = await load_files()`, encode each `(rel_path, data)` into `{"path": rel_path, "content_b64": base64.b64encode(data).decode("ascii")}`, call `self._call("skills", "sync", {...}, timeout_ms=120_000)`, and return `str(res["local_path"])`.
- **Tests (unit, pytest):**
  - `RpcRequestFrame` accepts `namespace="skills"`.
  - `sync_skill` short-circuits on `skills.check` cache hit and never invokes `load_files`.
  - `sync_skill` invokes `load_files` and calls `skills.sync` on cache miss, returning `local_path`.
  - Bridge error during `skills.check` / `skills.sync` translates through `_translate_bridge_error`.

## Unit 4: Environment-aware `load_skill`, `run_manager.py` wiring, and prompt guidance

- **Files:**
  - Modify `backend/cubeplex/tools/builtin/load_skill.py`
  - Modify `backend/cubeplex/streams/run_manager.py`
  - Modify `backend/cubeplex/prompts/skills.py`
  - Modify `backend/tests/unit/test_load_skill.py`
- **Interfaces:**
  - `LoadSkillOutput` adds:
    - `execution_target: Literal["cloud_sandbox", "desktop_device", "none"] = "cloud_sandbox"`
    - `files_available: bool = False`
    - `sync_error: str | None = None`
  - `create_load_skill_tool(*, catalog: SkillCatalogService, workspace_id: str, org_id: str, sandbox: Any | None = None) -> AgentTool[LoadSkillInput]`
  - `run_manager.py` passes `sandbox=sandbox` into `create_load_skill_tool(...)`.
- **Core logic:**
  - After fetching `SKILL.md`:
    - If `sandbox is None`: `execution_target="none"`, `path=""`, `files_available=False`.
    - Else if `getattr(sandbox, "provider_name", None) == "desktop_bridge"` and `hasattr(sandbox, "sync_skill")`:
      - `execution_target="desktop_device"`.
      - Try `path = await sandbox.sync_skill(workspace_id=workspace_id, safe_name=safe_skill_name(resolved.name), version=resolved.version, content_hash=resolved.content_hash, load_files=...)`, setting `files_available=bool(path)`.
      - Catch `Exception` (older client, offline device, kill switch), log warning, set `path=""`, `files_available=False`, and still return `loaded=True` with `SKILL.md` content.
    - Else (cloud sandbox):
      - `execution_target="cloud_sandbox"`, `path=sandbox_skill_dir(resolved.name, resolved.version)`, `files_available=True`.
  - Keep `load_skill` tool name and `LoadSkillInput` schema unchanged; update `prompts/skills.py` with one static sentence covering empty `path` and cross-environment refresh.
- **Tests (unit, pytest):**
  - Cloud sandbox returns `execution_target="cloud_sandbox"`, `files_available=True`, and `/workspace/.skills/<safe_name>/<version>`.
  - `sandbox=None` returns `execution_target="none"`, `files_available=False`, `path=""`, and `loaded=True`.
  - Desktop sandbox (`provider_name="desktop_bridge"`) calls `sync_skill` with `safe_skill_name` and `content_hash`, returning `execution_target="desktop_device"`, `files_available=True`, and the desktop `local_path`.
  - Desktop sandbox sync failure degrades gracefully to `loaded=True`, `content=<SKILL.md>`, `execution_target="desktop_device"`, `files_available=False`, `path=""`.
