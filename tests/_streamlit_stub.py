"""A minimal in-process stand-in for the ``streamlit`` package.

Only the surface used by ``core.state`` is implemented (``session_state`` with
item + attribute access). Importing this module does NOT replace anything in
``sys.modules`` by itself — :mod:`tests.conftest` installs it for the
pure-logic versioning tests and restores the real package afterwards, so the
AppTest-based tests keep using genuine Streamlit.
"""
from __future__ import annotations

import types


class SessionState(dict):
    """Mimics Streamlit session_state: item + attribute access."""

    def __getattr__(self, item):
        try:
            return self[item]
        except KeyError as exc:
            raise AttributeError(item) from exc

    def __setattr__(self, key, value):
        self[key] = value


def build_stub() -> types.ModuleType:
    stub = types.ModuleType("streamlit")
    stub.session_state = SessionState()
    return stub
