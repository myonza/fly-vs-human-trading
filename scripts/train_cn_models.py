"""Train one fly model per A-share scenario (Task 11).

For each CN scenario in data/scenarios/index.json:
1. Build the training set from the 100 pool stocks' hfq history, from two years before the season
   start up to the day before it (prepare_training). A stock joins a day's sample only if it has a bar
   on each of the 22 trading days t-20..t+1 (21 for the features, 1 for the next-day label). The sample
   therefore holds the stocks listed that day with a full history ("listed_on_each_day").
2. Train the 14-32-16-3 tanh MLP with the settings of scripts/train_scenario_models.py: 40 epochs,
   3-day rebalance, score threshold 0, class-weighted loss, seeds 7 and 19.
3. Write data/models/CN-{id}.json in the layout of data/fly_model.json.
4. Print a demo. scripts/cn-benchmark.js simulates the fly (src/fly-level.js runFlyLevel), a random
   3-stock picker and equal-weight buy and hold, all with the A-share rules in src/trading-engine.js.

Prices: features and labels use adjclose (hfq). Volume is unadjusted in both caches and is used as is.
Trading prices, lots and price limits use the raw close inside the JS engine (priceBasis trade_raw).

Run:  python scripts/train_cn_models.py [--only 2015-crash]
Needs data/markets/cn (fetch_cn_daily.py) and data/scenarios/CN-*.json (build_cn_scenarios.py).
Node is needed for the benchmark.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import cn_common as cc  # noqa: E402
from train_scenario_models import (  # noqa: E402
    EPOCHS,
    FEATURE_NAMES,
    INIT_SEED,
    LABEL_DOWN,
    LABEL_UP,
    REBALANCE_EVERY,
    SCORE_THRESHOLD,
    SHUFFLE_SEED,
    TOP_K,
    WARMUP_DAYS,
    FlyNet,
    compute_features,
    label_at,
    scenario_arrays,
    shift_years,
    train_model,
)

MODEL_DIR = cc.ROOT / "data" / "models"
BENCHMARK_SCRIPT = HERE / "cn-benchmark.js"
TRAIN_YEARS = 2                       # training starts this many years before season_start
UNIVERSE = "listed_on_each_day"
INFERENCE_UNIVERSE = "pool_100"
PRICE_BASIS = "trade_raw"
INITIAL_CASH = 100_000.0              # same initial cash as runFlyLevel and the game
LOSS = "class-weighted cross-entropy, L2 1e-4 on weights (validate_fly_trader.py)"
RANKING_NOTE = (
    "训练与推理的排名口径略有不同：训练时每天按当日已上市股票数排名（除以当日股票数减 1），"
    "推理时按 100 只股票排名（除以 99）。该差异需在规则页说明。"
)
NOTE = (
    "幸存者偏差：候选池只含 2026-11-28 快照中沪深300、中证500、创业板指、科创50 的当前成分，"
    "历史上退市或被剔除的股票未进入候选。"
    "候选池前视偏差：候选成分取自当前快照，开始后才纳入指数的股票已进入候选，"
    "股票池选择可能利用了场景开始后才确定的成分信息。训练样本只包含场景开始日之前的数据。"
)


# ---------------------------------------------------------------- scenario inputs

def cn_entries() -> list[dict]:
    index = cc.read_json(cc.INDEX_PATH)
    return [s for s in index["scenarios"] if s.get("market") == "CN"]


def load_calendar() -> list[str]:
    payload = cc.read_json(cc.CALENDAR_PATH)
    if payload is None:
        raise FileNotFoundError("missing data/markets/cn/_calendar.json; run fetch_cn_daily.py")
    dates = payload["dates"]
    if dates != sorted(dates) or len(dates) != len(set(dates)):
        raise ValueError("calendar dates must be unique and ascending")
    return dates


def load_scenario(entry: dict) -> dict:
    payload = cc.read_json(cc.ROOT / "data" / entry["data"])
    if payload is None:
        raise FileNotFoundError(f"missing {entry['data']}; run build_cn_scenarios.py")
    return payload


def load_pool(entry: dict) -> list[str]:
    pool = load_scenario(entry)["pool"]
    if len(pool) != cc.POOL_SIZE or len(set(pool)) != len(pool):
        raise RuntimeError(f"{entry['id']}: pool must hold {cc.POOL_SIZE} unique symbols, got {len(pool)}")
    return pool


def training_start(entry: dict) -> str:
    return shift_years(entry["season_start"], -TRAIN_YEARS)


def load_history(entry: dict, pool: list[str], calendar: list[str]):
    """adjclose and volume on the trading calendar, shape (days, stocks). NaN where the hfq cache has no valid bar.

    Suspended days have no row in the hfq cache, so they stay NaN. Returns the number of cache rows whose
    date falls inside the calendar range but not on the calendar (expected 0).
    """
    sid = entry["id"]
    position = {day: i for i, day in enumerate(calendar)}
    shape = (len(calendar), len(pool))
    adj = np.full(shape, np.nan)
    vol = np.full(shape, np.nan)
    mismatch = 0
    for j, code in enumerate(pool):
        payload = cc.read_json(cc.cache_path(code, sid))
        if payload is None:
            raise FileNotFoundError(f"{code}: no hfq cache for {sid}; run fetch_cn_daily.py")
        if payload["window_start"] > calendar[0] or payload["window_end"] < calendar[-1]:
            raise RuntimeError(
                f"{code}: cached window {payload['window_start']}..{payload['window_end']} "
                f"does not cover {calendar[0]}..{calendar[-1]}"
            )
        for row in payload["rows"]:
            day = row["date"]
            if day < calendar[0] or day > calendar[-1]:
                continue
            i = position.get(day)
            if i is None:
                mismatch += 1
                continue
            if cc.is_valid_bar(row):
                adj[i, j] = row["adjclose"]
                vol[i, j] = row["volume"]
    return adj, vol, mismatch


# ---------------------------------------------------------------- training set

def prepare_training(entry: dict) -> dict:
    """Training set for one scenario, built only from history before the season start.

    Day t (a calendar index) is used when training_start <= calendar[t] and calendar[t+1] < season_start.
    Its features read rows t-20..t and its label reads row t+1. Only stocks with a valid bar on all of
    rows t-20..t+1 enter the sample for that day. Ranks, the market mean and the rank divisor
    (stocks that day - 1) use only those stocks.

    Returns features, labels, row_day (calendar index) and row_stock (pool index), one row per (day, stock),
    plus the calendar and meta.
    """
    sid = entry["id"]
    season_start = entry["season_start"]
    start = training_start(entry)
    pool = load_pool(entry)
    full = load_calendar()
    first = next(i for i, day in enumerate(full) if day >= start)
    if first < cc.LOOKBACK_DAYS:
        raise ValueError(f"{sid}: calendar starts too late for the training window")
    # Keep LOOKBACK_DAYS extra trading days before the training start: they are the lookback for the
    # first training day, and the hfq cache window covers them.
    calendar = [day for day in full[first - cc.LOOKBACK_DAYS :] if day < season_start]
    adj, vol, mismatch = load_history(entry, pool, calendar)
    valid = np.isfinite(adj) & np.isfinite(vol)

    feature_blocks, label_blocks, day_blocks, stock_blocks, days = [], [], [], [], []
    for t in range(WARMUP_DAYS, len(calendar) - 1):
        if calendar[t] < start or calendar[t + 1] >= season_start:
            continue
        cols = np.flatnonzero(valid[t - WARMUP_DAYS : t + 2].all(axis=0))
        if len(cols) < 2:
            raise RuntimeError(f"{sid}: {len(cols)} stocks with full history on {calendar[t]}; ranks need at least 2")
        feature_blocks.append(compute_features(adj[:, cols], vol[:, cols], t))
        label_blocks.append(label_at(adj[:, cols], t))
        day_blocks.append(np.full(len(cols), t))
        stock_blocks.append(cols)
        days.append(t)
    if not days:
        raise RuntimeError(f"{sid}: no usable training days between {start} and {season_start}")

    daily = np.array([len(cols) for cols in stock_blocks])
    features = np.concatenate(feature_blocks)
    meta = {
        "scenario_id": sid,
        "training_universe": UNIVERSE,
        "training_window_requested": f"{start}..{cc.shift_days(season_start, -1)}",
        "first_feature_date": calendar[days[0]],
        "last_feature_date": calendar[days[-1]],
        "last_label_date": calendar[days[-1] + 1],
        "training_dates": len(days),
        "training_rows": int(features.shape[0]),
        "listed_per_day_min": int(daily.min()),
        "listed_per_day_max": int(daily.max()),
        "calendar_mismatch_rows": mismatch,
        "season_start": season_start,
        "season_end": entry["season_end"],
    }
    return {
        "features": features,
        "labels": np.concatenate(label_blocks),
        "row_day": np.concatenate(day_blocks),
        "row_stock": np.concatenate(stock_blocks),
        "calendar": calendar,
        "meta": meta,
        "pool": pool,
    }


# ---------------------------------------------------------------- model

def train_scenario(prep: dict):
    """Fit the model on the prepared sample. Returns (model, mean, scale)."""
    return train_model(prep["features"], prep["labels"])


def model_payload(entry: dict, prep: dict, model, mean, scale) -> dict:
    meta = prep["meta"]
    return {
        "architecture": "14-32-16-3 tanh MLP",
        "feature_names": FEATURE_NAMES,
        "feature_mean": mean.tolist(),
        "feature_scale": scale.tolist(),
        "parameters": {key: value.tolist() for key, value in model.params.items()},
        "metadata": {
            "scenario_id": entry["id"],
            "market": "CN",
            "trained_on": f"{meta['first_feature_date']}..{meta['last_label_date']}",
            "training_window_requested": meta["training_window_requested"],
            "training_dates": meta["training_dates"],
            "training_rows": meta["training_rows"],
            "training_universe": UNIVERSE,
            "inference_universe": INFERENCE_UNIVERSE,
            "listed_per_day_min": meta["listed_per_day_min"],
            "listed_per_day_max": meta["listed_per_day_max"],
            "ranking_note": RANKING_NOTE,
            "tested_on": f"{entry['season_start']}..{entry['season_end']}",
            "best_epochs": EPOCHS,
            "rebalance_every": REBALANCE_EVERY,
            "score_threshold": SCORE_THRESHOLD,
            "top_k": TOP_K,
            "seed": {"init": INIT_SEED, "shuffle": SHUFFLE_SEED},
            "pool": {"source": entry["pool_rule"]["universe"], "size": cc.POOL_SIZE},
            "label": {"horizon_days": 1, "buy_above": LABEL_UP, "sell_below": LABEL_DOWN, "price": "adjclose"},
            "loss": LOSS,
            "price_basis": PRICE_BASIS,
            "rules": "CN_RULES in src/trading-engine.js (T+1, price limits, 100-share lots, stamp duty; pending verification)",
            "note": NOTE,
            "purpose": "Kiro scenario model, Task 11",
            "model_scope": "Compact neural trading agent; not a full Drosophila connectome simulation.",
        },
    }


def mean_action_probs(entry: dict, model_json: dict) -> dict:
    """Mean sell, hold and buy probability over every stock and season day."""
    payload = load_scenario(entry)
    adj, vol = scenario_arrays(payload)
    position = {day: i for i, day in enumerate(payload["dates"])}
    season = range(position[entry["season_start"]], position[entry["season_end"]] + 1)
    net = FlyNet(model_json)
    probs = np.mean([net.probs(compute_features(adj, vol, t)).mean(axis=0) for t in season], axis=0)
    return {"sell": float(probs[0]), "hold": float(probs[1]), "buy": float(probs[2])}


# ---------------------------------------------------------------- benchmark

def run_benchmark(sid: str) -> dict:
    proc = subprocess.run(
        ["node", str(BENCHMARK_SCRIPT), sid],
        cwd=str(cc.ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=900,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"cn-benchmark.js failed for {sid}: {proc.stderr.strip()[:500]}")
    return json.loads(proc.stdout)


def pct(equity: float) -> float:
    return (equity / INITIAL_CASH - 1.0) * 100.0


def print_demo(entry: dict, prep: dict, probs: dict, bench: dict) -> None:
    meta = prep["meta"]
    print(f"\n=== {entry['id']}  {entry['title']}  [{entry['regime']}]")
    print(f"training  {meta['first_feature_date']} .. {meta['last_label_date']} "
          f"(requested {meta['training_window_requested']})")
    print(f"          {meta['training_dates']} trading days; stocks per day "
          f"{meta['listed_per_day_min']}..{meta['listed_per_day_max']} (pool {cc.POOL_SIZE}); "
          f"{meta['training_rows']:,} rows")
    print(f"universe  training: {UNIVERSE}; inference: {INFERENCE_UNIVERSE}")
    print(f"season    {entry['season_start']} .. {entry['season_end']}")
    print(f"mean action probability over season: sell {probs['sell']:.3f}  "
          f"hold {probs['hold']:.3f}  buy {probs['buy']:.3f}")
    print(f"  {'level':<7}{'fly':>10}{'random3':>10}{'buy&hold':>10}   fly final equity (CNY)")
    levels = bench["levels"]
    for row in levels:
        print(f"  L{row['index']:<6}{pct(row['fly']['finalEquity']):>+9.2f}%"
              f"{pct(row['random']['finalEquity']):>+9.2f}%"
              f"{row['buyhold']['levelReturn'] * 100:>+9.2f}%   {row['fly']['finalEquity']:,.2f}")
    mean_fly = float(np.mean([pct(r["fly"]["finalEquity"]) for r in levels]))
    mean_random = float(np.mean([pct(r["random"]["finalEquity"]) for r in levels]))
    mean_hold = float(np.mean([r["buyhold"]["levelReturn"] * 100 for r in levels]))
    print(f"  {'mean':<7}{mean_fly:>+9.2f}%{mean_random:>+9.2f}%{mean_hold:>+9.2f}%")
    fly_fees = sum(r["fly"]["feesPaid"] for r in levels)
    fly_trades = sum(r["fly"]["trades"] for r in levels)
    print(f"  fly: {fly_trades} trades, fees {fly_fees:,.2f} CNY over {len(levels)} levels")
    hold = bench["buyHold"]
    cap = hold["capPerStock"] or 0.0
    print(f"  buy&hold: {hold['size']} stocks (of {hold['eligibleCount']} eligible at season start), "
          f"cap {cap:,.0f} CNY per stock; excluded at start: "
          f"{len(hold['untradableAtStart']['suspended'])} suspended, "
          f"{len(hold['untradableAtStart']['limitUp'])} limit-up")
    print(f"  buy&hold: cash {hold['cashShareEnd'] * 100:.1f}% at season end; "
          f"blocks on day 1 {hold['blocked'] or 'none'}")
    print(f"  benchmark mirror gap vs runFlyLevel, max: {bench['mirrorMaxGapUsd']:.2e} CNY")


# ---------------------------------------------------------------- main

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train the A-share scenario fly models (Task 11).")
    parser.add_argument("--only", nargs="+", metavar="ID", help="train only these scenario ids; default: all")
    args = parser.parse_args(argv)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    entries = cn_entries()
    if args.only:
        unknown = sorted(set(args.only) - {e["id"] for e in entries})
        if unknown:
            parser.error(f"unknown CN scenario id: {unknown}")
    selected = [e for e in entries if not args.only or e["id"] in args.only]
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    trained = []
    for entry in selected:
        sid = entry["id"]
        prep = prepare_training(entry)
        model, mean, scale = train_scenario(prep)
        model_json = model_payload(entry, prep, model, mean, scale)
        cc.write_json(MODEL_DIR / f"CN-{sid}.json", model_json)
        probs = mean_action_probs(entry, model_json)
        bench = run_benchmark(sid)
        print_demo(entry, prep, probs, bench)
        trained.append(sid)
    print(f"\nWrote {len(trained)} models to {MODEL_DIR}: {trained}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
