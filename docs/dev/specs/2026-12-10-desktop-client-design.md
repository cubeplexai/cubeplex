# Cubeplex Desktop Client (macOS & Windows)

- **Status:** Draft
- **Date:** 2026-12-10
- **Companion plan:** [docs/dev/plans/2026-12-10-desktop-client.md](../plans/2026-12-10-desktop-client.md)

## Goal

构建一个跨平台桌面客户端工作台（macOS `arm64`/`x64` 首发，架构原生支持 Windows `x64`/`arm64`），连接云端或自托管 Cubeplex 服务端，并通过出站加密 WebSocket 反向通道（Local Bridge）让远端 Agent 在安全可控的前提下直接操作用户本机的文件、Shell、日常已登录浏览器和桌面软件 GUI。

## Context

当前 Cubeplex 仅提供 Web 端（Next.js `frontend/packages/web`）和 IM 接入，所有 Agent 工具执行（文件读写、Shell、浏览器）均发生在远端云沙箱（`OpenSandbox` / `CubePod`）内。这种形态存在三个无法在纯浏览器内解决的限制：

1. **无法直接协作处理本机文件与本地环境**：用户必须手动上传/下载文件，无法让 Agent 直接在本地项目目录、文档目录中编辑文件或运行本机工具链。
2. **无法复用用户日常浏览器的已登录态**：云端沙箱内的浏览器是空白隔离环境，访问企业内网、已登录 SaaS、OA 或本地站点时每次都需重新认证甚至受内网限制。
3. **无法操作本机桌面软件与原生工作流**：浏览器沙箱无法调用 macOS/Windows 桌面软件（Finder/Explorer、Office、微信/飞书、IDE、设计工具），也无法提供系统托盘、全局急停快捷键、原生通知等桌面交互。

同时，Cubeplex 后端已经具备三层沙箱抽象（`SandboxManager` / `SandboxProvider` / `Sandbox` ABC 与 `SandboxCapabilities`）、HITL 审批流与多租户/单租户鉴权体系；前端已将 API、Store、SSE、类型沉淀在 `@cubeplex/core` 中。桌面客户端可以直接复用这些基础能力，无需另起炉灶。

## Approaches considered

以下 5 个关键架构分叉决定了整体形态：

| 决策点 | 备选方案 | 结论与原因 |
|---|---|---|
| **1. 桌面框架** | A. **Electron + TypeScript**（选定）<br>B. Tauri v2（Rust + WKWebView/WebView2）<br>C. Electron + 独立 Rust/Go 守护进程 | **选 A**。现有前端大量依赖 SSE 长流、PDF.js、Mermaid、Tiptap、Diff Viewer；Electron 保证 macOS 与 Windows 使用同一套 Chromium 内核，避免 WKWebView/WebView2 渲染与网络差异，并与现有 TS monorepo 统一（Claude Desktop、Codex App、WorkBuddy 均采用 Electron）。 |
| **2. UI 交付方式** | A. 远程加载 `packages/web` + Preload 注入<br>B. Electron 内嵌 Next.js standalone<br>C. **独立 React + Vite 桌面 UI，复用 `@cubeplex/core` 并渐进抽离 `@cubeplex/ui`**（选定） | **选 C**。桌面工作台聚焦「本地目录 + 浏览器标签页 + GUI 操控与审批」，与 Web 端偏综合/管理后台的形态不同；独立 UI 可摆脱 `next/*` 服务端耦合，低频管理页（Admin、计费、复杂配置）外链跳转 Web 即可。 |
| **3. 远端-本地通信** | A. **桌面端内置 Local Bridge 出站 WSS 反向连接，对接 `Sandbox` ABC + 独立桌面工具组**（选定）<br>B. 本地跑 MCP Server + 反向隧道<br>C. 本地跑完整 Agent 循环 | **选 A**。出站 WSS 无需内网穿透；文件与 Shell 复用现有 `Sandbox` 契约与 `read_file`/`edit_file` 工具，避免重复维护两套文件工具；Agent 运行时、记忆、审计与多设备路由继续由服务端统一掌控。 |
| **4. 操控用户现有浏览器** | A. 从零手搓 MV3 扩展 + 自研 DOM/AX 快照与点击引擎<br>B. **复用 `microsoft/playwright-mcp`（Apache-2.0）引擎 + 基于其开源扩展做轻量品牌化中继（并支持 Chrome 原生 `--cdp-endpoint=chrome` 备选）**（选定）<br>C. 独立托管 Playwright Chromium Profile | **选 B**。不重复造轮子：直接复用 Playwright 成熟的 Accessibility Snapshot (`ref`)、跨域 `iframe`/Shadow DOM 穿透、受控输入框事件和自动等待能力；扩展端仅做最薄的标签页/Tab Group 显式授权与 CDP 中继（兼容 Chrome/Edge/Arc/Brave，无需重启日常浏览器）。 |
| **5. 本地 GUI 自动化引擎** | A. 从零手写 macOS Swift + Windows C# Helper<br>B. 集成 `trycua/cua`（`cua-driver`）<br>C. **优先集成 `vercel-labs/agent-desktop`（Apache-2.0，Rust 单二进制）+ 视觉截图/`--headed` 兜底**（选定） | **选 C**。`agent-desktop` 默认走 OS 无障碍树后台无侵入执行（不抢物理鼠标与窗口焦点），同时原生提供 macOS 与 Windows 静态单文件二进制且全量 Apache-2.0（`cua-driver` 的 Windows UIA 深度模式需要 UIAccess 签名且 `cua-perception` 扩展为 AGPL-3.0）。内部仍抽象 `GuiAutomationAdapter` 保留替换空间。 |

---

## Design

### 1. 系统拓扑与仓库布局

```mermaid
flowchart TB
    subgraph LocalMachine["用户本机（macOS / Windows）"]
        subgraph ElectronApp["Cubeplex Desktop (Electron)"]
            Renderer["Renderer 进程<br/>(React + Vite 独立工作台 UI<br/>+ 悬浮急停条窗口)"]
            Preload["Preload Bridge<br/>(contextIsolation + IPC 白名单)"]
            subgraph MainProc["Electron Main 进程 (Node.js / TS)"]
                AuthMgr["Auth & Server Profiles<br/>(PKCE + safeStorage)"]
                BridgeClient["Local Bridge Client<br/>(出站 WSS + 心跳 + 任务调度)"]
                PolicyEngine["本地安全策略引擎<br/>(目录白名单 / 审批态 / 急停锁)"]
                FsShell["Local FS & Shell Runner"]
                ExtHost["BrowserAdapter<br/>(@playwright/mcp 引擎)"]
                GuiAdapter["GuiAutomationAdapter"]
            end
        end

        AgentDesktop["agent-desktop (Apache-2.0, Rust)<br/>macOS AX / Windows UIA<br/>默认后台不抢鼠标 + --headed 兜底"]
        BrowserExt["Cubeplex Browser Bridge 扩展<br/>(基于 playwright-mcp 开源 MV3 扩展)<br/>按标签页授权 + CDP 中继"]

        Renderer <-->|"Electron IPC"| Preload
        Preload <--> MainProc
        BridgeClient --> PolicyEngine
        PolicyEngine --> FsShell
        PolicyEngine --> ExtHost
        PolicyEngine --> GuiAdapter
        GuiAdapter <-->|"CLI / C-ABI"| AgentDesktop
        ExtHost <-->|"Playwright Extension Bridge / Chrome CDP"| BrowserExt
    end

    subgraph Server["Cubeplex Backend (FastAPI + Redis + Postgres)"]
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
    BridgeClient <==>|"出站 WSS (设备心跳 / RPC / 流式回传)"| BridgeGateway
```

所有新增代码落在当前 Monorepo 中：

- `backend/cubeplex/desktop/`：设备注册、WSS 协议 Schema、Gateway 与 Redis 跨副本路由。
- `backend/cubeplex/sandbox/providers/desktop_bridge.py`：实现 `Sandbox` ABC 的 `DesktopBridgeSandbox`。
- `backend/cubeplex/tools/builtin/desktop_browser.py`、`desktop_gui.py`：本地浏览器与 GUI 自动化工具集。
- `backend/cubeplex/api/routes/v1/auth_desktop.py`、`desktop_devices.py`：桌面端 PKCE 鉴权与设备管理路由。
- `frontend/packages/core/`：扩展 `ApiClient` 支持自定义 `baseUrl`、`authMode: 'bearer'` 与桌面设备 API。
- `frontend/packages/ui/`：渐进抽离与 `packages/web` 共享的纯展示/交互组件（不依赖 `next/*`）。
- `frontend/packages/desktop/`：Electron 主进程、Preload、Local Bridge、策略引擎、React+Vite 渲染进程与打包配置。
- `frontend/packages/browser-extension/`：基于 `microsoft/playwright-mcp`（Apache-2.0）开源扩展轻量定制的 Cubeplex 浏览器授权与中继扩展。

### 2. 数据模型与迁移

所有新表遵循 `backend/cubeplex/models/public_id.py` 短前缀 ID 与 tz-aware 时间（`datetime.now(UTC)` / `utc_isoformat()`）规范，迁移全部由 `alembic revision --autogenerate` 生成：

| 表名 | Public ID 前缀 | 作用域 | 核心列 |
|---|---|---|---|
| `desktop_devices` | `ddev` | `(org_id, user_id)` | `id`, `org_id`, `user_id`, `name`, `platform` (`macos`\|`windows`), `arch`, `app_version`, `capabilities_json`, `authorized_roots_json`（仅脱敏展示名与目录 ID）, `status` (`online`\|`offline`\|`revoked`), `last_seen_at`, `created_at`, `updated_at` |
| `desktop_sessions` | `dsess` | `(org_id, user_id)` | `id`, `device_id` (FK), `org_id`, `user_id`, `refresh_token_hash`, `expires_at`, `revoked_at`, `last_refreshed_at`, `created_at` |
| `desktop_oauth_codes` | `doac` | `user_id` | `id`, `code_hash`, `user_id`, `org_id`, `code_challenge`, `redirect_uri`, `expires_at`, `consumed_at`, `created_at` |

既有 `conversations` 表新增可空/带默认列（保持现有会话向后兼容）：
- `execution_target_type`: `str`, default `"cloud_sandbox"`（枚举：`"cloud_sandbox" | "desktop_device"`）
- `execution_device_id`: `str | None`, FK → `desktop_devices.id` (`ON DELETE SET NULL`)

### 3. API 表面、Scope 与 RBAC

严格遵守 Scope-Isolated APIs 规范，不引入 `?scope=` 混合路由：

#### 3.1 桌面端 OAuth (PKCE) 与 Token（Auth 作用域）

- `POST /api/v1/auth/desktop/authorize`（需浏览器已有 Cookie + CSRF 会话）
  - Request: `{ code_challenge: str, code_challenge_method: "S256", redirect_uri: str, state: str }`
  - 校验 `redirect_uri` 仅允许 `cubeplex://auth/callback` 或 `http://127.0.0.1:<port>/callback`。
  - Response: `{ redirect_url: str }`（附带 60s 一次性 `code` 与原 `state`）。
- `POST /api/v1/auth/desktop/token`（公开，通过 PKCE `code_verifier` 校验）
  - Request: `{ grant_type: "authorization_code", code: str, code_verifier: str, redirect_uri: str, device_name: str, platform: "macos"|"windows", arch: str, app_version: str, device_id?: str }`
  - Response: `{ access_token: str, expires_in: int, refresh_token: str, device_id: str, session_id: str }`
- `POST /api/v1/auth/desktop/refresh`
  - Request: `{ refresh_token: str }`
  - 强制执行 **Refresh Token Rotation**：签发新 `refresh_token` 并立即作废旧值；若检测到已作废 Token 被重放，吊销整条 `desktop_session` 并返回 `401`。
- `POST /api/v1/auth/desktop/logout`（Bearer 鉴权）：吊销当前 `desktop_session` 并断开设备在线态。
- **Bearer 鉴权兼容**：后端鉴权中间件支持 `Authorization: Bearer <desktop_access_token>`（JWT 含 `typ="desktop"`, `sid`, `did`）；该通道跳过 `CSRFMiddleware` 的浏览器 Double-Submit Cookie 校验。

#### 3.2 用户桌面设备管理（`/api/v1/me/...` 用户作用域）

设备归属于当前登录用户在当前组织下的个人工作环境，路由置于用户作用域：
- `GET /api/v1/me/desktop/devices`：列出当前用户的所有设备、在线状态、能力摘要与最近活跃时间。
- `PATCH /api/v1/me/desktop/devices/{device_id}`：重命名设备。
- `DELETE /api/v1/me/desktop/devices/{device_id}`：解绑并吊销该设备所有 `desktop_sessions`，同时关闭其在线 WS 连接。
- `WS /api/v1/desktop/bridge/ws`：出站反向通道入口（握手头 `Authorization: Bearer <token>` + `X-Desktop-Device-Id: <ddev-...>`，校验 `device.user_id == token.user_id` 且设备未吊销）。

#### 3.3 会话执行目标（`/api/v1/ws/{wsId}/...` Workspace 作用域）

- `POST /api/v1/ws/{wsId}/conversations` 与 `PATCH /api/v1/ws/{wsId}/conversations/{id}`：支持设置 `execution_target_type` 与 `execution_device_id`。
- **RBAC 校验**：仅允许绑定归属**当前操作用户本人**且处于未吊销状态的 `desktop_device`（不可跨用户抢占他人本机设备；不存在返回 `404`，非本人设备返回 `403`）。

### 4. Local Bridge 协议、跨副本路由与执行集成

#### 4.1 WebSocket 帧协议

| 方向 | `type` | 载荷摘要 |
|---|---|---|
| Client → Server | `hello` | `{ app_version, platform, arch, capabilities, authorized_roots }` |
| Client → Server | `capabilities.update` | 权限、目录或浏览器扩展在线态变更时增量上报 |
| 双向 | `ping` / `pong` | 20s 心跳；连续 2 次超时断连并指数退避重连（1s → 30s） |
| Server → Client | `rpc.request` | `{ id, run_id, conversation_id, namespace: "fs"\|"shell"\|"browser"\|"gui", method, params, approval_token?, timeout_ms }` |
| Client → Server | `rpc.chunk` | `{ id, stream: "stdout"\|"stderr", data }` |
| Client → Server | `rpc.response` | `{ id, ok: true, result }` 或 `{ id, ok: false, error: { code, message, retryable } }` |
| Server → Client | `rpc.cancel` | `{ id, reason }` |
| Client → Server | `emergency.stop` | `{ timestamp, active_run_ids }` |

#### 4.2 多副本 Redis 路由

- 持有设备 `WSS` 连接的网关实例写入 `desktop:device:{device_id}:online`（TTL 60s，心跳续期）并订阅 `desktop:device:{device_id}:req`。
- 任意后端副本上的 Agent Run 通过 `DeviceRouter.call(device_id, request)` 发布到 `desktop:device:{device_id}:req`，并监听 `desktop:rpc:{request_id}:resp` 接收 `rpc.chunk` 与最终 `rpc.response`。

#### 4.3 `Sandbox` 契约对接与 Prompt Cache 纪律

- `DesktopBridgeSandbox(Sandbox)` 实现 `execute`、`start`、`poll`、`kill`、`list_dir`、`read_text`、`read_bytes`、`write_bytes`，并声明 `SandboxCapabilities(background=True, persistent_volume=True, reconnect=False, pause=False, reset_rootfs=False, terminal=False, browser=False, egress_proxy=False, network_policy=False)`。
- 当会话为 `desktop_device` 时，静态挂载 `desktop_browser_*` 与 `desktop_gui_*` 工具组。遵循 `backend/docs/prompt-cache-discipline.md`：**不在单轮执行中因权限/扩展离线动态增删工具定义**，工具列表在整个会话生命周期保持稳定；动态状态（授权目录、扩展在线态、权限状态）放入动态运行上下文或工具结构化错误中，不污染 System Prompt 静态前缀。

### 5. 三大本地能力设计

1. **本地文件与 Shell**：
   - 用户通过原生文件选择器添加 `authorizedRoots`。每次 `fs.*` 调用均经 `fs.realpath()` 解析软链接并严格校验前缀，杜绝 `../` 与软链逃逸。
   - 默认内置敏感路径黑名单（`~/.ssh`、`~/.aws`、`~/.gnupg`、系统钥匙串、浏览器 Cookie 数据库目录），全自动模式下亦不可读取。
   - Shell 工作目录必须在授权目录内；输出流式回传；取消/超时强杀整棵进程树（macOS `kill(-pgid)`，Windows Job Object / `taskkill /T /F`）。
2. **本地浏览器控制（`microsoft/playwright-mcp` 引擎 + 轻量扩展中继）**：
   - Electron 主进程内嵌 `@playwright/mcp`（Apache-2.0）核心能力作为 `BrowserAdapter`，**不从零手搓**页面 DOM/AX 快照与操作引擎，直接复用 Playwright 成熟的 Accessibility Snapshot（`ref`）、跨域 `iframe`/Shadow DOM 穿透、表单输入、文件上传、弹窗与自动等待能力。
   - **连接用户日常浏览器的双模式**：
     - **默认扩展模式（`--extension`）**：基于 `microsoft/playwright-mcp` 开源 MV3 扩展做极轻的 Cubeplex 品牌化定制（或首版直接兼容官方 Playwright MCP Bridge 扩展），支持 Chrome / Edge / Arc / Brave，无需重启日常浏览器；采用**显式标签页 / Tab Group 授权**，用户随时可在浏览器调试条一键断开。
     - **开发者免扩展备选**：支持新版 Chrome 内置远程调试授权通道（`chrome://inspect/#remote-debugging`，对应 `--cdp-endpoint=chrome`）。
   - 工具原语：`browser_list_tabs`、`browser_open_tab`、`browser_navigate`、`browser_snapshot`、`browser_screenshot`、`browser_click`、`browser_type`、`browser_scroll`、`browser_press_key`、`browser_select`（全部通过 `BrowserAdapter` 映射到 Playwright 能力）。
3. **本地电脑 GUI 自动化（`agent-desktop` + 双通道）**：
   - 随应用打包 `vercel-labs/agent-desktop`（Apache-2.0，Rust 单二进制，支持 macOS `arm64`/`x64` 与 Windows `x64`/`ARM64` 静态链接零依赖）。
   - **主通道**：`ui.snapshot`（含 Skeleton Mode）→ `ui.act(@ref)`，默认后台无侵入执行，**不移动物理鼠标也不抢占活动窗口焦点**。
   - **兜底通道**：无障碍树缺失时调用 `screen.capture`（返回逻辑宽高与下采样比例，统一逻辑坐标映射）并显式传 `headed: true`（`--headed`）执行物理键鼠输入，同时自动唤出置顶悬浮急停条。
   - Electron 主进程通过 `GuiAutomationAdapter` 封装调用，保持与上层协议解耦。

### 6. 安全、HITL 审批与全局急停

采用**服务端 HITL 审批 + 桌面端本地策略引擎强制校验**双保险：

| 级别 | 操作 | 每次询问（Ask） | 会话内信任（Trust Session） | 全自动（Full Auto） |
|---|---|---|---|---|
| **L0 只读** | 读授权目录文件、列目录、无障碍树快照、截屏、浏览器读快照 | 自动放行 | 自动放行 | 自动放行 |
| **L1 本地变更** | 写/改授权目录文件、浏览器常规点击/输入、GUI 常规操作 | 弹审批 | 同会话首次授权后放行 | 自动放行 |
| **L2 高危** | 执行 Shell、删文件、浏览器提交表单/下载/敏感域、GUI 系统级快捷键 | 弹审批 | 弹审批（可按命令前缀/域名加白） | 自动放行（仍受目录白名单与敏感黑名单硬约束） |

- **全局急停快捷键**：默认 `Cmd+Shift+.`（macOS）/ `Ctrl+Shift+.`（Windows），毫秒级置位 `aborted` 锁、杀 Shell 进程树、终止 GUI 操作、断开浏览器 `debugger` 并向服务端发送 `emergency.stop`。
- **置顶悬浮状态条**：Agent 执行 GUI 或浏览器操作时，显示半透明、不抢焦点悬浮条（`alwaysOnTop: true, focusable: false`），展示当前动作与急停按钮。

### 7. 桌面 UI 与打包分发

- **独立工作台 UI**：
  - 左侧栏：Workspace 切换、服务器与本机在线状态、会话列表（标明本机/云端）、目录授权与设置入口、低频管理页外链 Web（Admin、计费、复杂 Skills/MCP 配置）。
  - 中间对话区：执行环境切换器（本机 / 云端沙箱）、审批档位切换、模型选择、复用 `@cubeplex/ui` 的流式消息与 HITL 审批卡片、支持拖拽本地文件/文件夹。
  - 右侧抽屉：Artifact 预览、本地授权目录文件树与变更列表、浏览器扩展标签页与本机实时操作日志。
  - 原生集成：托盘/菜单栏常驻、后台任务完成/待审批系统原生通知、macOS 录屏与辅助功能权限引导向导。
- **签名、公证与自动更新**：
  - macOS：构建 `arm64` 与 `x64` 独立 DMG；使用同一 **Apple Developer ID Application** 证书签名主应用与随附的 `agent-desktop` 二进制，开启 Hardened Runtime 并提交 Apple Notarization + `staple`（确保自动更新后 macOS TCC 录屏/辅助功能权限不重置）。
  - Windows（Phase 5）：每用户 NSIS 安装包（`x64`/`arm64`）+ Authenticode 代码签名。
  - 自动更新：`electron-updater` 后台下载差分包；若有本地任务运行中则延后重启提示。

### 8. 边界情况（Edge Cases）

- **任务执行中设备断网或合盖休眠**：Redis 路由在超时或收到网关断连事件后立即向 Agent 返回 `DEVICE_OFFLINE` 错误，Agent 向用户说明设备离线并安全结束当前步骤，不无限挂起。
- **多标签/多窗口并发触发急停**：桌面端急停锁按设备级生效，立即清空所有在途 RPC 队列并向所有活跃 `run_id` 上报 `emergency.stop`，用户需点击「恢复执行」或发起新一轮消息后解除锁。
- **Refresh Token 并发刷新**：Electron 主进程对刷新请求做单飞（single-flight）互斥锁，防止多个并行 API 请求同时用同一个 `refresh_token` 刷新误触发重放吊销保护。
- **自托管服务器版本过旧**：添加或切换服务器时通过 `GET /api/v1/system/info` 校验后端能力标记；若后端不支持 Desktop Bridge，仍允许普通云端对话，但明确提示并禁用本机执行开关。
- **macOS 更新后或权限被用户手动撤销**：`GuiAutomationAdapter` 每次执行前检查权限状态，若失效则返回结构化错误 `PERMISSION_DENIED` 并在桌面端弹出权限向导，不崩溃、不死循环重试。
- **符号链接与大小写不敏感文件系统**：路径校验统一先 `fs.realpath()` 再按平台规则（macOS/Windows 大小写归一化）比对 `authorizedRoots`，防止通过大小写或软链绕过白名单。

---

## Out of scope

- 内嵌本地 FastAPI/Postgres 或离线本地 LLM 运行时。
- 在桌面端内重建 Admin 组织管理、用户邀请、计费报表、复杂 Skills/MCP 后台管理页面。
- Mac App Store / Microsoft Store 商店上架。
- 本地 stdio MCP Server 桥接（预留扩展位，v1 不实现）。
- 跨用户共享或操控他人的本机桌面设备。

---

## Success criteria

1. **多实例与鉴权**：用户在 macOS 桌面端可连接默认 Cloud 或任意自托管 Cubeplex URL，通过系统浏览器（支持密码/OTP/企业 SSO）完成 PKCE 登录，Token 加密存于 OS Keychain，重启应用免登录，Token 轮换重放可准确吊销会话。
2. **会话级双环境无缝切换**：同一 Workspace 下，用户可在「本机设备」与「云端沙箱」间切换新建会话；云端会话、Web 端与 IM 通道行为零回归。
3. **三大本地能力闭环**：
   - 授权本地目录后，Agent 可读写/编辑文件并执行终端命令，越界路径与敏感目录被本地策略引擎 100% 拦截；
   - 安装浏览器扩展并授权标签页后，Agent 可操作用户日常已登录网页且无需重启浏览器；
   - 开启 GUI 自动化后，Agent 可通过无障碍树后台操作常见 macOS 软件而不抢占用户物理鼠标，必要时可截图并 `--headed` 兜底。
4. **安全与急停**：三档审批策略均按约定生效；按下全局急停快捷键在 500ms 内中止本机所有进行中操作并通知服务端停止 Run。
5. **发布与权限持久性**：签名公证后的 macOS `arm64`/`x64` DMG 可正常安装、自动更新，且更新后 macOS 录屏与辅助功能权限保持有效不重置。
