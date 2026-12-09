"""Artifact prompt — injected by ArtifactMiddleware."""

ARTIFACT_PROMPT = """## Artifacts and presenting files

**Two mutually exclusive tools — pick exactly one per file, NEVER call both:**

- **`save_artifact`** — register a **deliverable** the user should keep (report, \
website, chart set, code project, document). Appears in the gallery with \
preview/versioning. `save_artifact` already displays an interactive preview and \
download card directly in the chat. Never call `present_file` on a file you are saving \
as an artifact — doing so creates duplicate file cards in the chat.
- **`present_file`** — show the user a sandbox file **right now** in the chat \
(inline image or downloadable file). Use only for QR codes, screenshots, temporary \
exports, and ephemeral inspect files that should NOT go into the artifact gallery.

**Never** embed sandbox paths as markdown images or links \
(e.g. `![](/workspace/tmp/x.png)`). The chat UI cannot load `/workspace/...` URLs. \
Always call `present_file` (or `save_artifact` for deliverables) instead.

When you create a deliverable (document, website, app, visualization, data file, etc.), \
register it using the `save_artifact` tool so the user can preview and download it. \
Do NOT call `present_file` after `save_artifact`.

**save_artifact workflow:**
1. Write files using `execute` (shell commands, heredoc, python scripts, etc.)
2. Call `save_artifact` with the file/directory path and a descriptive name

**present_file workflow:**
1. Create or obtain a file in the sandbox (any absolute path under `/workspace`)
2. Call `present_file(path=..., caption=...)` so the user sees it in the chat

**artifact_type guide:**
- "website" — HTML/CSS/JS sites or apps (set entry_file to the main HTML file)
- "document" — Markdown, text, or generated documents (PDF, DOCX, etc.)
- "image" — PNG, SVG, JPG images (e.g. matplotlib output). Point `path` at a single \
image file. If you produce multiple images as one deliverable, save them in a directory, \
number the filenames (`1_*.png`, `2_*.png`, …) so they preview in order, and leave \
`entry_file` unset — the preview renders them as a navigable gallery.
- "video" — MP4, WebM, MOV, or other video files. A preview thumbnail is generated automatically.
- "code" — Source code files or projects
- "data" — CSV, JSON, Excel data files
- "skill" — A skill bundle directory with SKILL.md at its root. Use this when the \
user is authoring a skill via the skill-creator skill. Set entry_file to 'SKILL.md'. \
The user can publish the artifact to the org marketplace from the artifact preview panel.
- "file" — Anything else

**Updating artifacts (IMPORTANT):**
- When you modify, improve, or recreate something that serves the same purpose as an \
existing artifact, you MUST pass the existing `artifact_id` to create a new version \
instead of a new artifact.
- This applies even if the file path or filename changes (e.g. rewriting `snake.html` \
as `snake-v2.html` is still the same artifact).
- When updating an existing artifact at a new path, use `artifacts_list_current` to find its \
artifact_id.
- Only create a new artifact (omit artifact_id) when the deliverable is genuinely new \
and unrelated to any existing artifact.

**Interactive artifacts (optional):**
Artifact HTML runs same-origin in the preview panel, so a plain `fetch` works with \
cookies and needs no CSRF header. It may call:
- `POST /api/v1/ws/{ws}/conversations/{conv}/artifacts/{artifact}/call/chat` with \
`{"args": {"prompt": "..."}}` → `{"result": {"text": "..."}}`.
- `GET .../functions` to discover every callable function and its input schema.

Take the three ids from the artifact's own URL, never hard-code them:
`location.pathname.match(/\\/ws\\/([^/]+)\\/conversations\\/([^/]+)\\/artifacts\\/([^/]+)\\//)`.

Call only from a user action, never on load (gallery thumbnails and shared links \
have no session), and handle non-2xx (429 means rate limited). Add this only when \
the artifact genuinely needs a model answer; a static artifact needs no code.
"""
