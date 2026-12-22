"""Pydantic v2 wire frames for the Desktop Local Bridge WebSocket protocol."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

RpcNamespace = Literal["fs", "shell", "browser", "gui", "skills"]


class AuthorizedRoot(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=255)


class DesktopCapabilitiesPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")

    fs: bool = False
    shell: bool = False
    browser: bool = False
    gui: bool = False
    screen_recording: bool = False
    accessibility: bool = False


class HelloFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["hello"] = "hello"
    device_id: str = Field(min_length=1, max_length=32)
    app_version: str = Field(min_length=1, max_length=32)
    platform: Literal["macos", "windows"]
    arch: str = Field(min_length=1, max_length=32)
    capabilities: DesktopCapabilitiesPayload = Field(default_factory=DesktopCapabilitiesPayload)
    authorized_roots: list[AuthorizedRoot] = Field(default_factory=list, max_length=128)


class CapabilitiesUpdateFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["capabilities.update"] = "capabilities.update"
    capabilities: DesktopCapabilitiesPayload = Field(default_factory=DesktopCapabilitiesPayload)
    authorized_roots: list[AuthorizedRoot] = Field(default_factory=list, max_length=128)


class RpcRequestFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["rpc.request"] = "rpc.request"
    request_id: str = Field(min_length=1, max_length=64)
    run_id: str = Field(min_length=1, max_length=64)
    conversation_id: str = Field(min_length=1, max_length=64)
    namespace: RpcNamespace
    method: str = Field(min_length=1, max_length=64)
    params: dict[str, Any] = Field(default_factory=dict)
    timeout_ms: int = Field(default=30_000, ge=1_000, le=600_000)
    target_gateway_id: str | None = Field(default=None, max_length=64)


class RpcChunkFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["rpc.chunk"] = "rpc.chunk"
    request_id: str = Field(min_length=1, max_length=64)
    stream: Literal["stdout", "stderr", "event"] = "stdout"
    data: str = Field(max_length=262_144)


class RpcErrorPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")

    code: str = Field(min_length=1, max_length=64)
    message: str = ""
    details: dict[str, Any] = Field(default_factory=dict)


class RpcResponseFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["rpc.response"] = "rpc.response"
    request_id: str = Field(min_length=1, max_length=64)
    ok: bool
    result: dict[str, Any] | None = None
    error: RpcErrorPayload | None = None


class RpcCancelFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["rpc.cancel"] = "rpc.cancel"
    request_id: str = Field(min_length=1, max_length=64)
    reason: str = Field(default="cancelled", max_length=128)
    target_gateway_id: str | None = Field(default=None, max_length=64)


class EmergencyStopFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["emergency.stop"] = "emergency.stop"
    run_ids: list[str] = Field(default_factory=list, max_length=64)
    reason: str = Field(default="user_kill_switch", max_length=128)


class PingFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["ping"] = "ping"
    ts: int | None = None


class PongFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["pong"] = "pong"
    ts: int | None = None


class DisconnectFrame(BaseModel):
    model_config = ConfigDict(extra="ignore")

    type: Literal["disconnect"] = "disconnect"
    reason: str = Field(default="revoked", max_length=128)
    except_gateway_id: str | None = None


ClientFrame = Annotated[
    HelloFrame
    | CapabilitiesUpdateFrame
    | RpcChunkFrame
    | RpcResponseFrame
    | EmergencyStopFrame
    | PingFrame
    | PongFrame,
    Field(discriminator="type"),
]

_CLIENT_FRAME_ADAPTER: TypeAdapter[ClientFrame] = TypeAdapter(ClientFrame)


def parse_client_frame(raw: dict[str, Any]) -> ClientFrame:
    """Validate and parse an inbound JSON frame sent by a Desktop client."""
    return _CLIENT_FRAME_ADAPTER.validate_python(raw)
