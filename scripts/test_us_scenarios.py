"""Tests for the US scenario pipeline (Task 4). Standard library only.

Run:  python scripts/test_us_scenarios.py
Needs data/markets/us (from fetch_us_daily.py) and data/scenarios (from build_scenarios.py).
"""

from __future__ import annotations

import math
import random
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import build_scenarios as bs  # noqa: E402
import us_common as uc  # noqa: E402


def load_index():
    """US scenarios only. index.json also holds CN entries once build_cn_scenarios.py has merged them."""
    index = uc.read_json(uc.INDEX_PATH)
    index["scenarios"] = [s for s in index["scenarios"] if s.get("market") == "US"]
    return index


def load_payload(sid: str):
    return uc.read_json(uc.SCENARIO_DIR / f"US-{sid}.json")


def window_of(payload):
    return payload["dates"][0], payload["dates"][-1]


def raw_row(day, close, volume, adjclose=None):
    return {
        "date": day, "open": close, "high": close, "low": close, "close": close,
        "adjclose": close if adjclose is None else adjclose, "volume": volume,
        "amount": close * volume, "suspended": False,
    }


# ---------------------------------------------------------------- scenario files

def test_levels_are_40_steps_inside_season():
    for entry in load_index()["scenarios"]:
        payload = load_payload(entry["id"])
        dates = payload["dates"]
        position = {day: i for i, day in enumerate(dates)}
        assert position[entry["season_start"]] == uc.LOOKBACK_DAYS, entry["id"]
        levels = entry["levels"]
        assert len(levels) == uc.LEVEL_COUNT, entry["id"]
        assert levels[0]["start"] == entry["season_start"]
        assert levels[-1]["end"] == entry["season_end"]
        for k, level in enumerate(levels):
            s, e = level["start"], level["end"]
            assert position[e] - position[s] == uc.LEVEL_STEPS, (entry["id"], level)
            assert len(dates[position[s]:position[e] + 1]) == uc.LEVEL_STEPS + 1  # 41 closes
            if k:
                assert s == levels[k - 1]["end"], (entry["id"], k)


def test_pool_size_and_membership_at_start():
    snapshots = uc.load_membership()
    for entry in load_index()["scenarios"]:
        payload = load_payload(entry["id"])
        pool = payload["pool"]
        assert len(pool) == uc.POOL_SIZE == len(set(pool)), entry["id"]
        snapshot, tickers = uc.membership_on(snapshots, payload["season_start"])
        members = {uc.yahoo_symbol(t) for t in tickers}
        assert snapshot == payload["membership_snapshot_date"]
        assert set(payload["membership_at_start"]) == members, entry["id"]
        assert set(pool) <= members, entry["id"]
        assert set(payload["series"]) == set(pool), entry["id"]


def test_series_aligned_to_dates_and_finite():
    for entry in load_index()["scenarios"]:
        payload = load_payload(entry["id"])
        dates = payload["dates"]
        for symbol in payload["pool"]:
            rows = payload["series"][symbol]
            assert [r["date"] for r in rows] == dates, (entry["id"], symbol)
            for r in rows:
                for key in ("open", "high", "low", "close", "adjclose"):
                    value = r[key]
                    assert isinstance(value, (int, float)) and math.isfinite(value) and value > 0, (symbol, r)
                assert math.isfinite(r["volume"]) and r["volume"] >= 0, (symbol, r)
                assert r["high"] >= r["low"], (symbol, r)
                if r["suspended"]:
                    assert r["volume"] == 0, (symbol, r)
                else:
                    assert r["volume"] > 0, (symbol, r)


def test_pool_is_top_100_by_recomputed_mean_amount():
    manifest = uc.load_manifest()
    for entry in load_index()["scenarios"]:
        payload = load_payload(entry["id"])
        pre = payload["dates"][:uc.LOOKBACK_DAYS]
        rows, _ = bs.load_window_rows(payload["membership_at_start"], window_of(payload), manifest)
        expected = {}
        for symbol, by_date in rows.items():
            days = [by_date.get(day) for day in pre]
            if all(d and d["close"] and d["close"] > 0 and d["adjclose"] and d["adjclose"] > 0
                   and d["volume"] is not None and d["volume"] >= 0 for d in days):
                expected[symbol] = sum(d["close"] * d["volume"] for d in days) / len(days)
        top = sorted(expected, key=lambda s: (-expected[s], s))[:uc.POOL_SIZE]
        assert top == payload["pool"], entry["id"]
        for meta in payload["pool_meta"]:
            want = expected[meta["symbol"]]
            assert abs(meta["mean_amount_60d"] - want) <= 1e-6 * want, meta


def test_perturbing_post_start_prices_keeps_pool():
    rng = random.Random(20261126)
    manifest = uc.load_manifest()
    for entry in load_index()["scenarios"]:
        payload = load_payload(entry["id"])
        start = payload["season_start"]
        pre = payload["dates"][:uc.LOOKBACK_DAYS]
        rows, _ = bs.load_window_rows(payload["membership_at_start"], window_of(payload), manifest)
        base_pool, base_amounts, base_incomplete = bs.compute_pool(start, pre, rows)

        perturbed, changed = {}, 0
        for symbol, by_date in rows.items():
            copy = {}
            for day, row in by_date.items():
                if day >= start and row is not None:
                    new = dict(row)
                    price_factor = rng.uniform(0.2, 5.0)
                    for key in ("open", "high", "low", "close", "adjclose"):
                        if new[key] is not None:
                            new[key] *= price_factor
                    if new["volume"] is not None:
                        new["volume"] *= rng.uniform(0.2, 5.0)
                    copy[day] = new
                    changed += 1
                else:
                    copy[day] = row
            perturbed[symbol] = copy
        assert changed > 0, entry["id"]

        pool, amounts, incomplete = bs.compute_pool(start, pre, perturbed)
        assert pool == base_pool, entry["id"]
        assert amounts == base_amounts and incomplete == base_incomplete, entry["id"]

        stripped = {s: {d: r for d, r in by.items() if d < start} for s, by in rows.items()}
        pool_stripped, _, _ = bs.compute_pool(start, pre, stripped)
        assert pool_stripped == base_pool, entry["id"]


def test_index_matches_scenario_files():
    index = load_index()
    assert "US" in index["markets"] and set(index["markets"]) <= {"US", "CN"}
    for entry in index["scenarios"]:
        payload = load_payload(entry["id"])
        assert payload["season_end"] == entry["season_end"]
        assert payload["rules"]["fee_rate"] == 0.001 and payload["rules"]["t_plus_one"] is False
        assert payload["rules"]["price_limit"] is None and payload["rules"]["fractional_shares"] is True
        assert "幸存者偏差" in entry["note"] and "幸存者偏差" in payload["note"]


# ---------------------------------------------------------------- helpers

def test_merge_windows_and_coverage():
    merged = uc.merge_windows([["2020-01-01", "2020-01-10"], ["2020-01-05", "2020-02-01"], ["2020-03-01", "2020-03-02"]])
    assert merged == [["2020-01-01", "2020-02-01"], ["2020-03-01", "2020-03-02"]]
    assert uc.window_covered(merged, "2020-01-02", "2020-01-31")
    assert not uc.window_covered(merged, "2020-01-31", "2020-03-01")


def test_build_series_fills_missing_days_as_suspended():
    dates = ["d1", "d2", "d3", "d4"]
    rows, meta = bs.build_series({"d1": raw_row("d1", 100.0, 10.0), "d3": raw_row("d3", 90.0, 20.0)}, dates)
    assert rows[1]["suspended"] and rows[1]["close"] == 100.0 and rows[1]["volume"] == 0
    assert rows[2]["suspended"] is False and rows[2]["close"] == 90.0
    assert rows[3]["suspended"] and rows[3]["close"] == 90.0
    assert meta["last_trade_date"] == "d3" and meta["stops_before_season_end"] is True


def test_compute_pool_skips_gaps_and_breaks_ties_by_symbol():
    pre = ["2020-01-01", "2020-01-02"]
    rows = {
        "BBB": {d: raw_row(d, 10.0, 1000.0) for d in pre},
        "AAA": {d: raw_row(d, 10.0, 1000.0) for d in pre},
        "DDD": {d: raw_row(d, 20.0, 1000.0) for d in pre},
        "CCC": {"2020-01-01": raw_row("2020-01-01", 10.0, 1000.0)},
    }
    pool, amounts, incomplete = bs.compute_pool("2020-01-03", pre, rows, size=2)
    assert pool == ["DDD", "AAA"]
    assert incomplete == ["CCC"] and "CCC" not in amounts


def test_timeline_rejects_bad_inputs():
    cal = [uc.shift_days("2019-01-01", i) for i in range(300)]
    windows = [[cal[0], cal[-1]]]
    timeline = uc.build_timeline({"id": "t", "season_start": cal[70]}, cal, windows)
    assert len(timeline["dates"]) == uc.LOOKBACK_DAYS + 1 + uc.LEVEL_STEPS * uc.LEVEL_COUNT
    assert timeline["pre_dates"][-1] == cal[69]
    assert timeline["levels"][0]["end"] == cal[110] and timeline["levels"][-1]["end"] == cal[190]
    bad_cases = [
        ({"id": "t", "season_start": cal[59]}, windows),           # not enough lookback
        ({"id": "t", "season_start": cal[200]}, windows),          # calendar too short
        ({"id": "t", "season_start": cal[70]}, [[cal[0], cal[100]]]),  # window not cached
        ({"id": "t", "season_start": "2000-01-01"}, windows),      # not a trading day
    ]
    for scenario, win in bad_cases:
        try:
            uc.build_timeline(scenario, cal, win)
        except ValueError:
            continue
        raise AssertionError(f"expected ValueError for {scenario}")


def main() -> int:
    tests = [v for k, v in globals().items() if k.startswith("test_") and callable(v)]
    failures = 0
    for test in tests:
        try:
            test()
            print(f"PASS {test.__name__}")
        except Exception:  # noqa: BLE001 - report every failing test, then exit non-zero
            failures += 1
            print(f"FAIL {test.__name__}")
            traceback.print_exc()
    print(f"{len(tests) - failures}/{len(tests)} tests passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
