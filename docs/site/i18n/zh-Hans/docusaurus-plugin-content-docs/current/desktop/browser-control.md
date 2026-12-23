---
title: 本地浏览器控制
sidebar_label: 浏览器控制
description: 在已登录的本地 Chrome 或 Edge 中显式授权单个标签页给 CubePlex 桌面端 Agent 使用。
---

# 本地浏览器控制

CubePlex 桌面端允许 Agent 在你**显式授权的标签页**内读取页面结构并执行交互，全程无需将本地 Cookie 或登录态导出到云端。

## 安装并配对 CubePlex Browser Relay 扩展

CubePlex 桌面端已内置 **CubePlex Browser Relay** 扩展，并在本地数据目录维护稳定副本，桌面端自动更新后也无需重新加载扩展。

1. 在 CubePlex 桌面端打开 **This Mac / This PC -> Browser**，按 2 步快速向导安装：
   - 点击 **打开扩展页面** 进入 `chrome://extensions`（或 `edge://extensions`）并开启右上角**开发者模式**。
   - 点击 **打开扩展目录**，将 `browser-extension` 文件夹直接拖入浏览器扩展页面（或点击**加载已解压的扩展程序**）。
2. 点击浏览器工具栏的 **CubePlex Browser Relay** 图标，点击 **Connect to CubePlex Desktop**。
3. 核对扩展弹窗与 CubePlex 桌面端弹窗中显示的 6 位配对码，在桌面端点击 **允许连接** 即可完成零拷贝配对。扩展会通过本地回环端口（`127.0.0.1:17832`，被占用时自动回退至 `17833..17842`）保存凭证，重启浏览器或桌面端后自动重连。如需手动配对，仍可在 **手动配对** 折叠区复制端口和令牌。

## 标签页授权与安全边界

- **显式标签页与标签页分组授权**：Agent 只能读取或操作已授权的标签页。已有的浏览器标签页必须通过扩展弹窗中的 **Authorize Current Tab** 或 **Authorize Tab Group** 显式批准，访问未授权标签页会在本地直接返回 `TAB_NOT_AUTHORIZED`。默认情况下，Agent 通过 `open_tab` 新建的标签页会自动归入名为 **"CubePlex"** 的 Chrome 标签页分组并自动授权；你可以随时取消单个或全部授权，也可以在扩展弹窗中关闭 **Auto-authorize agent-opened tabs** 开关恢复为新建标签页需手动授权。
- **单标签页与全部断开**：可在桌面端 **Browser** 面板单独断开任意标签页，也可在桌面端 **Browser** 面板或扩展弹窗中一键断开全部标签页（**Disconnect All Tabs**）。
- **全局紧急停止**：按下 `Cmd+Shift+.`（macOS）或 `Ctrl+Shift+.`（Windows）会立即对所有已授权标签页执行 `chrome.debugger.detach` 并中断正在执行的浏览器操作。
