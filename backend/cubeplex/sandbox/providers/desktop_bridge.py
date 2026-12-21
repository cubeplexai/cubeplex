"""DesktopBridgeSandbox — Sandbox implementation backed by a remote Desktop Local Bridge."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager, suppress
from datetime import UTC, datetime
from typing import Any

from cubeplex.desktop.registry import DesktopBridgeError, DesktopDeviceRouter
from cubeplex.sandbox.base import (
    ExecuteResult,
    FileEntry,
    ProcessHandle,
    ProcessHandleNotFoundError,
    ProcessSnapshot,
    Sandbox,
    SandboxCapabilities,
    SandboxError,
    SandboxFileTooLargeError,
)
from cubeplex.skills.content_hash import compute_skill_version_hash

_SINGLE_FRAME_SKILL_SYNC_BYTES = 2 * 1024 * 1024
_CHUNKED_SKILL_SYNC_BYTES = 1024 * 1024
_OFFLOAD_ENCODE_THRESHOLD_BYTES = 256 * 1024


def _b64_encode(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _parse_iso_dt(value: Any) -> datetime:
    if isinstance(value, str) and value:
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
        except ValueError:
            pass
    return datetime.now(UTC)


def _translate_bridge_error(exc: DesktopBridgeError) -> Exception:
    code = exc.code
    if code == "FILE_NOT_FOUND":
        return FileNotFoundError(exc.message)
    if code in {"PATH_OUT_OF_SCOPE", "SENSITIVE_PATH_DENIED", "PERMISSION_DENIED"}:
        return PermissionError(f"[{code}] {exc.message}")
    if code == "FILE_TOO_LARGE":
        return SandboxFileTooLargeError(exc.message)
    if code == "PROCESS_NOT_FOUND":
        return ProcessHandleNotFoundError(str(exc.details.get("provider_ref") or exc.message))
    return SandboxError(f"[{code}] {exc.message}")


class DesktopBridgeSandbox(Sandbox):
    """Routes Sandbox FS and Shell operations to a user's Desktop client over Local Bridge."""

    def __init__(
        self,
        *,
        device_id: str,
        router: DesktopDeviceRouter,
        run_id: str,
        conversation_id: str,
        workdir: str = ".",
    ) -> None:
        self._device_id = device_id
        self._router = router
        self._run_id = run_id
        self._conversation_id = conversation_id
        self._workdir = workdir
        self._run_env: dict[str, str] = {}

    @property
    def id(self) -> str:
        return f"desktop:{self._device_id}"

    @property
    def workdir(self) -> str:
        return self._workdir

    @property
    def provider_name(self) -> str:
        return "desktop_bridge"

    @property
    def capabilities(self) -> SandboxCapabilities:
        return SandboxCapabilities(
            background=False,
            reconnect=False,
            persistent_volume=True,
            pause=False,
            reset_rootfs=False,
            terminal=False,
            browser=False,
            egress_proxy=False,
            network_policy=False,
        )

    def set_run_env(self, env: dict[str, str]) -> None:
        self._run_env = dict(env)

    async def _call(
        self,
        namespace: str,
        method: str,
        params: dict[str, Any],
        *,
        timeout_ms: int = 30_000,
        on_chunk: Callable[[str], None] | None = None,
    ) -> dict[str, Any]:
        async def _chunk_bridge(_stream: str, data: str) -> None:
            if on_chunk is not None:
                on_chunk(data)

        try:
            return await self._router.call_rpc(
                self._device_id,
                run_id=self._run_id,
                conversation_id=self._conversation_id,
                namespace=namespace,  # type: ignore[arg-type]
                method=method,
                params=params,
                timeout_ms=timeout_ms,
                on_chunk=_chunk_bridge if on_chunk is not None else None,
            )
        except DesktopBridgeError as exc:
            raise _translate_bridge_error(exc) from exc

    async def execute(
        self,
        command: str,
        *,
        timeout: int | None = None,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
        on_chunk: Callable[[str], None] | None = None,
    ) -> ExecuteResult:
        del as_root
        merged_envs = {**self._run_env, **(envs or {})}
        raw_timeout_ms = int((60 if timeout is None else timeout) * 1000)
        cmd_timeout_ms = max(1_000, min(raw_timeout_ms, 595_000))
        rpc_timeout_ms = min(cmd_timeout_ms + 5_000, 600_000)
        res = await self._call(
            "shell",
            "execute",
            {
                "command": command,
                "cwd": self._workdir,
                "timeout_ms": cmd_timeout_ms,
                "envs": merged_envs,
            },
            timeout_ms=rpc_timeout_ms,
            on_chunk=on_chunk,
        )
        return ExecuteResult(
            output=str(res.get("output", "")),
            exit_code=int(res["exit_code"]) if res.get("exit_code") is not None else None,
        )

    async def observe(self, handle: ProcessHandle) -> ProcessSnapshot:
        res = await self._call("shell", "observe", {"provider_ref": handle.provider_ref})
        raw_status = str(res.get("status", "running"))
        status_lit = raw_status if raw_status in {"running", "exited", "killed"} else "running"
        return ProcessSnapshot(
            status=status_lit,  # type: ignore[arg-type]
            exit_code=int(res["exit_code"]) if res.get("exit_code") is not None else None,
            new_output="",
            log_cursor=handle.log_cursor,
            error=str(res["error"]) if res.get("error") is not None else None,
        )

    async def start(
        self,
        command: str,
        *,
        timeout: int | None = None,
        provider_timeout: bool = False,
        envs: dict[str, str] | None = None,
        as_root: bool = False,
        on_chunk: Callable[[str], None] | None = None,
        on_started: Callable[[str], Any] | None = None,
    ) -> ProcessHandle:
        del provider_timeout, as_root, on_chunk
        merged_envs = {**self._run_env, **(envs or {})}
        res = await self._call(
            "shell",
            "start",
            {
                "command": command,
                "cwd": self._workdir,
                "timeout_ms": int(timeout * 1000) if timeout is not None else None,
                "envs": merged_envs,
            },
        )
        provider_ref = str(res["provider_ref"])
        command_id = str(res.get("command_id") or provider_ref)
        if on_started is not None:
            maybe = on_started(provider_ref)
            if hasattr(maybe, "__await__"):
                await maybe
        return ProcessHandle(
            command_id=command_id,
            provider_ref=provider_ref,
            log_cursor=str(res.get("log_cursor")) if res.get("log_cursor") is not None else None,
        )

    async def poll(self, handle: ProcessHandle) -> ProcessSnapshot:
        res = await self._call(
            "shell",
            "poll",
            {
                "provider_ref": handle.provider_ref,
                "log_cursor": handle.log_cursor,
            },
        )
        raw_status = str(res.get("status", "running"))
        status_lit = raw_status if raw_status in {"running", "exited", "killed"} else "running"
        return ProcessSnapshot(
            status=status_lit,  # type: ignore[arg-type]
            exit_code=int(res["exit_code"]) if res.get("exit_code") is not None else None,
            new_output=str(res.get("new_output", "")),
            log_cursor=str(res.get("log_cursor")) if res.get("log_cursor") is not None else None,
            error=str(res["error"]) if res.get("error") is not None else None,
        )

    async def kill(self, handle: ProcessHandle) -> None:
        await self._call("shell", "kill", {"provider_ref": handle.provider_ref})

    async def upload(self, files: list[tuple[str, bytes]]) -> None:
        for path, content in files:
            await self._call(
                "fs",
                "write_bytes",
                {
                    "path": path,
                    "content_b64": base64.b64encode(content).decode("ascii"),
                },
                timeout_ms=120_000,
            )

    async def download(self, paths: list[str]) -> list[tuple[str, bytes]]:
        results: list[tuple[str, bytes]] = []
        for path in paths:
            res = await self._call("fs", "read_bytes", {"path": path}, timeout_ms=120_000)
            raw_b64 = str(res.get("content_b64", ""))
            results.append((path, base64.b64decode(raw_b64)))
        return results

    async def list_dir(self, path: str) -> list[FileEntry]:
        res = await self._call("fs", "list_dir", {"path": path})
        entries: list[FileEntry] = []
        for item in res.get("entries", []):
            entries.append(
                FileEntry(
                    path=str(item["path"]),
                    name=str(item["name"]),
                    is_dir=bool(item.get("is_dir", False)),
                    size=int(item.get("size", 0)),
                    modified_at=_parse_iso_dt(item.get("modified_at")),
                )
            )
        return entries

    async def stat_file(self, path: str) -> FileEntry:
        res = await self._call("fs", "stat_file", {"path": path})
        return FileEntry(
            path=str(res.get("path", path)),
            name=str(res.get("name", path.rsplit("/", 1)[-1])),
            is_dir=bool(res.get("is_dir", False)),
            size=int(res.get("size", 0)),
            modified_at=_parse_iso_dt(res.get("modified_at")),
        )

    async def read_text(self, path: str, *, max_bytes: int | None = None) -> str:
        params: dict[str, Any] = {"path": path}
        if max_bytes is not None:
            params["max_bytes"] = max_bytes
        res = await self._call("fs", "read_text", params)
        return str(res.get("content", ""))

    def stream_file(self, path: str) -> AbstractAsyncContextManager[AsyncIterator[bytes]]:
        @asynccontextmanager
        async def _stream() -> AsyncIterator[AsyncIterator[bytes]]:
            res = await self._call("fs", "read_bytes", {"path": path}, timeout_ms=120_000)
            data = base64.b64decode(str(res.get("content_b64", "")))

            async def _gen() -> AsyncIterator[bytes]:
                if data:
                    yield data

            yield _gen()

        return _stream()

    async def sync_skill(
        self,
        *,
        workspace_id: str,
        safe_name: str,
        version: str,
        content_hash: str,
        load_files: Callable[[], Awaitable[list[tuple[str, bytes]]]],
    ) -> str:
        """Ensure a cloud skill bundle is cached locally on the desktop device.

        Checks the desktop cache first via ``skills.check`` when ``content_hash``
        is present so cache hits avoid reading or transferring files. On a miss
        (or legacy rows with an empty ``content_hash``), loads files via
        ``load_files`` and transfers them via ``skills.sync`` (<= 2 MiB) or
        chunked ``skills.sync_begin`` / ``sync_chunk`` / ``sync_commit``.
        Returns ``""`` when the catalog has no files so an empty bundle never
        poisons the desktop cache.
        """
        effective_hash = content_hash.strip()
        if effective_hash:
            check_res = await self._call(
                "skills",
                "check",
                {
                    "workspace_id": workspace_id,
                    "safe_name": safe_name,
                    "version": version,
                    "content_hash": effective_hash,
                },
            )
            if check_res.get("cached"):
                local_path = check_res.get("local_path")
                if isinstance(local_path, str) and local_path:
                    return local_path

        raw_files = await load_files()
        if not raw_files:
            return ""

        total_bytes = sum(len(data) for _, data in raw_files)
        if not effective_hash:
            effective_hash = await compute_skill_version_hash(dict(raw_files))

        if total_bytes <= _SINGLE_FRAME_SKILL_SYNC_BYTES:

            def _encode_all() -> list[dict[str, str]]:
                return [
                    {
                        "path": rel_path,
                        "content_b64": base64.b64encode(data).decode("ascii"),
                    }
                    for rel_path, data in raw_files
                ]

            encoded_files = (
                await asyncio.to_thread(_encode_all)
                if total_bytes > _OFFLOAD_ENCODE_THRESHOLD_BYTES
                else _encode_all()
            )
            sync_res = await self._call(
                "skills",
                "sync",
                {
                    "workspace_id": workspace_id,
                    "safe_name": safe_name,
                    "version": version,
                    "content_hash": effective_hash,
                    "files": encoded_files,
                },
                timeout_ms=120_000,
            )
            local_path = sync_res.get("local_path")
            if not isinstance(local_path, str) or not local_path:
                raise SandboxError("Desktop bridge skills.sync did not return local_path")
            return local_path

        begin_res = await self._call(
            "skills",
            "sync_begin",
            {
                "workspace_id": workspace_id,
                "safe_name": safe_name,
                "version": version,
                "content_hash": effective_hash,
            },
        )
        sync_id = begin_res.get("sync_id")
        if not isinstance(sync_id, str) or not sync_id:
            raise SandboxError("Desktop bridge skills.sync_begin did not return sync_id")

        try:
            for rel_path, data in raw_files:
                if not data:
                    await self._call(
                        "skills",
                        "sync_chunk",
                        {
                            "sync_id": sync_id,
                            "path": rel_path,
                            "content_b64": "",
                            "append": False,
                        },
                        timeout_ms=60_000,
                    )
                    continue
                for offset in range(0, len(data), _CHUNKED_SKILL_SYNC_BYTES):
                    chunk = data[offset : offset + _CHUNKED_SKILL_SYNC_BYTES]
                    b64 = await asyncio.to_thread(_b64_encode, chunk)
                    await self._call(
                        "skills",
                        "sync_chunk",
                        {
                            "sync_id": sync_id,
                            "path": rel_path,
                            "content_b64": b64,
                            "append": offset > 0,
                        },
                        timeout_ms=60_000,
                    )
            commit_res = await self._call(
                "skills",
                "sync_commit",
                {"sync_id": sync_id},
                timeout_ms=60_000,
            )
        except BaseException:

            async def _abort() -> None:
                with suppress(Exception):
                    await self._call(
                        "skills",
                        "sync_abort",
                        {"sync_id": sync_id},
                        timeout_ms=5_000,
                    )

            with suppress(asyncio.CancelledError):
                await asyncio.shield(_abort())
            raise

        local_path = commit_res.get("local_path")
        if not isinstance(local_path, str) or not local_path:
            raise SandboxError("Desktop bridge skills.sync_commit did not return local_path")
        return local_path

    async def is_healthy(self) -> bool:
        return await self._router.is_device_online(self._device_id)

    async def close(self) -> None:
        return
