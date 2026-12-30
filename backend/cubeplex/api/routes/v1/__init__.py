"""V1 API Routes

Exports all v1 API routers.
"""

from cubeplex.api.routes.v1 import (
    admin_mcp,
    admin_members,
    admin_sandbox_env,
    admin_sandbox_policy,
    admin_sandboxes,
    admin_skill_registries,
    admin_skills,
    admin_traces,
    mcp_oauth,
    public_artifacts,
    public_attachments,
    sandbox_share,
    shares,
    trigger_ingest,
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
from cubeplex.api.routes.v1.admin import router as admin_router
from cubeplex.api.routes.v1.artifacts import router as artifacts_router
from cubeplex.api.routes.v1.attachments import router as attachments_router
from cubeplex.api.routes.v1.auth import router as auth_router
from cubeplex.api.routes.v1.auth_desktop import router as auth_desktop_router
from cubeplex.api.routes.v1.background_tasks import router as background_tasks_router
from cubeplex.api.routes.v1.conversation_search import router as conversation_search_router
from cubeplex.api.routes.v1.conversations import router as conversations_router
from cubeplex.api.routes.v1.creations import router as creations_router
from cubeplex.api.routes.v1.desktop_devices import bridge_ws_router as desktop_bridge_ws_router
from cubeplex.api.routes.v1.desktop_devices import me_desktop_router as me_desktop_devices_router
from cubeplex.api.routes.v1.me_api_keys import router as me_api_keys_router
from cubeplex.api.routes.v1.memory import router as memory_router
from cubeplex.api.routes.v1.presented_files import router as presented_files_router
from cubeplex.api.routes.v1.user_events import router as user_events_router
from cubeplex.api.routes.v1.workspaces import router as workspaces_router
from cubeplex.api.routes.v1.ws_artifacts import router as ws_artifacts_router

__all__ = [
    "admin_router",
    "admin_mcp",
    "admin_members",
    "admin_sandbox_env",
    "admin_sandbox_policy",
    "admin_sandboxes",
    "admin_skill_registries",
    "admin_skills",
    "admin_traces",
    "mcp_oauth",
    "artifacts_router",
    "ws_artifacts_router",
    "attachments_router",
    "background_tasks_router",
    "presented_files_router",
    "auth_router",
    "auth_desktop_router",
    "conversation_search_router",
    "conversations_router",
    "creations_router",
    "desktop_bridge_ws_router",
    "me_desktop_devices_router",
    "me_api_keys_router",
    "memory_router",
    "user_events_router",
    "public_artifacts",
    "public_attachments",
    "sandbox_share",
    "shares",
    "trigger_ingest",
    "workspaces_router",
    "ws_browser",
    "ws_mcp",
    "ws_members",
    "ws_sandbox",
    "ws_sandbox_env",
    "ws_sandboxes",
    "ws_scheduled_tasks",
    "ws_settings",
    "ws_skills",
    "ws_topics",
    "ws_triggers",
]
