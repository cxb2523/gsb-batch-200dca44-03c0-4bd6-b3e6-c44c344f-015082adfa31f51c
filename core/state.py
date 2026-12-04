"""Session-state helpers: dataset registry, active dataset, column mapping.

Every registered dataset carries a **data version** (``versions[name]``). The
version changes whenever the dataframe content changes — cleaning, transforms,
merges applied in place, and same-name re-uploads all route through
:func:`register` / :func:`update` and therefore get a new version.

The AI insight cache is keyed by ``(dataset name, data version)`` (plus a
mapping signature) so an entry can only ever be hit while the underlying data
is exactly the data it was generated from. A stale entry is treated as a miss
and can never reach the Insights page or the Report Generator.
"""
from __future__ import annotations
import hashlib

import pandas as pd
import streamlit as st

from .config import ROLES
from .mapping import auto_map


def init():
    ss = st.session_state
    ss.setdefault("datasets", {})       # name -> DataFrame
    ss.setdefault("active", None)       # active dataset name
    ss.setdefault("mapping", {})        # name -> {role: column}
    ss.setdefault("clean_log", {})      # name -> list[str]
    ss.setdefault("messages", [])       # chat history
    ss.setdefault("ai_cache", {})       # cache_key -> insight entry (see _cache_key)
    ss.setdefault("versions", {})       # name -> version string
    ss.setdefault("version_seq", 0)     # monotonic counter used to mint versions
    ss.setdefault("insight_stale", {})  # name -> True when a data change killed its insight
    ss.setdefault("theme", "Dark")


# --------------------------------------------------------------------------
# Data versioning
# --------------------------------------------------------------------------
def content_fingerprint(df: pd.DataFrame) -> str:
    """Deterministic hash of a dataframe's *content*.

    Two frames with identical columns, dtypes and cell values hash the same;
    any change to them changes the hash. ``NaN`` values are handled explicitly
    so hashing stays stable across runs.
    """
    try:
        parts = [
            str(list(map(str, df.columns))),
            ",".join(str(t) for t in df.dtypes),
            pd.util.hash_pandas_object(df, index=True, convert_dtype=True).values.tobytes(),
        ]
        digest = hashlib.sha256()
        for part in parts:
            if isinstance(part, str):
                part = part.encode("utf-8", "replace")
            digest.update(part)
        return digest.hexdigest()[:16]
    except Exception:
        # Last-resort deterministic fallback (never an object id, which would
        # make versions meaningless across reruns).
        try:
            payload = repr((list(df.columns), df.shape, df.to_dict("list")))
        except Exception:
            payload = repr((list(getattr(df, "columns", [])), getattr(df, "shape", None)))
        return hashlib.sha256(payload.encode("utf-8", "replace")).hexdigest()[:16]


def mapping_signature(mapping: dict | None) -> str:
    """Hash of the semantic column mapping an insight was generated with."""
    items = sorted((str(k), "" if v is None else str(v))
                   for k, v in (mapping or {}).items())
    return hashlib.sha256(repr(items).encode("utf-8")).hexdigest()[:12]


def bump_version(name: str, df: pd.DataFrame) -> str:
    """Mint and store a fresh data version for ``name`` and invalidate its
    cached insights (every cache entry for the name, regardless of version).
    """
    init()
    ss = st.session_state
    had_entries = any(k == name or k.startswith(f"{name}::")
                      for k in ss["ai_cache"])
    ss["version_seq"] = int(ss.get("version_seq", 0)) + 1
    version = f"v{ss['version_seq']}-{content_fingerprint(df)}"
    ss["versions"][name] = version
    _drop_insight_cache(name)
    # Remember that a *valid* insight was killed by the change, so the UI can
    # explain the miss. The flag never carries the old text itself.
    if had_entries:
        ss["insight_stale"][name] = True
    return version


def is_insight_stale(name: str | None) -> bool:
    """True when this dataset had an insight invalidated by a later data change."""
    if not name:
        return False
    init()
    return bool(st.session_state.get("insight_stale", {}).get(name))


def version(name: str | None) -> str | None:
    """Current data version of a dataset, or None when it is not registered."""
    if not name:
        return None
    init()
    return st.session_state.get("versions", {}).get(name)


# --------------------------------------------------------------------------
# Insight cache (name + version keyed)
# --------------------------------------------------------------------------
def _cache_key(name: str, version: str, mapping_sig: str) -> str:
    return f"{name}::{version}::{mapping_sig}"


def _drop_insight_cache(name: str | None = None):
    """Remove insight entries for one dataset, or the whole cache when None."""
    cache = st.session_state.get("ai_cache")
    if cache is None:
        return
    if name is None:
        cache.clear()
        st.session_state.get("insight_stale", {}).clear()
        return
    prefix = f"{name}::"
    for key in [k for k in cache if k == name or k.startswith(prefix)]:
        cache.pop(key, None)


def store_insight(name: str, df: pd.DataFrame, mapping: dict, text: str,
                  engine: str) -> dict:
    """Persist a generated insight against the dataset's current version."""
    init()
    ss = st.session_state
    ver = ss["versions"].get(name) or bump_version(name, df)
    entry = {"text": text, "engine": engine, "version": ver,
             "mapping_sig": mapping_signature(mapping), "dataset": name}
    ss["ai_cache"][_cache_key(name, ver, entry["mapping_sig"])] = entry
    # A fresh, valid insight replaces the "stale" state for this dataset.
    ss["insight_stale"].pop(name, None)
    return entry


def get_insight(name: str | None, mapping: dict | None = None) -> dict | None:
    """Return the cached insight only when its data version AND mapping match
    the live dataset. Anything stale or missing is a cache miss (None).
    """
    if not name:
        return None
    init()
    ss = st.session_state
    ver = ss.get("versions", {}).get(name)
    if ver is None:
        return None
    if mapping is None:
        mapping = ss.get("mapping", {}).get(name, {})
    entry = ss["ai_cache"].get(_cache_key(name, ver, mapping_signature(mapping)))
    if entry and entry.get("version") == ver:
        return entry
    return None


def clear_insight(name: str | None = None):
    """Public hook for the Insights page 'Clear' button / session reset."""
    init()
    _drop_insight_cache(name)
    if name is not None:
        st.session_state["insight_stale"].pop(name, None)


def make_report_handoff(entry: dict) -> dict:
    """Bundle an insight text with the exact (dataset, version) it came from
    so the Report Generator can reject it once the data has moved on."""
    return {
        "text": entry["text"],
        "engine": entry.get("engine", ""),
        "version": entry.get("version"),
        "mapping_sig": entry.get("mapping_sig"),
        "dataset": entry.get("dataset"),
    }


def resolve_report_insights(name: str, mapping: dict, handoff: dict | None,
                            fresh_requested: bool) -> dict:
    """Decide which insight text a report may use.

    Returns a dict with:
      - ``source``: ``"cache"`` (valid cached insight reused),
        ``"handoff"`` (valid 'sent from Insights' text used) or
        ``"regenerate"`` (caller must generate fresh insights);
      - ``entry`` / ``handoff``: the reusable payload when there is one;
      - ``stale``: True when a usable-looking payload existed but its version
        did not match the current data (so the UI can explain why regeneration
        wins). Version bumps purge old entries, so a plain cache miss (no
        surviving entry) is reported with ``stale=False``.
    """
    init()
    current = version(name)

    if handoff and handoff.get("dataset") == name:
        if handoff.get("version") != current:
            return {"source": "regenerate", "entry": None, "handoff": None,
                    "stale": True, "reason": "handoff"}
        if fresh_requested:
            return {"source": "regenerate", "entry": None, "handoff": None,
                    "stale": False, "reason": "fresh_requested"}
        return {"source": "handoff", "entry": None, "handoff": handoff,
                "stale": False, "reason": ""}

    cached = get_insight(name, mapping)
    if cached is not None and not fresh_requested:
        return {"source": "cache", "entry": cached, "handoff": None,
                "stale": False, "reason": ""}
    return {"source": "regenerate", "entry": None, "handoff": None,
            "stale": False,
            "reason": "fresh_requested" if fresh_requested else "cache_miss"}


# --------------------------------------------------------------------------
# Dataset registry
# --------------------------------------------------------------------------
def register(name: str, df: pd.DataFrame, make_active: bool = True):
    init()
    base, i = name, 2
    while name in st.session_state["datasets"] and not st.session_state.get("_overwrite"):
        name = f"{base} ({i})"
        i += 1
    # Same-name (re)upload or an explicitly overwritten dataset: bump_version
    # below purges every insight derived from the old frame and flags the
    # dataset as having a stale (now unusable) cached insight.
    st.session_state["datasets"][name] = df
    st.session_state["mapping"][name] = auto_map(df)
    st.session_state["clean_log"].setdefault(name, [])
    bump_version(name, df)
    if make_active:
        st.session_state["active"] = name
    return name


def update(name: str, df: pd.DataFrame, note: str = ""):
    st.session_state["datasets"][name] = df
    # Content changed (cleaning / transform / undo / merge applied in place):
    # bump the version, which also invalidates cached insights for this name.
    bump_version(name, df)
    if note:
        st.session_state["clean_log"].setdefault(name, []).append(note)


def names() -> list[str]:
    init()
    return list(st.session_state["datasets"].keys())


def active_name() -> str | None:
    init()
    return st.session_state.get("active")


def active_df() -> pd.DataFrame | None:
    n = active_name()
    return st.session_state["datasets"].get(n) if n else None


def active_version() -> str | None:
    return version(active_name())


def mapping() -> dict:
    n = active_name()
    m = st.session_state.get("mapping", {}).get(n, {}) if n else {}
    return {k: v for k, v in m.items() if v}


def set_mapping(role_map: dict):
    n = active_name()
    if n:
        st.session_state["mapping"][n] = {r: role_map.get(r) for r in ROLES}


def col(role: str):
    """Return the dataframe column bound to a semantic role (or None)."""
    return mapping().get(role)


def require_data() -> bool:
    """Render a friendly stop-block when nothing is loaded. Returns True if data exists."""
    if active_df() is not None:
        return True
    st.info("No dataset loaded yet. Head to **Upload Center** to add a file or load the demo dataset.")
    if st.button("⚡ Load demo dataset", type="primary"):
        from .loaders import load_sample
        name, df = load_sample()
        register(name, df)
        st.rerun()
    return False


def dataset_picker(label="Active dataset", label_visibility="visible"):
    ds = names()
    if not ds:
        return None
    cur = active_name()
    idx = ds.index(cur) if cur in ds else 0
    choice = st.selectbox(label or "Active dataset", ds, index=idx, key="_ds_picker",
                          label_visibility=label_visibility)
    if choice != cur:
        st.session_state["active"] = choice
        st.rerun()
    return choice
