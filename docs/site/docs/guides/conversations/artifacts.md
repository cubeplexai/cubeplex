---
sidebar_position: 3
title: Artifacts
---

# Artifacts

Artifacts are deliverables the agent produces during a conversation — files, websites, images, code, data, and more. Unlike plain-text responses, artifacts are versioned, previewable, and downloadable.

## How artifacts are created

You do not create artifacts directly. The agent creates them by calling one of two tools:

- **`save_artifact`** — registers a file or set of files the agent wrote (a website, document, code project, data file, or skill bundle) as an artifact.
- **`generate_image`** — produces an image artifact directly from a prompt.

When the agent only needs you to **see a file right now** (a login QR code, a screenshot, a one-off export) it uses **`present_file`** instead. That file appears inline in the chat and is **not** added to the artifact gallery. On Feishu, Slack, or Discord the same file is delivered as a native image or file message when the reply finishes.

Images shown with `present_file` load the original image and fit it into the chat at up to 480 pixels wide, preserving its proportions. Click the image to open the original in a new tab. If the image cannot load, the card offers the file for download.

This happens naturally when you ask the agent to build something concrete:

- "Build me a landing page"
- "Generate a bar chart from this CSV"
- "Write a Python script that processes these logs"
- "Create a project proposal document"
- "Draw an illustration of a mountain at sunset"

For `save_artifact`, the agent writes the files (using code execution in the sandbox), then registers them as an artifact so they appear in your conversation.

## Artifact types

| Type | What it is | Preview behavior |
|---|---|---|
| **Website** | HTML/CSS/JS sites or apps | Live rendered preview in an iframe |
| **Document** | Markdown, PDF, DOCX, or other text documents | Rendered document preview (Markdown rendered, PDF embedded, Office documents via viewer) |
| **Image** | PNG, SVG, JPEG, and similar | Inline image preview |
| **Video** | MP4, WebM, MOV, and other video files | Automatic thumbnail preview in chat and the artifact library; plays in the artifact panel (falls back to a standard card if thumbnail extraction is unavailable) |
| **Code** | Source code files or projects | Syntax-highlighted code viewer |
| **Data** | CSV, JSON, Excel spreadsheets | Tabular data preview |
| **Skill** | A skill bundle with a SKILL.md entry point | Skill preview with option to publish to your workspace |
| **File** | Anything that does not fit the above categories | Download link with basic metadata |

## Viewing artifacts

When the agent creates an artifact, an **artifact card** appears inline in the chat message. The card shows:

- The artifact name and type icon.
- A brief description (if the agent provided one).
- A version badge (for artifacts with multiple versions).
- **Preview** (eye icon) and **Download** buttons.

Clicking the card (or the preview button) opens the **artifact panel** on the right side of the screen. The panel renders a live preview based on the artifact type — websites run in a sandboxed iframe, images display at full resolution, code gets syntax highlighting, and so on.

On desktop, use **Expand preview** in the panel header to open a large centered in-app view (most of the viewport). Press Esc, click the backdrop, or use **Exit expand** / the theater header **Close** control to return to the side panel without losing the selected artifact.

While expanded, the theater is a modal overlay — the side panel underneath is not interactive. Exit expand first, then use the side panel **Close** control if you want to dismiss the preview entirely. If you are interacting inside an embedded preview (website or Office document), Esc may stay inside that document; use **Exit expand** in the theater header instead.

![Artifact card with the right-side preview panel open](/img/conversations/artifact-panel.png)

### Markdown documents in chat

Markdown document artifacts (`.md` / `.markdown` / `.mdx`, or `text/markdown`)
render **inline** in the transcript — similar to image previews — so you can
read them without opening the side panel.

Markdown previews support Mermaid diagrams in chat messages, inline artifact
cards, the right-side panel, and expanded previews. Put the diagram source in a
fenced code block labeled `mermaid`:

````markdown
```mermaid
flowchart LR
  A[Draft] --> B[Review] --> C[Publish]
```
````

Diagrams follow the light or dark theme. While a diagram is loading, or if its
syntax is incomplete or invalid, the preview shows its source instead. Other
code blocks keep their normal formatting. Downloads retain the Markdown source.

- **Edit** opens a rich-text editor (TipTap). Save creates a **new version** of
  the artifact. If the conversation sandbox and file path are still valid,
  CubePlex also tries to write the same content back to that path; if not, the
  save still succeeds and you get a non-blocking notice.
- **Select text** in the rendered body, then **Quote**, to insert the passage
  and artifact context into the composer so you can ask the agent to revise it.

### Artifact gallery

At the top of the chat area, a collapsible **Artifacts** bar shows all artifacts created in the current conversation. Click to expand the gallery and quickly jump to any artifact without scrolling through the message history.

## Interactive artifacts

A website artifact can ask the model a question while you are viewing it. For
example, a chart artifact can carry a text box and an **Ask** button: type a
question, click the button, and the answer appears inside the artifact.

Ask for this when you create the artifact — "build a chart artifact with a box
where I can ask questions about the data". The agent writes the input and the
call into the artifact's HTML, so the interaction belongs to that version. When
you ask for a new version, mention it again or the rebuild will be static.

How it behaves:

- Each interaction sends one question to the organization's configured model and
  returns one answer. The exchange is not added to the conversation transcript,
  and the model does not see earlier artifact questions.
- Only artifacts opened in the panel or the expanded preview can call the model.
  Gallery thumbnails and public share links render without your session, so
  interactive controls there do nothing.
- Calls are rate limited per artifact. If the artifact reports too many
  requests, wait a minute and try again.
- Artifacts may only call the functions the platform exposes (`chat` today). The
  functions available to an artifact are listed by `GET .../functions`; new ones
  appear without changing the artifact.

## Versioning

The agent can update an artifact across multiple turns. When you say "make the header blue" or "add a footer to the page," the agent creates a **new version** of the existing artifact rather than a separate artifact.

Versioned artifacts show a version badge (e.g., "v3") on their card. In the artifact panel, click the version badge to open a dropdown listing all versions with timestamps. Select any version to preview it or download that specific version. Each version keeps its own stored files, so later updates do not change what an earlier version opens.

## Downloading artifacts

Every artifact can be downloaded to your local machine:

- Click the **download icon** on the artifact card in the chat.
- Or click **download** in the artifact panel header.

For multi-file artifacts (like a website with HTML, CSS, and JS files), the download packages everything into a single archive.

## Skill artifacts

When the agent creates a skill (via the skill-creator workflow), the artifact type is **skill**. Skill artifacts have a special action: **Add to workspace**. Clicking this publishes the skill to your workspace so it becomes available in future conversations (the agent can load it via `load_skill`). The version comes from the `version` field in the skill's `SKILL.md` frontmatter; to update a published skill, bump that version and add it again.

## Tips

- **Be specific about what you want.** "Build a dashboard" is vague. "Build a dashboard with three cards showing daily active users, revenue, and error rate using Chart.js" gives the agent enough detail to produce a useful artifact on the first try.
- **Iterate by describing changes.** After the agent creates an artifact, ask for modifications in follow-up messages. The agent updates the same artifact with a new version, keeping your history clean.
- **Use the preview panel.** Do not rely solely on the agent's text description. Open the preview to see exactly what was produced, especially for websites and images.
- **Download important artifacts.** Artifacts live within the conversation. If you need the output long-term, download it to your local machine or a shared drive.

## Video creation receipts

An integration can reserve a private conversation with `creation_key`. Retrying the same reservation with the same inputs returns the original conversation. Upload each source with a distinct `asset_key`. Send one message whose `client_message_id` matches the reserved key. Its `creation` object identifies the intent, pinned video skill, required file roles and optional parent snapshot. Changing the input requires a new key.

Read `GET /api/v1/ws/{workspace_id}/creations/{key}` for the current state. Reply to a pending question through its existing answer route with the displayed `answer_revision`. To stop, submit the key and execution generation to the conversation's `stop-all` route. A finished run can still have work pending. Only `delivered` identifies a verified set of files and a project snapshot.

Read the task's `/usage` subresource with a fixed revision while paging. An incomplete receipt can change as calls finish. Never treat missing counts as zero. The receipt contains no price or payment confirmation.

When the pinned skill reports that new narration is unavailable, a required narration check stops the task with `failure.code` set to `voice_unavailable`. The user does not need to troubleshoot the service or upload audio. Requests that keep an existing soundtrack can proceed. Read the final usage receipt for any model calls that already ran.

### Review the storyboard before rendering

An integration can set `creation.storyboard_review` to `true` on a new video or revision. The task reports four stages in `progress.stages`. Use `stage_key` to identify the current stage. Count completed stages only. A scene contains its title, estimated duration in seconds, voiceover and any key numbers. The server waits for a decision on the `storyboard_quick_review` card and continues after 30 seconds even if you close the page. The original worker must still be active.

For a single chart with plan review enabled, the card is compiled from the same validated plan as the video. Check the labels, values, unit and source before approval. The video uses that exact plan. A conflicting second plan stops preparation.

When the selected version has an archived script, a controlled color change keeps its scenes, narration, numbers and sources. Other visual-only edits can also reuse that script. Each revision still gets a new review and a separate script archive. A missing or corrupt script blocks reuse.

Use these paths relative to the creation URL above.

- To pause before the deadline, send `POST /pause-review?question_id=…&run_id=…` using both IDs from the card. A paused card has no deadline.
- To continue or cancel, send `POST /answer-review` with `question_id`, `run_id`, `answer_revision` and `decision` set to `approve` or `deny`. Denial stops this creation. On HTTP 409, reload the task and check its current decision.
- After delivery, use `GET /script?snapshot_id=…` with the delivered snapshot ID. Verify the byte count and SHA-256 against `delivery.script_data`. This private JSON file contains scenes and any supplemental facts. The media list stays unchanged.

If a trusted integration enables delegated quick search, the worker may make up to five requests before review. Each has a 12-second limit. A sixth request returns a degraded tool result with status 429 and code `QUICK_SEARCH_QUOTA_EXCEEDED` without contacting the provider. When no verified result is available, production can continue with the original report. Count the `units` on each `search_quick` receipt, including zero. Never add these units to the model token count.
