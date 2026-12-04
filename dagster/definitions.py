import os
import sys
from pathlib import Path

from dagster import (
    AssetDep,
    AssetExecutionContext,
    AssetKey,
    Definitions,
    asset,
)
from dagster_dbt import (
    DbtCliResource,
    DagsterDbtTranslator,
    dbt_assets,
)

# The shared warehouse checks live at the image root (/warehouse_check.py).
# Make them importable regardless of the working directory Dagster was
# launched from, and keep the fallback for running from a source checkout.
for _candidate in ("/", str(Path(__file__).resolve().parent.parent)):
    if _candidate not in sys.path:
        sys.path.insert(0, _candidate)

from warehouse_check import (  # noqa: E402
    WAREHOUSE as DEFAULT_WAREHOUSE,
    PARQUET as DEFAULT_PARQUET,
    config_poll_interval_seconds,
    config_timeout_seconds,
    expected_rows,
    wait_for_warehouse_ready,
)


def warehouse_path() -> str:
    """Resolve the warehouse path at run time, not import time.

    Reading DUCKDB_FILE_PATH inside the asset keeps long-lived code locations
    honest if the environment is reconfigured between runs.
    """
    return os.environ.get("DUCKDB_FILE_PATH", DEFAULT_WAREHOUSE)


def parquet_path() -> str:
    """Resolve the source parquet directory at run time."""
    return os.environ.get("INPUT_FILES_PATH", DEFAULT_PARQUET)


# Paths inside the container
DBT_PROJECT_DIR = Path("/postcard_company")
DBT_PROFILES_DIR = Path("/postcard_company")  # you have profiles.yml there

# dbt CLI resource Dagster will use to run dbt
dbt_resource = DbtCliResource(
    project_dir=str(DBT_PROJECT_DIR),
    profiles_dir=str(DBT_PROFILES_DIR),
)

# dbt manifest produced by `dbt compile` or `dbt build`
MANIFEST_PATH = DBT_PROJECT_DIR / "target" / "manifest.json"


# @dbt_assets has no deps argument; dependencies on non-dbt assets are added on
# each generated AssetSpec through a translator. This makes every dbt model
# depend on the readiness gate, so a materialization cannot reach dbt while the
# warehouse file is missing, locked, or still empty.
class WarehouseReadyTranslator(DagsterDbtTranslator):
    def get_asset_spec(self, manifest, unique_id, project):
        spec = super().get_asset_spec(manifest, unique_id, project)
        existing = {dep.asset_key for dep in (spec.deps or [])}
        extra = []
        if AssetKey("warehouse_ready") not in existing:
            extra.append(AssetDep(asset=AssetKey("warehouse_ready")))
        return spec.replace_attributes(deps=[*(spec.deps or []), *extra])


@asset(
    description=(
        "Gate the dbt build on the warehouse actually being usable: the file "
        "at DUCKDB_FILE_PATH must open read-only. fact_sales must be queryable "
        "in some schema, unless the database is the pristine empty first-run "
        "file, in which case dbt is allowed to create it. A missing file, an "
        "exclusive write lock, or a populated database that still lacks "
        "fact_sales is waited on (timeout configurable, default 900 s) and "
        "fails explicitly instead of being handed to dbt to fail opaquely."
    )
)
def warehouse_ready(context: AssetExecutionContext) -> int:
    """Wait for a usable warehouse before dbt is allowed to touch it.

    Returns the fact_sales row count observed at readiness time. Raises
    TimeoutError (failing the asset with an explicit message) when the
    deadline expires. Every DuckDB connection used by the probe is closed on
    both the success and the exception path inside warehouse_check.
    """
    path = warehouse_path()
    timeout = config_timeout_seconds()
    poll_interval = config_poll_interval_seconds()
    context.log.info(
        f"waiting for warehouse {path} to open read-only and expose "
        f"fact_sales (timeout={timeout}s, poll_interval={poll_interval}s)"
    )
    rows = wait_for_warehouse_ready(
        warehouse_path=path,
        timeout=timeout,
        poll_interval=poll_interval,
        log=context.log.info,
    )
    context.log.info(f"warehouse is ready; fact_sales currently holds {rows} rows")
    return rows


@dbt_assets(manifest=MANIFEST_PATH, dagster_dbt_translator=WarehouseReadyTranslator())
def postcard_company_dbt_assets(
    context: AssetExecutionContext,
    dbt: DbtCliResource,
):
    # You can change to ["run"], ["test"], etc.
    yield from dbt.cli(["build"], context=context).stream()


@asset(
    deps=[postcard_company_dbt_assets],
    description=(
        "Reconcile the materialised warehouse with the source parquet feeds. "
        "The expected count is the three feeds (main, resellers_type1, "
        "resellers_type2) added up; the actual count is the largest fact_sales "
        "row count across any schema, using the same lookup semantics as "
        ".github/scripts/check_warehouse.py. A mismatch fails the asset."
    ),
)
def fact_sales_row_count_check(context: AssetExecutionContext) -> int:
    """Assert fact_sales has one row per source transaction.

    The schema lookup and multi-schema max are the shared implementations in
    warehouse_check, so this cannot diverge from the CI gate. Connections are
    closed on every path inside those helpers.
    """
    path = warehouse_path()
    feeds_dir = parquet_path()
    expected = expected_rows(parquet_path=feeds_dir)
    context.log.info(
        "source parquet feeds under %s hold %s transactions between them",
        feeds_dir,
        expected,
    )

    # The build just finished, so fact_sales must now exist: an empty or
    # partial warehouse here is a failure, not a bootstrap. allow_bootstrap=
    # False makes the wait time out instead of returning 0. This also absorbs
    # the race where a reader probes while the writer is still flushing the
    # WAL.
    actual = wait_for_warehouse_ready(
        warehouse_path=path,
        timeout=config_timeout_seconds(),
        poll_interval=config_poll_interval_seconds(),
        log=context.log.info,
        allow_bootstrap=False,
    )

    if actual != expected:
        # Fail loudly with both numbers; this is the signal that dbt's exit
        # code alone cannot give.
        raise RuntimeError(
            f"fact_sales row count mismatch: expected {expected:,} rows "
            f"(sum of the source parquet feeds under {feeds_dir}) but the "
            f"largest fact_sales in the warehouse at {path} holds {actual:,} rows"
        )

    context.log.info(
        "fact_sales holds %s rows, matching the %s source transactions",
        actual,
        expected,
    )
    return actual


defs = Definitions(
    assets=[
        warehouse_ready,
        postcard_company_dbt_assets,
        fact_sales_row_count_check,
    ],
    resources={"dbt": dbt_resource},
)
