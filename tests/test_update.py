"""Offline tests for update.py's baseline/stale/merge behavior.

All HTTP is stubbed with local HTML/JSON fixtures — nothing here opens a
socket. Run with either:

    python -m unittest discover -s tests -v
    python tests/test_update.py
"""
import json
import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import update  # noqa: E402

GEN_OLD = "2026-12-04 13:30:35"
GEN_NEW = "2026-12-05 10:00:00"
NOW = datetime(2026, 12, 5, 10, 0, 0, tzinfo=timezone.utc)

# Small stand-in ticker list: (symbol, name, cmpy_id, security_id)
TICKERS = [
    ("AAA", "AAA Corp", 101, 201),
    ("BBB", "BBB Inc", 102, 202),
    ("CCC", "CCC Co", 103, 203),
]


# ─── Fixture builders ───
def stock_html(sym, price, status="Open", prev_close=None):
    """Minimal stockData.do HTML that update.parse() understands."""
    pc = prev_close if prev_close is not None else round(price * 0.99, 2)
    return f"""<html><body>
      <span>As of Dec 05, 2026 02:50 PM</span>
      <div class="compInfo"><p>{sym} Name From Page</p></div>
      <table>
        <tr><th>Status</th><td>{status}</td></tr>
        <tr><th>Last Traded Price</th><td>{price:.2f}</td></tr>
        <tr><th>Open</th><td>{price - 1:.2f}</td></tr>
        <tr><th>High</th><td>{price + 2:.2f}</td></tr>
        <tr><th>Low</th><td>{price - 2:.2f}</td></tr>
        <tr><th>Previous Close and Date</th><td>{pc:.2f} (Dec 04, 2026)</td></tr>
        <tr><th>Change(% Change)</th><td>up 1.00 (1.50%)</td></tr>
        <tr><th>Volume</th><td>10,000</td></tr>
        <tr><th>Value</th><td>1,000,000.50</td></tr>
        <tr><th>Market Capitalization</th><td>50,000,000.00</td></tr>
      </table></body></html>"""


def no_price_html(sym):
    """Page parses but contains no traded price (e.g. halted, blank table)."""
    return f"""<html><body>
      <span>As of Dec 05, 2026 02:50 PM</span>
      <div class="compInfo"><p>{sym} Name From Page</p></div>
      <table><tr><th>Status</th><td>Suspended</td></tr></table>
    </body></html>"""


def index_html():
    return """<html><body>
      <th>As of Dec 5, 2026 5:00 PM</th>
      <div>MARKET : CLOSED</div>
      <table>
        <tr><td class="label">PSEi</td><td>5,600.10</td><td>55.42</td><td>▲1.00</td></tr>
        <tr><td class="label">All Shares</td><td>3,100.00</td><td>26.62</td><td>▲0.87</td></tr>
      </table>
      <table>
        <tr><td class="alignL">Total Volume</td><td class="alignR">1,000,000</td></tr>
      </table></body></html>"""


def hist_payload(rows):
    """rows: list of (date_str 'YYYY-MM-DD', close). Builds chartData JSON."""
    months = {1: "Jan", 2: "Feb", 3: "Mar", 4: "Apr", 5: "May", 6: "Jun",
              7: "Jul", 8: "Aug", 9: "Sep", 10: "Oct", 11: "Nov", 12: "Dec"}
    chart = []
    for d, c in rows:
        y, m, day = d.split("-")
        # Real PSE payloads zero-pad the day: "Dec 03, 2026 00:00:00"
        chart.append({
            "CHART_DATE": f"{months[int(m)]} {int(day):02d}, {y} 00:00:00",
            "OPEN": c, "HIGH": c + 1, "LOW": c - 1, "CLOSE": c, "VALUE": 1234,
        })
    return {"chartData": chart}


def baseline_quote(sym, price):
    return {
        "symbol": sym, "name": f"{sym} old name", "as_of": "Dec 04, 2026 02:50 PM",
        "logo_url": None, "status": "Open",
        "last_traded_price": price, "open": price, "high": price, "low": price,
        "previous_close": price, "previous_close_date": "Dec 03, 2026",
        "change": "down", "change_amount": 0.5, "change_pct": 0.8,
        "volume": 9000.0, "value": 900000.0, "market_cap": 40000000.0,
    }


def baseline_snapshot(quotes, with_index=True):
    snap = {"generated_utc": GEN_OLD, "source": update.BASE,
            "index": None, "stocks": quotes}
    if with_index:
        snap["index"] = {
            "as_of": "Dec 4, 2026 5:00 PM", "market_status": "CLOSED",
            "indices": [{"name": "PSEi", "value": 5544.68,
                          "change": 98.2, "change_pct": 1.74}],
            "market_summary": {"Total Volume": 1395300411.0},
        }
    return snap


def baseline_history(series):
    return {"generated_utc": GEN_OLD, "stocks": series}


def make_fetcher(html_by_cid, index_html_text=None, index_error=None):
    """Return a fetch() stub keyed by cmpy_id / index URL.

    Unlisted cmpy_ids behave like an endpoint outage (URLError), so tests can
    pass a partial fixture map while the ticker list stays unchanged.
    """
    def fake_fetch(url):
        if url.endswith("/index/form.do"):
            if index_error is not None:
                raise index_error
            return index_html_text if index_html_text is not None else index_html()
        cid = int(url.rsplit("cmpy_id=", 1)[1])
        if cid not in html_by_cid:
            raise URLError(f"no fixture for cmpy_id={cid}")
        result = html_by_cid[cid]
        if isinstance(result, Exception):
            raise result
        return result
    return fake_fetch


def make_history_fetcher(rows_by_cid, errors=()):
    errors = set(errors)
    def fake_history(cid, sid, start_date, end_date):
        if cid in errors:
            raise URLError("simulated history endpoint outage")
        return update.parse_history_payload(hist_payload(rows_by_cid.get(cid, [])))
    return fake_history


def read_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_baselines(tmp, snap, hist):
    (tmp / "stocks.json").write_text(json.dumps(snap), encoding="utf-8")
    (tmp / "history.json").write_text(json.dumps(hist), encoding="utf-8")


class ParseFixtureTests(unittest.TestCase):
    def test_parse_stock_html(self):
        q = update.parse(stock_html("AAA", 100.0), "AAA", "AAA Corp")
        self.assertEqual(q["last_traded_price"], 100.0)
        self.assertEqual(q["status"], "Open")
        self.assertEqual(q["previous_close"], 99.0)
        self.assertEqual(q["change"], "up")
        self.assertEqual(q["change_pct"], 1.5)
        self.assertEqual(q["volume"], 10000.0)
        self.assertEqual(q["as_of"], "Dec 05, 2026 02:50 PM")

    def test_parse_index_html(self):
        idx = update.parse_idx(index_html())
        self.assertEqual(idx["market_status"], "CLOSED")
        self.assertEqual(len(idx["indices"]), 2)
        self.assertEqual(idx["indices"][0]["name"], "PSEi")
        self.assertEqual(idx["indices"][0]["value"], 5600.10)
        self.assertEqual(idx["indices"][0]["change_pct"], 1.0)
        self.assertEqual(idx["market_summary"]["Total Volume"], 1000000.0)

    def test_parse_history_payload(self):
        rows = update.parse_history_payload(
            hist_payload([("2026-12-03", 10.0), ("2026-12-04", 11.0)]))
        self.assertEqual(rows, [
            {"d": "2026-12-03", "o": 10.0, "h": 11.0, "l": 9.0, "c": 10.0, "v": 1234},
            {"d": "2026-12-04", "o": 11.0, "h": 12.0, "l": 10.0, "c": 11.0, "v": 1234},
        ])
        # Garbage dates are skipped rather than killing the whole payload
        bogus = {"chartData": [{"CHART_DATE": "not a date", "OPEN": 1,
                                "HIGH": 1, "LOW": 1, "CLOSE": 1, "VALUE": 1}]}
        self.assertEqual(update.parse_history_payload(bogus), [])


class MergeHistoryTests(unittest.TestCase):
    def test_new_rows_overwrite_same_date_and_keep_old_dates(self):
        old = [
            {"d": "2026-12-01", "o": 1, "h": 1, "l": 1, "c": 1, "v": 1},
            {"d": "2026-12-02", "o": 2, "h": 2, "l": 2, "c": 2, "v": 2},
        ]
        new = [
            # same date as an old row → fresh values win
            {"d": "2026-12-02", "o": 20, "h": 20, "l": 20, "c": 20, "v": 20},
            {"d": "2026-12-03", "o": 3, "h": 3, "l": 3, "c": 3, "v": 3},
        ]
        merged = update.merge_history_rows(old, new)
        self.assertEqual([r["d"] for r in merged],
                         ["2026-12-01", "2026-12-02", "2026-12-03"])
        self.assertEqual(merged[1]["c"], 20)   # overridden
        self.assertEqual(merged[0]["c"], 1)    # retained
        self.assertEqual(merged[2]["c"], 3)    # added

    def test_empty_new_never_blank_existing_series(self):
        old = [{"d": "2026-12-01", "o": 1, "h": 1, "l": 1, "c": 1, "v": 1}]
        merged = update.merge_history_rows(old, [])
        self.assertEqual(merged, old)

    def test_unsorted_input_comes_out_sorted_and_deduped(self):
        old = [{"d": "2026-12-04", "c": 4}, {"d": "2026-12-01", "c": 1}]
        new = [{"d": "2026-12-04", "c": 40}, {"d": "2026-12-02", "c": 2}]
        merged = update.merge_history_rows(old, new)
        self.assertEqual([r["d"] for r in merged],
                         ["2026-12-01", "2026-12-02", "2026-12-04"])
        self.assertEqual(merged[-1]["c"], 40)


class RunFlowTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def _run(self, fetcher, hist_fetcher):
        return update.run(root=self.tmp, tickers=TICKERS, fetcher=fetcher,
                          history_fetcher=hist_fetcher,
                          sleeper=lambda _s: None, now=NOW)

    def _baseline(self, quotes, hist_series, with_index=True):
        write_baselines(self.tmp,
                        baseline_snapshot(quotes, with_index=with_index),
                        baseline_history(hist_series))

    # ─── 1. Partial stock failure: stale carry + marker ───
    def test_partial_failure_carries_baseline_and_marks_stale(self):
        old_quotes = [baseline_quote("AAA", 90.0),
                      baseline_quote("BBB", 80.0),
                      baseline_quote("CCC", 70.0)]
        old_hist = {
            "AAA": [{"d": "2026-12-01", "o": 90, "h": 91, "l": 89, "c": 90, "v": 9}],
            "BBB": [{"d": "2026-12-01", "o": 80, "h": 81, "l": 79, "c": 80, "v": 8}],
            "CCC": [{"d": "2026-12-01", "o": 70, "h": 71, "l": 69, "c": 70, "v": 7}],
        }
        self._baseline(old_quotes, old_hist)

        # AAA fetches fresh; BBB HTTP-fails; CCC page parses but has no price.
        fetcher = make_fetcher({
            101: stock_html("AAA", 105.0),
            102: URLError("simulated connection reset"),
            103: no_price_html("CCC"),
        })
        hist_fetcher = make_history_fetcher({
            101: [("2026-12-04", 105.0)],
            102: [("2026-12-04", 81.0)],
            103: [("2026-12-04", 71.0)],
        })

        rc = self._run(fetcher, hist_fetcher)
        self.assertEqual(rc, 0)

        snap = read_json(self.tmp / "stocks.json")
        self.assertEqual(snap["generated_utc"], GEN_NEW)
        by_sym = {q["symbol"]: q for q in snap["stocks"]}
        self.assertEqual(set(by_sym), {"AAA", "BBB", "CCC"})  # no rows vanished

        # Fresh quote
        aaa = by_sym["AAA"]
        self.assertEqual(aaa["last_traded_price"], 105.0)
        self.assertNotIn("stale", aaa)
        self.assertNotIn("stale_generated_utc", aaa)

        # Stale carries keep old values and are explicitly tagged
        for sym, old_price in (("BBB", 80.0), ("CCC", 70.0)):
            q = by_sym[sym]
            self.assertTrue(q["stale"], f"{sym} must be flagged stale")
            self.assertEqual(q["stale_generated_utc"], GEN_OLD)
            self.assertEqual(q["last_traded_price"], old_price)
            self.assertIn("Stale", q["note"])

        # stocks.md visibly distinguishes the carried rows
        md = (self.tmp / "stocks.md").read_text(encoding="utf-8")
        self.assertIn("stale", md.lower())
        self.assertIn(GEN_OLD, md)
        self.assertIn("**BBB**", md)
        self.assertIn("**CCC**", md)
        self.assertIn("**AAA**", md)

        # History merges instead of blanking
        hist = read_json(self.tmp / "history.json")
        self.assertEqual(hist["generated_utc"], GEN_NEW)
        bbb = hist["stocks"]["BBB"]
        self.assertEqual([r["d"] for r in bbb], ["2026-12-01", "2026-12-04"])
        self.assertEqual(bbb[-1]["c"], 81.0)
        self.assertEqual(bbb[0]["c"], 80.0)  # old date retained

    # ─── 2. History merge/dedup across runs ───
    def test_history_merges_by_date_and_dedupes(self):
        old_quotes = [baseline_quote("AAA", 90.0)]
        old_hist = {"AAA": [
            {"d": "2026-12-01", "o": 1, "h": 1, "l": 1, "c": 10.0, "v": 1},
            {"d": "2026-12-02", "o": 2, "h": 2, "l": 2, "c": 20.0, "v": 2},
        ]}
        self._baseline(old_quotes, old_hist, with_index=False)

        # New fetch overrides 12-02 and adds 12-03; 12-01 is not returned.
        fetcher = make_fetcher({101: stock_html("AAA", 30.0)})
        hist_fetcher = make_history_fetcher({
            101: [("2026-12-02", 22.0), ("2026-12-03", 30.0)],
        })
        rc = self._run(fetcher, hist_fetcher)
        self.assertEqual(rc, 0)

        hist = read_json(self.tmp / "history.json")
        rows = hist["stocks"]["AAA"]
        self.assertEqual([r["d"] for r in rows],
                         ["2026-12-01", "2026-12-02", "2026-12-03"])
        self.assertEqual(rows[0]["c"], 10.0)   # retained
        self.assertEqual(rows[1]["c"], 22.0)   # overwritten by fresh candle
        self.assertEqual(rows[2]["c"], 30.0)   # new date

    def test_failed_history_call_keeps_baseline_series(self):
        old_quotes = [baseline_quote("AAA", 90.0)]
        old_row = {"d": "2026-12-01", "o": 1, "h": 1, "l": 1, "c": 10.0, "v": 1}
        self._baseline(old_quotes, {"AAA": [old_row]}, with_index=False)

        fetcher = make_fetcher({101: stock_html("AAA", 30.0)})
        hist_fetcher = make_history_fetcher({101: []}, errors=(101,))
        rc = self._run(fetcher, hist_fetcher)
        self.assertEqual(rc, 0)

        hist = read_json(self.tmp / "history.json")
        self.assertEqual(hist["stocks"]["AAA"], [old_row])  # not [] overwritten

    # ─── 3. First run: no baseline files ───
    def test_first_run_without_baseline_writes_only_current_results(self):
        self.assertFalse((self.tmp / "stocks.json").exists())
        self.assertFalse((self.tmp / "history.json").exists())

        fetcher = make_fetcher({
            101: stock_html("AAA", 100.0),
            102: stock_html("BBB", 200.0),
            103: stock_html("CCC", 300.0),
        })
        hist_fetcher = make_history_fetcher({
            101: [("2026-12-04", 100.0)],
            102: [("2026-12-04", 200.0)],
            103: [("2026-12-04", 300.0)],
        })
        rc = self._run(fetcher, hist_fetcher)
        self.assertEqual(rc, 0)

        snap = read_json(self.tmp / "stocks.json")
        self.assertEqual(snap["generated_utc"], GEN_NEW)
        self.assertEqual(len(snap["stocks"]), 3)
        self.assertTrue(all("stale" not in q for q in snap["stocks"]))
        self.assertFalse(snap["index"].get("stale"))
        self.assertEqual(len(snap["index"]["indices"]), 2)

        hist = read_json(self.tmp / "history.json")
        self.assertEqual(len(hist["stocks"]), 3)
        self.assertEqual(hist["stocks"]["AAA"][0]["d"], "2026-12-04")

        md = (self.tmp / "stocks.md").read_text(encoding="utf-8")
        self.assertNotIn("stale", md.lower())

    def test_first_run_total_failure_writes_nothing(self):
        rc = self._run(
            make_fetcher({101: URLError("down"), 102: URLError("down"),
                          103: URLError("down")}),
            make_history_fetcher({101: [], 102: [], 103: []}))
        self.assertEqual(rc, 1)
        self.assertFalse((self.tmp / "stocks.json").exists())
        self.assertFalse((self.tmp / "stocks.md").exists())
        self.assertFalse((self.tmp / "history.json").exists())

    # ─── 4. All stocks fail: non-zero exit, existing files untouched ───
    def test_all_failures_leave_existing_files_untouched(self):
        old_quotes = [baseline_quote("AAA", 90.0), baseline_quote("BBB", 80.0),
                      baseline_quote("CCC", 70.0)]
        old_hist = {"AAA": [{"d": "2026-12-01", "c": 90.0}]}
        self._baseline(old_quotes, old_hist)
        snap_before = (self.tmp / "stocks.json").read_bytes()
        hist_before = (self.tmp / "history.json").read_bytes()
        (self.tmp / "stocks.md").write_text("PRE-EXISTING MARKDOWN", encoding="utf-8")
        md_before = (self.tmp / "stocks.md").read_bytes()

        rc = self._run(
            make_fetcher({101: URLError("boom"), 102: URLError("boom"),
                          103: no_price_html("CCC")}),
            make_history_fetcher({101: [], 102: [], 103: []}))
        self.assertEqual(rc, 1)

        self.assertEqual((self.tmp / "stocks.json").read_bytes(), snap_before)
        self.assertEqual((self.tmp / "history.json").read_bytes(), hist_before)
        self.assertEqual((self.tmp / "stocks.md").read_bytes(), md_before)
        # No temp files left behind
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()),
                         sorted(["stocks.json", "history.json", "stocks.md"]))

    # ─── 5. Index failure falls back to baseline index, marked stale ───
    def test_index_failure_carries_baseline_index_stale(self):
        old_quotes = [baseline_quote("AAA", 90.0)]
        self._baseline(old_quotes, {"AAA": []})

        fetcher = make_fetcher({101: stock_html("AAA", 100.0)},
                               index_error=URLError("index page down"))
        hist_fetcher = make_history_fetcher({101: [("2026-12-04", 100.0)]})
        rc = self._run(fetcher, hist_fetcher)
        self.assertEqual(rc, 0)

        snap = read_json(self.tmp / "stocks.json")
        idx = snap["index"]
        self.assertTrue(idx["stale"])
        self.assertEqual(idx["stale_generated_utc"], GEN_OLD)
        self.assertEqual(idx["indices"][0]["value"], 5544.68)  # baseline value

        md = (self.tmp / "stocks.md").read_text(encoding="utf-8")
        self.assertIn("Index data stale", md)
        self.assertIn(GEN_OLD, md)

    def test_corrupt_baseline_is_treated_like_first_run(self):
        (self.tmp / "stocks.json").write_text("{not valid json", encoding="utf-8")
        (self.tmp / "history.json").write_text("", encoding="utf-8")

        fetcher = make_fetcher({101: stock_html("AAA", 100.0)})
        hist_fetcher = make_history_fetcher({101: [("2026-12-04", 100.0)]})
        rc = update.run(root=self.tmp, tickers=TICKERS[:1], fetcher=fetcher,
                        history_fetcher=hist_fetcher,
                        sleeper=lambda _s: None, now=NOW)
        self.assertEqual(rc, 0)
        snap = read_json(self.tmp / "stocks.json")
        self.assertEqual(len(snap["stocks"]), 1)
        self.assertNotIn("stale", snap["stocks"][0])

    def test_stale_quote_with_no_baseline_is_dropped_not_fabricated(self):
        # No baseline at all: an unrecoverable symbol simply doesn't appear,
        # matching first-run behavior (no invented rows).
        fetcher = make_fetcher({101: stock_html("AAA", 100.0),
                                102: URLError("down"),
                                103: no_price_html("CCC")})
        hist_fetcher = make_history_fetcher({101: [("2026-12-04", 100.0)],
                                             102: [], 103: []})
        rc = self._run(fetcher, hist_fetcher)
        self.assertEqual(rc, 0)
        snap = read_json(self.tmp / "stocks.json")
        self.assertEqual([q["symbol"] for q in snap["stocks"]], ["AAA"])
        # History still gets an (empty) key per symbol; never blocks the run.
        hist = read_json(self.tmp / "history.json")
        self.assertEqual(hist["stocks"]["BBB"], [])
        self.assertEqual(hist["stocks"]["CCC"], [])

    def test_suspended_with_previous_close_is_fresh_not_stale(self):
        # A suspended page that still carries a previous close is treated as a
        # successful this-run quote (legacy behavior must not regress).
        def suspended_html(url):
            cid = int(url.rsplit("cmpy_id=", 1)[1])
            if cid == 101:
                return ("<html><body><span>As of Dec 05, 2026 02:50 PM</span>"
                        "<table>"
                        "<tr><th>Status</th><td>Suspended</td></tr>"
                        "<tr><th>Previous Close and Date</th><td>55.00 (Dec 04, 2026)</td></tr>"
                        "</table></body></html>")
            raise URLError("no fixture")
        hist_fetcher = make_history_fetcher({101: [("2026-12-04", 55.0)]})
        rc = update.run(root=self.tmp, tickers=TICKERS[:1], fetcher=suspended_html,
                        history_fetcher=hist_fetcher, sleeper=lambda _s: None, now=NOW)
        self.assertEqual(rc, 0)
        snap = read_json(self.tmp / "stocks.json")
        q = snap["stocks"][0]
        self.assertEqual(q["symbol"], "AAA")
        self.assertEqual(q["last_traded_price"], 55.0)
        self.assertNotIn("stale", q)
        self.assertIn("Suspended", q["note"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
