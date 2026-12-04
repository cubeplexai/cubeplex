---
sidebar_position: 6
title: Managing Sandboxes
---

# Managing Sandboxes

A sandbox is the isolated environment where the agent runs code for a conversation or topic. Each sandbox has its own files and installed packages, and CubePlex keeps it around across container restarts — so the working files from a conversation are still there the next time you open it. While a command is running, its output appears in the chat as it is produced. The **Sandboxes** tab in your workspace settings is where you see every sandbox that belongs to you in this workspace and take action on one when something goes wrong.

![Workspace settings Sandboxes tab showing a running sandbox with Restart and Delete actions](/img/conversations/sandboxes-panel.png)

## Workspace sandbox modes

Each workspace permanently chooses one of two sandbox modes when it is created (see [Workspace Setup](../../getting-started/workspace-setup.md)):

- **Per-user isolated sandbox** (default) — each member gets their own personal sandbox, plus separate sandboxes for group chats or dedicated topics they create. In **Settings → Sandboxes**, you see and manage only the sandboxes you own.
- **Workspace shared sandbox** — every member, conversation, group chat, topic, and automation in the workspace shares a single sandbox and `/workspace` storage. All workspace members can see this sandbox in **Settings → Sandboxes** and use its files, terminal, and browser, while **Restart** and **Delete** require the **workspace admin** role (non-admin members see a **Managed by workspace admins** note instead of action buttons).

## Opening the Sandboxes tab

Go to your workspace and open **Settings** → **Sandboxes**. In a per-user workspace, the list shows only sandboxes that belong to you; in a shared-sandbox workspace, it shows the workspace's shared sandbox to every member. To see sandboxes across all workspaces and members, an org admin uses the admin-level sandbox observability view instead (see [Sandbox administration](../../admin/sandbox.md)).

## What each row shows

Every active sandbox visible to you gets one row, regardless of whether its container is currently running:

- **Status** — a badge showing the sandbox's runtime state (see below).
- **Scope label** — what the sandbox belongs to:
  - **Workspace shared sandbox** — the single sandbox shared across everyone in a shared-sandbox workspace.
  - **Your workspace sandbox** — your personal sandbox, used by 1:1 conversations that aren't part of a topic.
  - **Group chat: `{title}`** — a standalone group conversation (not in a topic).
  - **Topic: `{title}`** — a sandbox belonging to a [topic](./topics.md).
  - **(deleted)** — the conversation or topic that owned this sandbox has been deleted. The sandbox row remains so you can clean it up.
- **Last active** — when the agent last ran code in it.
- **Restart** and **Delete** — the two lifecycle actions (see below). On a **Workspace shared sandbox**, only workspace admins can trigger **Restart** or **Delete**.

A sandbox with status **Off** (container stopped) still appears in the list. That is intentional: the sandbox's files are still on disk, and it will start back up the next time you send a message in its conversation. You do not need to restart it manually before chatting.

## Restart

**Restart** stops running processes in the sandbox while keeping the sandbox row and `/workspace` files. On persistent-disk runtimes (such as CubePod), the status flips to **Paused** and your installed system environment is preserved too (on other runtimes, the status flips to **Off**); the next time the agent needs to run code in that conversation, the sandbox resumes cleanly.

Use Restart when the sandbox is in a bad state — a hung process, a broken shell, or a runaway command you want to cut short — while keeping your working files (and system environment on CubePod).

## Delete

**Delete** permanently removes the sandbox and its managed persistent volumes (on OpenSandbox deployments, external volumes remain on disk for operator reclamation). The row is soft-deleted and the sandbox is stopped; on runtimes that manage volume deletion (such as CubePod), the next message provisions a brand-new sandbox with empty storage.

:::caution
Delete cannot be undone and permanently deletes managed storage in the sandbox. If you only want to stop running processes while keeping your files, use **Restart** instead.
:::

## Sandbox statuses

The badge on each row reflects the sandbox's runtime state:

| Badge | Meaning |
|---|---|
| **Running** | The container is up and ready to execute code. |
| **Starting** | A container is being provisioned. This is transient — it becomes Running shortly. |
| **Paused** | The sandbox is suspended (after idle timeout or a manual **Restart** on CubePod). It resumes automatically on next use. |
| **Pausing** / **Resuming** | Transitional states while pausing or resuming. |
| **Stopping** | The container is being stopped after a Restart or Delete action. |
| **Off** | The container is stopped, but the sandbox row and its files are still around. It starts again on next use. |
| **Failed** | The last provisioning attempt failed. Send a new message to retry provisioning, or use **Delete** to clear it. |

## Background commands and recovery

Main-agent commands stream output into the current reply while the agent waits. If a background-capable command is still running after 60 seconds, CubePlex records it as a background task, returns its task and command IDs, and lets the current reply finish. The task then runs independently of that reply. When its final result is ready, CubePlex delivers one internal task event to the conversation. Its raw delivery payload stays out of chat, including while the agent is responding, and does not repeatedly wake the agent.

Subagent execute calls show command progress while waiting for the result or timeout, then return to the main agent. Very long output is shortened in progress updates and the returned result. Subagents cannot use CubePlex background tasks, command monitors, or task completion notices. The main agent can still start background tasks when needed.

A command can also call selected CubePlex tools from inside the sandbox through `cubeplex_context`. Those calls use the same allow-list as the conversation: four read-only tools (`read`, `calculator`, `datetime`, `memory_search`) plus the workspace's MCP tools. They do not raise the conversation's command-approval card. Each command shares one limit across every tool, and each call is capped at 30 seconds or at whatever remains of the command deadline, whichever is shorter. A call that is still running when its own limit runs out is cancelled, and the command gets an error. The sandbox exiting does not separately hunt down a call that already started. A denied or timed-out call returns an error to the command; it does not start another command.

The agent can finish other steps while the command runs. If the remaining work depends on its result, the current reply may end with that work still unfinished. The result event brings the agent back to check whether the command succeeded and continue the request. An unfinished checklist item stays unfinished until that follow-up work is done; the end of the current reply does not mark the request complete.

Execute tasks use the configured command deadline, which is one hour by default. Setting `notify_on_complete=false` suppresses the final conversation event but does not remove that deadline. A command that has exited can still show `result_pending` while its final log is being recovered.

A monitor waits for one condition and produces at most one final result. Its script keeps checking until the condition is met, then exits with code 0; a nonzero exit reports failure. Output lines are logs, not notifications. A deadline reports timeout once before cleanup; persistent monitors remove that deadline but still report only once. Stopping a monitor does not stop a separate build or service that it observes.

Result delivery is separate from process exit. The shared result state distinguishes pending output, a readable result, and output that is confirmed unavailable. CubePlex advances the provider log cursor only after the corresponding output has been written to the command log. A temporary read or write failure therefore leaves the result pending for recovery; failure to remove an already-written temporary chunk does not make that result unreadable. If a worker stops after writing output but before confirming its cursor, recovery may repeat that final chunk rather than risk silently losing it. Recovery retains the original result event instead of creating another notification; unavailable output is reported as incomplete. Foreground streaming and log collection do not depend on monitor notifications.

Final task results are internal conversation events. They are delivered under the identity that started the task: a result may join that user's active run or start a new run when the conversation is idle, but waits while another participant owns the active run or while a confirmation is pending. An event is marked delivered only after its input is present in the durable checkpoint.

Open **Background tasks** from the button after **Share** in the conversation header. Its badge counts unfinished tasks; the right panel shows active tasks and recent completed tasks. **Stop task** targets one item. **Stop all** stops the current response and every task in the current execution generation; an old retry cannot stop work created after that request. Accepted stops remain visible as **Stopping** until the execution provider confirms termination. Completed results also appear as compact rows in the timeline, using the same styling as tool calls. Click a result to inspect its execution record, request, and final output in the right preview panel. On mobile, the preview fills the screen. Details stay out of the conversation timeline, and switching conversations closes the result preview. The delivery label describes the result notification, not whether the command succeeded. Command requests show the shell command separately from execution options, with controls to copy the command or expand and copy the original request JSON. The same request view is available in execute tool details.

### Local development limitation

The local subprocess driver is for development only. Its process handles belong to the backend worker that started them; another worker cannot reconnect to them after a restart. An unavailable handle is an unknown process state, not confirmation that the command stopped. Repeated status checks or Stop requests preserve a command's observed exit code, including a command that finished before Stop arrived.

Restart and Delete first block new work on the recorded sandbox instance and request its managed tasks to stop. A successful HTTP response means the request was accepted, not that the provider has confirmed termination. Unconfirmed cleanup remains visible as **Stopping** and can be retried. Delete hides the sandbox only after reliable provider evidence says the original instance is gone; a replacement instance never inherits the old stop request.

## Storage isolation

In a **per-user** workspace, each sandbox gets its own isolated storage — files in one sandbox are never visible to another. This holds for the [shared sandboxes in topics](./topics.md) too: a topic with the **Dedicated topic sandbox** mode gets a fresh sandbox with its own storage, separate from the creator's personal sandbox and from every other topic. Files from the conversation you upgraded are **not** carried over into a dedicated topic sandbox.

In a **workspace shared sandbox** workspace, the entire workspace intentionally shares one `/workspace` volume across all members, conversations, topics, and automations, while still remaining isolated from every other workspace.

## When sandboxes appear and disappear

- A sandbox row is created the first time the agent runs code in a conversation or topic that doesn't already have one.
- The row stays in the list until you **Delete** it (or until its owning conversation/topic is deleted and you clean up the orphaned row).
- Stopping, pausing, or restarting a container does **not** remove the row — only Delete does.

## Packages and Python environments

Everything under the sandbox's working directory (`/workspace`) lives on its persistent storage:

- **Installed packages persist.** When the agent runs a plain `pip install` or `npm install -g`, the packages land on persistent storage and are still available in later conversations — nothing gets reinstalled on every chat.
- **Isolated environments work normally.** If a project or skill needs its own Python environment (a conflicting dependency set, a different Python version), the agent can create one with `python -m venv` or `uv`. Environments created under the working directory survive restarts and recreation like any other file.
- **System filesystem persistence depends on the runtime.** On persistent-disk runtimes (such as CubePod), system paths and home directories also persist across idle pauses and manual restarts until the sandbox is deleted or its RootFS is explicitly reset; on non-persistent-RootFS runtimes (such as OpenSandbox), locations outside `/workspace` (`/tmp`, `/opt`, …) are reset when the container is recreated.
- **Commands run as the non-root `cubeplex` user** (uid 1000), not as root. Prefer installs that write under `/workspace` (the default pip/npm overlays already do). System-wide package managers that need root (for example `apt-get`) will fail unless an operator has arranged elevated access.

## How the agent organizes files

The sandbox working directory is long-lived — files stay across conversations, like a second computer. To keep it browsable, the agent follows a standard layout:

- `projects/<name>/` — one folder per deliverable or ongoing effort, named after its content (e.g. `sales-report-2026q2`), not per conversation. Later sessions on the same work continue in the same folder.
- `WORKSPACE.md` — an index at the root, one line per project. Skim it to see what's in the sandbox.
- `tmp/` — scratch space for throwaway files; contents may be cleared at any time.
- `uploads/` — files you attach in chat land here; the agent copies a file into a project folder when it becomes part of the work.

The agent will not silently overwrite an existing file (replacing one has to be an explicit decision), and it will not reorganize or delete your existing files unless you ask.

## Tips

- **Restart before Delete.** If a sandbox is misbehaving but you want to keep its files, Restart it. Reach for Delete only when you genuinely want a clean slate.
- **Clean up orphaned rows.** If a row shows **(deleted)** as its scope, the conversation or topic that owned it is gone. Delete the row to stop paying for an idle container.
- **Permissions follow the sandbox mode.** In per-user workspaces, each member sees and manages only their own sandboxes. In workspace-shared workspaces, all members can view and use the shared sandbox, while workspace admins manage **Restart** and **Delete**. To audit sandbox usage across the organization, an org admin uses the admin observability view (see [Sandbox administration](../../admin/sandbox.md)).
