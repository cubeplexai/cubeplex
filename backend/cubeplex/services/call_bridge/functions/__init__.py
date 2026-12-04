"""Bridge functions callable from supported surfaces.

Importing this package registers every function. To add a capability, add a
module here that calls ``register_function`` at import time and list it below.
"""

from cubeplex.services.call_bridge.functions import chat, llm
