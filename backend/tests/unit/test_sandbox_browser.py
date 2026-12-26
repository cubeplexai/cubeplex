"""Unit tests for the sandbox browser live-view plumbing."""

from __future__ import annotations

from pathlib import Path

import pytest

from cubeplex.sandbox.base import (
    ExecuteResult,
    Sandbox,
    SandboxCapabilities,
    SandboxCapabilityUnsupportedError,
)
from cubeplex.sandbox.posix import PosixSandboxMixin
from cubeplex.sandbox.providers.local import LocalSandbox

# backend/tests/unit → repo root
_REPO_ROOT = Path(__file__).resolve().parents[3]
_SANDBOX_DOCKERFILE = _REPO_ROOT / "deploy" / "images" / "sandbox" / "Dockerfile"


def test_sandbox_image_enables_neko_implicit_hosting() -> None:
    """Take over must not require a second in-Neko mouse/control click (#423).

    Upstream Neko defaults to ``implicit_hosting: false``. The sandbox image must
    flip that so the first click after cubeplex "Take over" grants control, and
    must hide Neko's redundant mouse control chrome in the embed.
    """
    text = _SANDBOX_DOCKERFILE.read_text(encoding="utf-8")
    assert "NEKO_SESSION_IMPLICIT_HOSTING=true" in text
    assert "implicit_hosting: false/implicit_hosting: true" in text
    assert "fa-mouse-pointer" in text
    # Clipboard closer lives in a copied snippet, not the `sed s#...#...#`
    # trim — `#dcddde` would collide with sed's `#` delimiter.
    assert "neko/clipboard-close.html" in text
    assert "inject-clipboard-close.py" in text
    assert "#dcddde" not in text.split("RUN sed -i", 1)[1].split("\n", 1)[0]
    # Dockerfile sed is single-quoted; do not backslash-escape JS strings.
    assert 'document.querySelector("video")' in text
    assert r"querySelector(\"video\")" not in text
    # TURN/ICE config must be injected at runtime, not hardcoded in the image.
    assert "192.168.1.208" not in text
    assert "NEKO_TURN_URL" not in text
    assert "NEKO_WEBRTC_ICESERVERS_FRONTEND=" not in text
    assert "NEKO_WEBRTC_ICESERVERS_BACKEND=" not in text
    # Disable external checkip lookup so transient proxy 502s cannot poison nat1to1.
    assert 'ip_retrieval_url: ""' in text
    # Rewrite upstream supervisord.conf HOME from /home/<user> to /workspace.
    assert 'HOME="/home/%(ENV_USER)s"#HOME="/workspace"#g' in text


def test_neko_clipboard_close_snippet_stays_an_overlay() -> None:
    """The closer must float over the desktop, not shrink the live view."""
    snippet = (
        _REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "clipboard-close.html"
    ).read_text(encoding="utf-8")
    injector = (
        _REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "inject-clipboard-close.py"
    ).read_text(encoding="utf-8")
    assert "cubeplex-clipboard-close" in snippet
    assert "color:#dcddde" in snippet
    assert ".clipboard{position:relative}" not in snippet
    assert ".clipboard .cubeplex-clipboard-close{position:absolute" in snippet
    assert "html.replace(NEEDLE, snippet + NEEDLE, 1)" in injector


def test_start_browser_script_ensures_chromium_when_stack_already_up() -> None:
    """Closing the last Chromium tab leaves Neko up but CDP dead.

    ``start-browser.sh`` used to exit early on "supervisord pid ok", so refresh /
    browser skill saw "already running" while ``agent-browser connect 9222`` got
    connection refused. The script must heal Chromium and wait on CDP.
    """
    script = (_REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "start-browser.sh").read_text(
        encoding="utf-8"
    )
    assert "ensure_chromium" in script
    assert "9222/json/version" in script
    assert "supervisorctl" in script and "restart chromium" in script
    # Must not exit before ensuring chromium on the already-running path.
    assert "neko stack already running" in script
    assert "ensure_chromium" in script.split("neko stack already running", 1)[1]


def test_start_browser_preserves_neko_json_env_without_sourcing_it() -> None:
    """TURN JSON must survive the non-root sudo re-exec unchanged.

    Shell-sourcing raw ``env`` output strips JSON's double quotes, making
    Neko reject its ICE-server configuration and leaving the live view blank.
    """
    script = (_REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "start-browser.sh").read_text(
        encoding="utf-8"
    )
    assert 'export "$_neko_name=$_neko_value"' in script
    assert '. "$NEKO_ENV_FILE"' not in script


def test_start_browser_heals_stale_x11_lock_and_down_neko_when_stack_already_up(
    tmp_path: Path,
) -> None:
    """Fast path must heal stale X11 locks and down Neko even when Chromium CDP is up.

    After snapshot/resume, a stale ``/tmp/.X99-lock`` leaves ``x-server`` FATAL
    and ``neko`` unable to bind port 8080. Previously ``start-browser.sh`` only
    checked ``ensure_chromium`` on the already-running path and exited 0 while
    live-view returned 502.
    """
    import os
    import shutil
    import socket
    import subprocess
    import tempfile

    script_path = _REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "start-browser.sh"

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    # Keep UNIX socket paths under a short /tmp dir (macOS AF_UNIX sun_path max is 104 bytes).
    sock_dir = tempfile.TemporaryDirectory(dir="/tmp", prefix="cb-sup-")
    x_tmp = Path(sock_dir.name) / "x"
    (x_tmp / ".X11-unix").mkdir(parents=True)
    # Stale lock pointing at a dead PID + stale sockets.
    (x_tmp / ".X99-lock").write_text("     999999\n", encoding="utf-8")
    (x_tmp / ".X11-unix" / "X99").write_text("", encoding="utf-8")
    (x_tmp / "xf86-input-neko.sock").write_text("", encoding="utf-8")

    sup_sock = Path(sock_dir.name) / "s.sock"
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sup_sock))

    state_dir = tmp_path / "state"
    state_dir.mkdir()
    sup_log = tmp_path / "supervisorctl.log"

    # Stub `id` to report root so the script stays in-process without sudo.
    (bin_dir / "id").write_text("#!/bin/sh\necho 0\n", encoding="utf-8")
    (bin_dir / "id").chmod(0o755)
    if shutil.which("flock") is None:
        # macOS lacks util-linux `flock`; single-process test needs no inter-process lock.
        (bin_dir / "flock").write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        (bin_dir / "flock").chmod(0o755)

    # Stub `supervisorctl`: x-server/openbox start FATAL, chromium RUNNING.
    # Starting x-server creates the input socket; restarting neko flips neko_up.
    (bin_dir / "supervisorctl").write_text(
        f"""#!/bin/sh
echo "$*" >> "{sup_log}"
shift 2
cmd="$1"
prog="${{2:-}}"
case "$cmd" in
    pid) echo 1234; exit 0 ;;
    status)
        if [ "$prog" = "chromium" ]; then
            echo "chromium RUNNING pid 100"
            exit 0
        fi
        if [ -f "{state_dir}/$prog.running" ]; then
            echo "$prog RUNNING pid 101"
            exit 0
        fi
        echo "$prog FATAL"
        exit 3
        ;;
    start|restart)
        : > "{state_dir}/$prog.running"
        if [ "$prog" = "x-server" ]; then
            python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.bind("{x_tmp}/xf86-input-neko.sock")'
        fi
        if [ "$prog" = "neko" ]; then
            : > "{state_dir}/neko.ready"
        fi
        exit 0
        ;;
esac
""",
        encoding="utf-8",
    )
    (bin_dir / "supervisorctl").chmod(0o755)

    # Stub `curl`: CDP 9222 is already up; Neko 8080 only answers after restart.
    (bin_dir / "curl").write_text(
        f"""#!/bin/sh
for arg in "$@"; do
    case "$arg" in
        *9222*) exit 0 ;;
        *8080*) [ -f "{state_dir}/neko.ready" ] && exit 0 || exit 7 ;;
    esac
done
exit 1
""",
        encoding="utf-8",
    )
    (bin_dir / "curl").chmod(0o755)

    env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "SUPERVISORD_CONF": str(tmp_path / "supervisord.conf"),
        "SUPERVISOR_SOCK": str(sup_sock),
        "NEKO_LOCK_FILE": str(tmp_path / "neko.lock"),
        "PIDFILE": str(tmp_path / "neko.pid"),
        "BROWSER_PROFILE_DIR": str(tmp_path / "profile"),
        "X_TMP_DIR": str(x_tmp),
        "NEKO_HOME_DIR": str(tmp_path / "home"),
        "DISPLAY": ":99.0",
    }

    try:
        res = subprocess.run(
            ["sh", str(script_path)],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
    finally:
        srv.close()
        sock_dir.cleanup()

    assert "neko ready (port 8080)" in res.stdout
    assert "chromium already ready (CDP 9222)" in res.stdout
    assert not (x_tmp / ".X99-lock").exists()
    log_lines = sup_log.read_text(encoding="utf-8")
    assert "start x-server" in log_lines
    assert "start openbox" in log_lines
    assert "restart neko" in log_lines


@pytest.mark.skipif(not Path("/proc").is_dir(), reason="requires Linux /proc/<pid>/environ")
def test_start_browser_restarts_supervisord_only_when_ice_env_changes(
    tmp_path: Path,
) -> None:
    """Fast path stays fast when ICE env matches, and cleanly restarts when it changes."""
    import os
    import socket
    import subprocess
    import tempfile

    script_path = _REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "start-browser.sh"
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    x_tmp = tmp_path / "xtmp"
    (x_tmp / ".X11-unix").mkdir(parents=True)

    sock_dir = tempfile.TemporaryDirectory(dir="/tmp", prefix="cb-sup-")
    sup_sock = Path(sock_dir.name) / "s.sock"
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sup_sock))

    sup_log = tmp_path / "supervisorctl.log"
    new_sup_env_log = tmp_path / "new_supervisord.env"
    old_ice = '[{"urls":["turn:192.0.2.1:3478"],"username":"u","credential":"old"}]'
    new_ice = '[{"urls":["turn:192.0.2.2:3478"],"username":"u","credential":"new"}]'

    # Spawn a real dummy process whose /proc/<pid>/environ holds old_ice so
    # supervisord_ice_matches() and kill -0 exercise the real Linux /proc path.
    old_proc = subprocess.Popen(
        ["sleep", "30"],
        env={
            **os.environ,
            "NEKO_WEBRTC_ICESERVERS_BACKEND": old_ice,
            "NEKO_WEBRTC_ICESERVERS_FRONTEND": old_ice,
        },
    )

    (bin_dir / "id").write_text("#!/bin/sh\necho 0\n", encoding="utf-8")
    (bin_dir / "id").chmod(0o755)

    (bin_dir / "supervisorctl").write_text(
        f"""#!/bin/sh
echo "$*" >> "{sup_log}"
shift 2
cmd="$1"
case "$cmd" in
    pid) echo {old_proc.pid}; exit 0 ;;
    status) echo "chromium RUNNING pid 100"; exit 0 ;;
    shutdown) : > "{tmp_path}/restarting"; kill {old_proc.pid} 2>/dev/null || true; exit 0 ;;
esac
exit 0
""",
        encoding="utf-8",
    )
    (bin_dir / "supervisorctl").chmod(0o755)

    (bin_dir / "curl").write_text(
        f"""#!/bin/sh
if [ -f "{tmp_path}/restarting" ]; then
    [ -s "{new_sup_env_log}" ] && exit 0 || exit 7
fi
exit 0
""",
        encoding="utf-8",
    )
    (bin_dir / "curl").chmod(0o755)

    fake_supervisord = bin_dir / "fake-supervisord"
    fake_supervisord.write_text(
        f"""#!/bin/sh
env | grep '^NEKO_WEBRTC_ICESERVERS_' > "{new_sup_env_log}"
""",
        encoding="utf-8",
    )
    fake_supervisord.chmod(0o755)

    base_env = {
        **os.environ,
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "SUPERVISORD_BIN": str(fake_supervisord),
        "SUPERVISORD_CONF": str(tmp_path / "supervisord.conf"),
        "SUPERVISOR_SOCK": str(sup_sock),
        "NEKO_LOCK_FILE": str(tmp_path / "neko.lock"),
        "NEKO_LOG_DIR": str(tmp_path / "logs"),
        "NEKO_RUNTIME_DIR": str(tmp_path / "runtime"),
        "PIDFILE": str(tmp_path / "neko.pid"),
        "BROWSER_PROFILE_DIR": str(tmp_path / "profile"),
        "X_TMP_DIR": str(x_tmp),
        "NEKO_HOME_DIR": str(tmp_path / "home"),
        "DISPLAY": ":99.0",
    }

    try:
        # 1) Matching ICE env stays on fast path (no shutdown, old process stays alive).
        res_same = subprocess.run(
            ["sh", str(script_path)],
            env={
                **base_env,
                "NEKO_WEBRTC_ICESERVERS_BACKEND": old_ice,
                "NEKO_WEBRTC_ICESERVERS_FRONTEND": old_ice,
            },
            capture_output=True,
            text=True,
            check=True,
        )
        assert "neko stack already running" in res_same.stdout
        assert "shutdown" not in sup_log.read_text(encoding="utf-8")
        assert old_proc.poll() is None

        # 2) Changed ICE env shuts down old supervisord, waits for exit, and relaunches.
        res_changed = subprocess.run(
            ["sh", str(script_path)],
            env={
                **base_env,
                "NEKO_WEBRTC_ICESERVERS_BACKEND": new_ice,
                "NEKO_WEBRTC_ICESERVERS_FRONTEND": new_ice,
            },
            capture_output=True,
            text=True,
            check=True,
        )
        assert "neko ICE server config changed; restarting supervisord" in res_changed.stdout
        assert "neko stack up" in res_changed.stdout
        assert old_proc.wait(timeout=5) is not None
        captured = new_sup_env_log.read_text(encoding="utf-8")
        assert f"NEKO_WEBRTC_ICESERVERS_BACKEND={new_ice}" in captured
        assert f"NEKO_WEBRTC_ICESERVERS_FRONTEND={new_ice}" in captured
    finally:
        srv.close()
        sock_dir.cleanup()
        if old_proc.poll() is None:
            old_proc.kill()
            old_proc.wait()


def test_launch_chrome_bounds_certutil_so_restart_cannot_wedge() -> None:
    """Unbounded ``certutil -N`` on an existing NSS DB spins and blocks chrome.

    Supervisord still reports chromium RUNNING (the launcher shell is alive) while
    CDP never comes up — same empty desktop / connection-refused symptom. The
    launcher must only init missing DBs, skip already-imported certs, and timeout
    every certutil call.
    """
    script = (_REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "launch-chrome.sh").read_text(
        encoding="utf-8"
    )
    assert "timeout 5 certutil" in script
    assert "cert9.db" in script
    assert "cubeplex-egress-ca" in script
    assert "CUBEPOD_EXTRA_CA_CERT" in script
    assert "/etc/cubepod/ca/mitm-ca.crt" in script


def test_launch_chrome_imports_and_rotates_cubepod_mitm_ca(tmp_path: Path) -> None:
    """CubePod MITM CA is imported into NSS DBs and replaced when rotated across pods."""
    import os
    import subprocess

    script_path = _REPO_ROOT / "deploy" / "images" / "sandbox" / "neko" / "launch-chrome.sh"
    body = "\n".join(
        line
        for line in script_path.read_text(encoding="utf-8").splitlines()
        if not line.startswith("exec /ms-playwright/chrome")
        and not line.lstrip().startswith("--")
        and line.strip() != "about:blank"
    )
    test_script = tmp_path / "run_ca.sh"
    test_script.write_text(body + "\n", encoding="utf-8")

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    state_dir = tmp_path / "nss_state"
    state_dir.mkdir()
    log_file = tmp_path / "certutil.log"

    # Minimal certutil stub backing each NSS DB directory with a file in state_dir.
    certutil = bin_dir / "certutil"
    certutil.write_text(
        f"""#!/bin/sh
echo "$*" >> "{log_file}"
op="$1"
shift
db=""
nick=""
infile=""
export_a=0
while [ $# -gt 0 ]; do
    case "$1" in
        -d) db="$2"; shift 2 ;;
        -n) nick="$2"; shift 2 ;;
        -i) infile="$2"; shift 2 ;;
        -a) export_a=1; shift ;;
        *) shift ;;
    esac
done
key="$(printf '%s' "$db" | tr '/:' '__')"
stored="{state_dir}/$key.pem"
case "$op" in
    -N) : > "${{db#sql:}}/cert9.db" ;;
    -L)
        if [ -s "$stored" ]; then
            if [ "$export_a" -eq 1 ] && [ "$nick" = "cubeplex-egress-ca" ]; then
                cat "$stored"
            else
                echo "cubeplex-egress-ca CT,,"
            fi
        fi
        ;;
    -D) rm -f "$stored" ;;
    -A) cp "$infile" "$stored" ;;
esac
""",
        encoding="utf-8",
    )
    certutil.chmod(0o755)

    home = tmp_path / "home"
    home.mkdir()
    ca1 = tmp_path / "ca1.crt"
    ca1.write_text(
        "-----BEGIN CERTIFICATE-----\nCERT1\n-----END CERTIFICATE-----\n", encoding="utf-8"
    )
    ca2 = tmp_path / "ca2.crt"
    ca2.write_text(
        "-----BEGIN CERTIFICATE-----\nCERT2\n-----END CERTIFICATE-----\n", encoding="utf-8"
    )

    env = {
        **os.environ,
        "HOME": str(home),
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "CUBEPOD_EXTRA_CA_CERT": str(ca1),
    }

    # 1) Initial pod: imports ca1 into both NSS DB locations.
    subprocess.run(["sh", str(test_script)], env=env, check=True)
    for nss in (home / ".pki/nssdb", home / ".local/share/pki/nssdb"):
        assert (nss / "cert9.db").exists()
        key = f"sql:{nss}".replace("/", "_").replace(":", "_")
        assert (state_dir / f"{key}.pem").read_text(encoding="utf-8") == ca1.read_text(
            encoding="utf-8"
        )

    # 2) Same pod restart with identical CA: skips -D and -A.
    log_file.write_text("", encoding="utf-8")
    subprocess.run(["sh", str(test_script)], env=env, check=True)
    ops_same = log_file.read_text(encoding="utf-8")
    assert "-D " not in ops_same
    assert "-A " not in ops_same

    # 3) New pod reusing /workspace PVC with rotated CA: deletes old and imports ca2.
    log_file.write_text("", encoding="utf-8")
    env["CUBEPOD_EXTRA_CA_CERT"] = str(ca2)
    subprocess.run(["sh", str(test_script)], env=env, check=True)
    ops_rotated = log_file.read_text(encoding="utf-8")
    assert "-D " in ops_rotated
    assert "-A " in ops_rotated
    for nss in (home / ".pki/nssdb", home / ".local/share/pki/nssdb"):
        key = f"sql:{nss}".replace("/", "_").replace(":", "_")
        assert (state_dir / f"{key}.pem").read_text(encoding="utf-8") == ca2.read_text(
            encoding="utf-8"
        )


class _RecordingSandbox(PosixSandboxMixin):
    """Minimal POSIX sandbox that records executed commands."""

    def __init__(self, exit_code: int = 0) -> None:
        self.commands: list[str] = []
        self.envs_log: list[dict[str, str] | None] = []
        self._exit_code = exit_code

    @property
    def id(self) -> str:
        return "rec"

    @property
    def workdir(self) -> str:
        return "/workspace"

    @property
    def provider_name(self) -> str:
        return "rec"

    @property
    def capabilities(self) -> SandboxCapabilities:
        return SandboxCapabilities(browser=True)

    async def execute(
        self,
        command: str,
        *,
        timeout: int | None = None,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
    ) -> ExecuteResult:
        del timeout, as_root
        self.commands.append(command)
        self.envs_log.append(envs)
        return ExecuteResult(output="", exit_code=self._exit_code)

    async def upload(self, files: list[tuple[str, bytes]]) -> None: ...

    async def download(self, paths: list[str]) -> list[tuple[str, bytes]]:
        return []

    async def close(self) -> None: ...


@pytest.mark.asyncio
async def test_start_browser_runs_launch_script() -> None:
    sb = _RecordingSandbox()
    await sb.start_browser()
    assert "/usr/local/bin/start-browser.sh" in sb.commands
    assert any("cubeplex-focus-browser-tab" in cmd for cmd in sb.commands)
    # Wrapper must land before Chromium so the first connect is already wrapped.
    assert sb.commands.index(
        next(cmd for cmd in sb.commands if "cubeplex-focus-browser-tab" in cmd)
    ) < sb.commands.index("/usr/local/bin/start-browser.sh")


@pytest.mark.asyncio
async def test_start_browser_raises_on_failure() -> None:
    from cubeplex.sandbox.base import SandboxError

    sb = _RecordingSandbox(exit_code=1)
    with pytest.raises(SandboxError, match="failed to start sandbox browser"):
        await sb.start_browser()


@pytest.mark.asyncio
async def test_start_browser_injects_runtime_turn_ice_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Backend injects NEKO_WEBRTC_ICESERVERS_* at runtime from sandbox.browser config."""
    import json

    from cubeplex.sandbox import posix as posix_mod

    cfg = {
        "sandbox.browser.turn_url": "turn:203.0.113.10:3478",
        "sandbox.browser.turn_username": "cubeplex-turn",
        "sandbox.browser.turn_credential": "s3cr3t",
    }
    monkeypatch.setattr(posix_mod.config, "get", lambda key, default="": cfg.get(key, default))

    sb = _RecordingSandbox()
    await sb.start_browser()

    idx = sb.commands.index("/usr/local/bin/start-browser.sh")
    passed_env = sb.envs_log[idx]
    assert passed_env is not None
    expected = json.dumps(
        [
            {
                "urls": ["turn:203.0.113.10:3478"],
                "username": "cubeplex-turn",
                "credential": "s3cr3t",
            }
        ],
        separators=(",", ":"),
    )
    assert passed_env["NEKO_WEBRTC_ICESERVERS_FRONTEND"] == expected
    assert passed_env["NEKO_WEBRTC_ICESERVERS_BACKEND"] == expected
    assert passed_env["NEKO_WEBRTC_IP_RETRIEVAL_URL"] == "disabled"


@pytest.mark.asyncio
async def test_start_browser_omits_ice_env_when_turn_url_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from cubeplex.sandbox import posix as posix_mod

    monkeypatch.setattr(posix_mod.config, "get", lambda key, default="": "")
    sb = _RecordingSandbox()
    await sb.start_browser()
    idx = sb.commands.index("/usr/local/bin/start-browser.sh")
    assert sb.envs_log[idx] == {"NEKO_WEBRTC_IP_RETRIEVAL_URL": "disabled"}


class _BareSandbox(Sandbox):
    @property
    def id(self) -> str:
        return "bare"

    @property
    def workdir(self) -> str:
        return "/workspace"

    async def execute(self, command: str, *, timeout=None, envs=None, as_root=False, on_chunk=None):
        del command, timeout, envs, as_root, on_chunk
        return ExecuteResult(output="", exit_code=0)

    async def upload(self, files: list[tuple[str, bytes]]) -> None: ...

    async def download(self, paths: list[str]) -> list[tuple[str, bytes]]:
        return []

    async def close(self) -> None: ...


@pytest.mark.asyncio
async def test_base_get_browser_endpoint_not_supported() -> None:
    sb = _BareSandbox()
    with pytest.raises(SandboxCapabilityUnsupportedError):
        await sb.get_browser_endpoint()


@pytest.mark.asyncio
async def test_local_sandbox_browser_capabilities_unsupported() -> None:
    sb = LocalSandbox()
    assert sb.capabilities.browser is False
    with pytest.raises(SandboxCapabilityUnsupportedError):
        await sb.start_browser()
    with pytest.raises(SandboxCapabilityUnsupportedError):
        await sb.get_browser_endpoint()


@pytest.mark.asyncio
async def test_opensandbox_translates_provider_error_to_sandbox_error() -> None:
    """The driver must not leak opensandbox's own exception type to callers."""
    from opensandbox.exceptions.sandbox import SandboxInternalException

    from cubeplex.sandbox.base import SandboxError
    from cubeplex.sandbox.providers.opensandbox import OpenSandbox

    class _FailingInner:
        id = "sb-1"

        async def pause(self) -> None:
            raise SandboxInternalException("Network connectivity error")

    sb = OpenSandbox(sandbox=_FailingInner())  # type: ignore[arg-type]
    with pytest.raises(SandboxError):
        await sb.pause()


@pytest.mark.asyncio
async def test_live_view_returns_503_when_sandbox_unavailable(monkeypatch) -> None:
    """A provider failure (e.g. create timeout) surfaces as 503, not a bare 500.

    The route depends only on the driver-agnostic ``SandboxError`` — never on a
    specific backend driver's exception types.
    """
    from types import SimpleNamespace

    from fastapi import HTTPException

    from cubeplex.api.routes.v1 import ws_browser
    from cubeplex.sandbox import SandboxError

    class _Manager:
        async def get_or_create(self, *args, **kwargs):
            raise SandboxError("sandbox provider timed out")

    monkeypatch.setattr(ws_browser, "get_sandbox_manager", lambda: _Manager())
    # Resolver short-circuits to (user, ctx.user.id, ctx.user.id) when
    # conversation_id is None, so we don't need a real session for that path.
    ctx = SimpleNamespace(user=SimpleNamespace(id="usr-1"), org_id="org-1", workspace_id="ws-1")

    with pytest.raises(HTTPException) as exc_info:
        await ws_browser.get_live_view(ctx, session=None, conversation_id=None)  # type: ignore[arg-type]

    assert exc_info.value.status_code == 503


@pytest.mark.asyncio
async def test_live_view_returns_503_when_start_browser_fails(monkeypatch) -> None:
    """Chromium heal failure must be retryable 503, not an unhandled 500.

    ``start_browser`` raises ``SandboxError`` when start-browser.sh exits non-zero
    (CDP never comes up). The route must map that the same way as provision
    failures — otherwise SWR/panel do not retry cleanly.
    """
    from types import SimpleNamespace

    from fastapi import HTTPException

    from cubeplex.api.routes.v1 import ws_browser
    from cubeplex.sandbox import SandboxError

    class _Sandbox:
        async def start_browser(self) -> None:
            raise SandboxError("failed to start sandbox browser: chromium failed")

    class _Manager:
        async def get_or_create(self, *args, **kwargs):
            return SimpleNamespace(sandbox=_Sandbox())

    monkeypatch.setattr(ws_browser, "get_sandbox_manager", lambda: _Manager())
    ctx = SimpleNamespace(user=SimpleNamespace(id="usr-1"), org_id="org-1", workspace_id="ws-1")

    with pytest.raises(HTTPException) as exc_info:
        await ws_browser.get_live_view(ctx, session=None, conversation_id=None)  # type: ignore[arg-type]

    assert exc_info.value.status_code == 503


@pytest.mark.asyncio
async def test_keepalive_returns_404_when_no_active_sandbox(monkeypatch) -> None:
    """Keepalive on a terminated/absent sandbox row returns 404, not a silent 204.

    ``touch_active`` returns False when the row is absent, deleted, or has
    ``sandbox_id=None`` (terminal). The route must surface that so the frontend
    closes the stale iframe instead of pinging forever against a sandbox that
    extended nothing.
    """
    from types import SimpleNamespace

    from fastapi import HTTPException

    from cubeplex.api.routes.v1 import ws_browser

    class _Manager:
        async def touch_active(self, *args, **kwargs) -> bool:
            return False  # terminated/deleted/absent row

    monkeypatch.setattr(ws_browser, "get_sandbox_manager", lambda: _Manager())
    ctx = SimpleNamespace(user=SimpleNamespace(id="usr-1"), org_id="org-1", workspace_id="ws-1")

    with pytest.raises(HTTPException) as exc_info:
        await ws_browser.keepalive(ctx, session=None, conversation_id=None)  # type: ignore[arg-type]

    assert exc_info.value.status_code == 404
