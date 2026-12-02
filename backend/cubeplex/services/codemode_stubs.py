"""Type stubs for the tools a sandbox script may call.

The agent system prompt stays byte-stable: it never lists tool names. The
names and schemas live in ``/workspace/.codemode/tools.pyi``, which is
uploaded after the sandbox exists. Only the sandbox whitelist is emitted.
"""

from __future__ import annotations

import ast
import keyword
import re
from typing import Any

from cubeplex.sandbox_env.context_bridge import tool_allowed

_STUB_PATH = "/workspace/.codemode/tools.pyi"
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# Methods on cubeplex_context.tools. A tool with one of these names is only
# reachable through tools["name"](...), so the stub must not declare it as
# an attribute.
_SDK_METHODS = frozenset({"list", "describe", "call"})


def stub_path() -> str:
    return _STUB_PATH


def render_tools_pyi(tools: list[dict[str, Any]]) -> str:
    """Render a ``.pyi`` the agent can ``read``. Invalid input is skipped.

    ``tools`` entries are ``{"name", "description", "parameters"}``. Names
    outside the sandbox whitelist, or names that are not one Python
    identifier, are omitted so the file always parses.
    """
    blocks = [
        '"""Tools this sandbox command may call through cubeplex_context."""',
        "",
        "from typing import Any",
        "",
        "class _Tools:",
        '    """The object exported as ``cubeplex_context.tools``.',
        "",
        "    Call ``tools.<name>(...)``. A name that is not a Python identifier",
        '    is called with ``tools["name"](...)``. ``list``, ``describe``, and',
        "    ``call`` are SDK methods and hide a tool of the same name.",
        '    """',
        "",
    ]
    emitted = 0
    for tool in tools:
        name = str(tool.get("name", ""))
        if not tool_allowed(name):
            continue
        description = str(tool.get("description", "") or "").strip() or "No description."
        parameters = tool.get("parameters")
        if _callable_name(name) and name not in _SDK_METHODS:
            blocks.append(f"    def {name}(self, {_signature(parameters)}) -> Any:")
            blocks.append(f'        """{_docstring(description, parameters)}"""')
            blocks.append("        ...")
        else:
            # Hyphenated MCP names, and names the SDK methods shadow, are not
            # attributes. Record the call the script actually makes.
            blocks.append(f'    # tools["{name}"]({_signature(parameters)}) -> Any')
            blocks.append(f"    # {_escape_doc(description)}")
        blocks.append("")
        emitted += 1
    if emitted == 0:
        blocks.append("    def _no_tools_available(self) -> None:")
        blocks.append('        """The sandbox whitelist is empty for this command."""')
        blocks.append("        ...")
        blocks.append("")
    blocks.append("tools: _Tools")
    source = "\n".join(blocks)
    ast.parse(source)
    return source


def _callable_name(name: str) -> bool:
    return _IDENT.fullmatch(name) is not None and not keyword.iskeyword(name)


def _signature(parameters: Any) -> str:
    properties = _properties(parameters)
    required = set(_required(parameters))
    parts: list[str] = []
    for prop_name, schema in properties.items():
        if not _callable_name(prop_name):
            continue
        annotation = _annotation(schema)
        if prop_name in required:
            parts.append(f"{prop_name}: {annotation}")
        else:
            parts.append(f"{prop_name}: {annotation} | None = ...")
    parts.append("**extra: Any")
    return ", ".join(parts)


def _properties(parameters: Any) -> dict[str, Any]:
    if not isinstance(parameters, dict):
        return {}
    properties = parameters.get("properties")
    if not isinstance(properties, dict):
        return {}
    return {str(key): value for key, value in properties.items()}


def _required(parameters: Any) -> list[str]:
    if not isinstance(parameters, dict):
        return []
    required = parameters.get("required")
    if not isinstance(required, list):
        return []
    return [str(item) for item in required]


def _annotation(schema: Any) -> str:
    if not isinstance(schema, dict):
        return "Any"
    enum = schema.get("enum")
    if isinstance(enum, list) and enum and all(isinstance(item, str) for item in enum):
        return " | ".join('"' + item.replace('"', '\\"') + '"' for item in enum)
    kind = schema.get("type")
    if isinstance(kind, list):
        return " | ".join(_annotation({"type": item}) for item in kind)
    mapping = {
        "string": "str",
        "integer": "int",
        "number": "float",
        "boolean": "bool",
        "array": "list[Any]",
        "object": "dict[str, Any]",
        "null": "None",
    }
    if not isinstance(kind, str):
        return "Any"
    return mapping.get(kind, "Any")


def _docstring(description: str, parameters: Any) -> str:
    lines = [_escape_doc(description)]
    properties = _properties(parameters)
    documented = [
        (name, value)
        for name, value in properties.items()
        if isinstance(value, dict) and value.get("description")
    ]
    if documented:
        lines.append("")
        for name, value in documented:
            lines.append(f"{name}: {_escape_doc(str(value['description']))}")
    return "\n        ".join(lines)


def _escape_doc(text: str) -> str:
    return " ".join(text.replace('"""', "'''").split())
