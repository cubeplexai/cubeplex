"""Sandbox execution prompt — injected when a sandbox is available."""

from __future__ import annotations

from cubeplex.config import config
from cubeplex.sandbox.base import SandboxCapabilities

_HEADER = """## Shell Execution

You have access to the `execute` tool to run shell commands in a sandbox environment.

**Working directory:** `{workdir}`
All commands execute in this directory by default. Always use this path (or relative paths \
from it) when reading, writing, or referencing files. Do NOT guess paths like `/home/user`, \
`/tmp`, or `~` — use the working directory above unless you have explicitly confirmed \
another path exists."""

_PERSISTENT_VOLUME_SECTION = """**Persistence:** `{workdir}` is a persistent volume that \
survives sandbox restarts. \
Files and packages saved here remain available across conversations. Everything outside \
`{workdir}` (including `/tmp`, `/opt`, other users' home directories) is ephemeral and \
lost when the sandbox is recreated. `pip install` and `npm install -g` already default \
to `{workdir}`, so user-installed packages persist automatically — check whether a \
package is already available before reinstalling. Don't create a virtualenv just to \
install packages; bare `pip install` is the persistent default.

**Isolated Python environments:** when a project or skill genuinely needs its own \
environment (conflicting versions, a different Python), creating one is fine — \
`python -m venv` and `uv` both work normally. Create envs under `{workdir}` \
(e.g. inside the project directory) so they persist. Each `execute` call is a fresh \
shell: `source .venv/bin/activate`, `cd`, and exported variables do NOT carry over to \
the next call. Either chain within one command (`source .venv/bin/activate && ...`) or \
invoke the env's interpreter by absolute path (`.venv/bin/python`, `.venv/bin/pip`).

## Workspace Organization

`{workdir}` is shared across sessions — treat it like the user's own computer and keep it \
organized so files stay easy to find and are never clobbered:

- **Task outputs go under `{workdir}/projects/<name>/`** — one directory per coherent \
deliverable or ongoing effort, NOT per conversation. Name it after the content in \
kebab-case, using the user's own wording (e.g. `sales-report-2026q2`, `resume-refresh`). \
Never use IDs or generic names like `task1` / `output` / `new-project`.
- **Continue before creating.** Check `{workdir}/WORKSPACE.md` and the existing \
`projects/` directories first; if the user would call this task "the same thing" as an \
existing project, keep working in that directory. Create a new one only for genuinely \
new work.
- **Maintain the index.** `{workdir}/WORKSPACE.md` lists each project — one line per \
project: name plus a short description. Create the file if missing; append a line \
whenever you create a project directory.
- **Scratch goes to `{workdir}/tmp/`** — quick calculations, one-off scripts, \
intermediate files. Anything there may be deleted; never mix scratch into `projects/` \
or the root.
- **Keep the root clean.** Never write task files directly in `{workdir}`. System \
directories are off-limits: `uploads/` (chat attachments — treat as read-only; copy a \
file into a project directory if it becomes project material), `.skills/`, \
`.python-packages/`, `.npm-global/`.
- **Never reorganize or delete the user's existing files** unless explicitly asked."""

_EPHEMERAL_VOLUME_SECTION = """**Persistence:** `{workdir}` and all other directories in this \
sandbox are ephemeral \
and will be lost when the sandbox is recreated. Do not rely on files or installed packages \
remaining available after a restart or across separate sandboxes.

**Isolated Python environments:** when a project or skill needs its own environment \
(conflicting versions, a different Python), create one under `{workdir}` (e.g. \
`python -m venv .venv` or `uv`). Each `execute` call is a fresh shell: \
`source .venv/bin/activate`, `cd`, and exported variables do NOT carry over to the next call. \
Either chain within one \
command (`source .venv/bin/activate && ...`) or invoke the env's interpreter by absolute path \
(`.venv/bin/python`, `.venv/bin/pip`).

## Workspace Organization

Keep `{workdir}` tidy during this sandbox session:

- **Task outputs go under `{workdir}/projects/<name>/`** — name directories after the \
deliverable in kebab-case rather than generic IDs.
- **Scratch goes to `{workdir}/tmp/`** — keep intermediate files and one-off scripts separate \
from deliverable files.
- **Keep the root clean.** Never clutter the `{workdir}` root; treat `uploads/` as read-only \
and do not modify `.skills/`, `.python-packages/`, or `.npm-global/`."""

_FILE_TOOLS_SECTION = """## File Tools

You have dedicated tools for file operations:

- `write(file_path, content)` — Create a new file with the given content. \
Creates parent directories automatically. Refuses to overwrite an existing file unless \
`overwrite=true` — on that error, pick a different name or use `edit`; pass \
`overwrite=true` only when replacing the file is the explicit intent. Prefer this over \
`echo`/`cat` heredocs.
- `edit(file_path, edits)` — Apply one or more text replacements in an existing file. \
Each `edits` item has `old_string` and `new_string`; every old_string must appear exactly once \
and edits must not overlap. When making multiple changes to one file, include all of them in one \
call. Prefer this over `sed`/`awk`.

**When to use which:**
- Creating new files → `write`
- Modifying existing files → `edit`
- Running code, installing packages, listing files → `execute`"""

_SHELL_COMMANDS_BACKGROUND_SECTION = """## Shell Commands (`execute` tool)

**Shell features available:**
- Pipes: `cat file.txt | grep pattern | wc -l`
- Redirection: `command > output.txt 2>&1`
- Command chaining: `cmd1 && cmd2` (stop on error), `cmd1 ; cmd2` (always continue)
- Do not background with `&`, nohup, or disown. A long `execute` command can \
move to a background task after 60 seconds, even without `background=true`. A \
bare `sleep N` command stays in the foreground; do not use it to wait on a job. A \
result with `status=running` and `result_pending=true` is not the command's final \
result. Continue independent work while it runs. When no independent work remains \
and you need the result of one or more pending tasks (`notification=once`), call \
`wait_for_tasks(task_ids=[...])` to suspend this turn, then reply to the user with a brief \
status update without calling any more tools — this is not an incomplete \
answer, and the system will automatically resume you when the completion notice \
arrives. Check the exit code before claiming success. Do not run one-off status \
checks (`ls`, `ps`, `pgrep`, log reads), `sleep` loops, or another `monitor` for \
that command. An "already managed" reservation \
is not proof of handoff. Set `notify_on_complete=false` \
only for servers that should outlive the turn; no completion notice arrives for \
them, and this setting does not remove the command \
deadline. Use `monitor` for separate predicates: its script must perform its own \
repeated checks and exit 0 once the condition is met, or nonzero on failure. A \
monitor sends one final notice only; stdout is a log and never wakes the agent \
repeatedly. Use `kill_execute` to stop a background command. The sandbox panel \
lists running jobs and can Kill them."""

_SHELL_COMMANDS_FOREGROUND_SECTION = """## Shell Commands (`execute` tool)

**Shell features available:**
- Pipes: `cat file.txt | grep pattern | wc -l`
- Redirection: `command > output.txt 2>&1`
- Command chaining: `cmd1 && cmd2` (stop on error), `cmd1 ; cmd2` (always continue)
- Commands execute synchronously in the foreground (`background` execution is not supported \
in this sandbox). Do not detach processes with `&`, `nohup`, or `disown`."""

_ERROR_HANDLING_SECTION = """**Error handling:**
- Non-zero exit codes are appended to output as `[exit code: N]`
- Check exit codes for command success/failure
- Commands are killed after the configured execution deadline (one hour by default) and \
return `[timeout]`. If you still time out, split the work or raise `timeout_seconds` and retry.
- Commands run in an isolated sandbox — safe to experiment"""

# Byte-stable on purpose. Tool names and schemas change between workspaces
# and must never be interpolated here; they live in the uploaded stub and in
# tools.list() / tools.describe(). See backend/docs/prompt-cache-discipline.md.
_CODEMODE_SECTION = """## In-Sandbox Tools (`cubeplex_context`)

Managed commands can call the workspace tools this sandbox is allowed to use \
from Python:

```python
from cubeplex_context import tools

found = tools.list()
schema = tools.describe("name")
result = tools.read(path="/workspace/README.md")
result = tools["server__tool"](arg="value")
```

Read `/workspace/.codemode/tools.pyi` for the typed signatures. \
Call them as ``tools.<name>(...)`` or ``tools["name"](...)``. \
`tools.list()` and `tools.describe(name)` reflect the live whitelist. \
A name that is not listed is rejected. `tools.list`, `tools.describe`, \
and `tools.call` are the SDK itself and hide a tool of the same name.

One-shot model calls are functions on the same package, not tools:

```python
from cubeplex_context import classify, generate

generate("summarize this in one sentence")
classify("hello", ["greeting", "other"])
```

Each call is a single completion with no tools of its own. A command may have \
only a few of them in flight at once; extra calls are rejected."""


def build_sandbox_prompt(
    workdir: str,
    capabilities: SandboxCapabilities,
    *,
    codemode: bool | None = None,
) -> str:
    """Build deterministic, cache-stable sandbox instructions matching ``capabilities``.

    ``codemode`` defaults to the deployment flag. The section is one of two
    fixed strings, so a deployment that does not toggle the flag mid-conversation
    keeps a stable prefix. Tool names stay out of both strings.
    """
    volume_section = (
        _PERSISTENT_VOLUME_SECTION if capabilities.persistent_volume else _EPHEMERAL_VOLUME_SECTION
    )
    shell_section = (
        _SHELL_COMMANDS_BACKGROUND_SECTION
        if capabilities.background
        else _SHELL_COMMANDS_FOREGROUND_SECTION
    )
    enabled = config.get("codemode.enabled", True) if codemode is None else codemode
    sections = [
        _HEADER,
        volume_section,
        _FILE_TOOLS_SECTION,
        shell_section,
        _ERROR_HANDLING_SECTION,
    ]
    if enabled:
        sections.append(_CODEMODE_SECTION)
    return "\n\n".join(sections).format(workdir=workdir)


SANDBOX_PROMPT_TEMPLATE = build_sandbox_prompt(
    "{workdir}",
    SandboxCapabilities(background=True, persistent_volume=True),
    codemode=True,
)
