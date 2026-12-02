"""The tool stub is valid Python and only names whitelisted tools."""

from __future__ import annotations

import ast
from types import SimpleNamespace

import pytest

from cubeplex.services.codemode_stubs import render_tools_pyi, stub_path
from cubeplex.services.codemode_sync import (
    deferred_tool_entries,
    sync_tools_stub,
    tools_from_registry,
)


def test_stub_path_is_the_workspace_file() -> None:
    assert stub_path() == "/workspace/.codemode/tools.pyi"


def test_stub_renders_whitelisted_signatures_and_skips_the_rest() -> None:
    source = render_tools_pyi(
        [
            {
                "name": "read",
                "description": 'Read a file. """quoted"""',
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "Absolute path."},
                        "limit": {"type": "integer"},
                    },
                    "required": ["path"],
                },
            },
            {
                "name": "linear__list-issues",
                "description": "List issues.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "team": {"type": "string", "enum": ["CORE", "WEB"]},
                        "done": {"type": "boolean"},
                    },
                    "required": ["team"],
                },
            },
            {"name": "execute", "description": "Not allowed.", "parameters": {}},
            {"name": "bad__slug__tool", "description": "Not a legal MCP name.", "parameters": {}},
            {"name": "class", "description": "A keyword, not a callable.", "parameters": {}},
        ]
    )

    tree = ast.parse(source)
    cls = next(node for node in tree.body if isinstance(node, ast.ClassDef))
    names = [node.name for node in cls.body if isinstance(node, ast.FunctionDef)]
    assert names == ["read"]
    assert "tools: _Tools" in source
    assert '# tools["linear__list-issues"](' in source
    assert "def read(" not in source.split("class _Tools", 1)[0]
    assert "execute" not in source
    assert "quoted" in source
    assert '"""quoted"""' not in source
    assert 'team: "CORE" | "WEB"' in source
    assert "limit: int | None = ..." in source


def test_empty_catalog_still_parses() -> None:
    source = render_tools_pyi([])
    ast.parse(source)
    assert "_no_tools_available" in source


def test_registry_entries_use_the_describe_schema() -> None:
    # parameters is a mapping here, not a model class, matching a test double.
    registry = SimpleNamespace(
        flat_tools=[
            SimpleNamespace(name="read", description="Read.", parameters={"type": "object"}),
            SimpleNamespace(name="execute", description="Blocked.", parameters={}),
        ]
    )
    described = tools_from_registry(registry)
    assert [item["name"] for item in described] == ["read"]
    assert described[0]["parameters"] == {"type": "object"}


def test_deferred_groups_contribute_names_without_schemas() -> None:
    group = SimpleNamespace(
        description="Linear.",
        tool_names=["linear__list_issues", "execute"],
    )
    entries = deferred_tool_entries([group])
    assert entries == [{"name": "linear__list_issues", "description": "Linear.", "parameters": {}}]


@pytest.mark.asyncio
async def test_sync_uploads_the_stub_once_per_call() -> None:
    uploaded: list[tuple[str, bytes]] = []

    class _Sandbox:
        async def upload(self, files: list[tuple[str, bytes]]) -> None:
            uploaded.extend(files)

    await sync_tools_stub(
        _Sandbox(),  # type: ignore[arg-type]
        [{"name": "datetime", "description": "Now.", "parameters": {}}],
    )
    path, payload = uploaded[0]
    assert path == "/workspace/.codemode/tools.pyi"
    assert "def datetime(self," in payload.decode()


def test_sdk_method_names_are_not_declared_as_attributes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A name that collides with an SDK method is a subscript call, not an attribute."""
    monkeypatch.setattr(
        "cubeplex.services.codemode_stubs.tool_allowed", lambda name: name in {"datetime", "call"}
    )
    source = render_tools_pyi(
        [
            {"name": "datetime", "description": "Allowed native tool.", "parameters": {}},
            {"name": "call", "description": "Shadowed by tools.call.", "parameters": {}},
        ]
    )
    tree = ast.parse(source)
    cls = next(node for node in tree.body if isinstance(node, ast.ClassDef))
    names = [node.name for node in cls.body if isinstance(node, ast.FunctionDef)]
    assert names == ["datetime"]
    assert 'tools["call"]' in source
