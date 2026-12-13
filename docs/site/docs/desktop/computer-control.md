---
title: Computer Control (GUI Automation)
sidebar_position: 3
---

# Computer Control (GUI Automation)

CubePlex Desktop lets agents inspect and interact with native desktop applications using background accessibility automation (`vercel-labs/agent-desktop`).

## How It Works

1. **Opt-in by default**: GUI automation starts **disabled**. Open the right panel, switch to **This Mac / This PC → Computer**, and enable **Desktop GUI Control** when you want an agent to interact with native apps.
2. **Background accessibility first**: By default, `desktop_gui_snapshot`, `desktop_gui_click`, and `desktop_gui_type` operate through OS accessibility APIs (`@eN` element refs) without stealing your mouse cursor or window focus.
3. **Visual fallback**: When an app does not expose accessibility elements, the agent can capture a window screenshot (`desktop_gui_screenshot`) or request a `--headed` coordinate click.

## macOS Permissions

On macOS, grant the following permissions in **System Settings → Privacy & Security** (quick links are available in the **Computer** tab):

- **Accessibility**: Required to read accessibility trees and click/type in background windows.
- **Screen Recording**: Required only when capturing window screenshots.

## Safety & Emergency Stop

- Interactive actions (`click`, `type`, `press_key`, `scroll`, `focus_window`) require confirmation in **Ask** mode.
- Press **⌘⇧.** (macOS) or **Ctrl+Shift+.** (Windows) — or click **Emergency Stop** in the right panel — to immediately terminate any running GUI automation command and block new local actions until you click **Resume Local Access**.
