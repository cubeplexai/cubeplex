---
title: 本地浏览器控制
sidebar_label: 浏览器控制
description: 在已登录的本地 Chrome 或 Edge 中显式授权单个标签页给 CubePlex 桌面端 Agent 使用。
---

# 本地浏览器控制

CubePlex 桌面端允许 Agent 在你**显式授权的标签页**内读取页面结构并执行交互，全程无需将本地 Cookie 或登录态导出到云端。

## 配对 CubePlex Browser Relay 扩展

1. 在 `chrome://extensions`（或 `edge://extensions`）开启**开发者模式**，加载 `frontend/packages/browser-extension/` 目录下的未打包扩展。
2. 在 CubePlex 桌面端右侧打开 **This Mac / This PC -> Browser** 标签页，复制 **Relay Port** 与 **Pairing Token**。
3. 点击浏览器工具栏的 **CubePlex Browser Relay** 图标，填入端口与配对令牌后点击 **Connect to Desktop**。

## 标签页授权与安全边界

- **显式授权机制**：Agent 只能读取或操作你在扩展弹窗中点击 **Authorize Current Tab** 批准的标签页；通过 `open_tab` 新建的标签页同样需要显式批准后才能交互，访问未授权标签页会在本地直接返回 `TAB_NOT_AUTHORIZED`。
- **单标签页与全部断开**：可在桌面端 **Browser** 面板单独断开任意标签页，也可在桌面端 **Browser** 面板或扩展弹窗中一键断开全部标签页（**Disconnect All Tabs**）。
- **全局紧急停止**：按下 `Cmd+Shift+.`（macOS）或 `Ctrl+Shift+.`（Windows）会立即对所有已授权标签页执行 `chrome.debugger.detach` 并中断正在执行的浏览器操作。
