"""Fetch the pre-season history used to train the scenario models (Task 5).

The Task 4 cache holds about 60 trading days before each season start, which is
too short for training. For each scenario this script fetches, over the history
window from train_scenario_models.history_window():
- ^GSPC, the trading calendar, and
- the 100 pool symbols, one request per symbol.

Results go to data/markets/us/ and _manifest.json, with the same retry and
no-data handling as fetch_us_daily.py. Windows already in the cache are skipped.

Run:  python scripts/fetch_us_history.py
"""

from __future__ import annotations

import sys

from fetch_us_daily import fetch_jobs
from train_scenario_models import history_window, load_pool, load_index_entries
from us_common import BENCHMARK, US_DIR, load_manifest


def main() -> int:
    US_DIR.mkdir(parents=True, exist_ok=True)
    manifest = load_manifest()
    entries = load_index_entries()

    jobs = []
    for entry in entries:
        window = history_window(entry)
        print(f"  {entry['id']}: history window {window[0]}..{window[1]}")
        jobs.append((BENCHMARK, window))
    for entry in entries:
        window = history_window(entry)
        pool = load_pool(entry["id"])
        jobs.extend((symbol, window) for symbol in pool)
    unique_jobs = list(dict.fromkeys(jobs))
    print(f"{len(unique_jobs)} (symbol, window) jobs after de-duplication")

    counts, finished = fetch_jobs(unique_jobs, manifest)
    print(f"Done: {dict(counts)}. Finished={finished}")
    return 0 if finished else 1


if __name__ == "__main__":
    sys.exit(main())
