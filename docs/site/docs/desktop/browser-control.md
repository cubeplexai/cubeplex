---
title: Local Browser Control
sidebar_label: Browser Control
description: Authorize specific tabs in your logged-in Chrome or Edge browser for CubePlex Desktop agents.
---

# Local Browser Control

CubePlex Desktop lets agents inspect and interact with **explicitly authorized tabs** in your local Chrome or Edge browser without exporting cookies or credentials to the cloud.

## Installing & Pairing the CubePlex Browser Relay Extension

CubePlex Desktop bundles the **CubePlex Browser Relay** extension inside the app and keeps a stable copy in your local app data directory so it survives auto-updates.

1. Open **This Mac / This PC -> Browser** in CubePlex Desktop and follow the 2-step quick setup:
   - Click **Open Extensions Page** to open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
   - Click **Reveal Extension Folder** and drag the `browser-extension` folder onto the extensions page (or click **Load unpacked**).
2. Click the **CubePlex Browser Relay** icon in your browser toolbar and click **Connect to CubePlex Desktop**.
3. Verify the 6-digit pairing code shown in both the extension popup and CubePlex Desktop, then click **Allow** in CubePlex Desktop. Credentials are exchanged over local loopback (`127.0.0.1:17832`, falling back to `17833..17842`) with no copy-paste required and reconnect automatically after browser or app restarts. Manual pairing URI/token fallback remains available under **Manual pairing**.

## Tab Authorization & Safety

- **Explicit Tab & Tab Group Approval**: Agents can only inspect or interact with authorized tabs. Existing tabs require explicit approval via **Authorize Current Tab** or **Authorize Tab Group** in the extension popup; any call targeting an unapproved tab is rejected locally with `TAB_NOT_AUTHORIZED`. By default, tabs opened by the agent via `open_tab` are automatically grouped under a **"CubePlex"** Chrome tab group and authorized so multi-step browsing works smoothly — you can revoke any tab at any time or disable **Auto-authorize agent-opened tabs** in the extension popup.
- **Per-Tab & Full Disconnect**: Detach any single tab from the Desktop **Browser** tab, or detach all tabs at once from either the Desktop **Browser** tab or the extension popup (**Disconnect All Tabs**).
- **Instant Kill Switch**: Pressing `Cmd+Shift+.` (macOS) or `Ctrl+Shift+.` (Windows) immediately detaches `chrome.debugger` from all authorized tabs and aborts in-flight browser actions.
