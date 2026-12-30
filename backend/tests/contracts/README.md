# Terminal usage contract

Run the following from the backend environment with a local CubeLoop checkout on
the import path. The test uses the real SDK with an in-memory transport and a
synthetic creation ledger. It needs neither credentials nor an endpoint.

```sh
PYTHONPATH=/absolute/path/to/cubeloop:$PWD python -m pytest tests/contracts/terminal_usage.py
```

The explicit command is required. This cross-repository contract is separate
from the default unit suite and contains no conditional skips. The public
1319d7b1 pin lacks the terminal usage observer and loses valid usage on
failure. Against that revision, 10 of 18 cases fail. The joint candidate
must pass all 18 before it can be considered for a dependency change.

The checks cover Chat and Responses, streaming and generated results,
cancellation before and after observing usage, conflicts, and one durable
finish per attempt. Missing measurements cannot prove a zero-cost request.
No test grants billing clearance, updates previous receipts, or modifies a
dependency lock.
