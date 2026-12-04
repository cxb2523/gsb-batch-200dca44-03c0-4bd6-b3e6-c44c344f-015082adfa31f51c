"""Shared warehouse-readiness and row-count checks.

Both the CI gate (``.github/scripts/check_warehouse.py``) and the Dagster
assets in ``dagster/definitions.py`` call into this module so there is only
one definition of:

* how the schema holding ``fact_sales`` is discovered (looked up, never
  assumed - engines do not name the schema alike, and SQLMesh exposes
  ``fact_sales`` as a view rather than a table);
* how several candidate schemas are reconciled (the largest row count wins);
* how the expected row count is derived from the three source parquet feeds.

The module is import-safe: reading the constants never touches the network or
the filesystem, so importing it cannot block a run.
"""

import os
import time

import duckdb

# Paths inside the dagster container; the same env vars the compose file
# already exports.
WAREHOUSE = os.environ.get("DUCKDB_FILE_PATH", "/shared/db/datamart.duckdb")
PARQUET = os.environ.get("INPUT_FILES_PATH", "/shared/parquet")
FEEDS = ("main", "resellers_type1", "resellers_type2")

# Readiness / reconciliation polling knobs. 900 s matches the historical
# CHECK_TIMEOUT_SECONDS default used by the CI gate.
DEFAULT_TIMEOUT_SECONDS = 900
DEFAULT_POLL_INTERVAL_SECONDS = 10


def config_timeout_seconds() -> int:
    """Timeout for the readiness wait, overridable per deployment."""
    return int(os.environ.get("WAREHOUSE_READY_TIMEOUT_SECONDS",
                              os.environ.get("CHECK_TIMEOUT_SECONDS", "900")))


def config_poll_interval_seconds() -> int:
    """Sleep between readiness probes. Kept separate from the timeout so the
    loop backs off instead of busy-waiting, and can be shortened in tests."""
    return int(os.environ.get("WAREHOUSE_READY_POLL_SECONDS", "10"))


def expected_rows(parquet_path: str = PARQUET, feeds=FEEDS) -> int:
    """Sum of the row counts of the three source parquet feeds.

    fact_sales holds one row per source transaction, so the expected count is
    the three feeds added up. Reading it off the parquet files rather than
    hardcoding it keeps the check honest when N_TRANSACTIONS changes.
    """
    con = duckdb.connect()
    try:
        return sum(
            con.execute(
                f"select count(*) from read_parquet('{parquet_path}/{feed}.parquet')"
            ).fetchone()[0]
            for feed in feeds
        )
    finally:
        con.close()


def probe_warehouse(warehouse_path: str = WAREHOUSE):
    """Single-readiness-probe, returning one of:

    * ``"locked"`` - the file could not be opened read-only (missing,
      unreadable, or held by a writer under an exclusive lock);
    * ``"empty"`` - it opened read-only but holds no user objects at all. This
      is the shipped first-run database: dbt has never built into it, so
      fact_sales cannot exist yet. It is a valid state to start a build from;
    * ``"no_table"`` - it opened and already contains user objects, but no
      schema exposes fact_sales. That is a partial/failed earlier build rather
      than a fresh start, so the caller keeps waiting;
    * an ``int`` - the largest fact_sales row count across the schemas found.

    One DuckDB connection per probe, closed on every path including errors.
    """
    try:
        con = duckdb.connect(warehouse_path, read_only=True)
    except Exception:
        return "locked"
    try:
        found = con.execute(
            "select table_schema from information_schema.tables "
            "where table_name = 'fact_sales'"
        ).fetchall()
        counts = {}
        for (schema,) in found:
            try:
                counts[schema] = con.execute(
                    f'select count(*) from "{schema}".fact_sales'
                ).fetchone()[0]
            except Exception:
                continue
        if counts:
            if len(counts) > 1:
                print(f"    found fact_sales in {counts}", flush=True)
            return max(counts.values())

        # fact_sales is absent. Tell a pristine first-run database apart from a
        # partial build by whether any non-system object exists. The system
        # schemas are present even in a brand-new empty file.
        user_objects = con.execute(
            "select count(*) from information_schema.tables "
            "where table_schema not in ('information_schema', 'pg_catalog')"
        ).fetchone()[0]
        return "empty" if user_objects == 0 else "no_table"
    except Exception:
        # A query failing mid-probe is treated like a transient lock: the
        # next probe reconnects from scratch.
        return "locked"
    finally:
        con.close()


def fact_rows(warehouse_path: str = WAREHOUSE):
    """Largest row count of any fact_sales in the warehouse, or None.

    Thin compatibility wrapper over :func:`probe_warehouse` preserving the
    None-on-not-ready contract the CI gate relies on: both a pristine empty
    database and a partial build report None, because neither has fact_sales
    rows yet. The schema is looked up rather than assumed, because the engines
    across these repos do not name it alike. information_schema covers views as
    well as tables, which matters for SQLMesh: it keeps the physical tables
    under mangled names and exposes fact_sales as a view in its virtual layer,
    so looking only at tables finds nothing even after a successful plan.

    A missing or locked file, a writer still holding it, or a model that does
    not exist yet is a "not yet" (None) rather than a failure.
    """
    probe = probe_warehouse(warehouse_path)
    return probe if isinstance(probe, int) else None


def warehouse_opens_read_only(warehouse_path: str = WAREHOUSE) -> bool:
    """True when the warehouse file can be opened read-only right now.

    Opening read-only is the probe itself: it fails when the file does not
    exist yet or when a writer holds it under an exclusive lock. The
    connection is always closed, on success and on error.
    """
    return probe_warehouse(warehouse_path) != "locked"


def wait_for_warehouse_ready(
    warehouse_path: str = WAREHOUSE,
    timeout: int = None,
    poll_interval: int = None,
    log=None,
    allow_bootstrap: bool = True,
):
    """Block until the warehouse is usable, then return its fact_sales count.

    "Usable" means the file opens read-only AND either:

    * fact_sales is queryable in some schema (its largest row count is
      returned), or
    * the database is a pristine, empty first-run file (0 is returned), which
      is the only state where fact_sales legitimately does not exist yet -
      dbt is about to create it. Disable with ``allow_bootstrap=False``.

    A missing/locked file, or a populated database that still lacks
    fact_sales, is polled until the deadline and then raises TimeoutError with
    an explicit message, so the orchestration layer fails with a readable
    reason instead of letting dbt crash against a missing or locked file.
    """
    if timeout is None:
        timeout = config_timeout_seconds()
    if poll_interval is None:
        poll_interval = config_poll_interval_seconds()

    def _log(message):
        if log is not None:
            log(message)

    deadline = time.monotonic() + timeout
    attempt = 0
    while True:
        attempt += 1
        probe = probe_warehouse(warehouse_path)
        if isinstance(probe, int):
            _log(
                f"warehouse {warehouse_path} opens read-only and fact_sales is "
                f"queryable ({probe} rows) after {attempt} probe(s)"
            )
            return probe
        if probe == "empty" and allow_bootstrap:
            _log(
                f"warehouse {warehouse_path} opens read-only and is empty "
                f"(first-run bootstrap after {attempt} probe(s)); dbt will "
                "create fact_sales"
            )
            return 0
        if probe == "locked":
            reason = "file missing, unreadable, or locked by a writer"
        elif probe == "empty":
            reason = "warehouse is empty and bootstrap was not allowed"
        else:
            reason = "fact_sales not found in any schema yet (partial build?)"
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(
                f"warehouse at {warehouse_path} was not ready after {timeout}s "
                f"({attempt} probes): {reason}"
            )
        _log(
            f"warehouse not ready ({reason}); retrying in {poll_interval}s "
            f"({int(remaining)}s before timeout)"
        )
        # Sleep no longer than the remaining deadline so the final probe
        # happens at the timeout rather than one interval past it.
        time.sleep(min(poll_interval, max(0.0, remaining)))
