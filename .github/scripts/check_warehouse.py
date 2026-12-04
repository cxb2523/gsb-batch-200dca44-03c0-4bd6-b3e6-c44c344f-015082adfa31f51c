"""Wait for the pipeline to fill the warehouse, then check what it wrote.

Meant to be piped into a container that has duckdb and the shared volume:

    docker compose exec -T <service> python - < .github/scripts/check_warehouse.py

The actual check semantics live in ``warehouse_check.py`` (copied to the root
of the dagster image) and are shared with the Dagster readiness /
reconciliation assets, so CI and the orchestrator cannot drift into two
different definitions of "the rows match".

fact_sales holds one row per source transaction, so the expected count is the
three sales feeds added up. Reading that off the parquet files rather than
hardcoding it keeps the check honest when N_TRANSACTIONS changes, and makes it
a real invariant rather than a number someone has to remember to update.
"""

import os
import sys
import time

# When piped over stdin inside the container the shared module lives at
# /warehouse_check.py; when run from a checkout it lives at the repo root.
# Try the container path first, then fall back to the repository layout.
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
for _candidate in ("/", _REPO_ROOT):
    if _candidate not in sys.path:
        sys.path.insert(0, _candidate)

from warehouse_check import (  # noqa: E402
    DEFAULT_POLL_INTERVAL_SECONDS,
    expected_rows,
    fact_rows,
)

WAREHOUSE = os.environ.get("DUCKDB_FILE_PATH", "/shared/db/datamart.duckdb")
TIMEOUT = int(os.environ.get("CHECK_TIMEOUT_SECONDS", "900"))


def main():
    want = expected_rows()
    print(f"source feeds hold {want:,} transactions between them", flush=True)

    seen = None
    deadline = time.time() + TIMEOUT
    while time.time() < deadline:
        seen = fact_rows(WAREHOUSE)
        print(
            f"  fact_sales: {seen if seen is not None else 'not built yet'}",
            flush=True,
        )
        if seen == want:
            print(f"fact_sales holds {seen:,} rows, one per source transaction")
            return 0
        time.sleep(DEFAULT_POLL_INTERVAL_SECONDS)

    print(
        f"::error::fact_sales holds {seen} rows after {TIMEOUT}s, expected {want}"
    )
    return 1


if __name__ == "__main__":
    sys.exit(main())
