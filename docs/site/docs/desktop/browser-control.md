---
title: Local Browser Control
sidebar_label: Browser Control
description: Authorize specific tabs in your logged-in Chrome or Edge browser for CubePlex Desktop agents.
---

# Local Browser Control

CubePlex Desktop lets agents inspect and interact with **explicitly authorized tabs** in your local Chrome or Edge browser without exporting cookies or credentials to the cloud.

## Pairing the CubePlex Browser Relay Extension

1. Load the unpacked extension from `frontend/packages/browser-extension/` in `chrome://extensions` (or `edge://extensions`) with **Developer mode** enabled.
2. CubePlex Desktop listens on a deterministic local loopback port (`17832`, falling back to `17833..17842` if busy) and persists its encrypted pairing token across restarts.
3. Click the **CubePlex Browser Relay** extension icon, use **Auto-Detect** or paste the pairing URI / token from **This Mac / This PC -> Browser**, and click **Connect to Desktop**. Once paired, the extension persists credentials and reconnects automatically after browser or app restarts.

## Tab Authorization & Safety

- **Explicit Tab & Tab Group Approval**: Agents can only inspect or interact with tabs you approve via **Authorize Current Tab** or **Authorize Tab Group** in the extension popup. Tabs opened via `open_tab` still require explicit approval before interaction, and any call targeting an unapproved tab is rejected locally with `TAB_NOT_AUTHORIZED`.
- **Per-Tab & Full Disconnect**: Detach any single tab from the Desktop **Browser** tab, or detach all tabs at once from either the Desktop **Browser** tab or the extension popup (**Disconnect All Tabs**).
- **Instant Kill Switch**: Pressing `Cmd+Shift+.` (macOS) or `Ctrl+Shift+.` (Windows) immediately detaches `chrome.debugger` from all authorized tabs and aborts in-flight browser actions.
