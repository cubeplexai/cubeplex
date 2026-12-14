"""Feishu/Lark QR-code one-click bot registration manager.

Wraps ``lark_oapi.aregister_app`` (OAuth 2.0 Device Authorization Grant) so
workspace users can scan a QR code in Feishu/Lark to provision a pre-configured
bot app and bind it directly into CubePlex without visiting the developer
console.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import secrets
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal

import lark_oapi as lark
from lark_oapi.scene.registration.errors import (
    AppAccessDeniedError,
    AppExpiredError,
    RegisterAppError,
)
from loguru import logger

from cubeplex.api.schemas.im_connector import IMAccountOut
from cubeplex.utils.time import utc_isoformat

if TYPE_CHECKING:
    from redis.asyncio import Redis
    from redis.asyncio.client import PubSub

FeishuDomain = Literal["feishu", "lark"]
QrAttemptState = Literal[
    "starting",
    "qr_ready",
    "polling",
    "slow_down",
    "domain_switched",
    "connecting",
    "succeeded",
    "expired",
    "cancelled",
    "error",
]

_ACTIVE_STATES: frozenset[str] = frozenset(
    {"starting", "qr_ready", "polling", "slow_down", "domain_switched", "connecting"}
)
_TERMINAL_RETENTION = timedelta(minutes=10)
_QR_READY_TIMEOUT_SECONDS = 15.0

FEISHU_QR_ADDONS: dict[str, Any] = {
    "preset": False,
    "scopes": {
        "tenant": [
            "im:message.p2p_msg:readonly",
            "im:message.group_at_msg:readonly",
            "im:message:send_as_bot",
            "im:message:update",
            "im:resource",
            "contact:contact.base:readonly",
            "cardkit:card:read",
            "cardkit:card:write",
            "im:message.reactions:read",
            "im:message.reactions:write_only",
            "im:chat:readonly",
            "contact:user.email:readonly",
        ],
    },
    "events": {
        "items": {
            "tenant": ["im.message.receive_v1"],
        }
    },
    "callbacks": {
        "items": ["card.action.trigger"],
    },
}

FEISHU_APP_PRESET: dict[str, str] = {
    "name": "CubePlex AI Assistant",
    "desc": "Connect Feishu / Lark with your CubePlex workspace.",
}

RegisterAppFn = Callable[..., Awaitable[dict[str, Any]]]
ConnectBotFn = Callable[[str, str, FeishuDomain], Awaitable[IMAccountOut]]


def _accounts_url(domain: FeishuDomain) -> str:
    return "https://accounts.larksuite.com" if domain == "lark" else "https://accounts.feishu.cn"


@dataclass
class FeishuQrSnapshot:
    """Public snapshot of a Feishu QR registration attempt (never includes secrets)."""

    attempt_id: str
    state: QrAttemptState
    domain: FeishuDomain
    qr_url: str | None = None
    expires_at: str | None = None
    account: IMAccountOut | None = None
    error_code: str | None = None
    error_message: str | None = None


@dataclass
class _AttemptRecord:
    attempt_id: str
    org_id: str
    workspace_id: str
    user_id: str
    domain: FeishuDomain
    connect_bot: ConnectBotFn
    state: QrAttemptState = "starting"
    qr_url: str | None = None
    expires_at: datetime | None = None
    domain_switched: bool = False
    account: IMAccountOut | None = None
    error_code: str | None = None
    error_message: str | None = None
    updated_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    qr_ready_event: asyncio.Event = field(default_factory=asyncio.Event)
    persist_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    task: asyncio.Task[None] | None = None

    def snapshot(self) -> FeishuQrSnapshot:
        show_qr = self.state in _ACTIVE_STATES and self.qr_url is not None
        return FeishuQrSnapshot(
            attempt_id=self.attempt_id,
            state=self.state,
            domain=self.domain,
            qr_url=self.qr_url if show_qr else None,
            expires_at=utc_isoformat(self.expires_at) if (show_qr and self.expires_at) else None,
            account=self.account,
            error_code=self.error_code,
            error_message=self.error_message,
        )


def _default_register_app(**kwargs: Any) -> Awaitable[dict[str, Any]]:
    return lark.aregister_app(**kwargs)  # type: ignore[no-any-return]


class FeishuQrRegistrationManager:
    """Registry for active and recently finished Feishu QR onboarding attempts.

    When ``redis`` is provided, attempt snapshots and cancel signals are shared
    across all backend instances so polling and cancellation work without sticky
    sessions.
    """

    def __init__(
        self,
        *,
        register_app: RegisterAppFn | None = None,
        qr_ready_timeout: float = _QR_READY_TIMEOUT_SECONDS,
        redis: Redis | None = None,
        key_prefix: str = "cubeplex",
    ) -> None:
        self._register_app: RegisterAppFn = register_app or _default_register_app
        self._qr_ready_timeout = qr_ready_timeout
        self._redis = redis
        self._key_prefix = key_prefix
        self._cancel_channel = f"{key_prefix}:feishu_qr_cancel"
        self._attempts: dict[str, _AttemptRecord] = {}
        self._persist_tasks: set[asyncio.Task[None]] = set()
        self._cancel_listener_task: asyncio.Task[None] | None = None
        self._cancel_pubsub: PubSub | None = None

    def _attempt_key(self, attempt_id: str) -> str:
        return f"{self._key_prefix}:feishu_qr:{attempt_id}"

    def _active_key(self, org_id: str, workspace_id: str, user_id: str) -> str:
        return f"{self._key_prefix}:feishu_qr_active:{org_id}:{workspace_id}:{user_id}"

    def _serialize_record(self, rec: _AttemptRecord) -> str:
        snap = rec.snapshot()
        return json.dumps(
            {
                "attempt_id": snap.attempt_id,
                "org_id": rec.org_id,
                "workspace_id": rec.workspace_id,
                "user_id": rec.user_id,
                "domain": snap.domain,
                "state": snap.state,
                "qr_url": snap.qr_url,
                "expires_at": snap.expires_at,
                "account": snap.account.model_dump(mode="json") if snap.account else None,
                "error_code": snap.error_code,
                "error_message": snap.error_message,
                "updated_at": utc_isoformat(rec.updated_at),
            }
        )

    def _snapshot_from_dict(self, data: dict[str, Any]) -> FeishuQrSnapshot:
        account_raw = data.get("account")
        account = IMAccountOut.model_validate(account_raw) if account_raw is not None else None
        state: QrAttemptState = data["state"]
        show_qr = state in _ACTIVE_STATES and data.get("qr_url") is not None
        return FeishuQrSnapshot(
            attempt_id=str(data["attempt_id"]),
            state=state,
            domain=data["domain"],
            qr_url=data.get("qr_url") if show_qr else None,
            expires_at=data.get("expires_at") if show_qr else None,
            account=account,
            error_code=data.get("error_code"),
            error_message=data.get("error_message"),
        )

    async def _clear_active_key_if_owner(
        self, org_id: str, workspace_id: str, user_id: str, attempt_id: str
    ) -> None:
        if self._redis is None:
            return
        active_key = self._active_key(org_id, workspace_id, user_id)
        cur = await self._redis.get(active_key)
        if cur is not None:
            cur_str = cur.decode() if isinstance(cur, bytes) else str(cur)
            if cur_str == attempt_id:
                await self._redis.delete(active_key)

    async def _persist_record(self, rec: _AttemptRecord) -> None:
        if self._redis is None:
            return
        async with rec.persist_lock:
            ttl = (
                1200
                if rec.state in _ACTIVE_STATES
                else max(60, int(_TERMINAL_RETENTION.total_seconds()))
            )
            try:
                await self._redis.set(
                    self._attempt_key(rec.attempt_id),
                    self._serialize_record(rec),
                    ex=ttl,
                )
                active_key = self._active_key(rec.org_id, rec.workspace_id, rec.user_id)
                if rec.state in _ACTIVE_STATES:
                    await self._redis.set(active_key, rec.attempt_id, ex=ttl)
                else:
                    await self._clear_active_key_if_owner(
                        rec.org_id, rec.workspace_id, rec.user_id, rec.attempt_id
                    )
            except Exception:
                logger.opt(exception=True).warning(
                    "[FeishuQR] failed to persist attempt {} to Redis", rec.attempt_id
                )

    def _persist_bg(self, rec: _AttemptRecord) -> None:
        if self._redis is None:
            return
        with contextlib.suppress(RuntimeError):
            t = asyncio.create_task(self._persist_record(rec))
            self._persist_tasks.add(t)
            t.add_done_callback(self._persist_tasks.discard)

    def _ensure_cancel_listener(self) -> None:
        if self._redis is None:
            return
        if self._cancel_listener_task is not None and not self._cancel_listener_task.done():
            return
        with contextlib.suppress(RuntimeError):
            self._cancel_listener_task = asyncio.create_task(
                self._listen_cancellations(), name="feishu-qr-cancel-listener"
            )

    async def _listen_cancellations(self) -> None:
        while True:
            if self._redis is None:
                return
            pubsub: PubSub | None = None
            try:
                pubsub = self._redis.pubsub()
                self._cancel_pubsub = pubsub
                await pubsub.subscribe(self._cancel_channel)
                async for msg in pubsub.listen():
                    if msg.get("type") != "message":
                        continue
                    data = msg.get("data")
                    if not data:
                        continue
                    attempt_id = data.decode() if isinstance(data, bytes) else str(data)
                    rec = self._attempts.get(attempt_id)
                    if (
                        rec is not None
                        and rec.state in _ACTIVE_STATES
                        and rec.state != "connecting"
                    ):
                        self._cancel_record(rec, datetime.now(UTC))
                return
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.opt(exception=True).warning(
                    "[FeishuQR] cancel pubsub listener error; reconnecting in 1s"
                )
                await asyncio.sleep(1.0)
            finally:
                if pubsub is not None:
                    with contextlib.suppress(Exception):
                        await pubsub.unsubscribe(self._cancel_channel)
                    with contextlib.suppress(Exception):
                        await pubsub.aclose()  # type: ignore[no-untyped-call]
                self._cancel_pubsub = None

    def _prune(self, now: datetime) -> None:
        cutoff = now - _TERMINAL_RETENTION
        stale = [
            aid
            for aid, rec in self._attempts.items()
            if rec.state not in _ACTIVE_STATES and rec.updated_at < cutoff
        ]
        for aid in stale:
            self._attempts.pop(aid, None)

    def _check_expiry(self, rec: _AttemptRecord, now: datetime) -> None:
        if (
            rec.state in _ACTIVE_STATES
            and rec.state != "connecting"
            and rec.expires_at is not None
            and now >= rec.expires_at
        ):
            rec.state = "expired"
            rec.error_code = "expired_token"
            rec.error_message = "The registration QR code expired."
            rec.updated_at = now
            if rec.task is not None and not rec.task.done():
                rec.task.cancel()
            self._persist_bg(rec)

    def _get_scoped(
        self,
        attempt_id: str,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str,
    ) -> _AttemptRecord | None:
        rec = self._attempts.get(attempt_id)
        if rec is None:
            return None
        if rec.org_id != org_id or rec.workspace_id != workspace_id or rec.user_id != user_id:
            return None
        self._check_expiry(rec, datetime.now(UTC))
        return rec

    async def _load_redis_scoped(
        self,
        attempt_id: str,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str,
    ) -> dict[str, Any] | None:
        if self._redis is None:
            return None
        raw = await self._redis.get(self._attempt_key(attempt_id))
        if raw is None:
            return None
        data: dict[str, Any] = json.loads(raw)
        if (
            data.get("org_id") != org_id
            or data.get("workspace_id") != workspace_id
            or data.get("user_id") != user_id
        ):
            return None
        expires_at_raw = data.get("expires_at")
        if (
            data.get("state") in _ACTIVE_STATES
            and data.get("state") != "connecting"
            and isinstance(expires_at_raw, str)
            and datetime.now(UTC) >= datetime.fromisoformat(expires_at_raw)
        ):
            data["state"] = "expired"
            data["error_code"] = "expired_token"
            data["error_message"] = "The registration QR code expired."
            data["updated_at"] = utc_isoformat(datetime.now(UTC))
            await self._redis.set(
                self._attempt_key(attempt_id),
                json.dumps(data),
                ex=max(60, int(_TERMINAL_RETENTION.total_seconds())),
            )
        return data

    async def start(
        self,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str,
        domain: FeishuDomain = "feishu",
        connect_bot: ConnectBotFn,
    ) -> FeishuQrSnapshot:
        """Start a new QR registration attempt and wait briefly for the QR URL."""
        now = datetime.now(UTC)
        self._prune(now)
        self._ensure_cancel_listener()

        # Cancel any prior active attempt by the same user in this workspace (local or remote).
        for existing in list(self._attempts.values()):
            if (
                existing.org_id == org_id
                and existing.workspace_id == workspace_id
                and existing.user_id == user_id
                and existing.state in _ACTIVE_STATES
                and existing.state != "connecting"
            ):
                self._cancel_record(existing, now)
                await self._persist_record(existing)

        if self._redis is not None:
            prior_raw = await self._redis.get(self._active_key(org_id, workspace_id, user_id))
            if prior_raw is not None:
                prior_id = prior_raw.decode() if isinstance(prior_raw, bytes) else str(prior_raw)
                if prior_id not in self._attempts:
                    await self.cancel(
                        prior_id,
                        org_id=org_id,
                        workspace_id=workspace_id,
                        user_id=user_id,
                    )

        attempt_id = f"fqr_{secrets.token_urlsafe(12)}"
        rec = _AttemptRecord(
            attempt_id=attempt_id,
            org_id=org_id,
            workspace_id=workspace_id,
            user_id=user_id,
            domain=domain,
            connect_bot=connect_bot,
            updated_at=now,
        )
        self._attempts[attempt_id] = rec
        await self._persist_record(rec)
        rec.task = asyncio.create_task(self._run_attempt(rec))

        try:
            await asyncio.wait_for(rec.qr_ready_event.wait(), timeout=self._qr_ready_timeout)
        except TimeoutError:
            if rec.state == "starting":
                self._cancel_record(rec, datetime.now(UTC))
                rec.state = "error"
                rec.error_code = "qr_timeout"
                rec.error_message = "Timed out waiting for Feishu QR code."
        await self._persist_record(rec)
        return rec.snapshot()

    async def get_status(
        self,
        attempt_id: str,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str,
    ) -> FeishuQrSnapshot | None:
        """Return current snapshot for an attempt owned by the caller, or None."""
        rec = self._get_scoped(
            attempt_id,
            org_id=org_id,
            workspace_id=workspace_id,
            user_id=user_id,
        )
        if rec is not None:
            return rec.snapshot()
        data = await self._load_redis_scoped(
            attempt_id,
            org_id=org_id,
            workspace_id=workspace_id,
            user_id=user_id,
        )
        return self._snapshot_from_dict(data) if data is not None else None

    async def cancel(
        self,
        attempt_id: str,
        *,
        org_id: str,
        workspace_id: str,
        user_id: str,
    ) -> FeishuQrSnapshot | None:
        """Cancel an active attempt owned by the caller."""
        rec = self._get_scoped(
            attempt_id,
            org_id=org_id,
            workspace_id=workspace_id,
            user_id=user_id,
        )
        if rec is not None:
            if rec.state in _ACTIVE_STATES and rec.state != "connecting":
                self._cancel_record(rec, datetime.now(UTC))
                await self._persist_record(rec)
            return rec.snapshot()

        data = await self._load_redis_scoped(
            attempt_id,
            org_id=org_id,
            workspace_id=workspace_id,
            user_id=user_id,
        )
        if data is None:
            return None
        if data.get("state") in _ACTIVE_STATES and data.get("state") != "connecting":
            assert self._redis is not None
            data["state"] = "cancelled"
            data["error_code"] = "abort"
            data["error_message"] = "Registration was cancelled."
            data["updated_at"] = utc_isoformat(datetime.now(UTC))
            await self._redis.set(
                self._attempt_key(attempt_id),
                json.dumps(data),
                ex=max(60, int(_TERMINAL_RETENTION.total_seconds())),
            )
            await self._clear_active_key_if_owner(org_id, workspace_id, user_id, attempt_id)
            await self._redis.publish(self._cancel_channel, attempt_id)
        return self._snapshot_from_dict(data)

    async def shutdown(self) -> None:
        """Cancel all in-flight QR registration tasks during app shutdown."""
        now = datetime.now(UTC)
        tasks: list[asyncio.Task[None]] = []
        for rec in list(self._attempts.values()):
            if rec.task is not None and not rec.task.done():
                self._cancel_record(rec, now)
                tasks.append(rec.task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if self._persist_tasks:
            await asyncio.gather(*list(self._persist_tasks), return_exceptions=True)
        listener = self._cancel_listener_task
        self._cancel_listener_task = None
        if listener is not None and not listener.done():
            listener.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await listener

    def _cancel_record(self, rec: _AttemptRecord, now: datetime) -> None:
        rec.state = "cancelled"
        rec.error_code = "abort"
        rec.error_message = "Registration was cancelled."
        rec.updated_at = now
        rec.qr_ready_event.set()
        if rec.task is not None and not rec.task.done():
            rec.task.cancel()

    async def _run_attempt(self, rec: _AttemptRecord) -> None:
        def on_qr_code(info: dict[str, Any]) -> None:
            if rec.state in ("cancelled", "expired", "error"):
                return
            url = info.get("url")
            expire_in = int(info.get("expire_in") or 600)
            now = datetime.now(UTC)
            rec.qr_url = str(url) if url else None
            rec.expires_at = now + timedelta(seconds=expire_in)
            rec.state = "qr_ready"
            rec.updated_at = now
            rec.qr_ready_event.set()
            self._persist_bg(rec)

        def on_status_change(info: dict[str, Any]) -> None:
            if rec.state not in _ACTIVE_STATES or rec.state == "connecting":
                return
            status_val = info.get("status")
            now = datetime.now(UTC)
            if status_val == "domain_switched":
                rec.domain_switched = True
                rec.domain = "lark"
                rec.state = "domain_switched"
                rec.updated_at = now
                self._persist_bg(rec)
            elif status_val in ("polling", "slow_down"):
                rec.state = status_val
                rec.updated_at = now
                self._persist_bg(rec)

        try:
            result = await self._register_app(
                on_qr_code=on_qr_code,
                on_status_change=on_status_change,
                source="cubeplex",
                domain=_accounts_url(rec.domain),
                lark_domain="https://accounts.larksuite.com",
                app_preset=FEISHU_APP_PRESET,
                addons=FEISHU_QR_ADDONS,
                create_only=True,
            )
        except asyncio.CancelledError:
            if rec.state not in ("cancelled", "expired", "error"):
                rec.state = "cancelled"
                rec.error_code = "abort"
                rec.error_message = "Registration was cancelled."
                rec.updated_at = datetime.now(UTC)
            rec.qr_ready_event.set()
            await self._persist_record(rec)
            return
        except AppAccessDeniedError:
            rec.state = "error"
            rec.error_code = "access_denied"
            rec.error_message = "Authorization was denied in Feishu/Lark."
            rec.updated_at = datetime.now(UTC)
            rec.qr_ready_event.set()
            await self._persist_record(rec)
            return
        except AppExpiredError:
            rec.state = "expired"
            rec.error_code = "expired_token"
            rec.error_message = "The registration QR code expired."
            rec.updated_at = datetime.now(UTC)
            rec.qr_ready_event.set()
            await self._persist_record(rec)
            return
        except RegisterAppError as exc:
            logger.warning("[FeishuQR] register_app failed: {}", exc.code)
            rec.state = "error"
            rec.error_code = exc.code or "registration_failed"
            rec.error_message = "Unable to complete Feishu app registration."
            rec.updated_at = datetime.now(UTC)
            rec.qr_ready_event.set()
            await self._persist_record(rec)
            return
        except Exception:
            logger.opt(exception=True).warning("[FeishuQR] unexpected error during register_app")
            rec.state = "error"
            rec.error_code = "registration_failed"
            rec.error_message = "Unable to complete Feishu app registration."
            rec.updated_at = datetime.now(UTC)
            rec.qr_ready_event.set()
            await self._persist_record(rec)
            return

        if rec.state in ("cancelled", "expired"):
            return

        client_id = result.get("client_id")
        client_secret = result.get("client_secret")
        if (
            not isinstance(client_id, str)
            or not client_id
            or not isinstance(client_secret, str)
            or not client_secret
        ):
            rec.state = "error"
            rec.error_code = "invalid_credentials"
            rec.error_message = "Feishu registration returned invalid credentials."
            rec.updated_at = datetime.now(UTC)
            await self._persist_record(rec)
            return

        user_info = result.get("user_info") or {}
        if isinstance(user_info, dict) and user_info.get("tenant_brand") == "lark":
            rec.domain = "lark"
        elif rec.domain_switched:
            rec.domain = "lark"

        rec.state = "connecting"
        rec.updated_at = datetime.now(UTC)
        await self._persist_record(rec)

        try:
            account = await rec.connect_bot(client_id, client_secret, rec.domain)
        except ValueError as exc:
            msg = str(exc)
            rec.state = "error"
            rec.error_code = "connect_conflict" if "already exists" in msg else "connect_failed"
            rec.error_message = msg
            rec.updated_at = datetime.now(UTC)
            await self._persist_record(rec)
            return
        except Exception:
            logger.opt(exception=True).warning("[FeishuQR] failed to connect registered bot")
            rec.state = "error"
            rec.error_code = "connect_failed"
            rec.error_message = "Bot was created, but CubePlex could not connect to it."
            rec.updated_at = datetime.now(UTC)
            await self._persist_record(rec)
            return

        rec.account = account
        rec.state = "succeeded"
        rec.updated_at = datetime.now(UTC)
        await self._persist_record(rec)
