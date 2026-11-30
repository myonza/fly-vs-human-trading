"""Tests for the scenario model training (Task 5). Standard library plus numpy.

Run:  python scripts/test_train_scenarios.py
Needs data/markets/us (fetch_us_history.py), data/scenarios (build_scenarios.py) and
data/models (train_scenario_models.py). Node is needed for the JS checks.
"""

from __future__ import annotations

import re
import subprocess
import sys
import traceback
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import train_scenario_models as tm  # noqa: E402
import us_common as uc  # noqa: E402
from build_scenarios import is_valid_price_row  # noqa: E402


def entries():
    """US scenarios only. The index also holds the A-share (CN) scenarios, which have their own tests."""
    return [e for e in tm.load_index_entries() if e.get("market") == "US"]


def entry_of(sid: str):
    return next(e for e in entries() if e["id"] == sid)


def model_of(sid: str):
    model = uc.read_json(tm.MODEL_DIR / f"US-{sid}.json")
    if model is None:
        raise FileNotFoundError(f"no model for {sid}: run train_scenario_models.py (see skip reason in its output)")
    return model


def trained_entries():
    """Scenarios that have a saved model. Scenarios without one are reported by test_all_scenarios_have_models."""
    return [e for e in entries() if (tm.MODEL_DIR / f"US-{e['id']}.json").exists()]


# ---------------------------------------------------------------- training data

def test_training_data_is_strictly_before_season_start():
    for entry in entries():
        prep = tm.prepare_training(entry)
        meta = prep["meta"]
        latest = max(meta["last_feature_date"], meta["last_label_date"])
        assert latest < entry["season_start"], (entry["id"], latest)
        assert meta["first_feature_date"] >= tm.training_start(entry), entry["id"]
        assert meta["training_rows"] == len(prep["row_stock"]) == prep["features"].shape[0], entry["id"]
        if meta["training_universe"] == tm.UNIVERSE_ALL_VALID:
            assert meta["training_rows"] == meta["training_dates"] * len(prep["pool"]), entry["id"]
        assert prep["features"].shape == (meta["training_rows"], tm.N_FEATURES), entry["id"]
        assert np.isfinite(prep["features"]).all(), entry["id"]
        assert set(np.unique(prep["labels"]).tolist()) <= {0, 1, 2}, entry["id"]


def test_training_uses_the_scenario_pool_only():
    for entry in entries():
        pool = tm.load_pool(entry["id"])
        assert len(pool) == uc.POOL_SIZE == len(set(pool)), entry["id"]
        assert pool == tm.load_scenario_file(entry["id"])["pool"], entry["id"]


# ---------------------------------------------------------------- reproducibility

def test_listed_universe_samples_use_only_stocks_priced_that_day():
    entry = entry_of("2008-crisis")
    prep = tm.prepare_training(entry)
    meta, pool, calendar = prep["meta"], prep["pool"], prep["calendar"]
    assert meta["training_universe"] == "listed_on_each_day"
    raw = {s: {r["date"]: r for r in uc.read_symbol(s)["rows"]} for s in pool}
    sampled = {}
    for t, j in zip(prep["row_day"].tolist(), prep["row_stock"].tolist()):
        sampled.setdefault(t, set()).add(j)
    counts = []
    for t in sorted(sampled):
        assert calendar[t + 1] < entry["season_start"], calendar[t]
        # Independent check on the raw cache: a stock qualifies on day t only if rows t-20..t+1 all have prices.
        listed = {
            j for j, s in enumerate(pool)
            if all(is_valid_price_row(raw[s].get(calendar[k])) for k in range(t - tm.WARMUP_DAYS, t + 2))
        }
        assert sampled[t] == listed, calendar[t]
        counts.append(len(listed))
    assert len(sampled) == meta["training_dates"]
    assert min(counts) < len(pool), "no partly listed day; the universe rule is not exercised"
    assert meta["listed_per_day_min"] == min(counts) and meta["listed_per_day_max"] == max(counts)
    assert meta["training_rows"] == len(prep["row_stock"]) == sum(counts)
    md = model_of("2008-crisis")["metadata"]
    assert md["training_universe"] == "listed_on_each_day"
    assert md["inference_universe"] == "pool_100"
    assert md["listed_per_day_min"] == min(counts) and md["listed_per_day_max"] == max(counts)
    assert md["training_rows"] == sum(counts)
    assert "该差异需在规则页说明" in md["ranking_note"]


def test_fixed_seed_training_is_reproducible_and_matches_saved_model():
    for entry in trained_entries():
        sid = entry["id"]
        prep = tm.prepare_training(entry)
        first, mean1, scale1 = tm.train_model(prep["features"], prep["labels"])
        second, mean2, scale2 = tm.train_model(prep["features"], prep["labels"])
        assert np.array_equal(mean1, mean2) and np.array_equal(scale1, scale2), sid
        saved = model_of(sid)
        assert np.array_equal(mean1, np.asarray(saved["feature_mean"])), sid
        assert np.array_equal(scale1, np.asarray(saved["feature_scale"])), sid
        for key in first.params:
            assert np.array_equal(first.params[key], second.params[key]), (sid, key)
            assert np.array_equal(first.params[key], np.asarray(saved["parameters"][key])), (sid, key)


# ---------------------------------------------------------------- model file layout

def test_all_scenarios_have_models():
    missing = [e["id"] for e in entries() if e not in trained_entries()]
    assert not missing, f"no model for {missing}: training history insufficient, see train_scenario_models.py output"


def test_model_json_matches_fly_model_layout():
    reference = uc.read_json(uc.DATA_DIR / "fly_model.json")
    for entry in trained_entries():
        sid = entry["id"]
        model = model_of(sid)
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

        md = model["metadata"]
        assert md["best_epochs"] == 40 and md["rebalance_every"] == 3 and md["score_threshold"] == 0, sid
        assert md["seed"] == {"init": 7, "shuffle": 19}, sid
        assert md["pool"]["size"] == 100 and md["pool"]["source"], sid
        assert md["note"] == "训练样本只包含场景开始日之前的数据", sid
        trained_end = md["trained_on"].split("..")[1]
        assert trained_end < entry["season_start"], sid
        assert md["tested_on"] == f"{entry['season_start']}..{entry['season_end']}", sid


# ---------------------------------------------------------------- JS parity

def test_python_features_match_js_compute_features():
    for entry in entries():
        sid = entry["id"]
        payload = tm.load_scenario_file(sid)
        adj, vol = tm.scenario_arrays(payload)
        py = np.stack([tm.compute_features(adj, vol, t) for t in range(adj.shape[0])])
        js = tm.js_features(sid)
        assert js.shape == py.shape, sid
        assert np.max(np.abs(js - py)) < 1e-9, sid


def test_python_fly_engine_matches_js_engine_within_one_cent():
    for entry in trained_entries():
        sid = entry["id"]
        result = tm.evaluate(entry, tm.load_scenario_file(sid), model_of(sid))
        assert len(result["levels"]) == len(entry["levels"]) == 3, sid
        assert result["engine_gap_usd"] < tm.ENGINE_TOLERANCE_USD, (sid, result["engine_gap_usd"])


def test_task2_golden_npm_test_passes():
    proc = subprocess.run(
        "npm test",
        cwd=uc.ROOT,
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
    test_listed_universe_samples_use_only_stocks_priced_that_day,
    test_fixed_seed_training_is_reproducible_and_matches_saved_model,
    test_all_scenarios_have_models,
    test_model_json_matches_fly_model_layout,
    test_python_features_match_js_compute_features,
    test_python_fly_engine_matches_js_engine_within_one_cent,
    test_task2_golden_npm_test_passes,
]


def main() -> int:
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
