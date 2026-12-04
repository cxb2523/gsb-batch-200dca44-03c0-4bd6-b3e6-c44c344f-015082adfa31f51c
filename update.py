#!/usr/bin/env python3
"""ph-stocks: PSE stock snapshot + 90-day history via PSE Edge HTML/JSON.

Resilience model
----------------
A partial fetch must never destroy already-published data. Before each run the
previous ``stocks.json`` / ``history.json`` are read as a *baseline*.

* A stock whose page fails (HTTP error, timeout, unparseable, no price) keeps
  the baseline record for the same symbol, tagged with ``"stale": true`` and a
  ``"stale_generated_utc"`` pointing at the run the carried value came from.
* The index page is handled the same way.
* Daily history is merged per symbol: candles returned this run overwrite the
  same calendar date in the baseline; dates not returned are retained. An
  empty/failed response can never blank an existing series.
* If every stock fails the run exits non-zero and no output file is touched.
* On the first run (no baseline files) behavior is unchanged: only this run's
  results are written.
"""
import json, os, re, socket, sys, tempfile, time
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

ROOT = Path(__file__).parent
BASE = "https://edge.pse.com.ph"
H = {"User-Agent": "Mozilla/5.0 (compatible; ph-stocks-bot/1.0)",
     "Accept": "text/html", "Accept-Language": "en-US,en;q=0.9"}

T = [
    ("SM",    "SM Investments Corporation",      599, 520),
    ("SMPH",  "SM Prime Holdings, Inc.",        112, 314),
    ("JFC",   "Jollibee Foods Corporation",      86, 158),
    ("AC",    "Ayala Corporation",               57, 180),
    ("ALI",   "Ayala Land, Inc.",               180, 293),
    ("BDO",   "BDO Unibank, Inc.",              260, 468),
    ("BPI",   "Bank of the Philippine Islands", 234, 101),
    ("GLO",   "Globe Telecom, Inc.",             69, 127),
    ("MBT",   "Metropolitan Bank & Trust Co.",  128, 108),
    ("URC",   "Universal Robina Corporation",   124, 167),
    ("TEL",   "PLDT Inc.",                        6, 134),
    ("JGS",   "JG Summit Holdings, Inc.",       210, 207),
    ("LTG",   "LT Group, Inc.",                   12, 225),
    ("PGOLD", "Puregold Price Club, Inc.",      629, 567),
    ("RRHI",  "Robinsons Retail Holdings, Inc.",646, 589),
    ("GTCAP", "GT Capital Holdings, Inc.",      633, 572),
    ("SECB", "Security Bank Corporation",       32, 114),
    ("CBC",   "China Banking Corporation",      184, 104),
    ("MEG",   "Megaworld Corporation",          127, 215),
    ("SMC",   "San Miguel Corporation",         154, 165),
    ("MER",   "Manila Electric Company",        118, 137),
]

DELAY = 0.6

def _force_utf8_io():
    """Make console output Unicode-safe (Windows consoles may default to GBK).

    Logs contain ₱/→/⚠ characters; without this a console encoding error would
    turn a successfully fetched quote into a spurious failure path.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):  # unusual stream (e.g. captured)
            pass

_force_utf8_io()

# ─── HTML parsers (stockData.do) ───
RF = re.compile(r"<th>\s*(?P<l>[^<]+?)\s*</th>\s*<td[^>]*>(?P<v>.*?)</td>", re.DOTALL)
RC = re.compile(r"(?P<d>up|down)\s+(?P<a>[\d,\.]+)\s*\(\s*(?P<p>[\-\d,\.]+)\s*%\)")
RP = re.compile(r"(?P<pr>[\d,\.]+)\s*\((?P<dt>[^)]+)\)")
RA = re.compile(r"As of\s+(?P<ts>[^<]+?)</span>")
RN = re.compile(r'<div class="compInfo">\s*<p[^>]*>(?P<n>[^<]+)</p>', re.DOTALL)
RL = re.compile(r'<img\s+src="(/clogo/[^"]+)"\s+alt="Logo"', re.IGNORECASE)
RX = re.compile(r'[\d\.\-]+')

LB = {"Status":"status","Market Capitalization":"market_cap",
      "Outstanding Shares":"outstanding_shares","Listed Shares":"listed_shares",
      "Issued Shares":"issued_shares","Free Float Level(%)":"free_float_pct",
      "Foreign Ownership Limit(%)":"foreign_ownership_limit_pct",
      "Last Traded Price":"last_traded_price","Open":"open",
      "Previous Close and Date":"_pc","Change(% Change)":"_ch",
      "Value":"value","Volume":"volume","High":"high","Low":"low",
      "Average Price":"average_price","52-Week High":"fifty_two_week_high",
      "52-Week Low":"fifty_two_week_low",
      "P/E Ratio":"pe_ratio","Sector P/E Ratio":"sector_pe_ratio",
      "Book Value":"book_value","P/BV Ratio":"pbv_ratio"}

def _strip(s):
    s = s.replace("&nbsp;"," ").replace("&amp;","&")
    return re.sub(r"<[^>]+>","",s).strip()

def _f(s):
    if s is None: return None
    try: return float(s.replace(",","").strip())
    except ValueError: return None

def parse(html, sym, name):
    o = {"symbol":sym,"name":name,"as_of":None,"logo_url":None}
    m = RA.search(html)
    if m: o["as_of"] = m.group("ts").strip()
    m = RN.search(html)
    if m: o["name"] = m.group("n").strip()
    m = RL.search(html)
    if m: o["logo_url"] = "https://edge.pse.com.ph" + m.group(1)
    for m in RF.finditer(html):
        lbl = m.group("l").strip()
        key = LB.get(lbl)
        if key is None: continue
        t = _strip(m.group("v"))
        if not t: continue
        if key == "_pc":
            pm = RP.search(t)
            if pm:
                o["previous_close"] = _f(pm.group("pr"))
                o["previous_close_date"] = pm.group("dt").strip()
            continue
        if key == "_ch":
            cm = RC.search(t)
            if cm:
                o["change"] = cm.group("d")
                o["change_amount"] = _f(cm.group("a"))
                o["change_pct"] = _f(cm.group("p"))
            continue
        if key.endswith("_pct"):
            n = RX.search(t)
            o[key] = float(n.group(0)) if n else None
        elif any(k in key for k in ("price","open","high","low","value","volume",
                                     "cap","shares","lot","average","_year","ratio","book","par")):
            o[key] = _f(t)
        else:
            o[key] = t
    return o

# ─── Index page parsers ───
RE_IDX_ROW = re.compile(
    r'<td class="label">(?P<n>[^<]+)</td>\s*'
    r'<td[^>]*>(?P<v>[\d,\.]+)</td>\s*'
    r'<td[^>]*>\s*(?P<c>[\-\d,\.]*)\s*</td>\s*'
    r'<td[^>]*>(?P<p>[^<]*)</td>', re.DOTALL)
RM = re.compile(r"MARKET\s*:\s*(\w+)")
RM2 = re.compile(r"As of\s+([^<]+)</th>")
RK = re.compile(r'<td class="alignL">(?P<k>[^<]+)</td>\s*<td class="alignR">\s*(?P<v>[\d,\.]+)\s*</td>')

def parse_idx(html):
    o = {"as_of":None,"market_status":None,"indices":[],"market_summary":{}}
    m = RM.search(html)
    if m: o["market_status"] = m.group(1).strip()
    m = RM2.search(html)
    if m: o["as_of"] = m.group(1).strip()
    for m in RE_IDX_ROW.finditer(html):
        o["indices"].append({"name":m.group("n").strip(),"value":_f(m.group("v")),
                             "change":_f(m.group("c")) if m.group("c").strip() else None,
                             "change_pct":_f(m.group("p").replace("▲","").replace("▼",""))})
    for m in RK.finditer(html):
        o["market_summary"][m.group("k").strip()] = _f(m.group("v"))
    return o

# ─── HTTP ───
def fetch(url):
    with urlopen(Request(url, headers=H), timeout=30) as r:
        return r.read().decode(r.headers.get_content_charset() or "utf-8", errors="replace")

def parse_history_payload(data):
    """Convert a DisclosureCht.ax JSON payload into compact OHLCV dicts."""
    rows = []
    for r in data.get("chartData", []):
        # CHART_DATE format: "Aug 27, 2026 00:00:00" → "2026-08-27"
        d = r["CHART_DATE"][:12]  # "Aug 27, 2026"
        try:
            dt = datetime.strptime(d, "%b %d, %Y").strftime("%Y-%m-%d")
        except ValueError:
            continue
        rows.append({
            "d": dt,
            "o": r["OPEN"],
            "h": r["HIGH"],
            "l": r["LOW"],
            "c": r["CLOSE"],
            "v": int(r["VALUE"]),
        })
    return rows

def fetch_history(cid, sid, start_date, end_date):
    """POST to /common/DisclosureCht.ax — returns list of OHLCV dicts."""
    url = f"{BASE}/common/DisclosureCht.ax"
    body = json.dumps({"cmpy_id": cid, "security_id": sid,
                        "startDate": start_date, "endDate": end_date}).encode()
    req = Request(url, data=body, method="POST", headers={
        **H,
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Referer": f"{BASE}/companyPage/stockData.do?cmpy_id={cid}",
    })
    with urlopen(req, timeout=30) as r:
        data = json.loads(r.read().decode("utf-8", errors="replace"))
    return parse_history_payload(data)

# ─── Baseline / stale helpers ───
def load_baseline(path):
    """Read a previous JSON output. Missing or corrupt file → {} (first run)."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}

def mark_stale_stock(quote, baseline_generated_utc):
    """Tag a carried-over quote so consumers can tell it is not this run's."""
    q = dict(quote)
    q["stale"] = True
    q["stale_generated_utc"] = baseline_generated_utc
    note = f"Stale — carried from {baseline_generated_utc} UTC snapshot"
    q["note"] = note if not q.get("note") else f"{q['note']}; {note}"
    return q

def mark_stale_index(index, baseline_generated_utc):
    """Tag a carried-over index block."""
    idx = dict(index)
    idx["stale"] = True
    idx["stale_generated_utc"] = baseline_generated_utc
    return idx

def merge_history_rows(old_rows, new_rows):
    """Merge daily candles by date; new rows win on duplicate dates.

    The result is sorted ascending by date and never shrinks because the
    caller passed an empty ``new_rows`` — baseline-only dates are retained.
    """
    by_date = {}
    for row in old_rows or []:
        if isinstance(row, dict) and row.get("d"):
            by_date[row["d"]] = row
    for row in new_rows or []:
        if isinstance(row, dict) and row.get("d"):
            by_date[row["d"]] = row  # fresh candle overrides same-date baseline
    return [by_date[d] for d in sorted(by_date)]

def atomic_write(path, text):
    """Write text via a same-directory temp file + os.replace (crash-safe)."""
    path = Path(path)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        try: os.unlink(tmp)
        except OSError: pass
        raise

# ─── Renderers ───
def render_json(quotes, index, gen):
    return json.dumps({"generated_utc":gen,"source":BASE,
                       "index":index,"stocks":quotes},
                      indent=2, ensure_ascii=False) + "\n"

def _money(v): return f"₱{v:,.2f}" if v is not None else "—"
def _num(v):
    if v is None: return "—"
    a = abs(v)
    if a >= 1e9: return f"{v/1e9:.2f}B"
    if a >= 1e6: return f"{v/1e6:.2f}M"
    if a >= 1e3: return f"{v/1e3:.1f}K"
    return f"{v:g}"

def _chg(c):
    if not c.get("change"): return "—"
    arrow = "▲" if c["change"]=="up" else "▼"
    sign = "+" if c["change"]=="up" else "-"
    pct = c.get("change_pct"); amt = c.get("change_amount")
    if pct is None or amt is None: return f"{arrow} {c['change']}"
    return f"{arrow} {sign}{abs(amt):.2f} ({sign}{abs(pct):.2f}%)"

def _stale_tag(q):
    if not q.get("stale"): return ""
    return f" ⚠️ **stale** (carried from {q.get('stale_generated_utc','?')} UTC)"

def render_md(quotes, index, gen):
    stale_n = sum(1 for q in quotes if q.get("stale"))
    L = ["# ph-stocks — Philippine Stock Exchange snapshot","",
         f"_Last updated: **{gen}** UTC_",""]
    if stale_n:
        L.append(f"_⚠️ **{stale_n} row(s) could not be refreshed this run and "
                 f"show values carried from a previous snapshot** (marked **stale**)._")
        L.append("")
    L += ["_Source: [PSE Edge](https://edge.pse.com.ph) — refreshed every hour_",""]
    if index:
        if index.get("market_status"):
            L.append(f"**Market status:** `{index['market_status']}`  ")
            if index.get("as_of"): L.append(f"**As of:** {index['as_of']}  ")
            if index.get("stale"):
                L.append(f"**⚠️ Index data stale** — carried from "
                         f"{index.get('stale_generated_utc','?')} UTC  ")
            L.append("")
        if index.get("indices"):
            L += ["## Indices","","| Index | Value | Change | % Change |","|---|---:|---:|---:|"]
            for idx in index["indices"]:
                v   = f"{idx['value']:,.2f}" if idx.get("value") is not None else "—"
                chg = (f"{idx['change']:+,.2f}" if idx.get("change") is not None else "—")
                pct = (f"{idx['change_pct']:+,.2f}%" if idx.get("change_pct") is not None else "—")
                L.append(f"| {idx['name']} | {v} | {chg} | {pct} |")
            if index.get("stale"):
                L.append("")
                L.append(f"_⚠️ Index figures are stale — carried from "
                         f"{index.get('stale_generated_utc','?')} UTC._")
            L.append("")
        ms = index.get("market_summary") or {}
        if ms:
            L += ["## Market Summary","","| Metric | Value |","|---|---:|"]
            for k,v in ms.items(): L.append(f"| {k} | {_num(v)} |")
            L.append("")
    tracking = f"_Tracking {len(quotes)} Philippine blue chips."
    if stale_n:
        tracking += f" **{stale_n} stale** (values carried from the previous snapshot)._"
    else:
        tracking += "_"
    L += ["## Stocks","",tracking,"",
          "| Symbol | Last | Open | High | Low | Prev Close | Change | Volume | Value | Mkt Cap |",
          "|---|---:|---:|---:|---:|---:|---|---:|---:|---:|"]
    for q in sorted(quotes, key=lambda x: x["symbol"]):
        L.append(f"| **{q['symbol']}**{_stale_tag(q)} | {_money(q.get('last_traded_price'))} | "
                 f"{_money(q.get('open'))} | {_money(q.get('high'))} | {_money(q.get('low'))} | "
                 f"{_money(q.get('previous_close'))} | {_chg(q)} | {_num(q.get('volume'))} | "
                 f"{_num(q.get('value'))} | {_num(q.get('market_cap'))} |")
    L += ["","---","",
          "Auto-updated every hour by `.github/workflows/update.yml`.  ",
          "Data source: [PSE Edge](https://edge.pse.com.ph).",""]
    return "\n".join(L)

# ─── Orchestration ───
def run(root=ROOT, tickers=T, fetcher=fetch, history_fetcher=fetch_history,
        sleeper=time.sleep, now=None):
    """One update pass. Returns a process exit code (0 ok, 1 total failure).

    All side-effecting collaborators are injectable so the whole flow is
    testable offline with local HTML/JSON fixtures.
    """
    root = Path(root)
    now = now or datetime.now(timezone.utc)
    gen = now.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[info] ph-stocks update starting at {gen} UTC")

    # ─── Baselines from the last published run ───
    baseline_snap = load_baseline(root / "stocks.json")
    baseline_hist = load_baseline(root / "history.json")
    baseline_quotes = {q.get("symbol"): q
                       for q in baseline_snap.get("stocks", [])
                       if isinstance(q, dict) and q.get("symbol")}
    baseline_gen = baseline_snap.get("generated_utc")
    baseline_index = baseline_snap.get("index")
    print(f"[info] baseline: {len(baseline_quotes)} stocks from "
          f"{baseline_gen or 'no baseline'}")

    # ─── Stock pages ───
    quotes = []
    fresh_syms, stale_syms, fails = set(), [], []
    for i, (sym, name, cid, sid) in enumerate(tickers):
        try:
            html = fetcher(f"{BASE}/companyPage/stockData.do?cmpy_id={cid}")
            q = parse(html, sym, name)
            if q.get("last_traded_price") is None:
                if q.get("status","").lower()=="suspended" and q.get("previous_close") is not None:
                    q["last_traded_price"] = q["previous_close"]
                    q["note"] = "Suspended — showing previous close"
                    quotes.append(q)
                    fresh_syms.add(sym)
                    print(f"[ok] {sym:6s} SUSPENDED (prev ₱{q['previous_close']:.2f})")
                else:
                    raise ValueError(f"no price parsed (status={q.get('status')})")
            else:
                quotes.append(q)
                fresh_syms.add(sym)
                print(f"[ok] {sym:6s} -> ₱{q['last_traded_price']:.2f} "
                      f"({q.get('change','?')} {q.get('change_pct','?')}%)")
        except (HTTPError, URLError, socket.timeout, ValueError) as e:
            old = baseline_quotes.get(sym)
            if old is not None and baseline_gen:
                quotes.append(mark_stale_stock(old, baseline_gen))
                stale_syms.append(sym)
                fails.append((sym, str(e)))
                print(f"[stale] {sym:6s} fetch failed ({e}); carrying baseline "
                      f"from {baseline_gen} UTC", file=sys.stderr)
            else:
                fails.append((sym, str(e)))
                print(f"[err] {sym}: {e}", file=sys.stderr)
        except Exception as e:
            old = baseline_quotes.get(sym)
            if old is not None and baseline_gen:
                quotes.append(mark_stale_stock(old, baseline_gen))
                stale_syms.append(sym)
                fails.append((sym, repr(e)))
                print(f"[stale] {sym:6s} {e!r}; carrying baseline from "
                      f"{baseline_gen} UTC", file=sys.stderr)
            else:
                fails.append((sym, repr(e)))
                print(f"[err] {sym}: {e!r}", file=sys.stderr)
        if i < len(tickers)-1:
            sleeper(DELAY)

    print(f"[info] fresh {len(fresh_syms)}/{len(tickers)}; stale carries "
          f"{len(stale_syms)}; unrecoverable failures {len(fails) - len(stale_syms)}")
    for s, e in fails:
        print(f"        {s}: {e}")

    if not fresh_syms:
        # Nothing could be refreshed: keep every published file untouched.
        print("[fatal] all stock fetches failed; leaving existing outputs "
              "untouched", file=sys.stderr)
        return 1

    # ─── Index page (falls back to baseline index) ───
    print("[info] fetching index page...")
    idx = None
    idx_stale = False
    try:
        idx = parse_idx(fetcher(f"{BASE}/index/form.do"))
        if not idx.get("indices"):
            raise ValueError("no indices parsed")
        print(f"[info] index: market={idx.get('market_status')} "
              f"indices={len(idx.get('indices') or [])}")
    except Exception as e:
        if isinstance(baseline_index, dict) and baseline_gen:
            idx = mark_stale_index(baseline_index, baseline_gen)
            idx_stale = True
            print(f"[stale] index fetch failed ({e}); carrying baseline index "
                  f"from {baseline_gen} UTC", file=sys.stderr)
        else:
            print(f"[warn] index: {e}", file=sys.stderr)

    # ─── History: merge per symbol, per date ───
    end = now.replace(tzinfo=None)
    start = end - timedelta(days=90)
    sd = start.strftime("%m-%d-%Y")
    ed = end.strftime("%m-%d-%Y")
    print(f"[info] fetching 90-day history ({sd} → {ed})...")
    history = {"generated_utc": gen, "stocks": {}}
    baseline_series = baseline_hist.get("stocks", {})
    if not isinstance(baseline_series, dict):
        baseline_series = {}
    for j, (sym, _, cid, sid) in enumerate(tickers):
        old_rows = baseline_series.get(sym, [])
        try:
            new_rows = history_fetcher(cid, sid, sd, ed)
            merged = merge_history_rows(old_rows, new_rows)
            history["stocks"][sym] = merged
            print(f"[hist] {sym:6s} {len(new_rows)} new, {len(old_rows)} baseline "
                  f"→ {len(merged)} merged")
        except Exception as e:
            # Failed history call: retain the baseline series verbatim (may be
            # empty on first run), never overwrite it with a blank array.
            history["stocks"][sym] = merge_history_rows(old_rows, [])
            print(f"[warn] history {sym}: {e} — keeping {len(old_rows)} baseline "
                  f"candles", file=sys.stderr)
        if j < len(tickers)-1:
            sleeper(DELAY)

    # ─── Write outputs atomically ───
    atomic_write(root / "stocks.json", render_json(quotes, idx, gen))
    atomic_write(root / "stocks.md", render_md(quotes, idx, gen))
    atomic_write(root / "history.json",
                 json.dumps(history, separators=(",",":"), ensure_ascii=False))
    print(f"[info] wrote stocks.json ({len(quotes)} quotes, "
          f"{len(stale_syms)} stale; index {'stale' if idx_stale else 'fresh'})")
    print(f"[info] wrote stocks.md ({len(quotes)} quotes)")
    print(f"[info] wrote history.json "
          f"({sum(len(v) for v in history['stocks'].values())} candles)")
    print("[ok] done")
    return 0

def main():
    return run()

if __name__ == "__main__":
    sys.exit(main())
