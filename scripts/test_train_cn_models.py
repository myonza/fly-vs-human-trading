"""Tests for the A-share scenario model training (Task 11). Standard library plus numpy, assert only.

Run:  python scripts/test_train_cn_models.py
Needs data/markets/cn, data/scenarios/CN-*.json and data/models/CN-*.json (train_cn_models.py).
Node is needed for the JS checks.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import traceback
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import cn_common as cc  # noqa: E402
import train_cn_models as tc  # noqa: E402
import train_scenario_models as tm  # noqa: E402

LEVEL_STEPS = 40
NODE_FEATURE_SCRIPT = r"""
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [root, file] = process.argv.slice(2);
const { computeFeatures } = await import(pathToFileURL(`${root}/src/fly-model.js`).href);
const scenario = JSON.parse(fs.readFileSync(file, 'utf8'));
const seriesByStock = scenario.pool.map((symbol) => scenario.series[symbol]);
const out = scenario.dates.map((_, t) => computeFeatures(seriesByStock, t));
console.log(JSON.stringify(out));
"""


def entries():
    return tc.cn_entries()


def saved_model(sid: str) -> dict:
    model = cc.read_json(tc.MODEL_DIR / f"CN-{sid}.json")
    if model is None:
        raise FileNotFoundError(f"no model for {sid}: run scripts/train_cn_models.py")
    return model


# ---------------------------------------------------------------- training data

def test_training_data_is_strictly_before_season_start():
    for entry in entries():
        sid = entry["id"]
        prep = tc.prepare_training(entry)
        meta = prep["meta"]
        assert meta["last_label_date"] < entry["season_start"], sid
        assert meta["last_feature_date"] < entry["season_start"], sid
        assert meta["first_feature_date"] >= tc.training_start(entry), sid
        assert prep["features"].shape == (meta["training_rows"], 14), sid
        assert len(prep["row_stock"]) == len(prep["row_day"]) == meta["training_rows"], sid
        assert np.isfinite(prep["features"]).all(), sid
        assert set(np.unique(prep["labels"]).tolist()) <= {0, 1, 2}, sid


def test_training_uses_the_scenario_pool_only():
    for entry in entries():
        pool = tc.load_pool(entry)
        assert len(pool) == cc.POOL_SIZE == len(set(pool)), entry["id"]
        assert pool == tc.load_scenario(entry)["pool"], entry["id"]


def test_each_training_day_holds_only_stocks_listed_with_22_full_days():
    """Recompute the eligible set for every day from the raw hfq cache, without using prepare_training's arrays."""
    for entry in entries():
        sid = entry["id"]
        prep = tc.prepare_training(entry)
        calendar, pool, meta = prep["calendar"], prep["pool"], prep["meta"]
        valid = {}
        for code in pool:
            rows = {row["date"]: row for row in cc.read_json(cc.cache_path(code, sid))["rows"]}
            valid[code] = [cc.is_valid_bar(rows.get(day)) for day in calendar]
        sampled = {}
        for t, j in zip(prep["row_day"].tolist(), prep["row_stock"].tolist()):
            sampled.setdefault(t, set()).add(j)
        checked = 0
        for t in range(tc.WARMUP_DAYS, len(calendar) - 1):
            if calendar[t] < tc.training_start(entry) or calendar[t + 1] >= entry["season_start"]:
                continue
            expected = {
                j for j, code in enumerate(pool)
                if all(valid[code][k] for k in range(t - tc.WARMUP_DAYS, t + 2))
            }
            assert sampled.get(t, set()) == expected, (sid, calendar[t])
            checked += 1
        assert checked == meta["training_dates"] == len(sampled), sid
        counts = [len(v) for v in sampled.values()]
        assert min(counts) == meta["listed_per_day_min"] and max(counts) == meta["listed_per_day_max"], sid
        assert sum(counts) == meta["training_rows"], sid


def test_cache_rows_all_fall_on_the_trading_calendar():
    for entry in entries():
        meta = tc.prepare_training(entry)["meta"]
        assert meta["calendar_mismatch_rows"] == 0, entry["id"]


# ---------------------------------------------------------------- reproducibility

def test_fixed_seed_training_is_reproducible_and_matches_saved_model():
    for entry in entries():
        sid = entry["id"]
        prep = tc.prepare_training(entry)
        first, mean1, scale1 = tc.train_scenario(prep)
        second, mean2, scale2 = tc.train_scenario(prep)
        assert np.array_equal(mean1, mean2) and np.array_equal(scale1, scale2), sid
        for key in first.params:
            assert np.array_equal(first.params[key], second.params[key]), (sid, key)
        saved = saved_model(sid)
        assert np.array_equal(mean1, np.asarray(saved["feature_mean"])), sid
        assert np.array_equal(scale1, np.asarray(saved["feature_scale"])), sid
        for key in first.params:
            assert np.array_equal(first.params[key], np.asarray(saved["parameters"][key])), (sid, key)


# ---------------------------------------------------------------- model file layout and metadata

def test_model_json_matches_fly_model_layout():
    reference = cc.read_json(cc.ROOT / "data" / "fly_model.json")
    for entry in entries():
        sid = entry["id"]
        model = saved_model(sid)
        assert list(model.keys()) == list(reference.keys()), sid
        assert model["architecture"] == reference["architecture"], sid
        assert model["feature_names"] == tm.FEATURE_NAMES and len(model["feature_names"]) == 14, sid
        assert len(model["feature_mean"]) == 14 and len(model["feature_scale"]) == 14, sid
        assert all(s > 0 for s in model["feature_scale"]), sid
        p = model["parameters"]
        assert list(p.keys()) == list(reference["parameters"].keys()), sid
        assert np.shape(p["W1"]) == (14, 32), sid
        assert np.shape(p["b1"]) == (32,), sid
        assert np.shape(p["W2"]) == (32, 16), sid
        assert np.shape(p["b2"]) == (16,), sid
        assert np.shape(p["W3"]) == (16, 3), sid
        assert np.shape(p["b3"]) == (3,), sid
        assert all(np.isfinite(np.asarray(v)).all() for v in p.values()), sid


def test_model_metadata_records_cn_training_facts():
    for entry in entries():
        sid = entry["id"]
        prep = tc.prepare_training(entry)
        meta = prep["meta"]
        md = saved_model(sid)["metadata"]
        assert md["market"] == "CN" and md["scenario_id"] == sid, sid
        assert md["trained_on"] == f"{meta['first_feature_date']}..{meta['last_label_date']}", sid
        assert md["trained_on"].split("..")[1] < entry["season_start"], sid
        assert md["training_universe"] == "listed_on_each_day", sid
        assert md["inference_universe"] == "pool_100", sid
        assert md["listed_per_day_min"] == meta["listed_per_day_min"], sid
        assert md["listed_per_day_max"] == meta["listed_per_day_max"], sid
        assert md["training_rows"] == meta["training_rows"] and md["training_dates"] == meta["training_dates"], sid
        assert md["seed"] == {"init": 7, "shuffle": 19}, sid
        assert md["price_basis"] == "trade_raw", sid
        assert md["best_epochs"] == 40 and md["rebalance_every"] == 3 and md["score_threshold"] == 0, sid
        assert md["tested_on"] == f"{entry['season_start']}..{entry['season_end']}", sid
        assert "幸存者偏差" in md["note"] and "前视偏差" in md["note"], sid
        assert "该差异需在规则页说明" in md["ranking_note"], sid


# ---------------------------------------------------------------- JS parity and benchmark

def test_python_features_match_js_compute_features():
    for entry in entries():
        sid = entry["id"]
        payload = tc.load_scenario(entry)
        adj, vol = tm.scenario_arrays(payload)
        py = np.stack([tm.compute_features(adj, vol, t) for t in range(adj.shape[0])])
        out = tm.run_node(NODE_FEATURE_SCRIPT, [str(cc.ROOT), str(cc.ROOT / "data" / entry["data"])])
        js = np.array(json.loads(out), dtype=float)
        assert js.shape == py.shape == (len(payload["dates"]), cc.POOL_SIZE, 14), sid
        assert np.max(np.abs(js - py)) < 1e-9, (sid, float(np.max(np.abs(js - py))))


def test_benchmark_fly_matches_run_fly_level_and_uses_cn_rules():
    for entry in entries():
        sid = entry["id"]
        bench = tc.run_benchmark(sid)
        assert bench["initialCash"] == tc.INITIAL_CASH and bench["rules"] == "CN_RULES", sid
        assert len(bench["levels"]) == len(entry["levels"]) == 3, sid
        assert bench["mirrorMaxGapUsd"] < 1e-9, (sid, bench["mirrorMaxGapUsd"])
        payload = tc.load_scenario(entry)
        position = {day: i for i, day in enumerate(payload["dates"])}
        for level, row in zip(entry["levels"], bench["levels"]):
            assert row["start"] == level["start"] and row["end"] == level["end"], sid
            assert position[level["end"]] - position[level["start"]] == LEVEL_STEPS, sid
            for side in ("fly", "random"):
                assert np.isfinite(row[side]["finalEquity"]) and row[side]["finalEquity"] > 0, (sid, side)
                assert 0 <= row[side]["cashShare"] <= 1 + 1e-9, (sid, side)
                assert row[side]["maxDrawdown"] <= 0, (sid, side)
            hold = row["buyhold"]
            assert np.isfinite(hold["levelReturn"]) and hold["finalEquity"] > 0, (sid, "buyhold")
            assert hold["maxDrawdown"] <= 0, (sid, "buyhold")
            assert row["fly"]["feesPaid"] > 0 and row["fly"]["trades"] > 0, sid
            assert row["random"]["feesPaid"] > 0, sid

        # Buy and hold: the set S follows the rule in cn-benchmark.js, and every member can be bought on day 1.
        hold = bench["buyHold"]
        selected = hold["selected"]
        assert hold["size"] == len(selected) >= 1, sid
        assert set(selected) <= set(payload["pool"]), sid
        assert abs(hold["capPerStock"] - tc.INITIAL_CASH / hold["size"]) < 1e-9, sid
        start = position[entry["season_start"]]
        for code in selected:
            day = payload["series"][code][start]
            assert day["suspended"] is False, (sid, code, "suspended at start")
            assert round(day["close"] * 100) <= hold["capPerStock"] + 1e-9, (sid, code, "one lot above cap")
        untradable = hold["untradableAtStart"]
        assert not (set(untradable["suspended"]) | set(untradable["limitUp"])) & set(selected), sid
        assert set(hold["blocked"]) <= {"LOT_SIZE"}, (sid, hold["blocked"])
        assert len(hold["initialBuys"]) + hold["blocked"].get("LOT_SIZE", 0) == hold["size"], sid
        assert hold["trades"] == len(hold["initialBuys"]), sid
        assert 0 <= hold["cashShareEnd"] < 1, sid


def test_action_probabilities_are_a_distribution():
    for entry in entries():
        probs = tc.mean_action_probs(entry, saved_model(entry["id"]))
        assert abs(sum(probs.values()) - 1.0) < 1e-9, entry["id"]
        assert all(0 < v < 1 for v in probs.values()), entry["id"]


def test_npm_test_passes():
    proc = subprocess.run(
        "npm test",
        cwd=cc.ROOT,
        shell=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=600,
        check=False,
    )
    assert proc.returncode == 0, proc.stdout[-800:] + proc.stderr[-800:]
    assert re.search(r"fail\s+0", proc.stdout), proc.stdout[-800:]


TESTS = [
    test_training_data_is_strictly_before_season_start,
    test_training_uses_the_scenario_pool_only,
    test_each_training_day_holds_only_stocks_listed_with_22_full_days,
    test_cache_rows_all_fall_on_the_trading_calendar,
    test_fixed_seed_training_is_reproducible_and_matches_saved_model,
    test_model_json_matches_fly_model_layout,
    test_model_metadata_records_cn_training_facts,
    test_python_features_match_js_compute_features,
    test_benchmark_fly_matches_run_fly_level_and_uses_cn_rules,
    test_action_probabilities_are_a_distribution,
    test_npm_test_passes,
]


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    passed, failed = 0, []
    for test in TESTS:
        try:
            test()
            passed += 1
            print(f"PASS {test.__name__}")
        except Exception:  # noqa: BLE001
            failed.append(test.__name__)
            print(f"FAIL {test.__name__}")
            traceback.print_exc()
    print(f"\n{passed} passed, {len(failed)} failed")
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
