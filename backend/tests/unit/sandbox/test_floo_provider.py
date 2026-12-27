"""Unit tests for the Floo sandbox provider, modeled on test_opensandbox_provider.py.

The ``floo-sandbox`` SDK is faked at the ``_load_sdk`` seam with the same
``.aio`` awaited-form shape the real SDK exposes, so no Floo API key or
network access is needed.
"""

from __future__ import annotations

from dataclasses import asdict
from types import SimpleNamespace
from typing import Any

import pytest

from cubeplex.sandbox.base import (
    SandboxFileTooLargeError,
    SandboxInstanceGoneError,
)
from cubeplex.sandbox.provider import (
    ProviderInstanceState,
    RunIdentity,
    SandboxCreateSpec,
)
from cubeplex.sandbox.providers.floo import FlooProvider, FlooSandbox
from cubeplex.sandbox.registry import ProviderRegistry


class FakeFlooError(Exception):
    """Stand-in for floo_sandbox.Error."""


class FakeNotFoundError(FakeFlooError):
    """Stand-in for a Floo not-found error."""


class _Aio:
    """Mimic the SDK's awaited form: ``method.aio(...)`` is a coroutine."""

    def __init__(self, fn: Any) -> None:
        self._fn = fn

    async def aio(self, *args: Any, **kwargs: Any) -> Any:
        return await self._fn(*args, **kwargs)


def _create_spec(**overrides: object) -> SandboxCreateSpec:
    defaults: dict[str, object] = {
        "volume_key": None,
        "volume_mount_path": "/workspace",
        "storage": None,
        "image": "cubeplex/sandbox:v1",
        "workdir": "/workspace",
        "ttl_seconds": 1800,
        "create_timeout_seconds": 300,
        "ready_timeout_seconds": 120,
        "request_timeout_seconds": 1860,
        "run_identity": RunIdentity(user="cubeplex", uid=1000, gid=1000),
        "env": {"FOO": "bar"},
        "resource_cpu": "2",
        "resource_memory": "4Gi",
        "network_policy": None,
        "metadata": {},
        "user_sandbox_id": "usbx_1",
    }
    defaults.update(overrides)
    return SandboxCreateSpec(**defaults)  # type: ignore[arg-type]


def _fake_raw(sandbox_id: str = "floo-1") -> SimpleNamespace:
    async def _exec(*args: Any, **kwargs: Any) -> SimpleNamespace:
        del args, kwargs
        proc = SimpleNamespace()
        proc.wait = _Aio(lambda: _const(0))
        proc.stdout = SimpleNamespace(read=_Aio(lambda: _const("hello\n")))
        proc.stderr = SimpleNamespace(read=_Aio(lambda: _const("")))
        return proc

    async def _poll() -> None:
        return None

    async def _terminate() -> None:
        return None

    async def _list_files(path: str) -> list[SimpleNamespace]:
        del path
        return [
            SimpleNamespace(
                path="/workspace/hello.txt",
                name="hello.txt",
                size=5,
                modified_time=0.0,
                is_dir=lambda: False,
            )
        ]

    async def _stat(path: str) -> SimpleNamespace:
        return SimpleNamespace(
            path=path,
            name="hello.txt",
            size=5,
            modified_time=0.0,
            is_dir=lambda: False,
        )

    async def _read_text(path: str) -> str:
        del path
        return "hello"

    async def _read_bytes(path: str) -> bytes:
        del path
        return b"hello"

    async def _write_bytes(data: bytes, path: str) -> None:
        del data, path

    async def _make_directory(path: str, *, create_parents: bool = True) -> None:
        del path, create_parents

    filesystem = SimpleNamespace(
        list_files=_Aio(_list_files),
        stat=_Aio(_stat),
        read_text=_Aio(_read_text),
        read_bytes=_Aio(_read_bytes),
        write_bytes=_Aio(_write_bytes),
        make_directory=_Aio(_make_directory),
    )
    return SimpleNamespace(
        object_id=sandbox_id,
        exec=_Aio(_exec),
        poll=_Aio(_poll),
        terminate=_Aio(_terminate),
        filesystem=filesystem,
    )


async def _const(value: Any) -> Any:
    return value


def _fake_sdk(raw: SimpleNamespace, captured: dict[str, Any]) -> SimpleNamespace:
    async def _lookup(name: str, *, create_if_missing: bool = False) -> SimpleNamespace:
        captured["app_name"] = name
        captured["create_if_missing"] = create_if_missing
        return SimpleNamespace(name=name)

    async def _create(**kwargs: Any) -> SimpleNamespace:
        captured["create_kwargs"] = kwargs
        return raw

    async def _from_id(sandbox_id: str) -> SimpleNamespace:
        if sandbox_id == "floo-missing":
            raise FakeNotFoundError("sandbox not found")
        return raw

    return SimpleNamespace(
        Error=FakeFlooError,
        App=SimpleNamespace(lookup=_Aio(_lookup)),
        Sandbox=SimpleNamespace(create=_Aio(_create), from_id=_Aio(_from_id)),
        Image=SimpleNamespace(
            from_registry=lambda tag: ("registry", tag),
            debian_slim=lambda: ("debian-slim",),
        ),
    )


def _install_fake_sdk(monkeypatch: pytest.MonkeyPatch, raw: SimpleNamespace) -> dict[str, Any]:
    captured: dict[str, Any] = {}
    sdk = _fake_sdk(raw, captured)
    monkeypatch.setattr(
        "cubeplex.sandbox.providers.floo._load_sdk", lambda: sdk
    )
    monkeypatch.setenv("FLOO_API_KEY", "test-key")
    return captured


def test_floo_provider_capabilities_and_config(monkeypatch: pytest.MonkeyPatch) -> None:
    from cubeplex.config import config

    provider = FlooProvider()
    assert provider.name == "floo"
    assert asdict(provider.capabilities) == {
        "background": True,
        "reconnect": False,
        "persistent_volume": False,
        "pause": False,
        "reset_rootfs": False,
        "terminal": False,
        "browser": False,
        "egress_proxy": False,
        "network_policy": False,
    }
    monkeypatch.setattr(
        config, "get", lambda k, d=None: "img:floo" if k == "sandbox.floo.image" else d
    )
    assert provider.default_image == "img:floo"
    assert provider.default_workdir == "/workspace"


def test_floo_provider_validate_config_accepts_floo_key_alias(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("FLOO_API_KEY", raising=False)
    monkeypatch.setenv("FLOO_KEY", "alias-key")
    FlooProvider().validate_config()
    import os

    assert os.environ["FLOO_API_KEY"] == "alias-key"


def test_floo_provider_validate_config_requires_a_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from cubeplex.config import config

    monkeypatch.delenv("FLOO_API_KEY", raising=False)
    monkeypatch.delenv("FLOO_KEY", raising=False)
    monkeypatch.setattr(config, "get", lambda k, d=None: d)
    with pytest.raises(RuntimeError, match="FLOO_API_KEY"):
        FlooProvider().validate_config()


@pytest.mark.asyncio
async def test_floo_provider_create_and_execute(monkeypatch: pytest.MonkeyPatch) -> None:
    raw = _fake_raw()
    captured = _install_fake_sdk(monkeypatch, raw)

    events: list[str] = []

    async def _on_created(sid: str) -> None:
        events.append(sid)

    provider = FlooProvider()
    sb = await provider.create(_create_spec(), on_created=_on_created)

    assert isinstance(sb, FlooSandbox)
    assert sb.id == "floo-1"
    assert sb.provider_name == "floo"
    assert sb.user_sandbox_id == "usbx_1"
    assert events == ["floo-1"]
    assert captured["app_name"] == "cubeplex"
    assert captured["create_if_missing"] is True
    kwargs = captured["create_kwargs"]
    assert kwargs["image"] == ("registry", "cubeplex/sandbox:v1")
    assert kwargs["timeout"] == 1800
    assert kwargs["env"] == {"FOO": "bar"}
    assert kwargs["workdir"] == "/workspace"

    result = await sb.execute("echo hello")
    assert result.output == "hello\n"
    assert result.exit_code == 0


@pytest.mark.asyncio
async def test_floo_sandbox_filesystem_primitives(monkeypatch: pytest.MonkeyPatch) -> None:
    raw = _fake_raw()
    _install_fake_sdk(monkeypatch, raw)
    sb = FlooSandbox(sandbox=raw)

    entries = await sb.list_dir("/workspace")
    assert [e.name for e in entries] == ["hello.txt"]
    assert entries[0].is_dir is False
    assert entries[0].size == 5

    st = await sb.stat_file("/workspace/hello.txt")
    assert st.path == "/workspace/hello.txt"

    assert await sb.read_text("/workspace/hello.txt", max_bytes=10) == "hello"
    with pytest.raises(SandboxFileTooLargeError):
        await sb.read_text("/workspace/hello.txt", max_bytes=2)

    assert await sb.download(["/workspace/hello.txt"]) == [("/workspace/hello.txt", b"hello")]
    await sb.upload([("/workspace/new.txt", b"data")])

    chunks: list[bytes] = []
    async with sb.stream_file("/workspace/hello.txt") as stream:
        async for chunk in stream:
            chunks.append(chunk)
    assert chunks == [b"hello"]


@pytest.mark.asyncio
async def test_floo_provider_connect_inspect_and_terminate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw = _fake_raw()
    _install_fake_sdk(monkeypatch, raw)
    provider = FlooProvider()

    sb = await provider.connect("floo-1")
    assert sb.id == "floo-1"

    with pytest.raises(SandboxInstanceGoneError):
        await provider.connect("floo-missing")

    assert await provider.inspect_state("floo-1") is ProviderInstanceState.RUNNING
    assert await provider.inspect_state("floo-missing") is None

    await provider.terminate("floo-1")
    await provider.terminate("floo-missing")  # missing instance succeeds


def test_floo_provider_registered_in_registry() -> None:
    reg = ProviderRegistry()
    assert reg.get("floo").name == "floo"
    assert "floo" in {p.name for p in reg.all()}
