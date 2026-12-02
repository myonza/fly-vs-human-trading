"""Build the US scenario files from the cached daily bars (Task 4).

Pool rule, per scenario:
- Candidates: S&P 500 members on the season start (latest snapshot on or before the start).
- Eligible: Yahoo has a valid close, adjusted close and volume on each of the 60 trading
  days before the start.
- Rank: mean of close x volume over those 60 days. Keep the top 100.
- Selection reads only rows dated before the start.

Series: every pool symbol is aligned to the scenario dates (60 warm-up days through the
season end). A day without a valid price is forward-filled from the last valid close and
marked suspended=true with volume 0.

Writes data/scenarios/US-{id}.json and replaces the US entries in data/scenarios/index.json.
Entries of other markets (CN, written by build_cn_scenarios.py) are kept unchanged. Then prints a demo.
Run after fetch_us_daily.py:  python scripts/build_scenarios.py
"""

from __future__ import annotations

import sys
from collections import Counter

from us_common import (
    BENCHMARK,
    INDEX_PATH,
    LOOKBACK_DAYS,
    NO_DATA,
    POOL_SIZE,
    RULES,
    SCENARIO_DIR,
    SCENARIOS,
    build_timeline,
    load_manifest,
    load_membership,
    manifest_entry,
    membership_on,
    read_json,
    read_symbol,
    window_covered,
    write_json,
    yahoo_symbol,
)


def _positive(value) -> bool:
    return value is not None and value > 0


def is_valid_price_row(row) -> bool:
    if row is None:
        return False
    if not (_positive(row.get("close")) and _positive(row.get("adjclose"))):
        return False
    volume = row.get("volume")
    return volume is not None and volume >= 0


def compute_pool(start: str, pre_dates, rows_by_symbol, size: int = POOL_SIZE):
    """Rank symbols by mean close x volume over pre_dates.

    rows_by_symbol maps symbol -> {date: raw row}. Only dates in pre_dates are read,
    and each of them must fall before `start`.
    Returns (pool, mean_amounts, incomplete): the top `size` symbols, the mean amount of
    every eligible symbol, and the sorted symbols that have gaps in the lookback.
    """
    if not all(day < start for day in pre_dates):
        raise ValueError("pre_dates must all fall before the season start")
    amounts, incomplete = {}, []
    for symbol, by_date in rows_by_symbol.items():
        rows = [by_date.get(day) for day in pre_dates]
        if not all(is_valid_price_row(row) for row in rows):
            incomplete.append(symbol)
            continue
        amounts[symbol] = sum(row["close"] * row["volume"] for row in rows) / len(rows)
    pool = sorted(amounts, key=lambda s: (-amounts[s], s))[:size]
    return pool, amounts, sorted(incomplete)


def build_series(by_date, dates):
    """Align one symbol to the scenario dates. Returns (rows, meta)."""
    rows, last_valid, last_trade = [], None, None
    filled = ohl_fallback = 0
    for day in dates:
        raw = by_date.get(day)
        if is_valid_price_row(raw):
            close = raw["close"]
            prices = []
            for key in ("open", "high", "low"):
                if _positive(raw.get(key)):
                    prices.append(raw[key])
                else:
                    prices.append(close)
                    ohl_fallback += 1
            row = {
                "date": day,
                "open": prices[0],
                "high": prices[1],
                "low": prices[2],
                "close": close,
                "adjclose": raw["adjclose"],
                "volume": raw["volume"],
                "suspended": False,
            }
            rows.append(row)
            last_valid, last_trade = row, day
        else:
            if last_valid is None:
                raise RuntimeError(f"no valid price before {day}")
            price = last_valid["close"]
            rows.append({
                "date": day,
                "open": price,
                "high": price,
                "low": price,
                "close": price,
                "adjclose": last_valid["adjclose"],
                "volume": 0,
                "suspended": True,
            })
            filled += 1
    meta = {
        "last_trade_date": last_trade,
        "filled_rows": filled,
        "ohl_fallback_rows": ohl_fallback,
        "stops_before_season_end": last_trade != dates[-1],
    }
    return rows, meta


def load_window_rows(symbols, window, manifest):
    """Cached rows per symbol for the window. Symbols with recorded no-data are returned separately."""
    rows_by_symbol, no_data = {}, {}
    for symbol in symbols:
        cache = read_symbol(symbol)
        if cache is not None and window_covered(cache["windows"], *window):
            rows_by_symbol[symbol] = {row["date"]: row for row in cache["rows"]}
            continue
        entry = manifest_entry(manifest, symbol, window)
        if entry is None:
            raise RuntimeError(f"{symbol}: window {window[0]}..{window[1]} not fetched; run fetch_us_daily.py")
        if entry["status"] not in NO_DATA:
            raise RuntimeError(f"{symbol}: last fetch for the window was {entry['status']}; rerun fetch_us_daily.py")
        no_data[symbol] = entry["status"]
    return rows_by_symbol, no_data


def check_calendar(calendar, dates, rows_by_symbol):
    """Days with broad stock coverage must be benchmark trading days.

    Raises if a day that most stocks traded on is missing from the benchmark calendar.
    Returns the benchmark trading days in the window that few stocks have rows for.
    """
    lo, hi = dates[0], dates[-1]
    calendar_set = set(calendar)
    presence = Counter()
    for by_date in rows_by_symbol.values():
        for day in by_date:
            if lo <= day <= hi:
                presence[day] += 1
    half = len(rows_by_symbol) / 2
    off = [day for day, count in presence.items() if count >= half and day not in calendar_set]
    if off:
        raise RuntimeError(f"stock rows on days missing from the benchmark calendar: {sorted(off)[:5]}")
    return [day for day in calendar if lo <= day <= hi and presence[day] < half]


def scenario_note(scenario, snapshot, dq, pool_meta):
    stops = [m for m in pool_meta if m["stops_before_season_end"]]
    text = (
        f"虚拟资金演示，不构成投资建议。股票池取自 {snapshot} 的 S&P 500 成分股，"
        f"其中 Yahoo 有开始前 {LOOKBACK_DAYS} 个交易日完整数据的 {dq['yahoo_with_60d_history']} 只"
        f"（覆盖率 {dq['yahoo_coverage_rate']:.1%}），按平均成交额（收盘价 × 成交量）取前 {POOL_SIZE} 只。"
        "选股只使用开始日之前的数据。"
        "幸存者偏差：退市、改名或 Yahoo 无数据的成分股未入选，股票池只保留 Yahoo 上仍有数据的公司。"
    )
    if stops:
        names = "、".join(f"{m['symbol']}（最后交易日 {m['last_trade_date']}）" for m in stops[:5])
        more = f" 等 {len(stops)} 只" if len(stops) > 5 else f" 共 {len(stops)} 只"
        text += (
            f"池内{more}在关卡结束前停止交易（{names}），之后价格沿用最后交易日价格并标记 suspended，"
            "这些股票的破产或并购损失未计入。"
        )
    else:
        text += "池内股票在区间结束前均有交易数据。"
    text += "关卡按 40 个交易日切分，相邻关卡共用一个交易日。"
    return text


def build_scenario(scenario, snapshots, calendar, bench_windows, bench_close, manifest):
    sid = scenario["id"]
    timeline = build_timeline(scenario, calendar, bench_windows)
    dates = timeline["dates"]
    window = (dates[0], dates[-1])
    snapshot, tickers = membership_on(snapshots, scenario["season_start"])
    symbols = list(dict.fromkeys(yahoo_symbol(t) for t in tickers))

    rows_by_symbol, no_data = load_window_rows(symbols, window, manifest)
    thin_days = check_calendar(calendar, dates, rows_by_symbol)
    pool, amounts, incomplete = compute_pool(scenario["season_start"], timeline["pre_dates"], rows_by_symbol)
    if len(pool) < POOL_SIZE:
        raise RuntimeError(f"{sid}: {len(pool)} eligible symbols, need {POOL_SIZE}")

    series, pool_meta = {}, []
    for rank, symbol in enumerate(pool, 1):
        rows, meta = build_series(rows_by_symbol[symbol], dates)
        if len(rows) != len(dates):
            raise RuntimeError(f"{sid}: {symbol} has {len(rows)} rows, expected {len(dates)}")
        series[symbol] = rows
        pool_meta.append({"rank": rank, "symbol": symbol, "mean_amount_60d": amounts[symbol], **meta})

    dq = {
        "members_at_start": len(symbols),
        "yahoo_with_60d_history": len(amounts),
        "yahoo_coverage_rate": round(len(amounts) / len(symbols), 4),
        "no_yahoo_data": dict(sorted(Counter(no_data.values()).items())),
        "incomplete_60d_history": len(incomplete),
        "calendar_thin_days": len(thin_days),
        "pool_stops_before_season_end": sum(1 for m in pool_meta if m["stops_before_season_end"]),
        "pool_filled_rows": sum(m["filled_rows"] for m in pool_meta),
    }
    note = scenario_note(scenario, snapshot, dq, pool_meta) + scenario.get("note_extra", "")
    ret = (bench_close[timeline["season_end"]] / bench_close[timeline["season_start"]] - 1) * 100
    stock_names = (read_json(SCENARIO_DIR.parent / "stock_names.json") or {}).get("US", {})

    payload = {
        "id": sid,
        "market": "US",
        "title": scenario["title"],
        "regime": scenario["regime"],
        "season_start": timeline["season_start"],
        "season_end": timeline["season_end"],
        "dates": dates,
        "pool": pool,
        "pool_meta": pool_meta,
        "names": {symbol: stock_names.get(symbol, symbol) for symbol in pool},
        "membership_snapshot_date": snapshot,
        "membership_at_start": symbols,
        "series": series,
        "rules": RULES,
        "note": note,
    }
    entry = {
        "id": sid,
        "market": "US",
        "title": scenario["title"],
        "regime": scenario["regime"],
        "season_start": timeline["season_start"],
        "season_end": timeline["season_end"],
        "pool_rule": {
            "lookback_days": LOOKBACK_DAYS,
            "metric": "mean_amount",
            "size": POOL_SIZE,
            "amount_source": "close_x_volume",
            "universe": f"S&P 500 members at the latest snapshot on or before season_start（{snapshot}）",
        },
        "levels": timeline["levels"],
        "model": f"models/US-{sid}.json",
        "data": f"scenarios/US-{sid}.json",
        "benchmark": {"symbol": BENCHMARK, "return_pct": round(ret, 2)},
        "rationale": scenario["rationale"],
        "data_quality": dq,
        "note": note,
    }
    return payload, entry


def print_demo(payload, entry):
    dq = entry["data_quality"]
    print(f"\n=== {payload['id']}  {payload['title']}  [{payload['regime']}]")
    print(f"season {entry['season_start']} .. {entry['season_end']}; "
          f"S&P 500 {entry['benchmark']['return_pct']:+.2f}% over the season")
    print(f"membership {payload['membership_snapshot_date']}; Yahoo history "
          f"{dq['yahoo_with_60d_history']}/{dq['members_at_start']} ({dq['yahoo_coverage_rate']:.1%}); "
          f"no data {dq['no_yahoo_data']}; stops before season end {dq['pool_stops_before_season_end']}")
    print("pool top 10 (mean close x volume over 60 days before start):")
    print(f"  {'rank':>4}  {'symbol':<8}  {'mean $M/day':>12}  {'last trade':>10}  {'filled':>6}")
    for meta in payload["pool_meta"][:10]:
        print(f"  {meta['rank']:>4}  {meta['symbol']:<8}  {meta['mean_amount_60d'] / 1e6:>12,.1f}  "
              f"{meta['last_trade_date']:>10}  {meta['filled_rows']:>6}")
    print("levels:")
    for level in entry["levels"]:
        print(f"  L{level['index']}: {level['start']} -> {level['end']} (40 trading steps, 41 closes)")


US_MARKET = {"label": "美股入门版", "difficulty": "entry", "currency": "USD"}


def merge_index(existing, us_entries):
    """Replace the US entries and keep every other entry and market label as it was."""
    base = existing or {"version": 1, "markets": {}, "scenarios": []}
    kept = [s for s in base.get("scenarios", []) if s.get("market") != "US"]
    return {
        **base,
        "generated_by": "scripts/build_scenarios.py",
        "markets": {**base.get("markets", {}), "US": US_MARKET},
        "scenarios": list(us_entries) + kept,
    }


def main() -> int:
    snapshots = load_membership()
    manifest = load_manifest()
    bench = read_symbol(BENCHMARK)
    if bench is None:
        print("ERROR: benchmark cache missing; run scripts/fetch_us_daily.py first")
        return 1
    calendar = sorted({row["date"] for row in bench["rows"]})
    bench_close = {row["date"]: row["close"] for row in bench["rows"]}

    built = []
    for scenario in SCENARIOS:
        built.append(build_scenario(scenario, snapshots, calendar, bench["windows"], bench_close, manifest))

    before = read_json(INDEX_PATH) or {}
    us_before = [s for s in before.get("scenarios", []) if s.get("market") == "US"]
    us_entries = [entry for _, entry in built]
    merged = merge_index(before, us_entries)

    SCENARIO_DIR.mkdir(parents=True, exist_ok=True)
    for payload, _ in built:
        write_json(SCENARIO_DIR / f"US-{payload['id']}.json", payload)
    write_json(INDEX_PATH, merged, compact=False)
    kept = len(merged["scenarios"]) - len(us_entries)
    unchanged = us_entries == us_before
    print(f"Wrote {len(built)} US scenario files and replaced the US entries in {INDEX_PATH}.")
    print(f"US entries {'unchanged' if unchanged else 'CHANGED'} compared with the previous index.json; "
          f"{kept} non-US entries kept.")
    for payload, entry in built:
        print_demo(payload, entry)
    return 0


if __name__ == "__main__":
    sys.exit(main())
