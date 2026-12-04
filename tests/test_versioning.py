"""Offline unit tests for data-version tracking and version-aware insight cache.

These tests do not need a Streamlit runtime or any network access: the
``streamlit`` package is replaced by a tiny stub (see ``conftest.py``) exposing
``session_state``, which is all ``core.state`` touches. Run with:

    python -I -m pytest tests/test_versioning.py -v
or  python -I tests/test_versioning.py
"""
from __future__ import annotations

import pathlib
import sys

import pandas as pd
import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))


# ``state`` is provided per-test by the state_mod fixture in conftest.py so it
# binds to the stubbed streamlit rather than the real package.


# --------------------------------------------------------------------------
# Version identifiers
# --------------------------------------------------------------------------
def test_register_assigns_version_that_tracks_content(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1, 2, 3], "b": ["x", "y", "z"]})
    name = state.register("sales", df)

    v1 = state.version(name)
    assert v1 is not None and v1.startswith("v1-")

    # Identical content fingerprint is deterministic.
    assert state.content_fingerprint(df) == state.content_fingerprint(df.copy())
    # Different content -> different fingerprint.
    other = pd.DataFrame({"a": [1, 2, 4], "b": ["x", "y", "z"]})
    assert state.content_fingerprint(df) != state.content_fingerprint(other)


def test_update_bumps_version_on_every_data_change(versioning_ctx):
    state, ss = versioning_ctx
    name = state.register("sales", pd.DataFrame({"a": [1, 2, 3]}))
    v1 = state.version(name)

    state.update(name, pd.DataFrame({"a": [1, 2, 3, 4]}), "add row")
    v2 = state.version(name)
    assert v2 != v1 and v2.startswith("v2-")

    # Undo (restoring an older frame) still bumps — cached text must not come back.
    state.update(name, pd.DataFrame({"a": [1, 2, 3]}), "Undo")
    v3 = state.version(name)
    assert v3 not in (v1, v2)


# --------------------------------------------------------------------------
# Path 1: cache invalidation after a version change
# --------------------------------------------------------------------------
def test_cached_insight_misses_once_data_changes(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1, 2, 3]})
    name = state.register("sales", df)
    mapping = ss["mapping"][name]

    state.store_insight(name, df, mapping, "OLD INSIGHT TEXT", "offline")
    hit = state.get_insight(name, mapping)
    assert hit is not None and hit["text"] == "OLD INSIGHT TEXT"
    assert hit["version"] == state.version(name)

    # Cleaning / transform applied in place -> new version -> cache miss.
    state.update(name, pd.DataFrame({"a": [1, 2, 3, 99]}), "cleaning")
    assert state.get_insight(name, mapping) is None
    # No entry for the dataset survives under any key (no mis-hits possible).
    assert not [k for k in ss["ai_cache"]
                if k == name or k.startswith(f"{name}::")]
    # The miss is distinguishable from "never generated": the UI warns.
    assert state.is_insight_stale(name) is True

    # A freshly generated insight is stored against the NEW version, hits, and
    # clears the stale marker.
    new_df = ss["datasets"][name]
    state.store_insight(name, new_df, mapping, "NEW INSIGHT TEXT", "offline")
    hit = state.get_insight(name, mapping)
    assert hit["text"] == "NEW INSIGHT TEXT"
    assert hit["version"] == state.version(name)
    assert state.is_insight_stale(name) is False


def test_cache_isolated_per_dataset_and_version(versioning_ctx):
    state, ss = versioning_ctx
    df1 = pd.DataFrame({"a": [1]})
    n1 = state.register("ds1", df1)
    n2 = state.register("ds2", pd.DataFrame({"a": [2]}))
    state.store_insight(n1, df1, ss["mapping"][n1], "I1", "offline")

    # Switching active datasets must never surface another dataset's insight.
    assert state.get_insight(n2, ss["mapping"][n2]) is None
    assert state.get_insight(n1, ss["mapping"][n1])["text"] == "I1"


def test_mapping_change_invalidates_insight(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1, 2], "b": [3, 4]})
    name = state.register("sales", df)
    mapping = {"a": "a"}
    state.store_insight(name, df, mapping, "TEXT", "offline")
    assert state.get_insight(name, mapping) is not None
    # Same data, different semantic mapping -> miss (insight numbers would differ).
    assert state.get_insight(name, {"a": "b"}) is None


# --------------------------------------------------------------------------
# Path 2: report generator regenerates on version mismatch
# --------------------------------------------------------------------------
def test_report_regenerates_when_cache_version_stale(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1, 2, 3]})
    name = state.register("sales", df)
    mapping = ss["mapping"][name]
    state.store_insight(name, df, mapping, "CACHED OLD TEXT", "offline")
    old_version = state.version(name)

    # Data changes after the insight was cached (cleaning / merge / transform).
    state.update(name, pd.DataFrame({"a": [1, 2, 3, 4]}), "merge")
    assert state.version(name) != old_version

    # Even with the "fresh" checkbox OFF, a version mismatch means the old
    # entry is gone (purged on the bump) and a report must regenerate.
    decision = state.resolve_report_insights(name, mapping, None, fresh_requested=False)
    assert decision["source"] == "regenerate"
    assert decision["entry"] is None
    assert not [k for k in ss["ai_cache"]
                if k == name or k.startswith(f"{name}::")]

    # After regenerating against the current data, a later build may reuse it.
    cur_df = ss["datasets"][name]
    state.store_insight(name, cur_df, mapping, "FRESH TEXT", "offline")
    decision = state.resolve_report_insights(name, mapping, None, fresh_requested=False)
    assert decision["source"] == "cache"
    assert decision["entry"]["text"] == "FRESH TEXT"


def test_report_handoff_carries_version_and_stale_handoff_is_rejected(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1, 2, 3]})
    name = state.register("sales", df)
    mapping = ss["mapping"][name]
    state.store_insight(name, df, mapping, "INSIGHT V1", "offline")
    entry = state.get_insight(name, mapping)
    handoff = state.make_report_handoff(entry)
    assert handoff["version"] == state.version(name)
    assert handoff["dataset"] == name and handoff["text"] == "INSIGHT V1"

    # A matching handoff (same dataset, same version) is honoured.
    ok = state.resolve_report_insights(name, mapping, handoff, fresh_requested=False)
    assert ok["source"] == "handoff" and ok["handoff"]["text"] == "INSIGHT V1"

    # Data changes before the report is built -> handoff rejected, regenerate.
    state.update(name, pd.DataFrame({"a": [1, 2, 3, 7]}), "transform")
    bad = state.resolve_report_insights(name, mapping, handoff, fresh_requested=False)
    assert bad["source"] == "regenerate" and bad["stale"] is True

    # The explicit "fresh insights" checkbox also overrides a valid handoff.
    state.store_insight(name, ss["datasets"][name], mapping, "V2", "offline")
    handoff2 = state.make_report_handoff(state.get_insight(name, mapping))
    forced = state.resolve_report_insights(name, mapping, handoff2, fresh_requested=True)
    assert forced["source"] == "regenerate"


def test_report_never_accepts_handoff_from_another_dataset(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1]})
    n1 = state.register("ds1", df)
    state.register("ds2", pd.DataFrame({"a": [2]}))
    state.store_insight(n1, df, ss["mapping"][n1], "FOREIGN", "offline")
    handoff = state.make_report_handoff(state.get_insight(n1))

    decision = state.resolve_report_insights("ds2", {}, handoff, fresh_requested=False)
    assert decision["source"] == "regenerate"
    assert decision["handoff"] is None


# --------------------------------------------------------------------------
# Path 3: same-name re-upload invalidates the old cache
# --------------------------------------------------------------------------
def test_same_name_reupload_invalidates_old_cache(versioning_ctx):
    state, ss = versioning_ctx
    first = pd.DataFrame({"a": [1, 2, 3]})
    name = state.register("sales", first)
    mapping = ss["mapping"][name]
    state.store_insight(name, first, mapping, "UPLOAD-1 INSIGHT", "offline")
    v1 = state.version(name)

    # Re-uploading under the exact same dataset name (overwrite flag set, as an
    # explicit replace would do) must mint a new version and purge the cache.
    ss["_overwrite"] = True
    second = pd.DataFrame({"a": [10, 20, 30, 40]})  # different content, same name
    returned = state.register("sales", second)
    assert returned == name
    assert state.version(name) != v1
    assert state.get_insight(name, ss["mapping"][name]) is None
    assert not [k for k in ss["ai_cache"]
                if k == name or k.startswith(f"{name}::")]
    assert state.is_insight_stale(name) is True

    # Even an identical-content re-upload must not revive the old entry.
    state.store_insight(name, second, ss["mapping"][name], "X", "offline")
    ss["_overwrite"] = True
    state.register("sales", second.copy())
    assert state.get_insight(name, ss["mapping"][name]) is None


def test_clear_and_session_reset_leave_no_stale_entries(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"a": [1, 2]})
    n1 = state.register("sales", df)
    n2 = state.register("other", pd.DataFrame({"a": [9]}))
    state.store_insight(n1, df, ss["mapping"][n1], "I1", "offline")
    state.store_insight(n2, ss["datasets"][n2],
                        ss["mapping"][n2], "I2", "offline")

    state.clear_insight(n1)
    assert state.get_insight(n1, ss["mapping"][n1]) is None
    assert state.get_insight(n2, ss["mapping"][n2]) is not None

    # "Clear session datasets" in Settings wipes every remaining cache entry.
    ss["ai_cache"].clear()
    ss["versions"].clear()
    assert ss["ai_cache"] == {}
    assert state.version(n1) is None


def test_fingerprint_handles_nans_and_dtypes_deterministically(versioning_ctx):
    state, ss = versioning_ctx
    df = pd.DataFrame({"x": [1.0, None, 3.0], "s": ["a", None, "b"]})
    assert state.content_fingerprint(df) == state.content_fingerprint(df.copy())
    changed_dtype = df.copy()
    changed_dtype["x"] = changed_dtype["x"].astype("Float64")
    # dtype changes count as content changes.
    assert state.content_fingerprint(df) != state.content_fingerprint(changed_dtype)


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
