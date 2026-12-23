---
title: CubePlex 桌面客户端
sidebar_label: 桌面客户端
description: 通过受本地策略保护的 Local Bridge，将 macOS 或 Windows 设备安全接入 CubePlex。
---

# CubePlex 桌面客户端

CubePlex 桌面客户端通过主动出站的加密 WebSocket 反向通道（**Local Bridge**），将你的本地设备安全连接到 **CubePlex Cloud** 或**自托管 CubePlex 服务器**。

Agent Harness、对话历史、记忆、Skills 与审批流始终运行在服务端；在每次发送消息时，你可以在输入框工具栏按轮选择使用 **Cloud Sandbox** 或 **This Mac / This PC**（已配对的本地设备）执行工具。

## 设备配对与登录

1. 启动 **CubePlex 桌面客户端**，选择 **CubePlex Cloud** 或添加自托管服务器地址（`https://...`）。
2. 点击 **Sign in with Browser**，客户端会通过系统浏览器打开 `/auth/desktop/authorize` 并完成 PKCE（`S256`）授权。
3. 确认授权后，凭证将通过 macOS Keychain / Windows DPAPI（`safeStorage`）加密保存，并启用 Refresh Token 自动轮换与重放吊销保护。
4. 你可以随时在客户端设置或 `/api/v1/me/desktop/devices` 查看、重命名或吊销已配对设备。

## 本地访问策略与安全边界

Local Bridge 的所有安全边界均在桌面端本地强制执行：

- **授权目录白名单**：Agent 只能访问你在右侧 **This Mac / This PC** 面板中显式授权的目录（`+ Add Folder`）。任何通过 `../` 或符号链接逃逸授权目录的路径都会被无条件拒绝（`PATH_OUT_OF_SCOPE`）。
- **受管只读 Skill 缓存**：当 Agent 通过 `load_skill` 加载云端工作区技能时，桌面客户端会按需将该技能的附带文件同步到按配置档案与工作区隔离的应用数据缓存目录（`<userData>/cubeplex-desktop/skills-cache/<profile>/<workspace>/<skill>/<version>`）。系统仅对当前会话已加载的技能版本目录开放 L0 只读访问；缓存目录内的写入（`L1`）与 Shell 工作目录（`L2`）仍无条件拒绝（`PATH_OUT_OF_SCOPE`），执行其中的脚本也依然遵循正常的 Shell 审批策略。
- **敏感路径黑名单**：`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、macOS Keychains 以及浏览器配置目录即使在 `Full auto` 模式下也无条件禁止访问（`SENSITIVE_PATH_DENIED`）。
- **审批模式与细粒度白名单**：
  - `Ask`（默认）：L0 只读操作自动放行；L1 文件修改与 L2 Shell 命令通过应用内审批卡片确认。窗口隐藏到托盘时待审批请求会保留在队列中，并通过系统通知与托盘角标提醒你回来处理。
  - `Trust session`：L0 只读与授权目录内 L1 文件修改自动放行；L2 Shell 命令仍需确认。
  - `Full auto`：授权目录内的本地操作免弹窗执行（目录白名单与敏感路径黑名单依然生效）。
  - **持久化白名单规则**：可在 Shell 审批卡片上点击 **Always allow**，将安全命令前缀（`shell_prefix`）持久化保存到本地（`policy-rules.json`），并随时在 **设置 -> 安全策略** 中查看或移除已保存规则。白名单永不绕过敏感路径黑名单、授权目录边界与熔断开关。
- **本地文件快照（Checkpoint）与一键回滚**：在本地写入或删除文件前，桌面客户端会自动在应用数据目录备份原文件状态。你可以在右侧 **This Mac / This PC -> Files** 面板的变更列表中点击 **Revert** 一键恢复原内容（或撤销新建的文件）。
- **全局紧急停止与可拖动状态浮条**：随时按下 `Cmd+Shift+.`（macOS）或 `Ctrl+Shift+.`（Windows，可在 **设置 -> 快捷键** 中自定义），立即终止所有运行中的本地 Shell 进程树、阻断排队中的本地调用，并通知服务端停止当前运行。本地命令或自动化运行时，悬浮状态条会展示当前执行的具体命令或目标，支持自由拖动并记忆位置，也可点击关闭暂时隐藏而不中断任务。

## 工作台与效率能力

- **全局快捷入口浮窗（`⌥Space` / `Alt+Space`）**：在任意应用上层通过可自定义的全局快捷键唤起 Spotlight 风格快捷输入框，可选附带当前屏幕上下文，按回车即可直接发送到 CubePlex 执行。
- **本地目录树与 `@` 引用**：在右侧 **This Mac / This PC -> Files** 面板直接展开已授权目录浏览并内嵌预览文本文件，或在输入框输入 `@` 引用已授权目录、本地文件与已授权浏览器标签页。
- **输入框（Composer）**：支持切换工作区模型预设与推理强度、按轮切换 **Cloud** / **This Mac（This PC）** 执行环境、上传文件或图片附件（点击/粘贴/拖拽），以及输入 `/` 唤起工作区技能（Skills）、MCP 连接器与 `/compact` 命令。
- **流式输出与人工交互（HITL）**：实时展示思考过程、工具调用进度与输出、悬浮式任务进度列表与上下文占用指示，并支持在应用内直接响应 `ask_user` 提问与 `sandbox_confirm` 命令确认。
- **原生系统集成**：支持窗口尺寸/位置持久化、本地长任务防休眠（`powerSaveBlocker`）、开机自启、自定义全局快捷键，以及实时显示 Bridge 状态、运行中任务、待审批数与紧急停止开关的菜单栏/系统托盘。
- **Artifacts 面板**：在右侧面板浏览、预览（Markdown、代码、沙箱 HTML、图片）、复制并下载当前会话生成的产物文件。
- **侧边栏管理与快捷键**：启动默认进入干净的**新建对话**首页；支持搜索对话（`Cmd+K` / `Ctrl+K`）、管理会话与主题（重命名、置顶、删除/归档）、在**桌面端设置**（`Cmd+,` / `Ctrl+,`）中切换英文 / 简体中文界面，以及新建对话（`Cmd+N` / `Ctrl+N`）与折叠侧边栏（`Cmd+B` / `Ctrl+B`）。

## Windows 支持

CubePlex 桌面客户端完整支持 Windows 10/11（`x64` 与 `arm64`）：

- **凭证加密存储**：OAuth 令牌通过 Electron `safeStorage`（底层 Windows DPAPI）加密保存。
- **Shell 执行与进程树清理**：命令以非交互模式运行在 `powershell.exe`（`-NoProfile -NonInteractive`、`windowsHide: true`）中，自动过滤 Windows 危险环境变量（`COMSPEC`、`PSMODULEPATH` 等），并在取消或紧急停止时通过 `taskkill /T /F` 彻底清理进程树。
- **路径安全加固**：无条件拦截 Windows 保留设备名（`CON`、`NUL`、`COM1`..`COM9`、`LPT1`..`LPT9`）、备用数据流（ADS `file:stream`）、UNC 路径（`\\server\share`）、Windows DPAPI/Credentials 目录以及 Chrome/Edge 配置目录。
- **浏览器与桌面控制**：支持 Google Chrome 与 Microsoft Edge（MV3 扩展中继），并通过 `agent-desktop.exe`（Windows UI Automation）提供后台桌面控制。
