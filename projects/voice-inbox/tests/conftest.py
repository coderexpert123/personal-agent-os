"""vi pytest conftest (account-isolation WP-17, SPEC §3.12 item 4): pins PA_HOME to a fresh
temp dir at import time, before any test module loads — the python twin of the vi TS preload.
A test's own monkeypatch.setenv("PA_HOME", …) still wins (pytest imports conftest first)."""
import os
import tempfile

os.environ["PA_HOME"] = tempfile.mkdtemp(prefix="vi-pytest-")
# Worker shells export the operator's user id; task_complete.py resolves the
# tenant from it, so a leaked value names a tenant the scratch ledger lacks.
os.environ.pop("PA_OPERATOR_USER_ID", None)
