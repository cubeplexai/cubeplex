"""Call workspace tools and one-shot models from a managed sandbox command.

The process must have been started by CubePlex: it reads the command id and
nonce from the environment and posts to the local egress forwarder. A shell
started any other way has neither, and every call fails closed.
"""

from cubeplex_context.llm import classify, generate
from cubeplex_context.tools import call, describe, list_tools, tools

__all__ = ["call", "classify", "describe", "generate", "list_tools", "tools"]
