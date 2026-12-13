---
title: 桌面控制（GUI 自动化）
sidebar_position: 3
---

# 桌面控制（GUI 自动化）

CubePlex 桌面客户端支持通过后台无障碍自动化（`vercel-labs/agent-desktop`）让 Agent 检查并操作本机原生桌面应用。

## 工作原理

1. **默认关闭（按需开启）**：GUI 自动化默认处于**关闭**状态。需要 Agent 操作原生桌面应用时，在右侧面板切换到 **This Mac / This PC → Computer** 并开启 **Desktop GUI Control**。
2. **默认后台无障碍模式**：`desktop_gui_snapshot`、`desktop_gui_click` 和 `desktop_gui_type` 默认通过系统无障碍 API（`@eN` 元素引用）执行，**不会抢占鼠标光标或窗口焦点**。
3. **视觉兜底**：当目标应用未暴露无障碍树时，Agent 可截取窗口画面（`desktop_gui_screenshot`）或在必要时使用 `--headed` 坐标点击。

## macOS 权限配置

在 macOS 上，请在 **系统设置 → 隐私与安全性** 中授予以下权限（可在 **Computer** 标签页一键跳转）：

- **辅助功能（Accessibility）**：读取无障碍树以及在后台窗口执行点击/输入所需权限。
- **录屏（Screen Recording）**：仅在需要截取窗口画面时使用。

## 安全与紧急停止

- 在 **Ask** 审批模式下，所有交互动作（`click`、`type`、`press_key`、`scroll`、`focus_window`）都会弹出本地确认框。
- 随时按下 **⌘⇧.**（macOS）或 **Ctrl+Shift+.**（Windows），或点击右侧面板的 **Emergency Stop**，即可立即终止正在执行的 GUI 自动化进程并暂停所有本地操作，直到点击 **Resume Local Access** 恢复。
