"""Consistent per-site crawl activity overview.

The database is mocked: a fake psycopg2 connection/cursor replays scripted
rows, so no external Postgres or crawl service is required. The fake still
verifies that the overview query reads everything in ONE connection/statement
(the single-snapshot guarantee).
"""

import datetime as dt

import pytest

from db_client import SupabaseClient


JOB_COLUMNS = [
    "id",
    "site_id",
    "url",
    "status",
    "options",
    "crawl4ai_task_id",
    "pages_found",
    "pages_crawled",
    "chunks_created",
    "error",
    "started_at",
    "finished_at",
    "updated_at",
]

OVERVIEW_COLUMNS = [
    "site_id",
    "parent_n",
    "total_n",
    "id",
    "job_site_id",
    "job_url",
    "status",
    "options",
    "crawl4ai_task_id",
    "pages_found",
    "pages_crawled",
    "chunks_created",
    "error",
    "started_at",
    "finished_at",
    "updated_at",
]

COUNT_COLUMNS = ["site_id", "parent_n", "total_n"]
LATEST_JOB_COLUMNS = JOB_COLUMNS


def _job_row(site_id, job_id, status, *, started=None, finished=None, updated=None):
    updated = updated or (finished or started or dt.datetime(2026, 1, 1, tzinfo=dt.timezone.utc))
    return (
        job_id,
        site_id,
        f"https://s{site_id}.example",
        status,
        {},
        None,
        None,
        None,
        None,
        None,
        started,
        finished,
        updated,
    )


class FakeRow(tuple):
    """Tuple row that also supports column-name access (psycopg2 dict cursor style)."""

    def __new__(cls, values, columns):
        obj = super().__new__(cls, values)
        obj._mapping = dict(zip(columns, values))
        return obj

    def __getitem__(self, key):
        if isinstance(key, str):
            return self._mapping[key]
        return super().__getitem__(key)

    def get(self, key, default=None):
        return self._mapping.get(key, default)


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn
        self.description = None
        self._rows = []
        self._idx = 0

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.conn.executed_sql.append(sql)
        self.conn.executed_params.append(params)
        plan = self.conn.plan_for(sql)
        self.description = [(name,) for name in plan["columns"]]
        self._rows = [FakeRow(row, plan["columns"]) for row in plan["rows"]]
        self._idx = 0

    def fetchall(self):
        return list(self._rows)

    def fetchone(self):
        if self._idx >= len(self._rows):
            return None
        row = self._rows[self._idx]
        self._idx += 1
        return row


class FakeConnection:
    def __init__(self, plans):
        # Map of lowercase marker -> {"columns", "rows"}
        self.plans = plans
        self.executed_sql = []
        self.executed_params = []
        self.closed = False

    def cursor(self):
        return FakeCursor(self)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False

    def close(self):
        self.closed = True

    def commit(self):
        pass

    def plan_for(self, sql):
        text = " ".join(sql.lower().split())
        # Order matters: the overview statement also contains these markers.
        if "with latest_jobs as" in text and "site_ids" in text:
            return self.plans["overview"]
        if "distinct on (site_id)" in text:
            return self.plans["latest_jobs"]
        if "group by site_id" in text:
            return self.plans["counts"]
        raise AssertionError(f"unexpected SQL: {sql[:120]}")


def _client(monkeypatch, plans):
    client = SupabaseClient()
    conn = FakeConnection(plans)
    monkeypatch.setattr(client, "_get_connection", lambda: conn)
    monkeypatch.setattr(client, "ensure_runtime_schema", lambda: None)
    return client, conn


def _overview_plan(rows):
    return {"columns": OVERVIEW_COLUMNS, "rows": rows}


def test_overview_normal_site_with_history_and_chunks(monkeypatch):
    started = dt.datetime(2026, 12, 1, 10, 0, tzinfo=dt.timezone.utc)
    finished = dt.datetime(2026, 12, 1, 10, 5, tzinfo=dt.timezone.utc)
    job = _job_row(1, 11, "completed", started=started, finished=finished)
    # site 1: 2 parent pages, 5 chunks -> total 7 rows; chunk rows outnumber parents.
    overview_row = (1, 2, 7, *job)
    client, conn = _client(
        monkeypatch,
        {"overview": _overview_plan([overview_row])},
    )

    out = client.get_crawl_activity_overview_by_site()

    assert set(out.keys()) == {1}
    entry = out[1]
    assert entry["status"] == "completed"
    assert entry["is_active"] is False
    assert entry["parent_page_count"] == 2
    assert entry["total_row_count"] == 7
    assert entry["chunk_count"] == 5  # chunks > parents, counts stay internally consistent
    assert entry["job"]["id"] == 11
    assert entry["job"]["status"] == "completed"
    assert entry["job"]["finished_at"] == finished.isoformat()
    # Single snapshot: exactly one connection and one statement.
    assert len(conn.executed_sql) == 1
    sql = " ".join(conn.executed_sql[0].lower().split())
    assert sql.count("select") >= 3 and "latest_jobs" in sql and "page_counts" in sql
    assert conn.closed is True


def test_overview_site_without_job_has_empty_status_not_error(monkeypatch):
    # LEFT JOIN: all job columns NULL, site still present via page_counts.
    nulls = (None,) * (len(OVERVIEW_COLUMNS) - 3)
    row = (2, 3, 4, *nulls)
    client, _ = _client(monkeypatch, {"overview": _overview_plan([row])})

    out = client.get_crawl_activity_overview_by_site()

    entry = out[2]
    assert entry["status"] is None
    assert entry["is_active"] is False
    assert entry["job"] is None
    assert entry["parent_page_count"] == 3
    assert entry["total_row_count"] == 4
    assert entry["chunk_count"] == 1


def test_overview_job_only_site_without_pages_has_zero_counts(monkeypatch):
    started = dt.datetime(2026, 12, 2, 9, 0, tzinfo=dt.timezone.utc)
    job = _job_row(3, 31, "queued", started=started)
    # page counts NULL because the site has no crawl_pages rows yet.
    row = (3, None, None, *job)
    client, _ = _client(monkeypatch, {"overview": _overview_plan([row])})

    out = client.get_crawl_activity_overview_by_site()

    entry = out[3]
    assert entry["status"] == "queued"
    assert entry["is_active"] is True
    assert entry["parent_page_count"] == 0
    assert entry["total_row_count"] == 0
    assert entry["chunk_count"] == 0
    assert entry["job"]["id"] == 31
    assert entry["job"]["started_at"] == started.isoformat()


def test_running_job_shows_live_status_with_current_persisted_counts(monkeypatch):
    """Running job: status must be the live one, counts the currently persisted values."""
    started = dt.datetime(2026, 12, 3, 8, 0, tzinfo=dt.timezone.utc)
    running_job = _job_row(4, 41, "running", started=started)
    # Mid-crawl: 1 parent already persisted, 2 chunks on disk; previous job's
    # terminal status must not leak through (the SQL DISTINCT ON picks this row).
    row = (4, 1, 3, *running_job)
    client, _ = _client(monkeypatch, {"overview": _overview_plan([row])})

    entry = client.get_crawl_activity_overview_by_site()[4]

    assert entry["status"] == "running"
    assert entry["is_active"] is True
    assert entry["job"]["finished_at"] is None
    assert entry["parent_page_count"] == 1
    assert entry["total_row_count"] == 3


def test_overview_mixes_all_site_shapes_in_one_snapshot(monkeypatch):
    started = dt.datetime(2026, 12, 4, tzinfo=dt.timezone.utc)
    rows = [
        # Normal site: history + chunks
        (1, 2, 7, *_job_row(1, 11, "completed", finished=started)),
        # No-job site (job columns NULL)
        (2, 0, 0, *(None,) * (len(OVERVIEW_COLUMNS) - 3)),
        # Running site with partial counts
        (3, 1, 1, *_job_row(3, 31, "running", started=started)),
    ]
    client, conn = _client(monkeypatch, {"overview": _overview_plan(rows)})

    out = client.get_crawl_activity_overview_by_site()

    assert set(out.keys()) == {1, 2, 3}
    assert out[1]["status"] == "completed"
    assert out[1]["chunk_count"] == 5
    assert out[2]["status"] is None and out[2]["job"] is None
    assert out[2]["parent_page_count"] == 0 and out[2]["total_row_count"] == 0
    assert out[3]["status"] == "running" and out[3]["is_active"] is True
    assert len(conn.executed_sql) == 1  # all sites from one statement


def test_legacy_per_site_methods_keep_their_shapes(monkeypatch):
    """get_latest_crawl_job_per_site / get_crawl_page_counts_by_site stay compatible."""
    started = dt.datetime(2026, 12, 5, tzinfo=dt.timezone.utc)
    jobs = [_job_row(1, 11, "completed", finished=started), _job_row(2, 21, "failed")]
    counts = [(1, 4, 9), (2, 0, 0)]
    client, conn = _client(
        monkeypatch,
        {
            "latest_jobs": {"columns": LATEST_JOB_COLUMNS, "rows": jobs},
            "counts": {"columns": COUNT_COLUMNS, "rows": counts},
            "overview": _overview_plan([]),
        },
    )

    jobs_by_site = client.get_latest_crawl_job_per_site()
    counts_by_site = client.get_crawl_page_counts_by_site()

    assert set(jobs_by_site.keys()) == {1, 2}
    assert jobs_by_site[1]["id"] == 11 and jobs_by_site[1]["site_id"] == 1
    assert jobs_by_site[1]["status"] == "completed"
    assert isinstance(jobs_by_site[1]["updated_at"], str)
    assert counts_by_site == {1: {"parent": 4, "total": 9}, 2: {"parent": 0, "total": 0}}
    # Legacy methods remain separate one-query reads.
    assert len(conn.executed_sql) == 2


def test_overview_scoped_to_one_site_passes_filter_param(monkeypatch):
    started = dt.datetime(2026, 12, 6, tzinfo=dt.timezone.utc)
    row = (7, 1, 3, *_job_row(7, 71, "running", started=started))
    client, conn = _client(monkeypatch, {"overview": _overview_plan([row])})

    out = client.get_crawl_activity_overview_by_site(site_id=7)

    assert set(out.keys()) == {7}
    assert out[7]["status"] == "running"
    assert conn.executed_params == [{"site_id": 7}]


def test_overview_scoped_to_unknown_site_returns_empty(monkeypatch):
    client, conn = _client(monkeypatch, {"overview": _overview_plan([])})

    assert client.get_crawl_activity_overview_by_site(site_id=999) == {}
    assert conn.executed_params == [{"site_id": 999}]


def test_overview_returns_empty_on_db_error(monkeypatch):
    client = SupabaseClient()

    def boom():
        raise RuntimeError("connection refused")

    monkeypatch.setattr(client, "_get_connection", boom)
    monkeypatch.setattr(client, "ensure_runtime_schema", lambda: None)

    assert client.get_crawl_activity_overview_by_site() == {}


# ---------------------------------------------------------------------------
# Router-level tests: /api/sites and /api/crawl/* consume the same snapshot.
# ---------------------------------------------------------------------------

SITES = [
    {
        "id": 1,
        "name": "Docs",
        "url": "https://docs.example",
        "description": "d",
        "created_at": "2026-11-01T00:00:00+00:00",
        "updated_at": "2026-12-01T00:00:00+00:00",
    },
    {
        "id": 2,
        "name": "Empty",
        "url": "https://empty.example",
        "description": None,
        "created_at": "2026-11-02T00:00:00+00:00",
        "updated_at": "2026-12-02T00:00:00+00:00",
    },
]


def _overview(site_1_status, site_1_counts=(2, 7), site_2_present=True):
    started = dt.datetime(2026, 12, 1, 9, 0, tzinfo=dt.timezone.utc)
    finished = dt.datetime(2026, 12, 1, 9, 10, tzinfo=dt.timezone.utc)
    parent, total = site_1_counts
    out = {
        1: {
            "status": site_1_status,
            "is_active": site_1_status in ("queued", "running"),
            "job": {
                "id": 11,
                "site_id": 1,
                "url": "https://docs.example",
                "status": site_1_status,
                "options": {},
                "crawl4ai_task_id": None,
                "pages_found": None,
                "pages_crawled": None,
                "chunks_created": None,
                "error": None,
                "started_at": started.isoformat(),
                "finished_at": finished.isoformat() if site_1_status == "completed" else None,
                "updated_at": finished.isoformat(),
            },
            "parent_page_count": parent,
            "chunk_count": total - parent,
            "total_row_count": total,
        }
    }
    if site_2_present:
        out[2] = {
            "status": None,
            "is_active": False,
            "job": None,
            "parent_page_count": 0,
            "chunk_count": 0,
            "total_row_count": 0,
        }
    return out


@pytest.fixture
def patched_supabase(monkeypatch):
    import api.routers.sites as sites_router
    import api.routers.crawl as crawl_router

    state = {"overview": _overview("completed")}

    class FakeDb:
        def get_all_sites(self):
            return [dict(s) for s in SITES]

        def get_site_by_id(self, site_id):
            return next((dict(s) for s in SITES if s["id"] == site_id), None)

        def get_crawl_activity_overview_by_site(self, site_id=None):
            # Hand back a deep-ish copy so router mutations cannot leak across calls.
            import copy

            snapshot = copy.deepcopy(state["overview"])
            if site_id is not None:
                return {site_id: snapshot[site_id]} if site_id in snapshot else {}
            return snapshot

    monkeypatch.setattr(sites_router, "SupabaseClient", FakeDb)
    monkeypatch.setattr(crawl_router, "SupabaseClient", FakeDb)
    return state


@pytest.mark.anyio
async def test_sites_list_carries_consistent_overview(patched_supabase):
    from api.routers.sites import list_sites

    result = await list_sites(include_chunks=False)
    by_id = {s.id: s for s in result.sites}

    docs = by_id[1]
    assert docs.page_count == 2  # parent pages only
    assert docs.chunk_count == 5
    assert docs.total_row_count == 7
    assert docs.crawl_job_status == "completed"
    assert docs.last_crawled_at is not None

    empty = by_id[2]
    assert empty.crawl_job_status is None  # no job -> empty status, not an error
    assert empty.page_count == 0 and empty.chunk_count == 0 and empty.total_row_count == 0
    assert empty.last_crawled_at == SITES[1]["updated_at"]


@pytest.mark.anyio
async def test_sites_list_include_chunks_swaps_page_count_only(patched_supabase):
    from api.routers.sites import list_sites

    result = await list_sites(include_chunks=True)
    docs = next(s for s in result.sites if s.id == 1)
    assert docs.page_count == 7  # legacy include_chunks behavior
    assert docs.total_row_count == 7 and docs.chunk_count == 5


@pytest.mark.anyio
async def test_polling_running_then_completed_observes_new_counts(patched_supabase):
    """Simulate consecutive polls around the queued/running -> completed transition."""
    from api.routers.crawl import crawl_activity_board, crawl_status

    # Poll 1: job running, only partial rows have landed.
    patched_supabase["overview"] = _overview("running", site_1_counts=(1, 3))
    running = await crawl_activity_board()
    row = next(r for r in running["sites"] if r["site_id"] == 1)
    assert row["status"] == "running"
    assert row["page_count"] == 1 and row["total_count"] == 3 and row["chunk_count"] == 2

    status_running = await crawl_status(site_id=1)
    assert status_running["status"] == "running"
    assert status_running["page_count"] == 1
    # A running job must not present the previous job's terminal state.
    assert status_running["job"]["status"] == "running"
    assert status_running["job"]["finished_at"] is None

    # Poll 2: job completed, all rows now persisted (same snapshot read).
    patched_supabase["overview"] = _overview("completed", site_1_counts=(4, 12))
    done = await crawl_activity_board()
    row = next(r for r in done["sites"] if r["site_id"] == 1)
    assert row["status"] == "completed"
    assert row["page_count"] == 4 and row["total_count"] == 12 and row["chunk_count"] == 8

    status_done = await crawl_status(site_id=1)
    assert status_done["status"] == "completed"
    assert status_done["page_count"] == 4 and status_done["total_count"] == 12


@pytest.mark.anyio
async def test_activity_board_no_job_site_has_null_status(patched_supabase):
    from api.routers.crawl import crawl_activity_board

    board = await crawl_activity_board()
    empty = next(r for r in board["sites"] if r["site_id"] == 2)
    assert empty["status"] is None
    assert empty["job"] is None
    assert empty["page_count"] == 0 and empty["total_count"] == 0


@pytest.mark.anyio
async def test_get_site_uses_scoped_snapshot(patched_supabase):
    from api.routers.sites import get_site
    from fastapi import HTTPException

    site = await get_site(site_id=1, include_chunks=False)
    assert site.id == 1
    assert site.page_count == 2
    assert site.chunk_count == 5
    assert site.total_row_count == 7
    assert site.crawl_job_status == "completed"
    assert site.last_crawled_at is not None

    site_chunks = await get_site(site_id=1, include_chunks=True)
    assert site_chunks.page_count == 7  # legacy include_chunks semantics

    no_job_site = await get_site(site_id=2, include_chunks=False)
    assert no_job_site.crawl_job_status is None
    assert no_job_site.page_count == 0 and no_job_site.total_row_count == 0

    with pytest.raises(HTTPException) as exc:
        await get_site(site_id=404, include_chunks=False)
    assert exc.value.status_code == 404


@pytest.mark.anyio
async def test_status_endpoint_without_job_defaults_completed_and_zero_counts(patched_supabase):
    from api.routers.crawl import crawl_status

    payload = await crawl_status(site_id=2)
    assert payload["status"] == "completed"  # historical default for this endpoint
    assert payload["job"] is None
    assert payload["page_count"] == 0
    assert payload["chunk_count"] == 0
    assert payload["total_count"] == 0
