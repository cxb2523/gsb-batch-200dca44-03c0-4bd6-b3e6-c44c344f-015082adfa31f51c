"""End-to-end, offline tests for version-aware insights and reports.

These drive the real Streamlit views with ``streamlit.testing.v1.AppTest`` and
the built-in offline analyst (no Gemini key, no network). They cover the three
behaviour paths required by the data-version contract:

1. after the data changes (cleaning), the Insights page treats the old insight
   cache as a miss and never shows the old text;
2. the Report Generator regenerates insights when the cached/handoff version no
   longer matches the current data, and reuses them only when it does;
3. re-uploading a file with the same dataset name invalidates the old cache.

Run:  python -I -m pytest tests/test_insight_versioning_app.py -v
"""
from __future__ import annotations

import pathlib
import sys
import warnings

warnings.filterwarnings("ignore")

import pandas as pd
import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from streamlit.testing.v1 import AppTest  # noqa: E402

from core.mapping import auto_map  # noqa: E402
from core import state  # noqa: E402

VIEWS = REPO_ROOT / "views"

# Two rows are duplicated, so the cleaning view's "Remove duplicates" actually
# changes the content (4 -> 3 rows), exercising a real data-mutation path.
DF = pd.DataFrame({
    "order_date": ["2024-01-01", "2024-01-02", "2024-01-02", "2024-01-03"],
    "revenue": [100.0, 200.0, 200.0, 300.0],
    "product": ["P1", "P2", "P2", "P3"],
    "category": ["C1", "C2", "C2", "C1"],
    "region": ["R1", "R2", "R2", "R1"],
    "customer_id": ["U1", "U2", "U2", "U1"],
    "quantity": [1, 2, 2, 3],
    "cost": [60.0, 120.0, 120.0, 180.0],
})
NAME = "sales"

CSV_V1 = (b"order_date,revenue,product\n"
          b"2024-01-01,100,P1\n2024-01-02,200,P2\n2024-01-02,200,P2\n")
CSV_V2 = (b"order_date,revenue,product\n"
          b"2024-01-01,999,P9\n2024-01-03,300,P3\n2024-01-04,400,P4\n")


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------
def _session(view: str, df: pd.DataFrame | None = None) -> AppTest:
    """AppTest preloaded with one dataset and a matching current version."""
    at = AppTest.from_file(str(VIEWS / view), default_timeout=90)
    frame = DF if df is None else df
    at.session_state["user"] = "demo"
    at.session_state["datasets"] = {NAME: frame}
    at.session_state["active"] = NAME
    at.session_state["mapping"] = {NAME: auto_map(frame)}
    at.session_state["clean_log"] = {NAME: []}
    at.session_state["messages"] = []
    at.session_state["ai_cache"] = {}
    # Seed the version exactly the way state.register() would have stored it.
    at.session_state["versions"] = {
        NAME: f"v1-{state.content_fingerprint(frame)}"}
    at.session_state["version_seq"] = 1
    return at


def _transfer(dst: AppTest, src: AppTest) -> AppTest:
    """Copy session state key-by-key.

    AppTest's ``session_state`` is a proxy bound to its own script runner;
    replacing the whole attribute detaches it, so cross-page handoffs must
    copy the entries individually.
    """
    for key, value in src.session_state.items():
        dst.session_state[key] = value
    return dst


def _click(at: AppTest, label_prefix: str) -> None:
    matches = [b for b in at.button if b.label.startswith(label_prefix)]
    assert matches, f"button {label_prefix!r} not found"
    matches[0].click()


def _cache_keys_for(at: AppTest, name: str = NAME) -> list[str]:
    return [k for k in at.session_state.get("ai_cache", {})
            if k == name or k.startswith(f"{name}::")]


def _generate_insights(at: AppTest) -> str:
    """Click 'Generate insights' on the Insights view and return its text."""
    _click(at, "🚀 Generate insights")
    at.run()
    assert not at.exception
    keys = _cache_keys_for(at)
    assert len(keys) == 1
    return at.session_state["ai_cache"][keys[0]]["text"]


# --------------------------------------------------------------------------
# Path 1: version change -> cache invalidation on the Insights page
# --------------------------------------------------------------------------
def test_insights_cache_invalidated_after_cleaning():
    at = _session("insights.py")
    at.run()
    assert not at.exception

    old_text = _generate_insights(at)
    version_before = at.session_state["versions"][NAME]
    assert "## Executive Summary" in old_text

    # Clean the data through the real cleaning view (removes one duplicate row).
    at2 = AppTest.from_file(str(VIEWS / "cleaning.py"), default_timeout=90)
    _transfer(at2, at)
    at2.run()
    assert not at2.exception
    _click(at2, "Remove duplicates")
    at2.run()
    assert not at2.exception

    # state.update() bumped the version and purged every cache entry.
    assert at2.session_state["versions"][NAME] != version_before
    assert _cache_keys_for(at2) == []
    assert len(at2.session_state["datasets"][NAME]) == 3

    # Back on the Insights page the old text is gone: a miss, not stale output.
    at3 = AppTest.from_file(str(VIEWS / "insights.py"), default_timeout=90)
    _transfer(at3, at2)
    at3.run()
    assert not at3.exception
    markdown = "\n".join(str(m) for m in at3.markdown)
    assert old_text[:80] not in markdown
    # The page explicitly explains why the previous insight is unavailable.
    assert any("changed" in str(w.value) for w in at3.warning)

    # Regenerating stores an entry keyed to the NEW version, which then hits.
    new_text = _generate_insights(at3)
    assert new_text != old_text
    entry = list(at3.session_state["ai_cache"].values())[0]
    assert entry["version"] == at3.session_state["versions"][NAME]


def test_send_to_report_carries_source_version():
    at = _session("insights.py")
    at.run()
    _generate_insights(at)
    current_version = at.session_state["versions"][NAME]

    # switch_page cannot resolve pages outside st.navigation in AppTest, but the
    # handoff is written to session state before that call, which is the
    # contract being asserted here.
    _click(at, "📄 Send to Report Generator")
    at.run()
    # The only error is the expected page-navigation limitation of AppTest.
    assert len(at.exception) == 1
    assert "Could not find page" in at.exception[0].message
    handoff = at.session_state["_report_insights"]
    assert handoff["dataset"] == NAME
    assert handoff["version"] == current_version
    assert handoff["text"].startswith("## ")
    assert "mapping_sig" in handoff


# --------------------------------------------------------------------------
# Path 2: Report Generator regenerates on version mismatch
# --------------------------------------------------------------------------
def _open_reports(at_insights: AppTest, handoff=None) -> AppTest:
    at = AppTest.from_file(str(VIEWS / "reports.py"), default_timeout=90)
    _transfer(at, at_insights)
    if handoff is not None:
        at.session_state["_report_insights"] = handoff
    at.run()
    assert not at.exception
    return at


def _set_fresh_checkbox(at: AppTest, value: bool):
    box = [c for c in at.checkbox
           if c.label == "Generate fresh AI insights for this report"]
    assert box
    box[0].set_value(value)


def _build_csv_report(at: AppTest):
    _click(at, "🛠 Build report")
    at.run()
    assert not at.exception
    assert at.session_state.get("_last_report") is not None


def test_report_regenerates_when_cached_version_is_stale(monkeypatch):
    # 1) Insights generated for v1.
    at = _session("insights.py")
    at.run()
    old_text = _generate_insights(at)
    v1 = at.session_state["versions"][NAME]

    # 2) Data changes via the real cleaning path -> version bump, cache purged.
    cleaner = AppTest.from_file(str(VIEWS / "cleaning.py"), default_timeout=90)
    _transfer(cleaner, at)
    cleaner.run()
    _click(cleaner, "Remove duplicates")
    cleaner.run()
    assert cleaner.session_state["versions"][NAME] != v1

    # 3) Build a report with "fresh" explicitly OFF. Because the cached version
    #    no longer exists, the generator must call generate_report() again.
    import core.insights as insights_mod
    calls = {"n": 0}

    def fake_generate(df, mapping):
        calls["n"] += 1
        return "REGENERATED INSIGHT TEXT", "test-engine"

    monkeypatch.setattr(insights_mod, "generate_report", fake_generate)

    reports_at = _open_reports(cleaner)
    _set_fresh_checkbox(reports_at, False)
    _build_csv_report(reports_at)

    assert calls["n"] == 1
    # The regenerated insight is now cached against the CURRENT version.
    entry = list(reports_at.session_state["ai_cache"].values())[0]
    assert entry["text"] == "REGENERATED INSIGHT TEXT"
    assert entry["version"] == reports_at.session_state["versions"][NAME]
    assert old_text[:80] not in entry["text"]

    # 4) A second build with no data change and "fresh" OFF reuses the cache:
    #    generate_report() is not called again.
    reports_at2 = _open_reports(reports_at)
    _set_fresh_checkbox(reports_at2, False)
    _build_csv_report(reports_at2)
    assert calls["n"] == 1


def test_report_rejects_stale_handoff_and_warns(monkeypatch):
    at = _session("insights.py")
    at.run()
    _generate_insights(at)
    entry = list(at.session_state["ai_cache"].values())[0]
    handoff_v1 = state.make_report_handoff(entry)

    # Data changes before the user builds the report.
    cleaner = AppTest.from_file(str(VIEWS / "cleaning.py"), default_timeout=90)
    _transfer(cleaner, at)
    cleaner.run()
    _click(cleaner, "Remove duplicates")
    cleaner.run()

    import core.insights as insights_mod
    calls = {"n": 0}

    def fake_generate(df, mapping):
        calls["n"] += 1
        return "FRESH AFTER HANDOFF STALENESS", "test-engine"

    monkeypatch.setattr(insights_mod, "generate_report", fake_generate)

    reports_at = _open_reports(cleaner, handoff=handoff_v1)
    # The page warns instead of silently using the outdated text.
    assert any("older version" in str(w.value) for w in reports_at.warning)
    _set_fresh_checkbox(reports_at, False)
    _build_csv_report(reports_at)
    assert calls["n"] == 1
    stored = list(reports_at.session_state["ai_cache"].values())[0]
    assert stored["text"] == "FRESH AFTER HANDOFF STALENESS"
    # The consumed handoff is cleared, never replayed later.
    assert "_report_insights" not in reports_at.session_state


def test_report_uses_valid_handoff_without_regenerating(monkeypatch):
    at = _session("insights.py")
    at.run()
    _generate_insights(at)
    entry = list(at.session_state["ai_cache"].values())[0]
    handoff = state.make_report_handoff(entry)

    import core.insights as insights_mod

    def boom(df, mapping):  # must never be called
        raise AssertionError("generate_report should not run for a valid handoff")

    monkeypatch.setattr(insights_mod, "generate_report", boom)

    reports_at = _open_reports(at, handoff=handoff)
    assert any("Using the AI insights" in str(w.value) for w in reports_at.success)
    _set_fresh_checkbox(reports_at, False)
    _build_csv_report(reports_at)
    assert reports_at.session_state["_last_report"] is not None


# --------------------------------------------------------------------------
# Path 3: same-name re-upload invalidates the old cache
# --------------------------------------------------------------------------
def test_same_name_reupload_invalidates_cache():
    # Start with a dataset + cached insight, as if version 1 had been analysed.
    at = _session("insights.py")
    at.run()
    old_text = _generate_insights(at)
    v1 = at.session_state["versions"][NAME]
    assert _cache_keys_for(at)

    # Re-upload a different file whose dataset name is identical ("sales").
    upload = AppTest.from_file(str(VIEWS / "upload.py"), default_timeout=90)
    _transfer(upload, at)
    upload.run()
    assert not upload.exception
    [c for c in upload.checkbox
     if c.label.startswith("Replace an existing dataset")][0].set_value(True)
    upload.file_uploader[0].set_value([("sales.csv", CSV_V2, "text/csv")])
    upload.run()
    assert not upload.exception
    _click(upload, "➕ Load 'sales' into workspace")
    upload.run()
    assert not upload.exception

    # Same name retained, version changed, old cache entries all gone.
    assert NAME in upload.session_state["datasets"]
    assert upload.session_state["versions"][NAME] != v1
    assert _cache_keys_for(upload) == []
    assert len(upload.session_state["datasets"][NAME]) == 3

    # The Insights view cannot display the old text after the re-upload.
    again = AppTest.from_file(str(VIEWS / "insights.py"), default_timeout=90)
    _transfer(again, upload)
    again.run()
    assert not again.exception
    markdown = "\n".join(str(m) for m in again.markdown)
    assert old_text[:80] not in markdown
    assert state.get_insight is not None  # module import sanity
    assert not _cache_keys_for(again)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
