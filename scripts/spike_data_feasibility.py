"""Task 1 feasibility spike: can we build point-in-time hot-stock pools?

What it checks:
- A-share universe from AKShare listing and delisting tables (metadata only, no per-code calls).
- A-share daily history from Sina (stock_zh_a_hist_sina, hfq) on a seeded random sample,
  with the 60-trading-day lookback before each candidate start date.
- Sina history for a few delisted A-shares that were alive on the 2008-09-01 candidate date.
- US: historical S&P 500 membership (public CSV) and Yahoo chart coverage for the
  60 trading days before 2008-09-01, for every constituent on that date.

Writes data/spike/feasibility.json. Run with the project venv:
    .\\.venv\\Scripts\\python.exe scripts\\spike_data_feasibility.py
"""

from __future__ import annotations

import csv
import datetime as dt
import io
import json
import math
import numbers
import random
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import akshare as ak
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "spike" / "feasibility.json"

SAMPLE_SEED = 20261126
SAMPLE_SIZE = 30
LOOKBACK = 60
PAUSE_RANGE = (0.5, 1.0)
SINA_ABORT_AFTER = 3          # consecutive Sina exceptions before stopping (no retries)
DELISTED_PROBE_SIZE = 5

CN_CANDIDATE_DATES = ["2008-09-01", "2015-06-01"]
CN_FETCH_START = "20070601"
CN_FETCH_END = "20150601"
A_PREFIXES = ("600", "601", "603", "605", "688", "000", "001", "002", "003", "300", "301")
SH_PREFIXES = ("600", "601", "603", "605", "688")
CN_FIELDS = ["date", "open", "high", "low", "close", "volume", "amount", "outstanding_share", "turnover"]
CN_FIELD_DESCRIPTION = {
    "date": "交易日",
    "open": "开盘价（后复权）",
    "high": "最高价（后复权）",
    "low": "最低价（后复权）",
    "close": "收盘价（后复权）",
    "volume": "成交量（股，未复权）",
    "amount": "成交额（元，未复权）",
    "outstanding_share": "流通股本（股）",
    "turnover": "换手率",
}

US_MEMBERSHIP_DATE = "2008-09-01"
US_OTHER_DATES = ["2020-02-03", "2023-10-02"]
US_FETCH_START = "2007-06-01"
US_FETCH_END = "2008-09-02"   # Yahoo period2 is exclusive, so this keeps 2008-09-01.
US_SAMPLE_SIZE = 3
YAHOO_RETRIES = 3
YAHOO_BACKOFF = (2, 5)        # seconds to wait before retry 2 and retry 3
YAHOO_ABORT_AFTER = 10        # consecutive transient failures (after retries) before stopping
SP500_CSV = (
    "https://raw.githubusercontent.com/fja05680/sp500/master/"
    "S%26P%20500%20Historical%20Components%20%26%20Changes%20(Updated).csv"
)
US_FIELDS = ["open", "high", "low", "close", "adjclose", "volume"]


# ---------------------------------------------------------------- helpers

def pause(rng):
    time.sleep(rng.uniform(*PAUSE_RANGE))


def clean_date(value):
    text = str(value)[:10]
    return text if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text) else None


def jsonable(obj):
    if isinstance(obj, dict):
        return {str(k): jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [jsonable(v) for v in obj]
    if obj is None or isinstance(obj, (bool, str)):
        return obj
    if isinstance(obj, numbers.Integral):
        return int(obj)
    if isinstance(obj, numbers.Real):
        value = float(obj)
        return value if math.isfinite(value) else None
    return str(obj)


def wilson_interval(successes, n, z=1.96):
    if n == 0:
        return None, None
    p = successes / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return round(centre - half, 3), round(centre + half, 3)


# ---------------------------------------------------------------- A-shares

def a_share_universe():
    """Listed codes plus delisted codes from SSE and SZSE tables, filtered to A-share prefixes."""
    universe = {}
    now = ak.stock_info_a_code_name()
    for code, name in zip(now["code"], now["name"]):
        universe[str(code).zfill(6)] = {
            "name": str(name), "status": "listed", "list_date": None, "delist_date": None,
            "source": "stock_info_a_code_name",
        }
    # The delisting tables can hold several rows per code (re-listings). The first row is kept.
    duplicate_rows = []
    sh = ak.stock_info_sh_delist(symbol="全部")
    for _, row in sh.iterrows():
        code = str(row["公司代码"]).zfill(6)
        if code in universe:
            duplicate_rows.append(code)
            continue
        universe[code] = {
            "name": str(row["公司简称"]), "status": "delisted",
            "list_date": clean_date(row["上市日期"]), "delist_date": clean_date(row["暂停上市日期"]),
            "source": "stock_info_sh_delist",
        }
    sz = ak.stock_info_sz_delist(symbol="终止上市公司")
    for _, row in sz.iterrows():
        code = str(row["证券代码"]).zfill(6)
        if code in universe:
            duplicate_rows.append(code)
            continue
        universe[code] = {
            "name": str(row["证券简称"]), "status": "delisted",
            "list_date": clean_date(row["上市日期"]), "delist_date": clean_date(row["终止上市日期"]),
            "source": "stock_info_sz_delist",
        }
    a_only = {code: meta for code, meta in universe.items() if code.startswith(A_PREFIXES)}
    meta = {
        "raw_listed_rows": len(now),
        "raw_sh_delist_rows": len(sh),
        "raw_sz_delist_rows": len(sz),
        "duplicate_code_rows_skipped": len(duplicate_rows),
        "duplicate_codes": sorted(set(duplicate_rows)),
        "prefix_filter": list(A_PREFIXES),
    }
    return a_only, meta


def delisted_alive_on(universe, date):
    """Delisted codes whose listing and delisting table dates bracket the candidate date."""
    return sorted(
        code for code, m in universe.items()
        if m["status"] == "delisted" and m["list_date"] and m["delist_date"]
        and m["list_date"] <= date < m["delist_date"]
    )


def sina_symbol(code):
    return ("sh" if code.startswith(SH_PREFIXES) else "sz") + code


def sina_history(code):
    """One request, no retry. Returns (status, frame, detail)."""
    try:
        frame = ak.stock_zh_a_hist_sina(
            symbol=sina_symbol(code), start_date=CN_FETCH_START, end_date=CN_FETCH_END, adjust="hfq"
        )
    except Exception as exc:  # AKShare surfaces HTTP and parse failures as plain exceptions.
        return "error", None, f"{type(exc).__name__}: {str(exc)[:200]}"
    if frame is None or len(frame) == 0:
        return "empty", None, ""
    frame = frame.copy()
    frame["date"] = frame["date"].astype(str).str[:10]
    for col in CN_FIELDS[1:]:
        frame[col] = pd.to_numeric(frame[col], errors="coerce")
    frame = frame.sort_values("date").reset_index(drop=True)
    return "ok", frame, ""


def cn_code_summary(code, meta, frame):
    row = {
        "code": code,
        "name": meta["name"],
        "table_status": meta["status"],
        "list_date_table": meta["list_date"],
        "delist_date_table": meta["delist_date"],
    }
    if frame is None:
        return row
    last_date = frame["date"].iloc[-1]
    row.update({"rows": len(frame), "first_date": frame["date"].iloc[0], "last_date": last_date})
    for cand in CN_CANDIDATE_DATES:
        before = frame[frame["date"] < cand]
        rows_before = len(before)
        window = before.tail(LOOKBACK)
        enough = rows_before >= LOOKBACK
        row[cand] = {
            "rows_before": rows_before,
            "has_row_on_start": bool((frame["date"] == cand).any()),
            "eligible": bool(enough and last_date >= cand),
            "mean_amount_60d": float(window["amount"].mean()) if enough else None,
            "zero_volume_rows_in_lookback": int((window["volume"] == 0).sum()),
        }
    return row


def cn_field_stats(frames):
    total = sum(len(f) for f in frames.values())
    missing = []
    for col in CN_FIELDS:
        n_missing = sum(int(f[col].isna().sum()) for f in frames.values())
        missing.append({
            "field": col,
            "description": CN_FIELD_DESCRIPTION[col],
            "missing_rows": n_missing,
            "missing_rate": round(n_missing / total, 5) if total else None,
        })
    return {
        "total_rows": total,
        "fields": missing,
        "zero_volume_rows": sum(int((f["volume"] == 0).sum()) for f in frames.values()),
        "nonpositive_close_rows": sum(int((f["close"] <= 0).sum()) for f in frames.values()),
        "duplicate_date_rows": sum(int(f["date"].duplicated().sum()) for f in frames.values()),
    }


def vwap_to_close_ratio(frame, end_date):
    """Median of (amount / volume) / close before end_date. Near 1 means price and volume share one basis."""
    window = frame[frame["date"] < end_date].tail(LOOKBACK)
    ratio = (window["amount"] / window["volume"]) / window["close"]
    ratio = ratio.replace([float("inf"), float("-inf")], float("nan")).dropna()
    return round(float(ratio.median()), 4) if len(ratio) else None


def run_cn_sample(universe, pace_rng):
    sample = random.Random(SAMPLE_SEED).sample(sorted(universe), SAMPLE_SIZE)
    print(f"Sampling {SAMPLE_SIZE} A-share codes (seed {SAMPLE_SEED}) from Sina hfq history...")
    rows, frames, consecutive_errors, aborted = [], {}, 0, None
    for index, code in enumerate(sample, 1):
        meta = universe[code]
        if aborted:
            rows.append({"code": code, "name": meta["name"], "table_status": meta["status"], "sina_status": "not_requested"})
            continue
        status, frame, detail = sina_history(code)
        consecutive_errors = consecutive_errors + 1 if status == "error" else 0
        row = cn_code_summary(code, meta, frame)
        row["sina_status"] = status
        if detail:
            row["sina_detail"] = detail
        if frame is not None:
            frames[code] = frame
        rows.append(row)
        if status == "ok":
            flags = {c: row[c]["eligible"] for c in CN_CANDIDATE_DATES}
            print(f"[{index}/{SAMPLE_SIZE}] {code} {meta['name']} ({meta['status']}): ok, rows {row['rows']}, "
                  f"{row['first_date']}..{row['last_date']}, eligible {flags}")
        else:
            print(f"[{index}/{SAMPLE_SIZE}] {code} {meta['name']} ({meta['status']}): {status} {detail}")
        if consecutive_errors >= SINA_ABORT_AFTER:
            aborted = f"{consecutive_errors} consecutive Sina errors; last: {detail}"
            print("STOP:", aborted)
        pause(pace_rng)
    return rows, frames, aborted


def summarise_candidates(rows, universe_total):
    # An "empty" Sina answer means no history exists in the fetch window, so the code is not
    # eligible. It stays in the denominator. Only request errors are excluded.
    queried_rows = [r for r in rows if r.get("sina_status") in ("ok", "empty")]
    out = {}
    for cand in CN_CANDIDATE_DATES:
        eligible = [r for r in queried_rows if r.get(cand, {}).get("eligible")]
        n_queried, k = len(queried_rows), len(eligible)
        frac = k / n_queried if n_queried else None
        low, high = wilson_interval(k, n_queried)
        out[cand] = {
            "sample_queried": n_queried,
            "sample_eligible": k,
            "eligible_listed_now": sum(1 for r in eligible if r["table_status"] == "listed"),
            "eligible_delisted": sum(1 for r in eligible if r["table_status"] == "delisted"),
            "fraction": round(frac, 3) if frac is not None else None,
            "wilson95": [low, high],
            "estimated_eligible_in_universe": round(frac * universe_total) if frac is not None else None,
            "estimated_range_in_universe": [
                round(low * universe_total) if low is not None else None,
                round(high * universe_total) if high is not None else None,
            ],
            "universe_total_used": universe_total,
        }
    return out


def run_delisted_probe(universe, alive_2008, pace_rng):
    picks = random.Random(SAMPLE_SEED + 2).sample(alive_2008, min(DELISTED_PROBE_SIZE, len(alive_2008)))
    print(f"Probing Sina history for {len(picks)} delisted codes alive on {CN_CANDIDATE_DATES[0]} (per tables)...")
    rows, consecutive_errors, aborted = [], 0, None
    for code in picks:
        meta = universe[code]
        status, frame, detail = sina_history(code)
        consecutive_errors = consecutive_errors + 1 if status == "error" else 0
        row = cn_code_summary(code, meta, frame)
        row["sina_status"] = status
        if detail:
            row["sina_detail"] = detail
        rows.append(row)
        if status == "ok":
            print(f"  {code} {meta['name']}: ok, rows {row['rows']}, {row['first_date']}..{row['last_date']}, "
                  f"rows before {CN_CANDIDATE_DATES[0]}: {row[CN_CANDIDATE_DATES[0]]['rows_before']}")
        else:
            print(f"  {code} {meta['name']}: {status} {detail}")
        if consecutive_errors >= SINA_ABORT_AFTER:
            aborted = f"{consecutive_errors} consecutive Sina errors; last: {detail}"
            print("STOP:", aborted)
            break
        pause(pace_rng)
    return rows, aborted


# ---------------------------------------------------------------- US

def fetch_text(url):
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read().decode("utf-8")


def load_sp500_membership():
    rows = list(csv.reader(io.StringIO(fetch_text(SP500_CSV))))
    membership = {}
    for row in rows[1:]:
        if len(row) >= 2:
            membership[row[0].strip()] = [t.strip() for t in row[1].split(",") if t.strip()]
    return rows[0], membership


def snapshot_on(membership, date):
    """Latest membership snapshot on or before the date. Returns (snapshot_date, tickers)."""
    eligible = [d for d in membership if d <= date]
    if not eligible:
        return None, []
    key = max(eligible)
    return key, membership[key]


def to_epoch(date_str):
    return int(dt.datetime.fromisoformat(date_str).replace(tzinfo=dt.timezone.utc).timestamp())


def parse_chart(body):
    """Returns (status, rows, detail). Null prices from Yahoo stay None so missing rates are counted."""
    try:
        payload = json.loads(body)
        chart = payload.get("chart") or {}
        result = chart.get("result")
        if not result:
            return "empty", None, f"no result; error={chart.get('error')}"[:200]
        block = result[0]
        stamps = block.get("timestamp") or []
        if not stamps:
            return "empty", None, "no timestamps"
        indicators = block.get("indicators") or {}
        quote = (indicators.get("quote") or [{}])[0]
        adjclose = ((indicators.get("adjclose") or [{}])[0]).get("adjclose") or []

        def at(series, i):
            return series[i] if series and i < len(series) else None

        rows = []
        for i, ts in enumerate(stamps):
            rows.append({
                "date": dt.datetime.fromtimestamp(ts, dt.timezone.utc).date().isoformat(),
                "open": at(quote.get("open"), i),
                "high": at(quote.get("high"), i),
                "low": at(quote.get("low"), i),
                "close": at(quote.get("close"), i),
                "adjclose": at(adjclose, i),
                "volume": at(quote.get("volume"), i),
            })
        return "ok", rows, ""
    except (AttributeError, IndexError, KeyError, TypeError, ValueError) as exc:
        return "parse", None, f"{type(exc).__name__}: {str(exc)[:150]}"


def yahoo_once(symbol, start, end):
    """One HTTP request. Returns (status, rows, detail). status is ok, empty, parse, http_<code>, timeout or network."""
    query = urllib.parse.urlencode({"period1": to_epoch(start), "period2": to_epoch(end), "interval": "1d"})
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(symbol)}?{query}"
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            body = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        snippet = exc.read()[:200].decode("utf-8", errors="replace")
        if exc.code == 429:
            status = "http_429"
        elif 500 <= exc.code < 600:
            status = "http_5xx"
        else:
            status = f"http_{exc.code}"
        return status, None, f"HTTP {exc.code} {exc.reason}; body={snippet}"
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, (socket.timeout, TimeoutError)):
            return "timeout", None, str(exc.reason)[:200]
        return "network", None, str(exc.reason)[:200]
    except (socket.timeout, TimeoutError):
        return "timeout", None, "read timeout"
    except OSError as exc:
        return "network", None, f"{type(exc).__name__}: {str(exc)[:200]}"
    return parse_chart(body)


def is_transient(status):
    return status in {"network", "timeout", "parse", "http_429", "http_5xx"}


def yahoo_chart(symbol, start, end):
    """Retries transient failures only. HTTP 4xx and empty results are recorded without retry."""
    attempts = []
    for attempt in range(1, YAHOO_RETRIES + 1):
        status, rows, detail = yahoo_once(symbol, start, end)
        attempts.append(status)
        if not is_transient(status) or attempt == YAHOO_RETRIES:
            return {"status": status, "rows": rows, "detail": detail, "attempts": attempts}
        time.sleep(YAHOO_BACKOFF[attempt - 1])
    raise AssertionError("unreachable")


def us_summary(ticker, symbol, result):
    rows = result["rows"] or []
    before = [r for r in rows if r["date"] < US_MEMBERSHIP_DATE and r["close"] is not None]
    if result["status"] == "ok" and len(before) >= LOOKBACK:
        coverage = "covered"
    elif result["status"] == "ok":
        coverage = "insufficient_history"
    else:
        coverage = result["status"]
    return {
        "ticker": ticker,
        "yahoo_symbol": symbol,
        "coverage": coverage,
        "rows_before_start": len(before),
        "first_date": rows[0]["date"] if rows else None,
        "attempts": result["attempts"],
        "detail": result["detail"],
    }


def run_us_2008(membership, pace_rng):
    snap_date, tickers = snapshot_on(membership, US_MEMBERSHIP_DATE)
    unique = list(dict.fromkeys(tickers))
    print(f"S&P 500 snapshot {snap_date}: {len(tickers)} rows, {len(unique)} unique tickers. "
          f"Checking Yahoo history {US_FETCH_START}..{US_MEMBERSHIP_DATE} for each.")
    per_ticker, rows_by_ticker = [], {}
    consecutive_transient, aborted = 0, None
    for index, ticker in enumerate(unique, 1):
        symbol = ticker.replace(".", "-")
        if aborted:
            per_ticker.append({"ticker": ticker, "yahoo_symbol": symbol, "coverage": "not_checked"})
            continue
        result = yahoo_chart(symbol, US_FETCH_START, US_FETCH_END)
        summary = us_summary(ticker, symbol, result)
        per_ticker.append(summary)
        if summary["coverage"] == "covered":
            rows_by_ticker[ticker] = result["rows"]
        consecutive_transient = consecutive_transient + 1 if is_transient(result["status"]) else 0
        if summary["coverage"] != "covered":
            print(f"  [{index}/{len(unique)}] {ticker}: {summary['coverage']} attempts={result['attempts']} {summary['detail'][:120]}")
        if index % 50 == 0:
            covered_so_far = sum(1 for r in per_ticker if r["coverage"] == "covered")
            print(f"  progress {index}/{len(unique)}, covered so far {covered_so_far}")
        if consecutive_transient >= YAHOO_ABORT_AFTER:
            aborted = f"{consecutive_transient} consecutive transient Yahoo failures after retries"
            print("STOP:", aborted)
        pause(pace_rng)
    return snap_date, unique, per_ticker, rows_by_ticker, aborted


def us_field_stats(rows_by_ticker, tickers):
    frames = {}
    for t in tickers:
        frame = pd.DataFrame(rows_by_ticker[t])
        for col in US_FIELDS:
            frame[col] = pd.to_numeric(frame[col], errors="coerce")
        frames[t] = frame
    total = sum(len(f) for f in frames.values())
    fields = []
    for col in US_FIELDS:
        n_missing = sum(int(f[col].isna().sum()) for f in frames.values())
        fields.append({"field": col, "missing_rows": n_missing,
                       "missing_rate": round(n_missing / total, 5) if total else None})
    adj_differs = sum(int((f["adjclose"] - f["close"]).abs().gt(1e-9).sum())
                      for f in frames.values() if f["adjclose"].notna().any())
    return {"total_rows": total, "fields": fields, "adjclose_differs_from_close_rows": adj_differs,
            "amount_field": "absent; design approximates amount as close * volume"}


# ---------------------------------------------------------------- main

def main():
    pace_rng = random.Random(SAMPLE_SEED + 1)
    result = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "sampling": {"seed": SAMPLE_SEED, "size": SAMPLE_SIZE, "lookback_trading_days": LOOKBACK,
                     "pause_seconds": list(PAUSE_RANGE)},
    }

    print("== A-share universe ==")
    universe, universe_meta = a_share_universe()
    listed = [c for c, m in universe.items() if m["status"] == "listed"]
    delisted = [c for c, m in universe.items() if m["status"] == "delisted"]
    delisted_missing_dates = sum(1 for c in delisted if not universe[c]["list_date"] or not universe[c]["delist_date"])
    delist_dates = [universe[c]["delist_date"] for c in delisted if universe[c]["delist_date"]]
    print(f"total {len(universe)}, listed {len(listed)}, delisted {len(delisted)}")
    alive = {d: delisted_alive_on(universe, d) for d in CN_CANDIDATE_DATES}
    for d in CN_CANDIDATE_DATES:
        print(f"  delisted codes alive on {d} per tables: {len(alive[d])}")
    result["cn_universe"] = {
        **universe_meta,
        "total": len(universe),
        "listed": len(listed),
        "delisted": len(delisted),
        "delisted_missing_list_or_delist_date": delisted_missing_dates,
        "delist_date_range_table": [min(delist_dates), max(delist_dates)] if delist_dates else None,
        "delisted_alive_by_table": {d: len(alive[d]) for d in CN_CANDIDATE_DATES},
        "note": "Delisted dates come from SH 暂停上市日期 and SZ 终止上市日期. Listed codes have no list date in this table.",
    }

    print("\n== A-share history sample (Sina hfq) ==")
    cn_rows, cn_frames, cn_aborted = run_cn_sample(universe, pace_rng)
    ok_codes = [r["code"] for r in cn_rows if r.get("sina_status") == "ok"]
    status_counts = {}
    for r in cn_rows:
        status_counts[r["sina_status"]] = status_counts.get(r["sina_status"], 0) + 1
    candidates = summarise_candidates(cn_rows, len(universe))
    for d, info in candidates.items():
        print(f"  {d}: eligible {info['sample_eligible']}/{info['sample_queried']} queried sample codes, "
              f"estimate in universe {info['estimated_eligible_in_universe']} "
              f"(95% range {info['estimated_range_in_universe']})")

    example_code = next((c for c in ok_codes if next(r for r in cn_rows if r["code"] == c)[CN_CANDIDATE_DATES[0]]["eligible"]), None)
    cn_field_table = cn_field_stats(cn_frames) if cn_frames else None
    if cn_field_table is not None and example_code:
        cn_field_table["example"] = {
            "code": example_code,
            "name": universe[example_code]["name"],
            "vwap_to_close_median_lookback": {d: vwap_to_close_ratio(cn_frames[example_code], d) for d in CN_CANDIDATE_DATES},
        }
    result["cn_sample"] = {
        "source": "stock_zh_a_hist_sina",
        "adjust": "hfq",
        "fetch_window": [CN_FETCH_START, CN_FETCH_END],
        "requests": sum(1 for r in cn_rows if r["sina_status"] != "not_requested"),
        "status_counts": status_counts,
        "aborted": cn_aborted,
        "candidates": candidates,
        "field_table": cn_field_table,
        "codes": cn_rows,
    }

    print("\n== Delisted codes alive on 2008-09-01 (Sina probe) ==")
    probe_rows, probe_aborted = run_delisted_probe(universe, alive[CN_CANDIDATE_DATES[0]], pace_rng)
    result["cn_delisted_probe"] = {"aborted": probe_aborted, "codes": probe_rows}

    print("\n== US: S&P 500 membership and Yahoo coverage ==")
    header, membership = load_sp500_membership()
    membership_counts = {}
    for d in [US_MEMBERSHIP_DATE] + US_OTHER_DATES:
        snap_date, tickers = snapshot_on(membership, d)
        membership_counts[d] = {"snapshot_date": snap_date, "rows": len(tickers), "unique": len(set(tickers))}
        print(f"  members on {d} (snapshot {snap_date}): {len(set(tickers))} unique")
    snap_date, unique, per_ticker, rows_by_ticker, us_aborted = run_us_2008(membership, pace_rng)
    covered = [r for r in per_ticker if r["coverage"] == "covered"]
    checked = [r for r in per_ticker if r["coverage"] != "not_checked"]
    coverage_counts = {}
    for r in per_ticker:
        coverage_counts[r["coverage"]] = coverage_counts.get(r["coverage"], 0) + 1
    missing = [{k: r[k] for k in ("ticker", "yahoo_symbol", "coverage", "rows_before_start", "attempts", "detail")}
               for r in per_ticker if r["coverage"] not in ("covered", "not_checked")]
    transient_attempts = sum(len(r["attempts"]) - 1 for r in per_ticker if "attempts" in r)
    print(f"Yahoo 2008 coverage: {len(covered)}/{len(unique)} "
          f"({len(covered) / len(unique):.1%}); checked {len(checked)}; "
          f"missing {len(missing)}; retry attempts {transient_attempts}")

    us_sample = random.Random(SAMPLE_SEED).sample(sorted(rows_by_ticker), min(US_SAMPLE_SIZE, len(rows_by_ticker)))
    us_field_table = us_field_stats(rows_by_ticker, us_sample) if us_sample else None
    if us_field_table is not None:
        us_field_table["sample_tickers"] = us_sample
    result["us"] = {
        "membership_header": header,
        "membership_counts": membership_counts,
        "yahoo_2008": {
            "membership_snapshot_date": snap_date,
            "tickers_total": len(unique),
            "tickers_checked": len(checked),
            "covered": len(covered),
            "coverage_rate": round(len(covered) / len(unique), 4) if unique else None,
            "coverage_counts": coverage_counts,
            "retry_attempts": transient_attempts,
            "aborted": us_aborted,
            "missing": missing,
        },
        "field_table": us_field_table,
        "per_ticker": per_ticker,
        "other_dates_yahoo_checked": False,
    }

    print("\n== Demo: one A-share stock and one US stock ==")
    if example_code:
        frame = cn_frames[example_code]
        print(f"A-share {example_code} {universe[example_code]['name']}: last 3 rows before {CN_CANDIDATE_DATES[0]}")
        print(frame[frame["date"] < CN_CANDIDATE_DATES[0]].tail(3)[["date", "open", "high", "low", "close", "volume", "amount"]].to_string(index=False))
    if us_sample:
        ticker = us_sample[0]
        frame = pd.DataFrame(rows_by_ticker[ticker])
        print(f"US {ticker} (Yahoo symbol {ticker.replace('.', '-')}): last 3 rows before {US_MEMBERSHIP_DATE}")
        print(frame[frame["date"] < US_MEMBERSHIP_DATE].tail(3).to_string(index=False))

    print("\n== Candidate start-date counts ==")
    for d, info in candidates.items():
        print(f"  A-share {d}: estimated eligible {info['estimated_eligible_in_universe']} "
              f"of {len(universe)} (sample {info['sample_eligible']}/{info['sample_queried']})")
    for d, info in membership_counts.items():
        note = f"Yahoo covered {len(covered)}/{len(unique)}" if d == US_MEMBERSHIP_DATE else "Yahoo not checked"
        print(f"  US {d}: {info['unique']} S&P 500 members ({note})")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(jsonable(result), ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nSaved {OUT}")


if __name__ == "__main__":
    main()
