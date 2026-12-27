"""Floo implementation of Sandbox and SandboxProvider.

Backed by the ``floo-sandbox`` Python SDK (PyPI, version 0.2.0 inspected for
this driver). The SDK mirrors Modal's ``Sandbox`` API: sandboxes are created
on a named ``App`` with an ``Image``, commands run via ``Sandbox.exec``, and
files are served by ``Sandbox.filesystem`` without booting a machine. Every
blocking SDK call also has an awaited ``.aio`` form, which is what this
driver uses.

Authentication is the SDK's own: it reads ``FLOO_API_KEY`` (and optionally
``FLOO_ORG_ID`` / ``FLOO_API_URL``) from the environment. For parity with the
other CubePlex providers, the key may instead be configured as
``sandbox.floo.api_key`` (env ``CUBEPLEX_SANDBOX__FLOO__API_KEY``) or exported
as ``FLOO_KEY``; both are copied into ``FLOO_API_KEY`` before the first SDK
call when that variable is not already set.

Conservative capability choices (see the provider capabilities below):
CubePlex persistent volumes (``volume_key``), network policies, pause, and
the browser/terminal panels have no verified equivalent in the SDK, so they
are advertised as unsupported and the corresponding spec fields are ignored.
Background commands are tracked in-process (like the local provider), so
their handles cannot be recovered by another worker.
"""

from __future__ import annotations

import asyncio
import inspect
import os
import posixpath
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from types import ModuleType
from typing import Any

from loguru import logger

from cubeplex.sandbox.base import (
    ExecuteResult,
    FileEntry,
    ProcessHandle,
    ProcessHandleNotFoundError,
    ProcessOutput,
    ProcessSnapshot,
    Sandbox,
    SandboxCapabilities,
    SandboxError,
    SandboxFileTooLargeError,
    SandboxInstanceGoneError,
)
from cubeplex.sandbox.provider import (
    ProviderInstanceState,
    RunIdentity,
    SandboxCreateSpec,
    SandboxProvider,
    configured_text,
    default_run_identity,
)

_FLOO_CAPABILITIES = SandboxCapabilities(
    background=True,
    reconnect=False,
    persistent_volume=False,
    pause=False,
    reset_rootfs=False,
    terminal=False,
    browser=False,
    egress_proxy=False,
    network_policy=False,
)


def _load_sdk() -> ModuleType:
    """Import ``floo_sandbox`` lazily so the driver is importable without it."""
    try:
        import floo_sandbox
    except ImportError as exc:
        raise SandboxError(
            "the Floo sandbox provider requires the 'floo-sandbox' package "
            "(install it with `uv add floo-sandbox` in backend/)"
        ) from exc
    return floo_sandbox


def _ensure_api_key_env() -> None:
    """Bridge CubePlex-style key settings into the SDK's ``FLOO_API_KEY``."""
    if os.environ.get("FLOO_API_KEY"):
        return
    configured = configured_text("sandbox.floo.api_key")
    if configured:
        os.environ["FLOO_API_KEY"] = configured
        return
    legacy = os.environ.get("FLOO_KEY")
    if legacy:
        os.environ["FLOO_API_KEY"] = legacy


def _is_not_found_error(exc: BaseException) -> bool:
    name = type(exc).__name__.lower()
    if "notfound" in name or "not_found" in name:
        return True
    text = str(exc).lower()
    return "not found" in text or "404" in text


class _FlooBgProc:
    """In-process record for one background command (mirrors the local driver)."""

    def __init__(self) -> None:
        self.task: asyncio.Task[ExecuteResult] | None = None
        self.output = ""
        self.exit_code: int | None = None
        self.killed = False
        self.done = asyncio.Event()


class FlooSandbox(Sandbox):
    """Sandbox backed by a Floo sandbox via the ``floo-sandbox`` SDK."""

    def __init__(
        self,
        *,
        sandbox: Any,
        workdir: str = "/workspace",
        user_sandbox_id: str | None = None,
    ) -> None:
        self._sandbox = sandbox
        self._workdir = workdir
        self._user_sandbox_id = user_sandbox_id
        self._run_env: dict[str, str] = {}
        self._bg: dict[str, _FlooBgProc] = {}

    @property
    def id(self) -> str:
        return str(self._sandbox.object_id)

    @property
    def workdir(self) -> str:
        return self._workdir

    @property
    def provider_name(self) -> str:
        return "floo"

    @property
    def capabilities(self) -> SandboxCapabilities:
        return _FLOO_CAPABILITIES

    @property
    def user_sandbox_id(self) -> str | None:
        return self._user_sandbox_id

    def set_run_env(self, env: dict[str, str]) -> None:
        self._run_env = dict(env)

    async def _exec_raw(
        self,
        command: str,
        *,
        timeout: int | None,
        envs: dict[str, str] | None,
    ) -> ExecuteResult:
        sdk = _load_sdk()
        merged = {**self._run_env, **(envs or {})}
        try:
            proc = await self._sandbox.exec.aio(
                "bash",
                "-lc",
                command,
                timeout=timeout,
                workdir=self._workdir,
                env=merged if merged else None,
            )
            exit_code = await proc.wait.aio()
            stdout = await proc.stdout.read.aio()
            stderr = await proc.stderr.read.aio()
        except sdk.Error as exc:
            raise SandboxError(str(exc)) from exc
        output = "".join(part for part in (stdout, stderr) if part)
        if timeout is not None and exit_code == -1 and not output:
            return ExecuteResult(output="[timeout]", exit_code=-1)
        return ExecuteResult(output=output, exit_code=exit_code)

    async def execute(
        self,
        command: str,
        *,
        timeout: int | None = None,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
        on_chunk: Callable[[str], None] | None = None,
    ) -> ExecuteResult:
        # Floo sandboxes run a single guest identity; as_root is accepted for
        # interface compatibility and ignored.
        del as_root
        try:
            if timeout is not None:
                result = await asyncio.wait_for(
                    self._exec_raw(command, timeout=timeout, envs=envs), timeout=timeout
                )
            else:
                result = await self._exec_raw(command, timeout=None, envs=envs)
        except TimeoutError:
            return ExecuteResult(output="[timeout]", exit_code=-1)
        if on_chunk is not None and result.output:
            try:
                on_chunk(result.output)
            except Exception:
                logger.exception("FlooSandbox on_chunk failed")
        return result

    def supports_background(self) -> bool:
        return True

    def supports_background_reconnect(self) -> bool:
        return False

    async def start(
        self,
        command: str,
        *,
        timeout: int | None = None,
        provider_timeout: bool = False,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
        on_chunk: Callable[[str], None] | None = None,
        on_started: Callable[[str], Awaitable[None] | None] | None = None,
    ) -> ProcessHandle:
        del provider_timeout, as_root, on_chunk
        rec = _FlooBgProc()
        ref = uuid.uuid4().hex
        self._bg[ref] = rec

        async def _run() -> None:
            try:
                result = await self._exec_raw(command, timeout=timeout, envs=envs)
                rec.output = result.output
                rec.exit_code = result.exit_code
            except SandboxError as exc:
                rec.output = str(exc)
                rec.exit_code = -1
            finally:
                rec.done.set()

        rec.task = asyncio.create_task(_run())
        if on_started is not None:
            maybe = on_started(ref)
            if inspect.isawaitable(maybe):
                await maybe
        return ProcessHandle(command_id="", provider_ref=ref)

    def _bg_record(self, handle: ProcessHandle) -> _FlooBgProc:
        rec = self._bg.get(handle.provider_ref)
        if rec is None:
            raise ProcessHandleNotFoundError(handle.provider_ref)
        return rec

    async def observe(self, handle: ProcessHandle) -> ProcessSnapshot:
        rec = self._bg_record(handle)
        if not rec.done.is_set():
            return ProcessSnapshot(status="running")
        status = "killed" if rec.killed else "exited"
        return ProcessSnapshot(status=status, exit_code=rec.exit_code)

    async def poll(self, handle: ProcessHandle) -> ProcessSnapshot:
        status = await self.observe(handle)
        output = await self.read_output(handle)
        return ProcessSnapshot(
            status=status.status,
            exit_code=status.exit_code,
            new_output=output.new_output,
            log_cursor=output.log_cursor,
            error=status.error,
        )

    async def read_output(self, handle: ProcessHandle) -> ProcessOutput:
        rec = self._bg_record(handle)
        cursor = int(handle.log_cursor) if handle.log_cursor is not None else 0
        if rec.done.is_set():
            new_output = rec.output[cursor:]
            return ProcessOutput(new_output=new_output, log_cursor=str(len(rec.output)))
        return ProcessOutput(new_output="", log_cursor=handle.log_cursor)

    async def kill(self, handle: ProcessHandle) -> None:
        rec = self._bg_record(handle)
        if rec.done.is_set():
            return
        rec.killed = True
        if rec.task is not None:
            # Cancelling stops this worker waiting on the SDK call; per the SDK
            # docs the remote call itself runs to its end.
            rec.task.cancel()
            with suppress(asyncio.CancelledError):
                await rec.task
        rec.done.set()

    async def upload(self, files: list[tuple[str, bytes]]) -> None:
        if not files:
            return
        sdk = _load_sdk()
        fs = self._sandbox.filesystem
        try:
            for path, content in files:
                parent = posixpath.dirname(path)
                if parent:
                    await fs.make_directory.aio(parent, create_parents=True)
                await fs.write_bytes.aio(content, path)
        except sdk.Error as exc:
            raise SandboxError(str(exc)) from exc

    async def download(self, paths: list[str]) -> list[tuple[str, bytes]]:
        sdk = _load_sdk()
        fs = self._sandbox.filesystem
        result: list[tuple[str, bytes]] = []
        for path in paths:
            try:
                content = await fs.read_bytes.aio(path)
            except Exception as exc:
                if _is_not_found_error(exc):
                    raise FileNotFoundError(path) from exc
                if isinstance(exc, sdk.Error):
                    raise SandboxError(str(exc)) from exc
                raise
            result.append((path, bytes(content)))
        return result

    def _to_file_entry(self, info: Any) -> FileEntry:
        modified = float(getattr(info, "modified_time", 0.0) or 0.0)
        return FileEntry(
            path=str(info.path),
            name=str(info.name) or posixpath.basename(str(info.path).rstrip("/")),
            is_dir=bool(info.is_dir()),
            size=int(info.size or 0),
            modified_at=datetime.fromtimestamp(modified, tz=UTC),
        )

    async def list_dir(self, path: str) -> list[FileEntry]:
        fs = self._sandbox.filesystem
        try:
            infos = await fs.list_files.aio(path)
        except Exception as exc:
            if _is_not_found_error(exc):
                raise FileNotFoundError(path) from exc
            raise SandboxError(str(exc)) from exc
        return [self._to_file_entry(info) for info in infos]

    async def stat_file(self, path: str) -> FileEntry:
        fs = self._sandbox.filesystem
        try:
            info = await fs.stat.aio(path)
        except Exception as exc:
            if _is_not_found_error(exc):
                raise FileNotFoundError(path) from exc
            raise SandboxError(str(exc)) from exc
        return self._to_file_entry(info)

    async def read_text(self, path: str, *, max_bytes: int | None = None) -> str:
        if max_bytes is not None:
            info = await self.stat_file(path)
            if info.size > max_bytes:
                raise SandboxFileTooLargeError(
                    f"{path} exceeds max_bytes={max_bytes} ({info.size} bytes)"
                )
        fs = self._sandbox.filesystem
        try:
            text = await fs.read_text.aio(path)
        except Exception as exc:
            if _is_not_found_error(exc):
                raise FileNotFoundError(path) from exc
            raise SandboxError(str(exc)) from exc
        if max_bytes is not None and len(text.encode("utf-8")) > max_bytes:
            raise SandboxFileTooLargeError(f"{path} exceeds max_bytes={max_bytes}")
        return str(text)

    @asynccontextmanager
    async def stream_file(self, path: str) -> AsyncIterator[AsyncIterator[bytes]]:
        data = (await self.download([path]))[0][1]

        async def _iter_chunks() -> AsyncIterator[bytes]:
            yield data

        yield _iter_chunks()

    async def close(self) -> None:
        return None

    async def is_healthy(self) -> bool:
        try:
            await self._sandbox.poll.aio()
        except Exception:
            return False
        return True


class FlooProvider(SandboxProvider):
    """Control-plane ``SandboxProvider`` backed by Floo sandboxes."""

    @property
    def name(self) -> str:
        return "floo"

    @property
    def capabilities(self) -> SandboxCapabilities:
        return _FLOO_CAPABILITIES

    @property
    def default_workdir(self) -> str:
        return configured_text("sandbox.workdir") or "/workspace"

    @property
    def default_image(self) -> str | None:
        return (
            configured_text("sandbox.floo.image") or configured_text("sandbox.image") or None
        )

    def validate_config(self) -> None:
        _ensure_api_key_env()
        if not os.environ.get("FLOO_API_KEY"):
            raise RuntimeError(
                "FLOO_API_KEY is required when sandbox.provider=floo "
                "(or set sandbox.floo.api_key / FLOO_KEY)"
            )

    def _default_run_identity(self) -> RunIdentity:
        return default_run_identity()

    def _app_name(self) -> str:
        return configured_text("sandbox.floo.app_name") or "cubeplex"

    @staticmethod
    def _image_for(spec: SandboxCreateSpec, sdk: ModuleType) -> Any:
        image = (spec.image or "").strip()
        if image and image != "local":
            return sdk.Image.from_registry(image)
        return sdk.Image.debian_slim()

    async def create(
        self,
        spec: SandboxCreateSpec,
        *,
        on_created: Callable[[str], Awaitable[None]] | None = None,
    ) -> FlooSandbox:
        sdk = _load_sdk()
        _ensure_api_key_env()
        try:
            app = await sdk.App.lookup.aio(self._app_name(), create_if_missing=True)
            raw = await sdk.Sandbox.create.aio(
                app=app,
                image=self._image_for(spec, sdk),
                timeout=spec.ttl_seconds,
                env=spec.env or None,
                workdir=spec.workdir,
            )
        except sdk.Error as exc:
            raise SandboxError(str(exc)) from exc
        if on_created is not None:
            await on_created(str(raw.object_id))
        return FlooSandbox(
            sandbox=raw,
            workdir=spec.workdir,
            user_sandbox_id=spec.user_sandbox_id,
        )

    async def connect(
        self,
        sandbox_id: str,
        *,
        workdir: str | None = None,
        user_sandbox_id: str | None = None,
        run_identity: RunIdentity | None = None,
    ) -> FlooSandbox:
        del run_identity
        sdk = _load_sdk()
        _ensure_api_key_env()
        try:
            raw = await sdk.Sandbox.from_id.aio(sandbox_id)
        except Exception as exc:
            if _is_not_found_error(exc):
                raise SandboxInstanceGoneError(sandbox_id) from exc
            raise SandboxError(str(exc)) from exc
        return FlooSandbox(
            sandbox=raw,
            workdir=workdir or self.default_workdir,
            user_sandbox_id=user_sandbox_id,
        )

    async def inspect_state(self, sandbox_id: str) -> ProviderInstanceState | None:
        sdk = _load_sdk()
        _ensure_api_key_env()
        try:
            raw = await sdk.Sandbox.from_id.aio(sandbox_id)
            exit_code = await raw.poll.aio()
        except Exception as exc:
            if _is_not_found_error(exc):
                return None
            raise SandboxError(str(exc)) from exc
        if exit_code is None:
            return ProviderInstanceState.RUNNING
        return ProviderInstanceState.TERMINATED

    async def terminate(self, sandbox_id: str, *, delete_volumes: bool = False) -> None:
        # Floo sandboxes hold their own workspace; there is no separate
        # CubePlex volume to delete, so delete_volumes is a no-op here.
        del delete_volumes
        sdk = _load_sdk()
        _ensure_api_key_env()
        try:
            raw = await sdk.Sandbox.from_id.aio(sandbox_id)
            await raw.terminate.aio()
        except Exception as exc:
            if _is_not_found_error(exc):
                return
            raise SandboxError(str(exc)) from exc
