"""Pytest configuration and fixtures shared by the test suite.

The pure-logic versioning tests need ``core.state`` without a Streamlit
runtime; the :func:`versioning_ctx` fixture installs the lightweight stub from
:mod:`tests._streamlit_stub` for those tests only and restores the real
``streamlit`` package afterwards, so AppTest-based tests are unaffected.
"""
from __future__ import annotations

import pathlib
import sys

import pytest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


@pytest.fixture
def versioning_ctx():
    """Yield (core.state module, stubbed session_state dict) for one test."""
    import importlib.util

    stub_path = pathlib.Path(__file__).parent / "_streamlit_stub.py"
    spec = importlib.util.spec_from_file_location("_streamlit_stub", stub_path)
    stub_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(stub_mod)

    saved_streamlit = sys.modules.get("streamlit")
    # Drop the whole core package so its submodules re-import against the stub
    # instead of reusing module objects bound to the previous test's streamlit.
    saved_core = {k: v for k, v in sys.modules.items()
                  if k == "core" or k.startswith("core.")}
    for k in saved_core:
        sys.modules.pop(k, None)

    stub = stub_mod.build_stub()
    sys.modules["streamlit"] = stub
    from core import state  # binds to the stub

    # Fresh, empty session for every test; init() then seeds all keys.
    stub.session_state.clear()
    state.init()
    try:
        yield state, stub.session_state
    finally:
        if saved_streamlit is not None:
            sys.modules["streamlit"] = saved_streamlit
        else:
            sys.modules.pop("streamlit", None)
        for k in [k for k in sys.modules
                  if k == "core" or k.startswith("core.")]:
            sys.modules.pop(k, None)
        sys.modules.update(saved_core)
