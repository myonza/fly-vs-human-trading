"""Shared settings and helpers for the US scenario pipeline (Task 4).

fetch_us_daily.py downloads Yahoo daily bars for every scenario candidate and
caches them under data/markets/us/. build_scenarios.py reads that cache and
writes data/scenarios/. Standard library only; no API keys.
"""

from __future__ import annotations

import csv
import datetime as dt
import http.client
import io
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "data"
US_DIR = DATA_DIR / "markets" / "us"
SCENARIO_DIR = DATA_DIR / "scenarios"
INDEX_PATH = SCENARIO_DIR / "index.json"
MANIFEST_PATH = US_DIR / "_manifest.json"
MEMBERSHIP_PATH = US_DIR / "_sp500_historical_components.csv"
MEMBERSHIP_URL = (
    "https://raw.githubusercontent.com/fja05680/sp500/master/"
    "S%26P%20500%20Historical%20Components%20%26%20Changes%20(Updated).csv"
)
YAHOO_URL = "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
SOURCE = "Yahoo Finance public chart API (no key); S&P 500 membership from fja05680/sp500 (GitHub)"
BENCHMARK = "^GSPC"

LOOKBACK_DAYS = 60
POOL_SIZE = 100
LEVEL_STEPS = 40
LEVEL_COUNT = 3
CALENDAR_BEFORE_DAYS = 120   # calendar days before start; holds the 60 trading days needed
CALENDAR_AFTER_DAYS = 220    # calendar days after start; holds 120 trading steps
MAX_RETRIES = 3              # retries after the first attempt, transient errors only
RETRY_WAIT_SECONDS = 2       # wait before each retry
PAUSE_SECONDS = 0.35         # pause between symbols
ABORT_AFTER_TRANSIENT = 10   # consecutive transient failures (after retries) before stopping
# Errors that may succeed on a later attempt. Other failures are final for this run.
TRANSIENT = frozenset({"network", "timeout", "http_429", "http_5xx"})
# Definitive answers from Yahoo. These windows are never requested again.
NO_DATA = frozenset({"http_400", "http_404", "empty"})

SCENARIOS = [
    {
        "id": "2008-crisis",
        "title": "2008 年金融危机：雷曼破产",
        "regime": "bear",
        "season_start": "2008-09-02",
        "rationale": "2008-09-01 为劳动节休市，取其后首个交易日。第一关覆盖 9 月 15 日雷曼破产。",
        "note_extra": "本数据源的 2008 年成分记录中没有雷曼兄弟（LEH），所以雷曼不在候选池中，第一关的破产事件没有对应的池内股票。",
    },
    {
        "id": "2020-covid",
        "title": "2020 年 3 月疫情暴跌",
        "regime": "reversal",
        "season_start": "2020-02-19",
        "rationale": "2020-02-19 是 2 月最高收盘日（标普 500 收于 3386.15 点）。关卡覆盖 3 月 23 日低点（2237.40 点）与随后的反弹。",
    },
    {
        "id": "2023-ai",
        "title": "2023–2024 年 AI 行情",
        "regime": "bull",
        "season_start": "2023-10-02",
        "rationale": "从 2023 年 10 月首个交易日开始，到 2024 年 3 月底结束。第一关覆盖 10 月 27 日低点（4117.37 点）后的反弹。",
    },
]

RULES = {
    "fee_rate": 0.001,
    "fee_basis": "each_side",
    "t_plus_one": False,
    "price_limit": None,
    "lot_size": None,
    "fractional_shares": True,
    "stamp_duty_sell": 0,
    "commission": 0,
    "price_field": "adjclose",
}


# ---------------------------------------------------------------- dates and symbols

def shift_days(day: str, days: int) -> str:
    return (dt.date.fromisoformat(day) + dt.timedelta(days=days)).isoformat()


def yahoo_symbol(ticker: str) -> str:
    """S&P membership tickers use dots (BRK.B); Yahoo uses dashes (BRK-B)."""
    return ticker.strip().replace(".", "-")


def epoch_utc(day: str) -> int:
    return int(dt.datetime.fromisoformat(day).replace(tzinfo=dt.timezone.utc).timestamp())


# ---------------------------------------------------------------- windows

def merge_windows(windows):
    """Merge overlapping [start, end] ISO date windows. Input and output are lists of [start, end]."""
    merged = []
    for start, end in sorted((w[0], w[1]) for w in windows):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return merged


def window_covered(windows, start: str, end: str) -> bool:
    return any(w[0] <= start and end <= w[1] for w in windows)


def benchmark_window(scenario):
    return (
        shift_days(scenario["season_start"], -CALENDAR_BEFORE_DAYS),
        shift_days(scenario["season_start"], CALENDAR_AFTER_DAYS),
    )


def build_timeline(scenario, calendar, windows):
    """Locate the scenario dates on the benchmark trading calendar.

    calendar: sorted ISO trading dates from ^GSPC. windows: cached ^GSPC windows.
    Levels are 40 trading steps each. Adjacent levels share one endpoint date.
    """
    sid = scenario["id"]
    start = scenario["season_start"]
    position = {day: i for i, day in enumerate(calendar)}
    if start not in position:
        raise ValueError(f"{sid}: season_start {start} is not a benchmark trading day")
    i0 = position[start]
    last = i0 + LEVEL_STEPS * LEVEL_COUNT
    if i0 < LOOKBACK_DAYS:
        raise ValueError(f"{sid}: fewer than {LOOKBACK_DAYS} trading days before season_start")
    if last >= len(calendar):
        raise ValueError(f"{sid}: calendar ends before the season end")
    dates = calendar[i0 - LOOKBACK_DAYS:last + 1]
    if not window_covered(windows, dates[0], dates[-1]):
        raise ValueError(f"{sid}: benchmark not cached for {dates[0]}..{dates[-1]}")
    levels = [
        {"index": k + 1, "start": calendar[i0 + k * LEVEL_STEPS], "end": calendar[i0 + (k + 1) * LEVEL_STEPS]}
        for k in range(LEVEL_COUNT)
    ]
    return {
        "pre_dates": dates[:LOOKBACK_DAYS],
        "dates": dates,
        "levels": levels,
        "season_start": start,
        "season_end": calendar[last],
    }


# ---------------------------------------------------------------- JSON files

def write_json(path: Path, payload, compact: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if compact:
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    else:
        text = json.dumps(payload, ensure_ascii=False, indent=2)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text + "\n", encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path):
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def symbol_path(symbol: str) -> Path:
    return US_DIR / f"{symbol.replace('^', '_')}.json"


def read_symbol(symbol: str):
    return read_json(symbol_path(symbol))


def merge_into_cache(symbol: str, rows, window) -> None:
    """Merge freshly fetched rows for one window into the symbol file, keeping rows sorted by date."""
    current = read_symbol(symbol) or {
        "symbol": symbol,
        "market": "US",
        "source": SOURCE,
        "amount_source": "close_x_volume",
        "windows": [],
        "rows": [],
    }
    by_date = {row["date"]: row for row in current["rows"]}
    for row in rows:
        if window[0] <= row["date"] <= window[1]:
            by_date[row["date"]] = row
    current["rows"] = [by_date[day] for day in sorted(by_date)]
    current["windows"] = merge_windows(current["windows"] + [[window[0], window[1]]])
    current["fetched_at"] = dt.datetime.now(dt.timezone.utc).isoformat()
    write_json(symbol_path(symbol), current)


# ---------------------------------------------------------------- manifest of fetch attempts

def load_manifest() -> dict:
    return read_json(MANIFEST_PATH) or {}


def save_manifest(manifest: dict) -> None:
    write_json(MANIFEST_PATH, manifest, compact=False)


def manifest_entry(manifest: dict, symbol: str, window):
    for entry in manifest.get(symbol, []):
        if entry["window"] == [window[0], window[1]]:
            return entry
    return None


def record_manifest(manifest, symbol, window, status, detail, attempts, rows) -> None:
    entries = [e for e in manifest.get(symbol, []) if e["window"] != [window[0], window[1]]]
    entries.append({
        "window": [window[0], window[1]],
        "status": status,
        "detail": detail,
        "attempts": attempts,
        "rows": rows,
        "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    })
    manifest[symbol] = entries


# ---------------------------------------------------------------- Yahoo

def _num(value):
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _parse_chart(body: str):
    """Returns (status, rows, detail). Rows are raw Yahoo values; null fields stay None."""
    try:
        payload = json.loads(body)
        chart = payload.get("chart") or {}
        results = chart.get("result")
        if not results:
            return "empty", None, str(chart.get("error"))[:200]
        block = results[0]
        stamps = block.get("timestamp") or []
        if not stamps:
            return "empty", None, "no timestamps"
        indicators = block.get("indicators") or {}
        quote = (indicators.get("quote") or [{}])[0] or {}
        adjusted_block = (indicators.get("adjclose") or [{}])[0] or {}
        adjusted = adjusted_block.get("adjclose") or []

        def pick(series, i):
            return _num(series[i]) if series and i < len(series) else None

        by_date = {}
        for i, stamp in enumerate(stamps):
            day = dt.datetime.fromtimestamp(stamp, dt.timezone.utc).date().isoformat()
            close = pick(quote.get("close"), i)
            volume = pick(quote.get("volume"), i)
            by_date[day] = {
                "date": day,
                "open": pick(quote.get("open"), i),
                "high": pick(quote.get("high"), i),
                "low": pick(quote.get("low"), i),
                "close": close,
                "adjclose": pick(adjusted, i),
                "volume": volume,
                "amount": close * volume if close is not None and volume is not None else None,
                "suspended": False,
            }
        return "ok", [by_date[day] for day in sorted(by_date)], ""
    except ValueError as exc:
        return "parse", None, f"invalid JSON: {exc}"[:200]
    except (AttributeError, IndexError, KeyError, TypeError) as exc:
        return "parse", None, f"{type(exc).__name__}: {exc}"[:200]


def _yahoo_once(symbol: str, start: str, end: str):
    """One HTTP request. `end` is inclusive. Returns (status, rows, detail)."""
    end_exclusive = shift_days(end, 1)  # Yahoo period2 is exclusive
    query = urllib.parse.urlencode({
        "period1": epoch_utc(start),
        "period2": epoch_utc(end_exclusive),
        "interval": "1d",
    })
    url = YAHOO_URL.format(symbol=urllib.parse.quote(symbol)) + "?" + query
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            body = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        snippet = exc.read()[:160].decode("utf-8", errors="replace")
        if exc.code == 429:
            status = "http_429"
        elif exc.code >= 500:
            status = "http_5xx"
        else:
            status = f"http_{exc.code}"
        return status, None, f"HTTP {exc.code}; {snippet}"
    except TimeoutError:
        return "timeout", None, "read timeout"
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            return "timeout", None, str(exc.reason)[:200]
        return "network", None, str(exc.reason)[:200]
    except http.client.HTTPException as exc:  # e.g. IncompleteRead: connection dropped mid-body
        return "network", None, f"{type(exc).__name__}: {exc}"[:200]
    except OSError as exc:
        return "network", None, f"{type(exc).__name__}: {exc}"[:200]
    return _parse_chart(body)


def yahoo_chart(symbol: str, start: str, end: str):
    """One attempt, plus up to MAX_RETRIES retries for TRANSIENT errors, RETRY_WAIT_SECONDS apart.

    HTTP 4xx, empty results and parse errors are returned after one attempt.
    """
    attempts = []
    status, rows, detail = "network", None, ""
    for attempt in range(MAX_RETRIES + 1):
        status, rows, detail = _yahoo_once(symbol, start, end)
        attempts.append(status)
        if status not in TRANSIENT or attempt == MAX_RETRIES:
            break
        time.sleep(RETRY_WAIT_SECONDS)
    return {"status": status, "rows": rows if status == "ok" else None, "detail": detail, "attempts": attempts}


# ---------------------------------------------------------------- S&P 500 membership

def load_membership() -> dict:
    """Map each snapshot date to its unique ticker list. The public CSV is cached locally after the first download."""
    if not MEMBERSHIP_PATH.exists():
        request = urllib.request.Request(MEMBERSHIP_URL, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=60) as response:
            body = response.read().decode("utf-8")
        MEMBERSHIP_PATH.parent.mkdir(parents=True, exist_ok=True)
        MEMBERSHIP_PATH.write_text(body, encoding="utf-8")
    text = MEMBERSHIP_PATH.read_text(encoding="utf-8-sig")
    reader = csv.reader(io.StringIO(text))
    header = [h.strip() for h in next(reader)]
    if header[:2] != ["date", "tickers"]:
        raise ValueError(f"unexpected membership header: {header}")
    snapshots = {}
    for row in reader:
        if len(row) < 2 or not row[0].strip():
            continue
        tickers = [t.strip() for t in row[1].split(",") if t.strip()]
        snapshots[row[0].strip()] = list(dict.fromkeys(tickers))
    return snapshots


def membership_on(snapshots: dict, day: str):
    """Latest snapshot dated on or before `day`. Returns (snapshot_date, tickers)."""
    known = [d for d in snapshots if d <= day]
    if not known:
        raise ValueError(f"no membership snapshot on or before {day}")
    snapshot = max(known)
    return snapshot, snapshots[snapshot]
