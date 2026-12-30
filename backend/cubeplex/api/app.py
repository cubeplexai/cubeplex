"""FastAPI Application Factory

Creates and configures the FastAPI application with:
- Lifespan management (startup/shutdown)
- Middleware configuration
- Router registration
- Error handling
"""

import asyncio
import os
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI
from loguru import logger
from redis.asyncio import Redis

from cubeplex.credentials.encryption import FernetBackend
from cubeplex.utils import log

_MIN_AUTH_SECRET_LENGTH = 32
_AUTH_SECRET_PLACEHOLDERS = {"replace_me", "use env"}


def validate_auth_secrets() -> None:
    """Reject unsafe signing secrets before the application accepts requests."""
    if os.getenv("ENV_FOR_DYNACONF", "development").lower() in {"test", "testing"}:
        return

    from cubeplex.config import config

    for setting, env_var in (
        ("auth.jwt_secret", "CUBEPLEX_AUTH__JWT_SECRET"),
        ("auth.csrf_secret", "CUBEPLEX_AUTH__CSRF_SECRET"),
    ):
        raw_secret = config.get(setting)
        secret = str(raw_secret).strip() if raw_secret is not None else ""
        normalized_secret = secret.lower()
        if not secret:
            raise RuntimeError(f"{env_var} is required")
        if (
            normalized_secret.startswith("change_me")
            or normalized_secret in _AUTH_SECRET_PLACEHOLDERS
        ):
            raise RuntimeError(f"{env_var} must not use a placeholder value")
        if len(secret) < _MIN_AUTH_SECRET_LENGTH:
            raise RuntimeError(
                f"{env_var} must be at least {_MIN_AUTH_SECRET_LENGTH} characters long"
            )


def validate_sandbox_config() -> None:
    """Validate sandbox master toggle and the active default provider configuration."""
    from cubeplex.config import config, get_command_default_timeout_seconds
    from cubeplex.sandbox.registry import get_provider_registry

    if config.get("sandbox.enabled") is not True:
        raise RuntimeError("CUBEPLEX_SANDBOX__ENABLED must be true")

    get_provider_registry().default().validate_config()
    get_command_default_timeout_seconds()


def _build_encryption_backend() -> FernetBackend:
    """Build the process-wide credential vault encryption backend."""
    from cubeplex.config import config
    from cubeplex.credentials.encryption import FernetBackend
    from cubeplex.credentials.keys import parse_vault_keys

    raw_key = os.getenv("CUBEPLEX_AUTH__VAULT_KEY") or config.get("auth.vault_key")
    if not raw_key or not str(raw_key).strip():
        raise RuntimeError(
            "CUBEPLEX_AUTH__VAULT_KEY is required. Generate one with: "
            'python -c "from cryptography.fernet import Fernet; '
            'print(Fernet.generate_key().decode())"'
        )

    return FernetBackend(parse_vault_keys(str(raw_key)))


def _build_mcp_user_token_signer() -> Any:
    """Build the process-wide MCP passthrough token signer."""
    from cubeplex.mcp.dependencies import build_user_token_signer

    return build_user_token_signer()


async def _stop_sandbox_background_tasks(
    background_task_coordinator: Any | None,
    delivery_task: asyncio.Task[None] | None,
    cleanup_task: asyncio.Task[None] | None,
) -> None:
    """Stop lease renewal and cleanup together before draining agent runs."""
    tasks = (
        (delivery_task, "Background task delivery coordinator"),
        (cleanup_task, "Sandbox cleanup loop"),
    )
    for task, _label in tasks:
        if task is not None:
            task.cancel()
    for task, label in tasks:
        if task is None:
            continue
        try:
            await task
        except asyncio.CancelledError:
            pass
        logger.info("{} stopped", label)
    if background_task_coordinator is not None:
        await background_task_coordinator.stop()
        logger.info("Background task coordinator stopped")


@asynccontextmanager
async def lifespan(_app: FastAPI):  # type: ignore
    """
    Application lifespan manager.
    Handles startup and shutdown events.
    """
    # ==================== Startup ====================
    log.init()
    logger.info("Application starting up")
    validate_auth_secrets()
    validate_sandbox_config()
    _app.state.encryption_backend = _build_encryption_backend()
    _app.state.mcp_user_token_signer = _build_mcp_user_token_signer()

    # Build the process-level cubeloop Tracer once (None when tracing is disabled
    # or unavailable). Each run attaches/detaches it via cubeloop.tracing.trace;
    # it is shut down in the shutdown phase below.
    from cubeplex.agents.tracing import build_tracer

    _app.state.tracer = build_tracer()

    from cubeplex.audit.sink import NoOpAuditSink

    _app.state.audit_sink = NoOpAuditSink()

    # NOTE: we deliberately do NOT install signal handlers here. Uvicorn's
    # own SIGTERM / SIGINT handlers trigger graceful shutdown, which awaits
    # this lifespan's shutdown phase below. Drain happens there. Installing
    # our own handlers via loop.add_signal_handler shadowed uvicorn's
    # handlers and prevented the shutdown sequence from ever firing — the
    # process would log "entering drain mode" and then sit forever because
    # uvicorn never learned the signal arrived.
    #
    # Double Ctrl-C in dev: uvicorn already handles this natively
    # (the second SIGINT flips force_exit and tears the server down).

    # Bind plugin registry; mount AuthProvider routers.
    from typing import cast

    from cubeplex.plugins import ensure_registry_bound, get_registry
    from cubeplex.plugins.protocols import AdminPanelExtension, RouteExtension
    from cubeplex.plugins.protocols import AuthProvider as _AuthProvider

    # Single entry point shared with the test fixtures: EE registers (once it
    # exists), then CE defaults fill the empty slots. See plugins/__init__.py.
    ensure_registry_bound()
    _reg = get_registry()
    _auth_provider = _reg.get_auth_provider()
    assert isinstance(_auth_provider, _AuthProvider)
    _auth_routers = _auth_provider.get_auth_routers()
    for _auth_router in _auth_routers:
        _app.include_router(_auth_router, prefix="/api/v1")
    logger.info("Mounted {} AuthProvider router(s)", len(_auth_routers))

    # Mount the admin-extensions manifest endpoint + each extension's router/static.
    from fastapi.staticfiles import StaticFiles

    from cubeplex.api.routes.v1 import admin_extensions

    _app.include_router(admin_extensions.router, prefix="/api/v1")

    for _ext_obj in _reg.get_admin_panel_extensions():
        _ext = cast(AdminPanelExtension, _ext_obj)
        _plugin_name = type(_ext).__module__.split(".")[0]
        _ext_router = _ext.get_router()
        if _ext_router is not None:
            _app.include_router(
                _ext_router,
                prefix=f"/api/v1/admin/_extensions/{_plugin_name}",
            )
        _ext_static = _ext.get_static_path()
        if _ext_static is not None:
            _app.mount(
                f"/api/v1/admin/_extensions/{_plugin_name}/static",
                StaticFiles(directory=str(_ext_static)),
            )
    logger.info(
        "Mounted {} AdminPanelExtension(s)",
        len(_reg.get_admin_panel_extensions()),
    )

    # Routers that belong outside the admin surface — see RouteExtension. The
    # reserved /_extensions/ namespace is what keeps an extension from shadowing
    # a core path.
    for _route_ext_obj in _reg.get_route_extensions():
        _route_ext = cast(RouteExtension, _route_ext_obj)
        _route_ext_router = _route_ext.get_router()
        if _route_ext_router is not None:
            _pkg = type(_route_ext).__module__.split(".")[0]
            _app.include_router(_route_ext_router, prefix=f"/api/v1/_extensions/{_pkg}")
    logger.info("Mounted {} RouteExtension(s)", len(_reg.get_route_extensions()))

    # No worker or queue consumer may start until every legacy lifecycle row
    # has a public task/event identity. This is the single-writer cutover gate.
    from cubeplex.db.engine import async_session_maker as _cutover_session_maker
    from cubeplex.services.background_task_cutover import require_background_task_cutover

    async with _cutover_session_maker() as _cutover_session:
        await require_background_task_cutover(_cutover_session)
    logger.info("Background task lifecycle cutover verified")

    # MCP tools are assembled per agent run from DB-backed catalog/installs;
    # the legacy global registry loader was removed in M2.

    redis_client: Redis | None = None
    run_manager = None
    try:
        redis_factory = getattr(_app.state, "redis_factory", None)
        if redis_factory is not None:
            redis_client = redis_factory()
        else:
            from cubeplex.config import config

            redis_client = Redis.from_url(
                config.get("redis.url", "redis://localhost:6379/0"),
                decode_responses=True,
                max_connections=config.get("redis.max_connections", 64),
                socket_timeout=config.get("redis.socket_timeout_seconds", 10),
                socket_connect_timeout=config.get("redis.socket_connect_timeout_seconds", 5),
                socket_keepalive=config.get("redis.socket_keepalive", True),
                health_check_interval=config.get("redis.health_check_interval_seconds", 30),
                retry_on_timeout=config.get("redis.retry_on_timeout", True),
            )
        ping_result = redis_client.ping()
        if isinstance(ping_result, Awaitable):
            await ping_result
        _app.state.redis = redis_client

        # Share the client with non-route code (parsers/dedup, filebox) via
        # the module-level accessor. Same client object, no second connection.
        import os

        from cubeplex.cache import set_redis as _set_shared_redis
        from cubeplex.config import config
        from cubeplex.streams.run_manager import RunManager

        base_prefix = config.get("redis.key_prefix", "cubeplex")
        env_name = os.getenv("ENV_FOR_DYNACONF", "development")
        _app.state.redis_key_prefix = f"{base_prefix}:{env_name}"
        _set_shared_redis(redis_client, key_prefix=_app.state.redis_key_prefix)
        run_manager = RunManager(
            app=_app,
            redis=redis_client,
            key_prefix=_app.state.redis_key_prefix,
            run_event_ttl_seconds=config.get("streaming.run_event_ttl_seconds", 43200),
            run_stream_max_events=config.get("streaming.run_stream_max_events", 1000000),
        )
        _app.state.run_manager = run_manager
        from cubeplex.desktop.registry import DesktopDeviceRouter
        from cubeplex.services.user_event_bus import UserEventBus

        _app.state.user_event_bus = UserEventBus(
            redis=redis_client,
            key_prefix=_app.state.redis_key_prefix,
        )
        await _app.state.user_event_bus.start()
        _app.state.desktop_device_router = DesktopDeviceRouter(
            redis=redis_client,
            key_prefix=_app.state.redis_key_prefix,
        )
        await run_manager.start_control_listeners()
        from sqlalchemy.ext.asyncio import AsyncSession

        from cubeplex.config import config as _sched_cfg
        from cubeplex.llm.snapshot import LLMSnapshot, load_llm_snapshot
        from cubeplex.schedules.poller import ScheduledTaskPoller

        async def _load_schedule_snapshot(session: AsyncSession, org_id: str) -> LLMSnapshot:
            return await load_llm_snapshot(session, org_id, _app.state.encryption_backend)

        poller = ScheduledTaskPoller(
            run_manager=run_manager,
            load_execution_snapshot=_load_schedule_snapshot,
            poll_interval_seconds=float(
                _sched_cfg.get("scheduled_tasks.poll_interval_seconds", 15.0)
            ),
            misfire_grace_seconds=int(_sched_cfg.get("scheduled_tasks.misfire_grace_seconds", 300)),
            claim_timeout_seconds=int(_sched_cfg.get("scheduled_tasks.claim_timeout_seconds", 120)),
            max_claims=int(_sched_cfg.get("scheduled_tasks.max_claims", 3)),
            busy_retry_delay_seconds=int(
                _sched_cfg.get("scheduled_tasks.busy_retry_delay_seconds", 300)
            ),
            max_busy_retries=int(_sched_cfg.get("scheduled_tasks.max_busy_retries", 3)),
        )
        poller.start()
        _app.state.scheduled_task_poller = poller

        import cubeplex.db as _trigger_db
        from cubeplex.triggers.pipeline import TriggerPipeline
        from cubeplex.triggers.worker import TriggerEventWorker

        _trigger_session_maker = _trigger_db.async_session_maker
        trigger_worker = TriggerEventWorker(
            session_maker=_trigger_session_maker,
            pipeline=TriggerPipeline(
                run_manager=run_manager,
                session_maker=_trigger_session_maker,
                load_execution_snapshot=_load_schedule_snapshot,
            ),
        )
        trigger_worker.start()
        _app.state.trigger_event_worker = trigger_worker

        # ---- IM connectors: queue worker + long-connection clients (#149) ----
        from cubeplex.im import runtime as _im_runtime

        await _im_runtime.start(_app, run_manager)

        logger.info(
            "Redis streaming runtime initialized (prefix={})",
            _app.state.redis_key_prefix,
        )
    except Exception as e:
        logger.error("Failed to initialize Redis streaming runtime: {}", str(e))
        raise

    # Discover file parser plugins (text / notebook / docling)
    try:
        from cubeplex.parsers import get_parser_registry

        await get_parser_registry().discover()
        logger.info("Parser registry initialized")
    except Exception as e:
        logger.error("Failed to initialize parser registry: {}", str(e))
        raise

    # Sandbox execution is a required capability. Startup must fail rather than
    # expose a chat-only instance if its manager cannot be initialized.
    from cubeplex.config import config
    from cubeplex.db.engine import async_session_maker
    from cubeplex.sandbox.cleanup import sandbox_cleanup_loop
    from cubeplex.sandbox.manager import init_sandbox_manager

    manager = init_sandbox_manager(
        async_session_maker,
        _app.state.encryption_backend,
    )
    logger.info("SandboxManager initialized")
    cleanup_interval = config.get("sandbox.cleanup_interval", 60)
    cleanup_task = asyncio.create_task(sandbox_cleanup_loop(manager, interval=cleanup_interval))
    logger.info("Sandbox cleanup loop started")
    from cubeplex.services.background_task_coordinator import (
        BackgroundTaskCoordinator,
        resolve_foreground_checkpoint,
    )
    from cubeplex.services.background_task_delivery import BackgroundTaskDeliveryCoordinator

    assert run_manager is not None and redis_client is not None

    async def _resolve_foreground(task: Any) -> Any:
        return await resolve_foreground_checkpoint(
            task,
            redis=redis_client,
            redis_key_prefix=_app.state.redis_key_prefix,
        )

    background_task_coordinator = BackgroundTaskCoordinator(
        async_session_maker,
        manager,
        resolve_foreground=_resolve_foreground,
    )

    delivery_coordinator = BackgroundTaskDeliveryCoordinator(
        async_session_maker,
        run_manager=run_manager,
        redis=redis_client,
        redis_key_prefix=_app.state.redis_key_prefix,
    )

    async def _deliver_background_tasks() -> None:
        from datetime import UTC, datetime, timedelta

        while True:
            try:
                now = datetime.now(UTC)
                await delivery_coordinator.deliver_once(
                    now=now,
                    lease_until=now + timedelta(seconds=15),
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("background task delivery tick failed")
            await asyncio.sleep(5)

    delivery_task: asyncio.Task[None] | None = None

    # Seed preinstalled skills into the global catalog (idempotent, lock-guarded).
    try:
        from pathlib import Path

        from cubeplex.config import backend_dir, config
        from cubeplex.db.engine import async_session_maker
        from cubeplex.seeders import seed_preinstalled_skills

        preinstalled_rel = config.get("skills.preinstalled_dir", "skills/preinstalled")
        preinstalled_dir = Path(backend_dir) / preinstalled_rel
        async with async_session_maker() as seed_session:
            await seed_preinstalled_skills(
                preinstalled_dir=preinstalled_dir,
                db_session=seed_session,
                redis=redis_client,
            )
        logger.info("Preinstalled skill seed step completed")
    except Exception as e:
        logger.warning("Failed to seed preinstalled skills: {}", str(e))

    # Seed system providers from config.yaml (idempotent).
    try:
        from cubeplex.db import async_session_maker
        from cubeplex.seeders import seed_system_providers_from_config

        async with async_session_maker() as seed_session:
            await seed_system_providers_from_config(seed_session, _app.state.encryption_backend)
        logger.info("System provider seed step completed")
    except Exception as e:
        logger.warning("Failed to seed system providers: {}", str(e))

    # Seed system model_presets from config.yaml (idempotent). Deliberately NOT wrapped
    # in a warn-and-continue try/except like the step above: an invalid llm.model_presets
    # (e.g. a partial tiers map) previously left the app healthy but with no presets
    # seeded at all, so every chat message failed at runtime with no_default_preset
    # instead of the deployment failing fast where the bad config actually is.
    from cubeplex.db import async_session_maker
    from cubeplex.seeders.provider_seeder import seed_model_presets_from_config

    async with async_session_maker() as seed_session:
        await seed_model_presets_from_config(seed_session)
    logger.info("System model_presets seed step completed")

    # Seed MCP connector templates (idempotent, lock-guarded).
    try:
        from cubeplex.db.engine import async_session_maker
        from cubeplex.seeders import seed_mcp_templates

        async with async_session_maker() as seed_session:
            await seed_mcp_templates(
                db_session=seed_session,
                backend=_app.state.encryption_backend,
                redis=redis_client,
            )
        logger.info("MCP template seed step completed")
    except Exception as e:
        logger.warning("Failed to seed MCP templates: {}", str(e))

    # M7: orphan attachment reaper
    from cubeplex.config import config
    from cubeplex.services.attachments import cleanup_orphan_attachments

    _attachment_cleanup_task: asyncio.Task[None] | None = None

    async def _attachment_cleanup_loop() -> None:
        interval = int(config.get("attachments.cleanup_interval_seconds", 300))
        while True:
            try:
                await cleanup_orphan_attachments()
            except Exception as exc:  # noqa: BLE001
                logger.warning("attachment cleanup failed: {}", exc)
            await asyncio.sleep(interval)

    _attachment_cleanup_task = asyncio.create_task(
        _attachment_cleanup_loop(), name="attachment-cleanup"
    )

    # Mode consistency check: refuse single_tenant if DB has >1 orgs
    mode = getattr(_app.state, "deployment_mode", "single_tenant")
    if mode == "single_tenant":
        from sqlalchemy import func, select

        from cubeplex.db import async_session_maker
        from cubeplex.models import Organization

        async with async_session_maker() as _session:
            _count = (
                await _session.execute(select(func.count()).select_from(Organization))
            ).scalar_one()
        if int(_count) > 1:
            from cubeplex.plugins.license import FEATURE_MULTI_ORG, has_feature

            if not has_feature(FEATURE_MULTI_ORG):
                raise RuntimeError(
                    f"single_tenant requires exactly 0 or 1 orgs in DB; found "
                    f"{int(_count)}. Multiple orgs need an EE license with the "
                    "multi_org feature. Install a license key, switch to "
                    "multi_tenant, or clean up the DB before starting."
                )

    # SSO configured with nothing to serve it strands that org; log it rather
    # than refusing to boot. See report_unserviceable_sso for why.
    from cubeplex.auth.external_login import report_unserviceable_sso
    from cubeplex.db import async_session_maker as _sso_session_maker

    async with _sso_session_maker() as _sso_session:
        await report_unserviceable_sso(_sso_session)

    # Egress exchange mTLS listener (production only). Served on its own port so
    # the per-sandbox client-cert identity cannot be reached via the public API.
    _egress_listener = None
    from cubeplex.config import config as _egress_cfg

    _egress_auth = dict(_egress_cfg.get("egress_exchange.auth", {}) or {})
    if _egress_auth.get("mode", "mtls") == "mtls":
        _lst = dict(_egress_cfg.get("egress_exchange.listener", {}) or {})
        if _lst.get("enabled", False):
            from cubeplex.sandbox_env.exchange_listener import (
                ExchangeListener,
                build_exchange_app,
            )

            _exchange_app = build_exchange_app(
                encryption_backend=_app.state.encryption_backend,
                authenticator=_app.state.sidecar_authenticator,
                redis=_app.state.redis,
                redis_key_prefix=_app.state.redis_key_prefix,
                mcp_user_token_signer=_app.state.mcp_user_token_signer,
                tracer=_app.state.tracer,
            )
            _egress_listener = ExchangeListener(
                _exchange_app,
                host=_lst.get("host", "0.0.0.0"),
                port=int(_lst["port"]),
                certfile=_lst["certfile"],
                keyfile=_lst["keyfile"],
                ca_certs=_lst["ca_certs"],
            )
            await _egress_listener.start()
    _app.state._egress_listener = _egress_listener

    # Conversation-search embedding provider + worker. Owns the three-way dim
    # check (schema ↔ config ↔ provider). Best-effort: failures leave
    # app.state.embedding_provider as None and the search route returns 503.
    from cubeplex.services.conversation_search.startup import start_search_subsystem

    await start_search_subsystem(_app)

    from cubeplex.streams.recovery import recover_stranded_runs

    await recover_stranded_runs(redis_client, prefix=_app.state.redis_key_prefix)

    # Warm the process-wide cubeloop checkpointer pool so the first send
    # doesn't pay the pool-open round trips. Best-effort: on failure the
    # first shared_checkpointer() call retries the open.
    from cubeplex.agents.checkpointer import get_shared_checkpointer

    try:
        await get_shared_checkpointer()
    except Exception as exc:
        logger.warning("Shared checkpointer warmup failed (will retry lazily): {}", exc)

    background_task_coordinator.start()
    logger.info("Background task coordinator started")
    delivery_task = asyncio.create_task(
        _deliver_background_tasks(),
        name="background-task-delivery",
    )
    logger.info("Background task delivery coordinator started")

    if run_manager is not None:
        run_manager.start_stop_recovery()

    yield

    # ==================== Shutdown ====================
    active_runs = len(run_manager._tasks) if run_manager is not None else 0
    logger.info(
        "Shutdown phase 1/5: entering drain mode (active_runs={})",
        active_runs,
    )
    if run_manager is not None:
        _app.state.drain_state.enter_draining()

    logger.info("Shutdown phase 2/5: stopping background services and connectors")
    if run_manager is not None:
        await run_manager.stop_stop_recovery()
    _user_event_bus = getattr(_app.state, "user_event_bus", None)
    if _user_event_bus is not None:
        await _user_event_bus.stop()
    await _stop_sandbox_background_tasks(
        background_task_coordinator,
        delivery_task,
        cleanup_task,
    )
    from cubeplex.services.conversation_search.startup import stop_search_subsystem

    await stop_search_subsystem(_app)
    _egress_listener = getattr(_app.state, "_egress_listener", None)
    if _egress_listener is not None:
        await _egress_listener.stop()
    if _attachment_cleanup_task is not None:
        _attachment_cleanup_task.cancel()
        try:
            await _attachment_cleanup_task
        except asyncio.CancelledError:
            pass
    if run_manager is not None:
        from cubeplex.config import config as _lifecycle_config
        from cubeplex.schedules.poller import ScheduledTaskPoller as _ScheduledTaskPoller

        _shutdown_poller: _ScheduledTaskPoller | None = getattr(
            _app.state, "scheduled_task_poller", None
        )
        if _shutdown_poller is not None:
            await _shutdown_poller.stop()
        from cubeplex.triggers.worker import TriggerEventWorker as _TriggerEventWorker

        _trigger_worker: _TriggerEventWorker | None = getattr(
            _app.state, "trigger_event_worker", None
        )
        if _trigger_worker is not None:
            await _trigger_worker.stop()
        from cubeplex.im import runtime as _im_runtime_shutdown

        await _im_runtime_shutdown.stop(_app)
        drain_timeout = _lifecycle_config.get("lifecycle.graceful_drain_timeout_seconds", 3600)
        logger.info(
            "Shutdown phase 3/5: draining agent runs (timeout={}s, active_runs={})",
            drain_timeout,
            len(run_manager._tasks),
        )
        await run_manager.drain(timeout_seconds=float(drain_timeout))
        logger.info(
            "Shutdown phase 3/5 complete: agent run drain finished (active_runs={})",
            len(run_manager._tasks),
        )
        # Stop control listeners AFTER draining so in-flight runs can still be
        # cancelled/steered during graceful shutdown.
        await run_manager.stop_control_listeners()
    logger.info("Shutdown phase 4/5: closing tracing and data connections")
    tracer = getattr(_app.state, "tracer", None)
    if tracer is not None:
        try:
            await tracer.shutdown()
        except Exception as exc:  # tracing teardown must never break shutdown
            logger.warning("Tracer shutdown failed: {}", exc)
    from cubeplex.agents.checkpointer import close_shared_checkpointer

    try:
        await close_shared_checkpointer()
    except Exception as exc:
        logger.warning("Shared checkpointer close failed: {}", exc)
    if redis_client is not None:
        await redis_client.aclose()
    mcp_oauth_http_client = getattr(_app.state, "_mcp_oauth_http_client", None)
    if mcp_oauth_http_client is not None:
        await mcp_oauth_http_client.aclose()
    from cubeplex.sandbox.registry import get_provider_registry

    try:
        await get_provider_registry().aclose()
    except Exception as exc:
        logger.warning("Provider registry close failed: {}", exc)
    logger.info("Shutdown phase 5/5: application shutdown complete")
    log.shutdown()


def create_app(
    sandbox_factory: Callable[[], Any] | None = None,
    redis_factory: Callable[[], Redis] | None = None,
) -> FastAPI:
    """
    Create and configure the FastAPI application.

    Args:
        sandbox_factory: Optional factory for dependency injection (testing).
        redis_factory: Optional factory for dependency injection (testing).

    Returns:
        Configured FastAPI application instance
    """
    app = FastAPI(
        title="CubePlex API",
        description="AI Agent System Backend",
        version="0.12.0",
        lifespan=lifespan,
    )

    # Store DI factories for route handlers
    app.state.sandbox_factory = sandbox_factory
    app.state.redis_factory = redis_factory

    # Read deployment mode from config
    from cubeplex.config import config as _cubeplex_config

    _mode = str(_cubeplex_config.get("deployment.mode", "single_tenant")).lower()
    if _mode not in ("single_tenant", "multi_tenant"):
        raise RuntimeError(
            f"Invalid deployment.mode={_mode!r}; must be 'single_tenant' or 'multi_tenant'"
        )
    app.state.deployment_mode = _mode

    # Drain state must be created before middleware registration so the
    # DrainMiddleware can capture the same instance the lifespan + signal
    # handlers will write to (add_middleware runs at construction time,
    # before the lifespan starts).
    from cubeplex.lifecycle.drain import DrainState

    app.state.drain_state = DrainState()

    # Register middleware
    from cubeplex.api.middleware.access_log import AccessLogMiddleware
    from cubeplex.api.middleware.cancellation import CancellationMiddleware
    from cubeplex.api.middleware.csrf import CSRFMiddleware
    from cubeplex.api.middleware.drain import DrainMiddleware
    from cubeplex.api.middleware.rate_limit import limiter
    from cubeplex.api.middleware.user_identity import UserIdentityMiddleware
    from cubeplex.config import config

    app.add_middleware(CancellationMiddleware)
    app.add_middleware(UserIdentityMiddleware)
    app.add_middleware(CSRFMiddleware)
    # A draining server refuses new runs before any other middleware does work.
    app.add_middleware(DrainMiddleware, drain_state=app.state.drain_state)
    # Registered last → outermost on the request path, so it times the full
    # request and logs even drain-rejected (503) responses. Gated by config.
    if config.get("logging.access_log", True):
        app.add_middleware(AccessLogMiddleware)

    from cubeplex.metrics import ConnectionMetricsMiddleware, instrumentator

    instrumentator.instrument(app)
    app.add_middleware(ConnectionMetricsMiddleware)

    # Wire slowapi limiter into app state + exception handler
    from slowapi import _rate_limit_exceeded_handler
    from slowapi.errors import RateLimitExceeded

    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)  # type: ignore[arg-type]

    # Register exception handlers
    from cubeplex.api.exceptions import register_exception_handlers

    register_exception_handlers(app)

    # Register routers
    from cubeplex.api.routes.v1 import (
        admin_llm,
        admin_mcp,
        admin_members,
        admin_model_presets,
        admin_providers,
        admin_router,
        admin_sandbox_env,
        admin_sandbox_policy,
        admin_sandboxes,
        admin_skill_registries,
        admin_skills,
        admin_traces,
        artifacts_router,
        attachments_router,
        auth_desktop_router,
        background_tasks_router,
        conversation_search_router,
        conversations_router,
        creations_router,
        desktop_bridge_ws_router,
        mcp_oauth,
        me_api_keys_router,
        me_desktop_devices_router,
        memory_router,
        model_presets,
        onboarding,
        presented_files_router,
        public_artifacts,
        public_attachments,
        shares,
        system,
        trigger_ingest,
        user_events_router,
        workspaces_router,
        ws_artifacts_router,
        ws_browser,
        ws_mcp,
        ws_members,
        ws_sandbox,
        ws_sandbox_env,
        ws_sandboxes,
        ws_scheduled_tasks,
        ws_settings,
        ws_skills,
        ws_topics,
        ws_triggers,
    )
    from cubeplex.api.routes.v1 import avatars as avatars_routes
    from cubeplex.api.routes.v1 import org_info as org_info_routes
    from cubeplex.api.routes.v1 import (
        org_invites as org_invites_routes,
    )
    from cubeplex.api.routes.v1 import (
        social_login as social_login_routes,
    )

    app.include_router(system.router, prefix="/api/v1")
    app.include_router(onboarding.router, prefix="/api/v1")
    app.include_router(workspaces_router, prefix="/api/v1")
    # Search router goes first: it owns `/conversations/search`, while the
    # conversations router declares `/conversations/{conversation_id}` which
    # would otherwise swallow the literal `search` segment as an ID and 404.
    app.include_router(conversation_search_router, prefix="/api/v1")
    app.include_router(conversations_router, prefix="/api/v1")
    app.include_router(creations_router, prefix="/api/v1")
    app.include_router(background_tasks_router, prefix="/api/v1")
    app.include_router(artifacts_router, prefix="/api/v1")
    app.include_router(ws_artifacts_router, prefix="/api/v1")
    app.include_router(public_artifacts.router, prefix="/api/v1")
    app.include_router(public_attachments.router, prefix="/api/v1")
    app.include_router(avatars_routes.router, prefix="/api/v1")
    app.include_router(shares.router, prefix="/api/v1")
    app.include_router(social_login_routes.router, prefix="/api/v1")
    app.include_router(org_info_routes.router, prefix="/api/v1")
    from cubeplex.api.routes.v1 import admin_im, artifact_share, im_ingress, im_link, ws_im

    app.include_router(artifact_share.router, prefix="/api/v1")
    app.include_router(im_ingress.router, prefix="/api/v1")
    app.include_router(ws_im.router, prefix="/api/v1")
    app.include_router(ws_topics.router, prefix="/api/v1")
    app.include_router(admin_im.router, prefix="/api/v1")
    app.include_router(im_link.router, prefix="/api/v1")
    app.include_router(attachments_router, prefix="/api/v1")
    app.include_router(presented_files_router, prefix="/api/v1")
    app.include_router(memory_router, prefix="/api/v1")
    app.include_router(me_api_keys_router, prefix="/api/v1")
    app.include_router(auth_desktop_router, prefix="/api/v1")
    app.include_router(me_desktop_devices_router, prefix="/api/v1")
    app.include_router(desktop_bridge_ws_router, prefix="/api/v1")
    app.include_router(user_events_router, prefix="/api/v1")
    app.include_router(org_invites_routes.router, prefix="/api/v1")
    app.include_router(admin_router, prefix="/api/v1")
    app.include_router(admin_members.router, prefix="/api/v1")
    app.include_router(admin_mcp.router, prefix="/api/v1")
    app.include_router(admin_sandbox_env.router, prefix="/api/v1")
    app.include_router(admin_sandbox_policy.router, prefix="/api/v1")
    app.include_router(admin_sandboxes.router, prefix="/api/v1")
    app.include_router(mcp_oauth.oauth_callback_router, prefix="/api/v1")
    app.include_router(admin_skill_registries.router, prefix="/api/v1")
    app.include_router(admin_skills.router, prefix="/api/v1")
    app.include_router(admin_skills.bindings_router, prefix="/api/v1")
    app.include_router(ws_mcp.router, prefix="/api/v1")
    app.include_router(ws_sandbox.router, prefix="/api/v1")
    app.include_router(ws_sandbox_env.router, prefix="/api/v1")
    app.include_router(ws_sandboxes.router, prefix="/api/v1")
    app.include_router(ws_scheduled_tasks.router, prefix="/api/v1")
    app.include_router(ws_members.router, prefix="/api/v1")
    app.include_router(ws_settings.router, prefix="/api/v1")
    app.include_router(admin_providers.router, prefix="/api/v1")
    app.include_router(admin_llm.router, prefix="/api/v1")
    app.include_router(admin_model_presets.router, prefix="/api/v1")
    app.include_router(admin_traces.router, prefix="/api/v1")
    app.include_router(ws_skills.router, prefix="/api/v1")
    app.include_router(ws_triggers.router, prefix="/api/v1")
    app.include_router(model_presets.router, prefix="/api/v1")
    app.include_router(trigger_ingest.router, prefix="/api/v1")
    from cubeplex.api.routes import sandbox_panel
    from cubeplex.api.routes.v1 import sandbox_share

    app.include_router(ws_browser.router, prefix="/api/v1")
    app.include_router(sandbox_share.router, prefix="/api/v1")
    # Panel reverse proxy is token-authed and mounted at root (NOT /api/v1):
    # the panel client's asset/WebSocket sub-resources carry the token in the
    # path, and it must not sit behind the frontend's /api/* rewrite (which
    # cannot proxy WebSocket).
    app.include_router(sandbox_panel.router)

    from cubeplex.api.routes.health import router as health_router

    app.include_router(health_router)

    # Internal sidecar-authenticated egress exchange endpoint.
    # The authenticator is built from config here (deployment_mode already set above)
    # so the prod guardrail fires at startup, not at request time.
    from cubeplex.api.routes import internal_egress
    from cubeplex.sandbox_env.exchange_auth import build_sidecar_authenticator

    _egress_auth_config = dict(_cubeplex_config.get("egress_exchange.auth", {}) or {})
    app.state.sidecar_authenticator = build_sidecar_authenticator(
        _egress_auth_config,
        env=_cubeplex_config.current_env,
    )
    # In dev (shared-secret) mode the exchange route is mounted on the public app
    # — there is no mTLS terminator locally. In mtls mode it is served ONLY by
    # the dedicated mTLS listener (started in the lifespan), never on the public
    # app, so the cert-bound sandbox identity cannot be bypassed via the public
    # port.
    if _egress_auth_config.get("mode", "mtls") == "dev":
        from cubeplex.api.routes import internal_context

        app.include_router(internal_egress.router, prefix="/api/v1")
        app.include_router(internal_context.router, prefix="/api/v1")

    instrumentator.expose(app, include_in_schema=False)

    return app
