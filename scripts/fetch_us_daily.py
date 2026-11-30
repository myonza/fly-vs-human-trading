"""Fetch and cache US daily bars for the scenario candidates (Task 4).

Phase 1 fetches the ^GSPC benchmark for each scenario window and derives the
trading calendar. Phase 2 fetches each S&P 500 member on the season start date
for the scenario window (60 trading days before start through season end).

Incremental: a window already covered by the cache is skipped. A window that
returned HTTP 400/404 or no rows is recorded in data/markets/us/_manifest.json
and skipped on later runs. Transient failures are retried.

Run:  python scripts/fetch_us_daily.py
"""

from __future__ import annotations

import sys
import time
from collections import Counter

from us_common import (
    ABORT_AFTER_TRANSIENT,
    BENCHMARK,
    NO_DATA,
    PAUSE_SECONDS,
    SCENARIOS,
    TRANSIENT,
    US_DIR,
    benchmark_window,
    build_timeline,
    load_manifest,
    load_membership,
    manifest_entry,
    membership_on,
    merge_into_cache,
    read_symbol,
    record_manifest,
    save_manifest,
    window_covered,
    yahoo_chart,
    yahoo_symbol,
)


def fetch_jobs(jobs, manifest):
    """Fetch (symbol, window) pairs that are neither cached nor recorded as no-data.

    Returns (counts, finished). finished is False when the run stopped early.
    """
    counts = Counter()
    consecutive_transient = 0
    for number, (symbol, window) in enumerate(jobs, 1):
        cache = read_symbol(symbol)
        if cache is not None and window_covered(cache["windows"], *window):
            counts["cached"] += 1
            continue
        entry = manifest_entry(manifest, symbol, window)
        if entry is not None and entry["status"] in NO_DATA:
            counts["skipped_no_data_recorded"] += 1
            continue

        result = yahoo_chart(symbol, *window)
        status = result["status"]
        rows = result["rows"] or []
        if status == "ok":
            merge_into_cache(symbol, rows, window)
        record_manifest(manifest, symbol, window, status, result["detail"], result["attempts"], len(rows))
        save_manifest(manifest)
        counts[status] += 1

        if number % 25 == 0:
            print(f"  progress {number}/{len(jobs)}: {dict(counts)}")
        if status in TRANSIENT:
            consecutive_transient += 1
            if consecutive_transient >= ABORT_AFTER_TRANSIENT:
                print(f"STOP: {consecutive_transient} consecutive transient failures; last {symbol} {window}: {status}")
                return counts, False
        else:
            consecutive_transient = 0
        time.sleep(PAUSE_SECONDS)
    return counts, True


def main() -> int:
    US_DIR.mkdir(parents=True, exist_ok=True)
    snapshots = load_membership()
    manifest = load_manifest()

    print("Phase 1: benchmark calendar (^GSPC)")
    bench_jobs = [(BENCHMARK, benchmark_window(s)) for s in SCENARIOS]
    counts, finished = fetch_jobs(bench_jobs, manifest)
    print(f"  benchmark: {dict(counts)}")
    if not finished:
        return 1
    bench = read_symbol(BENCHMARK)
    if bench is None:
        print("ERROR: benchmark cache missing")
        return 1
    calendar = sorted({row["date"] for row in bench["rows"]})

    print("Phase 2: scenario candidates")
    jobs = []
    for scenario in SCENARIOS:
        timeline = build_timeline(scenario, calendar, bench["windows"])
        window = (timeline["dates"][0], timeline["dates"][-1])
        snapshot, tickers = membership_on(snapshots, scenario["season_start"])
        symbols = list(dict.fromkeys(yahoo_symbol(t) for t in tickers))
        print(f"  {scenario['id']}: membership {snapshot}, {len(symbols)} symbols, window {window[0]}..{window[1]}")
        jobs.extend((symbol, window) for symbol in symbols)
    unique_jobs = list(dict.fromkeys(jobs))
    print(f"  {len(unique_jobs)} (symbol, window) jobs after de-duplication")

    counts, finished = fetch_jobs(unique_jobs, manifest)
    print(f"Done: {dict(counts)}. Finished={finished}")
    return 0 if finished else 1


if __name__ == "__main__":
    sys.exit(main())
