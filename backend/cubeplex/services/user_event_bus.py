"""User-scoped async event pub/sub (in-process or Redis-backed for multi-instance)."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from loguru import logger

from cubeplex.models.user_event import UserEventType

if TYPE_CHECKING:
    from redis.asyncio import Redis
    from redis.asyncio.client import PubSub


@dataclass(frozen=True)
class UserEventDTO:
    id: str
    user_id: str
    workspace_id: str | None
    type: UserEventType | str
    payload: dict[str, Any]
    created_at_iso: str

    @property
    def type_value(self) -> str:
        return self.type.value if isinstance(self.type, UserEventType) else self.type

    def to_json(self) -> str:
        return json.dumps(
            {
                "id": self.id,
                "user_id": self.user_id,
                "workspace_id": self.workspace_id,
                "type": self.type_value,
                "payload": self.payload,
                "created_at_iso": self.created_at_iso,
            }
        )

    @classmethod
    def from_json(cls, raw: str | bytes) -> UserEventDTO:
        data = json.loads(raw)
        raw_type = str(data["type"])
        try:
            event_type: UserEventType | str = UserEventType(raw_type)
        except ValueError:
            event_type = raw_type
        return cls(
            id=str(data["id"]),
            user_id=str(data["user_id"]),
            workspace_id=data.get("workspace_id"),
            type=event_type,
            payload=data.get("payload") or {},
            created_at_iso=str(data["created_at_iso"]),
        )


class UserEventBus:
    """User-scoped event bus supporting both in-process and Redis pub/sub fan-out."""

    def __init__(self, *, redis: Redis | None = None, key_prefix: str = "cubeplex") -> None:
        self._redis = redis
        self._channel = f"{key_prefix}:user_events"
        self._subscribers: dict[str, set[asyncio.Queue[UserEventDTO]]] = {}
        self._listener_task: asyncio.Task[None] | None = None
        self._pubsub: PubSub | None = None

    async def start(self) -> None:
        """Start the Redis pub/sub listener if Redis is configured."""
        if self._redis is None or (
            self._listener_task is not None and not self._listener_task.done()
        ):
            return
        pubsub = self._redis.pubsub()
        try:
            await pubsub.subscribe(self._channel)
        except BaseException:
            with contextlib.suppress(Exception):
                await pubsub.aclose()  # type: ignore[no-untyped-call]
            raise
        self._pubsub = pubsub
        self._listener_task = asyncio.create_task(
            self._listen_loop(pubsub), name="user-event-bus-listener"
        )

    async def stop(self) -> None:
        """Stop the Redis pub/sub listener and close its subscription."""
        task = self._listener_task
        self._listener_task = None
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        pubsub = self._pubsub
        self._pubsub = None
        if pubsub is not None:
            with contextlib.suppress(Exception):
                await pubsub.unsubscribe(self._channel)
            with contextlib.suppress(Exception):
                await pubsub.aclose()  # type: ignore[no-untyped-call]

    def _ensure_listener(self) -> None:
        if self._redis is None:
            return
        if self._listener_task is not None and not self._listener_task.done():
            return
        with contextlib.suppress(RuntimeError):
            self._listener_task = asyncio.create_task(
                self._listen_loop(None), name="user-event-bus-listener"
            )

    async def _listen_loop(self, initial_pubsub: PubSub | None) -> None:
        pubsub = initial_pubsub
        while True:
            try:
                if pubsub is None:
                    if self._redis is None:
                        return
                    pubsub = self._redis.pubsub()
                    self._pubsub = pubsub
                    await pubsub.subscribe(self._channel)
                async for msg in pubsub.listen():
                    if msg.get("type") != "message":
                        continue
                    data = msg.get("data")
                    if not data:
                        continue
                    try:
                        event = UserEventDTO.from_json(data)
                    except Exception:
                        logger.opt(exception=True).warning(
                            "[UserEventBus] failed to decode pubsub payload"
                        )
                        continue
                    self._deliver_local(event)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.opt(exception=True).warning(
                    "[UserEventBus] pubsub listener error; reconnecting in 1s"
                )
            finally:
                if pubsub is not None:
                    with contextlib.suppress(Exception):
                        await pubsub.aclose()  # type: ignore[no-untyped-call]
                    pubsub = None
                    self._pubsub = None
            await asyncio.sleep(1.0)

    def _deliver_local(self, event: UserEventDTO) -> None:
        queues = list(self._subscribers.get(event.user_id, ()))
        for q in queues:
            q.put_nowait(event)

    async def publish_local(self, event: UserEventDTO) -> None:
        """Fan out to live subscribers across all instances (via Redis if configured)."""
        if self._redis is not None:
            try:
                await self._redis.publish(self._channel, event.to_json())
                return
            except Exception:
                logger.opt(exception=True).warning(
                    "[UserEventBus] Redis publish failed; falling back to local delivery"
                )
        self._deliver_local(event)

    def subscribe(self, user_id: str) -> tuple[asyncio.Queue[UserEventDTO], Callable[[], None]]:
        """Return a (queue, unsubscribe) pair.

        The caller MUST call the returned ``unsubscribe`` callable from a
        ``try/finally`` to avoid leaking the queue into ``_subscribers``.

        Queue.get() is a plain coroutine that works safely with
        asyncio.wait_for, unlike async_generator.__anext__ on Python 3.13+.
        """
        self._ensure_listener()
        q: asyncio.Queue[UserEventDTO] = asyncio.Queue()
        self._subscribers.setdefault(user_id, set()).add(q)

        def unsubscribe() -> None:
            bucket = self._subscribers.get(user_id)
            if bucket is not None:
                bucket.discard(q)
                if not bucket:
                    del self._subscribers[user_id]

        return q, unsubscribe
