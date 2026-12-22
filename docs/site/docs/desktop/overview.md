---
title: CubePlex Desktop
sidebar_label: Desktop Client
description: Connect your macOS or Windows machine to CubePlex with policy-gated local files and shell execution.
---

# CubePlex Desktop

CubePlex Desktop connects your local machine to **CubePlex Cloud** or your **self-hosted CubePlex server** over an outbound encrypted WebSocket reverse channel (**Local Bridge**).

Your agent harness, conversation history, memory, skills, and approvals always stay on the CubePlex server. On each turn, you choose in the composer bar whether tools execute inside **Cloud Sandbox** or on **This Mac / This PC** (your paired local device).

## Pairing a Device

1. Launch **CubePlex Desktop** and select **CubePlex Cloud** or add your self-hosted server URL (`https://...`).
2. Click **Sign in with Browser**. CubePlex opens your system browser to `/auth/desktop/authorize` using PKCE (`S256`).
3. Approve the authorization request. Tokens are stored encrypted via macOS Keychain / Windows DPAPI (`safeStorage`) with automatic refresh token rotation and replay revocation protection.
4. Manage or revoke paired devices anytime from **Settings** or `/api/v1/me/desktop/devices`.

## Local Access Policy & Safety

Local Bridge enforces all boundaries locally inside the desktop client:

- **Authorized Folders**: Agents can only access files and run commands inside folders you explicitly authorize in the **This Mac / This PC** right panel (`+ Add Folder`). Symlinks escaping an authorized folder are unconditionally rejected (`PATH_OUT_OF_SCOPE`).
- **Managed Read-Only Skill Cache**: When an agent loads a cloud workspace skill via `load_skill`, CubePlex Desktop syncs that skill's bundle on demand into a profile- and workspace-partitioned app-data cache (`<userData>/cubeplex-desktop/skills-cache/<profile>/<workspace>/<skill>/<version>`). Only the loaded skill version directory for that conversation is granted automatic L0 read-only access; agent writes (`L1`) and shell working directories (`L2`) inside the skill cache remain unconditionally denied (`PATH_OUT_OF_SCOPE`), and cached scripts still follow your normal shell approval mode when executed.
- **Sensitive Path Denylist**: Paths such as `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, macOS Keychains, and browser profile directories are unconditionally blocked even in `Full auto` mode (`SENSITIVE_PATH_DENIED`).
- **Approval Modes**:
  - `Ask` (default): L0 reads run automatically; L1 file edits and L2 shell commands require confirmation via an in-app approval card (falling back to a native dialog when hidden in the tray).
  - `Trust session`: L0 reads and L1 in-root edits run automatically; L2 shell commands still require confirmation.
  - `Full auto`: All operations inside authorized folders run without prompts (denylist and folder boundaries still apply).
- **Global Kill Switch**: Press `Cmd+Shift+.` (macOS) or `Ctrl+Shift+.` (Windows) at any time to immediately terminate active local shell process trees, block queued local calls, and notify the server to stop the active run.

## Workbench & Productivity Features

- **Composer**: Switch workspace model presets and reasoning effort, attach files or images (click, paste, or drag-and-drop), and type `/` to access workspace skills, MCP connectors, and `/compact`.
- **Streaming & HITL**: View live reasoning blocks, tool call progress and outputs, collapsible task progress popups, context window usage, and respond directly to `ask_user` and `sandbox_confirm` prompts.
- **Artifacts Panel**: Browse, preview (Markdown, code, sandboxed HTML, images), copy, and download conversation artifacts directly from the right panel.
- **Sidebar & Shortcuts**: Search conversations (`Cmd+K` / `Ctrl+K`), manage conversations and topics (rename, pin, delete/archive), switch between English and Simplified Chinese in **Desktop Settings** (`Cmd+,` / `Ctrl+,`), start a new chat (`Cmd+N` / `Ctrl+N`), or toggle the sidebar (`Cmd+B` / `Ctrl+B`).

## Windows Support

CubePlex Desktop supports Windows 10/11 (`x64` and `arm64`) with full feature parity:

- **Credential Storage**: OAuth tokens are encrypted with Windows DPAPI via Electron `safeStorage`.
- **Shell Execution**: Commands run non-interactively in `powershell.exe` (`-NoProfile -NonInteractive`) with `windowsHide: true`, Windows-specific environment sanitization (`COMSPEC`, `PSMODULEPATH`, etc.), and full process-tree termination via `taskkill /T /F` on cancel or kill switch.
- **Path Hardening**: Windows reserved device names (`CON`, `NUL`, `COM1`..`COM9`, `LPT1`..`LPT9`), Alternate Data Streams (`file:stream`), UNC paths (`\\server\share`), DPAPI/Credentials directories, and Chrome/Edge user profiles are unconditionally blocked.
- **Browser & GUI Control**: Works with both Google Chrome and Microsoft Edge via the MV3 Browser Relay extension, and with `agent-desktop.exe` (Windows UI Automation) for background desktop control.
