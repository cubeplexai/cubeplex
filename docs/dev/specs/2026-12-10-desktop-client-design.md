# CubePlex Desktop Client (macOS & Windows)

- **Status:** Draft
- **Date:** 2026-12-10
- **Companion plan:** [docs/dev/plans/2026-12-10-desktop-client.md](../plans/2026-12-10-desktop-client.md)
- **Visual reference (Stitch):** `https://stitch.withgoogle.com/projects/3451164300774010022` (6 desktop screens aligned with [`frontend/design.md`](../../../frontend/design.md))

## Goal

Build a cross-platform desktop workbench for CubePlex (macOS `arm64`/`x64` first, Windows `x64`/`arm64` next) that connects to CubePlex Cloud or self-hosted servers and gives remote agents first-class, policy-gated access to the user's local files, shell, logged-in browser, and desktop GUI over an outbound encrypted WebSocket reverse channel (Local Bridge).

## Context

Today CubePlex ships a Next.js web app (`frontend/packages/web`) and IM connectors; all agent tool execution (files, shell, browser) runs inside remote cloud sandboxes (`OpenSandbox` or `CubePod`). A browser-only client has three structural limits:

1. **No direct local file or toolchain collaboration.** Users must upload/download files manually and cannot let agents inspect or edit local repositories, documents, or native toolchains in place.
2. **No access to the user's logged-in browser sessions.** Cloud sandbox browsers start from isolated profiles and cannot reach corporate intranets or already-authenticated SaaS tabs without re-entering credentials and MFA.
3. **No native desktop software control or OS ergonomics.** Web apps cannot automate native macOS/Windows applications (Finder/Explorer, Office, WeCom/Feishu, IDEs) or provide menu-bar presence, native notifications, and a global emergency kill switch.

Meanwhile, the backend already provides the three-layer sandbox contract (`SandboxManager`, `SandboxProvider`, `Sandbox` ABC with 9-field `SandboxCapabilities`), HITL approvals, and single/multi-tenant auth; the frontend already isolates API, stores, SSE parsers, and types in `@cubeplex/core`, and locks its visual language in [`frontend/design.md`](../../../frontend/design.md). The desktop client builds directly on these foundations.

## Approaches considered

| Decision | Options considered | Chosen & why |
|---|---|---|
| **1. Desktop shell framework** | A. **Electron + TypeScript** (chosen)<br>B. Tauri v2 (Rust + WKWebView/WebView2)<br>C. Electron + standalone Rust/Go daemon | **A.** CubePlex's UI relies heavily on long-lived SSE streams, PDF.js, Mermaid, Tiptap, and diff views. Electron guarantees one identical Chromium engine across macOS and Windows (avoiding WKWebView vs. WebView2 quirks) and shares the existing TypeScript monorepo stack (matching Claude Desktop, OpenAI Codex App, and Tencent WorkBuddy). |
| **2. UI delivery strategy** | A. Load remote `packages/web` URL + preload bridge<br>B. Bundle Next.js standalone inside Electron<br>C. **Standalone React 19 + Vite desktop workbench reusing `@cubeplex/core` and incrementally extracted `@cubeplex/ui`** (chosen) | **C.** The desktop workbench centers on local folders, logged-in browser tabs, GUI automation status, and HITL approvals — a different primary job from the full web admin/workspace suite. A standalone Vite renderer drops `next/*` server coupling while low-frequency admin pages open in the system browser. |
| **3. Remote-to-local execution bridge** | A. **Unified server-side harness + outbound WSS Local Bridge acting as a per-turn execution sandbox (`Sandbox` ABC + desktop toolsets)** (chosen)<br>B. Local MCP servers + reverse tunnel<br>C. Full local agent loop | **A.** Unlike local-harness apps (Codex App, WorkBuddy) that split conversations into separate Local vs. Cloud silos, CubePlex keeps the agent harness (`cubeloop`, history, memory, skills, HITL) permanently on the server. `This Mac` vs. `Cloud Sandbox` is purely a **tool-execution sandbox choice per turn**, so one conversation can seamlessly move between a user's Mac, Web, IM, and Cloud Sandbox without losing context. |
| **4. Logged-in browser control** | A. Hand-roll MV3 extension + custom DOM/AX snapshot and click engine<br>B. **Embed `microsoft/playwright-mcp` (Apache-2.0) + thin branded MV3 extension relay (with Chrome native `--cdp-endpoint=chrome` fallback)** (chosen)<br>C. Separate managed Playwright Chromium profile | **B.** Reuses Playwright's battle-tested accessibility snapshots (`ref`), cross-origin `iframe`/Shadow DOM piercing, controlled-input handling, and auto-waiting. The thin extension handles only tab/Tab Group authorization and CDP relay (works on Chrome, Edge, Arc, Brave without restarting the browser). |
| **5. Local GUI automation engine** | A. Hand-write macOS Swift + Windows C# helpers from scratch<br>B. Integrate `trycua/cua` (`cua-driver`)<br>C. **Bundle `vercel-labs/agent-desktop` (Apache-2.0, Rust single binary) behind `GuiAutomationAdapter` + screenshot/`--headed` fallback** (chosen) | **C.** `agent-desktop` runs headless via native accessibility trees by default (**no physical cursor hijack or focus stealing**), ships zero-dependency static binaries for macOS and Windows (`x64`/`ARM64`), and is pure Apache-2.0 (`cua-driver`'s Windows UIA worker requires UIAccess Authenticode signing and its `cua-perception` add-on is AGPL-3.0). `GuiAutomationAdapter` keeps the backing engine swappable. |

---

## Design

### 1. System topology & monorepo layout

```mermaid
flowchart TB
    subgraph LocalMachine["User Machine (macOS / Windows)"]
        subgraph ElectronApp["CubePlex Desktop (Electron)"]
            Renderer["Renderer Process<br/>(React 19 + Vite Workbench UI<br/>+ Floating Kill-Switch Bar)"]
            Preload["Preload Bridge<br/>(contextIsolation + typed IPC)"]
            subgraph MainProc["Electron Main Process (Node.js / TS)"]
                AuthMgr["Auth & Server Profiles<br/>(PKCE + safeStorage)"]
                BridgeClient["Local Bridge Client<br/>(Outbound WSS + Heartbeat + RPC)"]
                PolicyEngine["Local Policy Engine<br/>(Root Allowlist / Approvals / Kill Lock)"]
                FsShell["Local FS & Shell Runner"]
                BrowserAdapter["BrowserAdapter<br/>(@playwright/mcp engine)"]
                GuiAdapter["GuiAutomationAdapter"]
            end
        end

        AgentDesktop["agent-desktop (Apache-2.0, Rust)<br/>macOS AX / Windows UIA<br/>Background by default + --headed fallback"]
        BrowserExt["CubePlex Browser Bridge Extension<br/>(Thin MV3 relay based on playwright-mcp)<br/>Tab-level auth + CDP relay"]

        Renderer <-->|"Electron IPC"| Preload
        Preload <--> MainProc
        BridgeClient --> PolicyEngine
        PolicyEngine --> FsShell
        PolicyEngine --> BrowserAdapter
        PolicyEngine --> GuiAdapter
        GuiAdapter <-->|"CLI / C-ABI"| AgentDesktop
        BrowserAdapter <-->|"Playwright Extension Bridge / Chrome CDP"| BrowserExt
    end

    subgraph Server["CubePlex Backend (FastAPI + Redis + Postgres)"]
        AuthAPI["Desktop OAuth (PKCE) & Token API"]
        RestSSE["Workspace REST & SSE API<br/>(/api/v1/ws/{wsId}/...)"]
        BridgeGateway["Desktop Bridge WS Gateway<br/>(/api/v1/desktop/bridge/ws)"]
        DeviceReg["Device Registry & Redis Router"]
        AgentRuntime["Agent Runtime (cubeloop)"]
        DesktopSandbox["DesktopBridgeSandbox (Sandbox ABC)"]
        DesktopTools["Desktop Tools<br/>(desktop_browser_* / desktop_gui_*)"]
        HITL["HITL Approval Service"]

        BridgeGateway <--> DeviceReg
        AgentRuntime --> DesktopSandbox
        AgentRuntime --> DesktopTools
        AgentRuntime <--> HITL
        DesktopSandbox <--> DeviceReg
        DesktopTools <--> DeviceReg
    end

    Renderer -->|"HTTPS REST + SSE (Bearer)"| RestSSE
    AuthMgr <-->|"HTTPS"| AuthAPI
    BridgeClient <==>|"Outbound WSS (Heartbeat / RPC / Chunks)"| BridgeGateway
```

All code lives in the existing monorepo:
- `backend/cubeplex/desktop/` — device registry, WSS protocol schemas, gateway, Redis cross-replica router.
- `backend/cubeplex/sandbox/providers/desktop_bridge.py` — `DesktopBridgeSandbox(Sandbox)`.
- `backend/cubeplex/tools/builtin/desktop_browser.py` & `desktop_gui.py` — local browser and GUI toolsets.
- `backend/cubeplex/api/routes/v1/auth_desktop.py` & `desktop_devices.py` — desktop PKCE auth and device management routes.
- `frontend/packages/core/` — configurable `baseUrl`, `authMode: 'bearer'`, and desktop device APIs.
- `frontend/packages/ui/` — incrementally extracted, `next/*`-free shared components (message stream, Markdown/KaTeX/Mermaid, code/diff viewer, artifact previewer, HITL approval card).
- `frontend/packages/desktop/` — Electron main/preload/bridge/policy engine, React+Vite renderer, bundled `agent-desktop` binaries, signing/notarization scripts.
- `frontend/packages/browser-extension/` — thin CubePlex-branded MV3 relay extension adapted from `microsoft/playwright-mcp`'s Apache-2.0 `extension/`.

### 2. Data model & migrations

All new tables register short prefixed public IDs in `backend/cubeplex/models/public_id.py`, use tz-aware UTC timestamps (`datetime.now(UTC)`, serialized via `utc_isoformat()`), and generate migrations via `alembic revision --autogenerate`:

| Table | Public ID prefix | Scope | Key columns |
|---|---|---|---|
| `desktop_devices` | `ddev` | `(org_id, user_id)` | `id`, `org_id`, `user_id`, `name`, `platform` (`macos`\|`windows`), `arch`, `app_version`, `capabilities_json`, `authorized_roots_json` (sanitized labels & opaque root IDs only), `status` (`online`\|`offline`\|`revoked`), `last_seen_at`, `created_at`, `updated_at` |
| `desktop_sessions` | `dsess` | `(org_id, user_id)` | `id`, `device_id` (FK), `org_id`, `user_id`, `refresh_token_hash`, `expires_at`, `revoked_at`, `last_refreshed_at`, `created_at` |
| `desktop_oauth_codes` | `doac` | `user_id` | `id`, `code_hash`, `user_id`, `org_id`, `code_challenge`, `redirect_uri`, `expires_at`, `consumed_at`, `created_at` |

Existing `conversations` table gains two optional sticky-preference columns (remembering the last-used execution environment when reopening a chat, **not** locking the conversation into a rigid Local/Cloud category):
- `last_execution_target_type`: `str`, default `"cloud_sandbox"` (`"cloud_sandbox" | "desktop_device"`)
- `last_execution_device_id`: `str | None`, FK → `desktop_devices.id` (`ON DELETE SET NULL`)

Each turn/run request explicitly carries the active execution target (`execution_target_type`, `execution_device_id`), allowing the same conversation to seamlessly use `This Mac` on one turn and `Cloud Sandbox` (or Web/IM) on the next.

### 3. API surface, scope & RBAC

Routes stay strictly scope-isolated (no `?scope=` parameters):

#### 3.1 Desktop PKCE OAuth & Bearer auth (`/api/v1/auth/desktop/...`)
- `POST /api/v1/auth/desktop/authorize` (authenticated via browser cookie + CSRF): accepts `{ code_challenge, code_challenge_method: "S256", redirect_uri, state }`. Validates `redirect_uri` against exact allowlist (`cubeplex://auth/callback` or `http://127.0.0.1:<port>/callback`). Issues a 60s single-use code (stored SHA-256 hashed) and returns `{ redirect_url }`.
- `POST /api/v1/auth/desktop/token` (public, PKCE-verified): atomically consumes `code`, verifies `S256(code_verifier) == code_challenge`, upserts `DesktopDevice`, creates `DesktopSession` (`SHA256(refresh_token)`), and returns `{ access_token, expires_in, refresh_token, device_id, session_id }`.
- `POST /api/v1/auth/desktop/refresh`: enforces **Refresh Token Rotation**. Reusing an already-rotated token revokes the entire `DesktopSession` and returns `401`.
- `POST /api/v1/auth/desktop/logout` (Bearer): revokes current `DesktopSession` and closes its WS connection.
- **Bearer middleware**: accepts `Authorization: Bearer <desktop_access_token>` (`typ="desktop"`, `sid`, `did`), rejects revoked sessions/devices, and bypasses browser Double-Submit CSRF checks.
- `GET /api/v1/system/info`: adds `desktop_bridge_enabled: bool` and `min_desktop_version: str | None`.

#### 3.2 User device management (`/api/v1/me/desktop/...`)
- `GET /api/v1/me/desktop/devices` — list caller's devices, online status, capabilities, and `last_seen_at`.
- `PATCH /api/v1/me/desktop/devices/{device_id}` — rename device.
- `DELETE /api/v1/me/desktop/devices/{device_id}` — revoke device, revoke all its sessions, and close active WS.
- `WS /api/v1/desktop/bridge/ws` — outbound reverse channel (headers: `Authorization: Bearer <token>`, `X-Desktop-Device-Id: <ddev-...>`; verifies `device.user_id == token.user_id` and not revoked).

#### 3.3 Workspace per-turn execution target (`/api/v1/ws/{wsId}/...`)
- `POST /api/v1/ws/{wsId}/conversations/{id}/messages` (and run creation) accepts optional `execution_target_type` (`"cloud_sandbox" | "desktop_device"`) and `execution_device_id`. Defaults to `"cloud_sandbox"` when omitted (so Web and IM clients require zero changes) and updates the conversation's sticky `last_execution_target_type` / `last_execution_device_id` preference.
- **RBAC**: callers may target only their **own** non-revoked `desktop_device` (`404` if missing in org, `403` if owned by another user). Conversations themselves are never segregated into Local vs. Cloud types.

### 4. Local Bridge protocol, Redis routing & runtime integration

#### 4.1 WebSocket frame envelope

| Direction | `type` | Payload summary |
|---|---|---|
| Client → Server | `hello` | `{ app_version, platform, arch, capabilities, authorized_roots }` |
| Client → Server | `capabilities.update` | Incremental update when permissions, authorized folders, or browser bridge state change |
| Bidirectional | `ping` / `pong` | 20s heartbeat; 2 missed pongs trigger disconnect + exponential backoff reconnect (1s → 30s) |
| Server → Client | `rpc.request` | `{ id, run_id, conversation_id, namespace: "fs"\|"shell"\|"browser"\|"gui", method, params, approval_token?, timeout_ms }` |
| Client → Server | `rpc.chunk` | `{ id, stream: "stdout"\|"stderr", data }` |
| Client → Server | `rpc.response` | `{ id, ok: true, result }` or `{ id, ok: false, error: { code, message, retryable } }` |
| Server → Client | `rpc.cancel` | `{ id, reason }` |
| Client → Server | `emergency.stop` | `{ timestamp, active_run_ids }` |

#### 4.2 Multi-replica Redis routing
- The gateway holding a device's WS sets `desktop:device:{device_id}:online` (TTL 60s, renewed on heartbeat) and subscribes to `desktop:device:{device_id}:req`.
- Any backend replica invokes `DesktopDeviceRouter.call_rpc(...)`, publishing to `desktop:device:{device_id}:req` and awaiting chunks/response on `desktop:rpc:{request_id}:resp`.
- If the WS drops mid-RPC, the gateway immediately emits `DEVICE_OFFLINE` to all pending request channels so runs fail fast.

#### 4.3 `Sandbox` integration & prompt-cache discipline
- `DesktopBridgeSandbox(Sandbox)` implements `execute`, `start`, `poll`, `kill`, `list_dir`, `read_text`, `read_bytes`, and `write_bytes` over `DesktopDeviceRouter`, declaring `SandboxCapabilities(background=True, persistent_volume=True, reconnect=False, pause=False, reset_rootfs=False, terminal=False, browser=False, egress_proxy=False, network_policy=False)`.
- For runs targeting `desktop_device`, `desktop_browser_*` and `desktop_gui_*` tool schemas are attached stably for the run. Per [`backend/docs/prompt-cache-discipline.md`](../../../backend/docs/prompt-cache-discipline.md), tool definitions are **never** dynamically added/removed mid-turn when permissions or browser extension state fluctuate; transient unavailability returns structured tool errors (`EXTENSION_OFFLINE`, `PERMISSION_DENIED`) and dynamic device state lives in runtime message context, never the static system prompt prefix. Toolset changes occur only when the user explicitly switches execution environment between turns.

### 5. Local capabilities

1. **Local Filesystem & Shell**:
   - Users add `authorizedRoots` via native OS folder dialogs. Every `fs.*` path resolves symlinks via `fs.realpath()` and enforces case-normalized containment inside an authorized root.
   - A hardcoded sensitive-path denylist (`~/.ssh`, `~/.aws`, `~/.gnupg`, macOS Keychains, browser cookie databases) is always blocked, even under `full_auto` or if the user selects `$HOME`.
   - Shell commands execute only with `cwd` inside an authorized root, stream `stdout`/`stderr` via `rpc.chunk`, and kill the entire process tree on timeout/cancel/kill switch (`kill(-pgid)` on macOS; Job Object / `taskkill /T /F` on Windows).
2. **Local Browser Control (`microsoft/playwright-mcp` + thin MV3 relay)**:
   - Electron main embeds `@playwright/mcp` (Apache-2.0) behind `BrowserAdapter`, delegating page snapshots (`ref`), cross-origin `iframe`/Shadow DOM piercing, form input, uploads, and auto-waiting to Playwright.
   - **Default mode (`--extension`)**: thin CubePlex-branded MV3 extension adapted from `playwright-mcp`'s `extension/` (supports Chrome, Edge, Arc, Brave without restarting; enforces explicit tab or `Cubeplex` Tab Group authorization; detaches `chrome.debugger` immediately on stop).
   - **Developer fallback**: Chrome native remote-debugging authorization (`chrome://inspect/#remote-debugging`, `--cdp-endpoint=chrome`).
3. **Local Computer GUI Automation (`vercel-labs/agent-desktop` + dual-channel)**:
   - Bundles `vercel-labs/agent-desktop` (Apache-2.0, Rust single binary for macOS `arm64`/`x64` and static zero-dependency Windows `x64`/`ARM64`) behind `GuiAutomationAdapter`.
   - **Primary channel (headless background)**: `ui.snapshot` (with Skeleton Mode) → `ui.act(@ref)` via macOS `AXUIElement` / Windows `UI Automation`, **without moving the user's physical cursor or stealing window focus**; optional `cursor-overlay` toggle for visibility.
   - **Fallback channel (`--headed` + visual)**: when accessibility trees are missing (canvas, custom-drawn widgets), `screen.capture` returns image + logical dimensions + HiDPI scale factor, and `headed: true` explicitly focuses the target window for physical input while showing the floating emergency-stop bar.

### 6. Security, HITL approvals & global kill switch

Defense in depth: **server-side HITL approval + desktop-side `PolicyEngine` hard enforcement** (the desktop client retains final veto even against prompt injection or malformed remote calls).

| Risk tier | Examples | Ask Every Time | Trust for Session | Full Auto |
|---|---|---|---|---|
| **L0 Read-only** | Read authorized file, list dir, AX snapshot, screenshot, browser snapshot | Auto | Auto | Auto |
| **L1 Local mutation** | Create/edit authorized file, routine browser click/type, routine GUI action | Ask | Auto after first approval in session | Auto |
| **L2 High risk** | Shell execution, delete file, browser form submit/download/sensitive domain, system hotkeys | Ask | Ask (optional per-command-prefix/domain allowlist) | Auto (hard root allowlist & sensitive denylist still enforced) |

- **Global emergency kill switch**: `Cmd+Shift+.` (macOS) / `Ctrl+Shift+.` (Windows, configurable), registered via Electron `globalShortcut`. Within 500ms it sets the device-wide `aborted` lock, kills all active shell process trees, aborts GUI actions, detaches browser `chrome.debugger`, and sends `emergency.stop` over WSS.
- **Always-on-top floating control bar**: shown whenever the agent is actively driving the browser or desktop GUI (`alwaysOnTop: true`, `focusable: false`), displaying the current action and a solid danger `Stop ⌘⇧.` button.

### 7. Desktop UI & interaction specification

Visual language strictly follows [`frontend/design.md`](../../../frontend/design.md): default light/dark/system family (Vercel-Mono grayscale `#ffffff` / `#fafafa` / `#f5f5f5` light, `#0a0a0a` / `#141414` / `#181818` dark; crisp 1px `#eaeaea` / `#262626` borders instead of elevation shadows; single `#0070f3` blue accent; Geist Sans & Geist Mono; 4/6/10px radii; no decorative gradients or neon glows).

#### 7.1 Dual-layer right panel architecture (aligned with Web `AppShell` & `SandboxPanel`)

The desktop workbench mirrors CubePlex Web's `usePanelStore` mental model rather than stuffing unrelated views into a static drawer. The right panel is **collapsible and resizable**, closed by default when idle, and switches cleanly between two layers:

1. **Contextual detail views (shared across Local & Cloud sessions — never occupy Environment tabs):**
   - Clicking an **Artifact card** in chat → opens `ArtifactPanel` (Markdown, HTML, PDF, Mermaid, code, image, video) with a `← This Mac` / `← Sandbox` back link when an environment panel was previously open, plus `×` close.
   - Clicking any **tool-call row** in chat → opens `ToolDetailPanel` (diff viewer for `fs.edit_file`, file reader, streaming shell output, search results) with `Reveal in Finder` / `Open in Explorer` for local files.
   - Clicking an **attachment** → opens `AttachmentPreviewView`.
   - Clicking the top-right **Background Tasks** icon (with active count badge) → opens `BackgroundTaskPanel` (unified view for both cloud and local background commands).
2. **Symmetrical 3-tab Environment Panel (toggled from the top-right header icon; adapts to the active conversation's execution target):**

| Tab slot | Cloud Sandbox session (`SandboxPanel`) | Local Device session (`LocalEnvironmentPanel`) |
|---|---|---|
| **Tab 1** | **`Files`** — Remote `/workspace` tree & preview | **`Files`** — **`Changed in this task`** prioritized at top (modified files with `+N -M` mono diff badges, click to open Diff in `ToolDetailPanel`), followed by **`Authorized Folders`** tree, `+ Add Folder`, and footer actions `Reveal in Finder` + `Open in Terminal` |
| **Tab 2** | **`Browser`** — Remote Neko live browser view | **`Browser`** — Playwright Bridge connection status (Chrome/Edge/Arc), list of explicitly authorized tabs with per-tab `Disconnect`, and Chrome native CDP fallback toggle |
| **Tab 3** | **`Terminal`** — Remote `ttyd` interactive terminal | **`Computer`** — `agent-desktop` status (`Background Mode · No Cursor Hijack`), macOS AX / Screen Recording permission badges, `Cursor Overlay` toggle, connected browser summary pill, and live monospace audit log (`tail -f`) |

> Local shell output is already first-class inside `ToolDetailPanel` and `BackgroundTaskPanel`, while `Open in Terminal` launches the user's native terminal at the authorized folder — keeping both modes symmetrically at 3 restrained tabs.

#### 7.2 Core screens & reachable states

| Screen | Layout & primary controls | Required reachable states |
|---|---|---|
| **1. Server Connection & Sign-In** | Centered 420px container, CubePlex mark, server profile list (`Cubeplex Cloud` default + saved self-hosted profiles with version/bridge readiness), `+ Add Self-Hosted Server` inline URL verifier, solid `#0070f3` `Continue in Browser` CTA. | `idle`, `verifying_server`, `invalid_url_or_unreachable`, `legacy_server_no_bridge` (allows cloud chat, disables local mode), `awaiting_browser_callback` (with Cancel & manual loopback fallback). |
| **2. Local Capabilities Onboarding** | Centered 680px single-column checklist: (1) Authorized Local Folders, (2) Browser Control pairing, (3) macOS Accessibility & Screen Recording permissions. Footer: `Skip for now` + `Enter Workbench`. | Per-card `not_configured` / `partial` / `ready`; live polling when returning from macOS System Settings; one-click `Restart to Apply Permission` when macOS TCC requires relaunch. |
| **3. Main Workbench** | 3-pane macOS chrome aligned with CubePlex Web's `Sidebar.tsx` / `AvatarPopover.tsx` and Codex/WorkBuddy workbench ergonomics: **Left sidebar (`268px` expanded / `48px` collapsed icon rail, `#fafafa`)** stacks (1) macOS traffic lights + `CubePlexLogo` + collapse button (`PanelLeftClose`) + **`WorkspaceSelector`**; (2) primary actions (`New Chat`, `New Topic`, `Search ⌘K`); (3) compact Workspace nav (`Artifacts` in-app + collapsible `Workspace Tools ↗` opening Skills/MCP/Scheduled Tasks/Triggers/Workspace Settings in Web); (4) **`RECENT CHATS`** rendering Web's exact `buildMixedList` data model (pinned entries, collapsible `TopicNode` groups, and standalone conversations with running spinner, unread dot, and amber HITL-pending dot — **no** Local/Cloud conversation categorization or filter, because the harness always lives on the server; selected row uses `#f5f5f5` + 2px `#0070f3` left bar); and (5) bottom **`AvatarPopover`** (avatar + display name) opening a `#ffffff` popover menu (`shadow-lg`) with `Desktop Settings (⌘,)`, `Local Folders & Permissions`, `Switch Server`, `Admin Panel ↗` (admins only), `Profile Settings ↗`, Light/Dark theme toggle, Language (`EN / 中文`), and `Sign Out`. **Center `#ffffff` chat column** keeps a **minimal top header** (full untruncated task title + subtle mono folder badge when local sandbox is active on the left; Background Tasks count badge & `This Mac` / `Sandbox` environment panel toggle on the right), message stream (`@cubeplex/ui`), and a **Composer Command Bar** (`#f5f5f5`, `1px solid #d4d4d4`) housing `@` context chips (local files, folders, or authorized browser tabs) on top and the per-turn execution sandbox selector (`[This Mac ▾]` / `[Cloud Sandbox]`), `[Trust Session ▾]` approval mode, `[Model ▾]` picker, `@` button, and solid `#0070f3` Send CTA in the bottom toolbar. **Right `#fafafa` resizable panel** uses the dual-layer architecture above and follows whichever execution sandbox is currently selected in the Composer. | `empty_new_chat`, `streaming`, `awaiting_hitl_approval`, `device_offline_banner`, `kill_switch_locked_banner` (with `Resume` CTA), `cloud_sandbox_mode`, `sidebar_collapsed_rail`, `panel_closed` vs `panel_open`. |
| **4. HITL Approval & Floating Kill-Switch Bar** | Inline amber-bordered (`#ffe1a6` / `#fff7e6`) approval card in chat showing risk tier (`L1`/`L2`), exact command/path/URL, `Approve Once` (primary), `Trust for Session` (secondary), `Deny` (danger-tinted). Native OS notification fires when window is backgrounded. Floating bottom-center dark pill (`#171717`, `shadow-lg`, `rounded-[10px]`) with live action text and solid `#e5484d` `Stop ⌘⇧.` button. | `pending_approval`, `executing_background_gui`, `executing_headed_gui`, `aborted_by_kill_switch`. |
| **5. Desktop Settings** | Two-pane modal/view: 200px `#fafafa` nav rail (`General`, `Security & Approvals`, `Local Folders`, `Browser & GUI`, `Servers & Account`, `Shortcuts`, `Updates`) + `#ffffff` detail pane. Includes 3-mode approval matrix, global shortcut recorder, read-only protected paths list, tray close behavior, theme (`light`/`dark`/`system`), and `electron-updater` status bar. | `up_to_date`, `checking_update`, `downloading_update`, `ready_to_restart`, `restart_deferred_active_run`. |

#### 7.3 Keyboard shortcuts

| Action | macOS | Windows | Scope |
|---|---|---|---|
| Emergency Kill Switch (abort all local ops & active runs) | `⌘ ⇧ .` | `Ctrl + Shift + .` | Global (OS-wide) |
| New Task | `⌘ N` | `Ctrl + N` | App |
| Toggle Environment Panel | `⌘ \` | `Ctrl + \` | App |
| Open Settings | `⌘ ,` | `Ctrl + ,` | App |
| Switch Server / Workspace | `⌘ K` | `Ctrl + K` | App |

#### 7.4 Packaging, signing, notarization & auto-update
- **macOS (`arm64` & `x64` separate DMGs)**: Sign both the Electron `.app` and bundled `resources/bin/agent-desktop` with the **same Apple Developer ID Application certificate**, enable Hardened Runtime (`entitlements.mac.plist`), and run Apple Notarization + `stapler staple` so macOS TCC permissions (Accessibility, Screen Recording) persist across auto-updates.
- **Windows (Phase 5, `x64` / `arm64`)**: Per-user NSIS installer (no UAC required for install/update) + Authenticode signing across app and bundled `agent-desktop.exe`.
- **Auto-update**: `electron-updater` downloads differential `.blockmap` updates in the background and defers restart prompts while any local agent task is running.

### 8. Edge cases

- **Network drop or laptop sleep mid-task**: Gateway detects heartbeat loss or socket close and immediately emits `DEVICE_OFFLINE` to pending Redis RPC channels; the agent reports the interruption cleanly instead of hanging until timeout.
- **Concurrent refresh-token rotation**: Electron Main wraps `/auth/desktop/refresh` in a single-flight Promise lock so parallel `401` responses never send duplicate refresh tokens and trip reuse revocation.
- **Self-hosted server without Desktop Bridge**: `GET /api/v1/system/info` reports `desktop_bridge_enabled: false` (or omits the field on older versions); the client still allows Cloud Sandbox chat and clearly disables the `This Mac` toggle with an upgrade hint.
- **Revoked macOS TCC permissions at runtime**: `GuiAutomationAdapter` checks permission status before execution; if revoked externally, it returns structured `PERMISSION_DENIED` and surfaces the permissions onboarding prompt without crashing or retry-looping.
- **Symlink & case-insensitivity bypasses**: `PolicyEngine` resolves `fs.realpath()` and applies platform case normalization (macOS/Windows) before checking `authorizedRoots` and the sensitive denylist.
- **Global kill switch during multi-tab or multi-run activity**: The device-wide `aborted` lock immediately cancels all queued/active RPCs across all runs on that device and remains engaged until the user clicks `Resume` or sends a new message.

---

## Out of scope

- Bundling a local FastAPI/Postgres backend or offline local LLM runtime.
- Rebuilding low-frequency web admin pages (org admin, member invites, billing/usage insights, complex Skills/MCP admin) inside the desktop app — those open in the system browser.
- Mac App Store or Microsoft Store distribution (App Sandbox conflicts with arbitrary folder, shell, and accessibility control).
- Local stdio MCP server bridging (reserved for a future phase).
- Cross-user sharing or remote control of another user's desktop device.

---

## Success criteria

1. **Multi-server PKCE auth**: Users connect to CubePlex Cloud or any self-hosted URL, sign in via system browser (password, OTP, or Enterprise SSO) with `cubeplex://` callback, persist encrypted tokens in OS Keychain/DPAPI across restarts, and see immediate session revocation on refresh-token replay.
2. **Unified harness with seamless per-turn sandbox switching**: Within a single conversation, users can run one turn on `This Mac` and the next on `Cloud Sandbox` (or continue the exact same conversation from Web/IM); the left sidebar stays 100% unified with Web (no Local/Cloud conversation silos), while the right panel dynamically switches between `Files | Browser | Computer` and `Files | Browser | Terminal` and contextual views (`ArtifactPanel`, `ToolDetailPanel`, `BackgroundTaskPanel`) work seamlessly across turns.
3. **End-to-end local capabilities**:
   - Authorized folders support read/edit/shell with 100% enforcement of path boundaries and sensitive-path blocking;
   - Browser control via `playwright-mcp` + MV3 relay operates authorized logged-in tabs without restarting Chrome/Edge/Arc;
   - GUI automation via `agent-desktop` executes background accessibility actions without hijacking the user's cursor, falling back cleanly to screenshot + `--headed` mode when needed.
4. **Safety & kill switch**: All three approval modes enforce the L0/L1/L2 matrix, and pressing `Cmd+Shift+.` (`Ctrl+Shift+.`) aborts local shell/browser/GUI activity and notifies the server within 500ms.
5. **Signed release & TCC persistence**: Notarized macOS `arm64`/`x64` DMGs install cleanly, auto-update differentially, and preserve macOS Accessibility and Screen Recording permissions across updates.
