"""Train one fly model per US scenario (Task 5).

For each scenario in data/scenarios/index.json:
1. Build the training set from the history before the season start, using only
   the 100 pool symbols. For 2008-crisis each day uses only the pool stocks that have
   prices that day (see prepare_training). No training row uses a price on or after the
   season start.
2. Train the 14-32-16-3 tanh MLP with the settings of scripts/validate_fly_trader.py:
   40 epochs, 3-day rebalance, score threshold 0, class-weighted loss, seeds 7 and 19.
3. Write data/models/US-{id}.json in the layout of data/fly_model.json.
4. Print a demo: training rows, mean action probabilities over the season, and the
   fly benchmark against random picks and equal-weight buy-and-hold.

Features follow src/fly-model.js. Fees are 0.1% per side, as in src/trading-engine.js.
A Python fly simulation is checked against the JS engine, and the gap must be under 0.01 USD.

Run:  python scripts/train_scenario_models.py
Needs data/markets/us (from fetch_us_history.py) and data/scenarios (from build_scenarios.py).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from build_scenarios import is_valid_price_row  # noqa: E402
from us_common import (  # noqa: E402
    BENCHMARK,
    DATA_DIR,
    INDEX_PATH,
    ROOT,
    RULES,
    SCENARIO_DIR,
    read_json,
    read_symbol,
    shift_days,
    window_covered,
    write_json,
)
from validate_fly_trader import TinyNeuralTrader  # noqa: E402

MODEL_DIR = DATA_DIR / "models"

# Same order and names as FEATURE_NAMES in src/fly-model.js. The order must not change.
FEATURE_NAMES = [
    "ret_1d",
    "ret_5d",
    "ret_20d",
    "volatility_20d",
    "price_vs_ma5",
    "price_vs_ma20",
    "rsi_19d_simple",
    "log_volume_ratio_20d",
    "market_ret_1d",
    "relative_ret_1d",
    "relative_ret_20d",
    "momentum_20d_rank",
    "momentum_5d_rank",
    "volatility_20d_rank",
]
N_FEATURES = len(FEATURE_NAMES)
FEATURE_CLIP = 8.0
WARMUP_DAYS = 20              # trailing trading days one feature row needs (ret_20d)
LABEL_UP = 0.003              # next-day return above this is buy (2)
LABEL_DOWN = -0.003           # below this is sell (0); otherwise hold (1)
EPOCHS = 40                   # best_epochs from scripts/validate_fly_trader.py
REBALANCE_EVERY = 3
TOP_K = 3
SCORE_THRESHOLD = 0.0
INIT_SEED = 7                 # TinyNeuralTrader(seed=7): weight initialisation
SHUFFLE_SEED = 19             # fixed inside TinyNeuralTrader.fit
RANDOM_SEED = 42              # random-pick baseline
INITIAL_CASH = 100_000.0
FEE_RATE = RULES["fee_rate"]  # 0.1% per side, the same rule as src/trading-engine.js (US_RULES)
FEE_TOLERANCE = 1e-9          # same as src/trading-engine.js
MAX_FEE_ITERATIONS = 50
CASH_TOLERANCE = 1e-6
HISTORY_PAD_DAYS = 120        # calendar days fetched before the training start (covers 20 trading days)
# Training starts about two years before the season. The 2008 scenario starts in 2005.
TRAIN_START_OVERRIDES = {"2008-crisis": "2005-01-01"}
# Training universe. Some 2008 pool members listed after 2005 (for example PM and MA), so under
# the all-valid rule every day before their listing would be dropped. The 2008 scenario therefore
# uses each day's listed stocks. The other scenarios keep the all-valid rule, which their saved
# models were trained with.
LISTED_UNIVERSE_SCENARIOS = frozenset({"2008-crisis"})
UNIVERSE_LISTED = "listed_on_each_day"
UNIVERSE_ALL_VALID = "pool_100_all_valid"
INFERENCE_UNIVERSE = "pool_100"  # inference always scores the 100 pool stocks and ranks over 100
ENGINE_TOLERANCE_USD = 0.01
# A scenario is trained only if its usable history starts within this many days of the requested training start.
MAX_START_SLIP_DAYS = 45


# ---------------------------------------------------------------- scenario inputs

def load_index_entries() -> list[dict]:
    return read_json(INDEX_PATH)["scenarios"]


def load_scenario_file(sid: str) -> dict:
    payload = read_json(SCENARIO_DIR / f"US-{sid}.json")
    if payload is None:
        raise FileNotFoundError(f"missing scenario file for {sid}; run build_scenarios.py")
    return payload


def load_pool(sid: str) -> list[str]:
    pool = load_scenario_file(sid)["pool"]
    if len(pool) != 100:
        raise RuntimeError(f"{sid}: pool has {len(pool)} symbols, expected 100")
    return pool


def shift_years(day: str, years: int) -> str:
    d = dt.date.fromisoformat(day)
    return d.replace(year=d.year + years).isoformat()


def training_start(entry: dict) -> str:
    """First calendar day of training history: about two years before the season start."""
    return TRAIN_START_OVERRIDES.get(entry["id"]) or shift_years(entry["season_start"], -2)


def history_window(entry: dict) -> tuple[str, str]:
    """Calendar window to fetch and read: HISTORY_PAD_DAYS before training start, through the day before season start."""
    return shift_days(training_start(entry), -HISTORY_PAD_DAYS), shift_days(entry["season_start"], -1)


def benchmark_calendar(window) -> list[str]:
    bench = read_symbol(BENCHMARK)
    if bench is None or not window_covered(bench["windows"], *window):
        raise RuntimeError(f"{BENCHMARK} history {window[0]}..{window[1]} is not cached; run fetch_us_history.py")
    return sorted({row["date"] for row in bench["rows"] if window[0] <= row["date"] <= window[1]})


def load_history(pool, window, calendar):
    """Adjusted close and volume on the benchmark calendar. NaN where the cache has no valid row."""
    position = {day: i for i, day in enumerate(calendar)}
    adj = np.full((len(calendar), len(pool)), np.nan)
    vol = np.full((len(calendar), len(pool)), np.nan)
    for j, symbol in enumerate(pool):
        cache = read_symbol(symbol)
        if cache is None or not window_covered(cache["windows"], *window):
            raise RuntimeError(f"{symbol}: history {window[0]}..{window[1]} is not cached; run fetch_us_history.py")
        for row in cache["rows"]:
            i = position.get(row["date"])
            if i is not None and is_valid_price_row(row):
                adj[i, j] = row["adjclose"]
                vol[i, j] = row["volume"]
    return adj, vol


def scenario_arrays(payload: dict):
    """Adjusted close and volume of the scenario series, shape (days, stocks), aligned to payload['dates']."""
    pool = payload["pool"]
    adj = np.array([[row["adjclose"] for row in payload["series"][s]] for s in pool], dtype=float).T
    vol = np.array([[row["volume"] for row in payload["series"][s]] for s in pool], dtype=float).T
    if adj.shape != (len(payload["dates"]), len(pool)):
        raise RuntimeError(f"{payload['id']}: series shape {adj.shape} does not match dates")
    return adj, vol


# ---------------------------------------------------------------- features and labels

def compute_features(adj: np.ndarray, vol: np.ndarray, t: int) -> np.ndarray:
    """14 features for every stock on row t, clipped to [-8, 8].

    Mirrors computeFeatures in src/fly-model.js. Reads rows 0..t only.
    Windows are truncated at row 0 the same way as the JS code.
    """
    n = adj.shape[1]
    s5 = max(0, t - 4)
    s20 = max(0, t - 19)

    def daily_return(k: int) -> np.ndarray:
        if k == 0:
            return np.zeros(n)
        return adj[k] / adj[k - 1] - 1.0

    window = np.array([daily_return(k) for k in range(s20 + 1, t + 1)], dtype=float).reshape(-1, n)
    if len(window):
        mean = window.mean(axis=0)
        volatility = np.sqrt(((window - mean) ** 2).mean(axis=0))
        avg_gain = np.maximum(window, 0.0).mean(axis=0)
        avg_loss = np.maximum(-window, 0.0).mean(axis=0)
    else:
        volatility = avg_gain = avg_loss = np.zeros(n)
    small_loss = avg_loss < 1e-12
    rsi = np.where(small_loss, 0.5, 1.0 - 1.0 / (1.0 + avg_gain / np.where(small_loss, 1.0, avg_loss)))

    ret1 = daily_return(t)
    ret5 = adj[t] / adj[s5] - 1.0
    ret20 = adj[t] / adj[max(0, t - 20)] - 1.0
    ma5 = adj[s5 : t + 1].mean(axis=0)
    ma20 = adj[s20 : t + 1].mean(axis=0)
    volume_ma20 = vol[s20 : t + 1].mean(axis=0)
    log_volume_ratio = np.log(np.maximum(vol[t], 1.0) / np.maximum(volume_ma20, 1.0))
    market_ret1 = ret1.mean()
    market_ret20 = ret20.mean()

    def rank(values: np.ndarray) -> np.ndarray:
        # argsort(argsort(x)) / (N - 1), ties broken by stock index as in the JS ranks().
        return np.argsort(np.argsort(values, kind="stable"), kind="stable") / max(n - 1, 1)

    features = np.column_stack([
        ret1,
        ret5,
        ret20,
        volatility,
        adj[t] / ma5 - 1.0,
        adj[t] / ma20 - 1.0,
        rsi,
        log_volume_ratio,
        np.full(n, market_ret1),
        ret1 - market_ret1,
        ret20 - market_ret20,
        rank(ret20),
        rank(ret5),
        rank(volatility),
    ])
    return np.clip(features, -FEATURE_CLIP, FEATURE_CLIP)


def label_at(adj: np.ndarray, t: int) -> np.ndarray:
    """Next-day label for every stock: close(t) to close(t + 1). 2 buy, 1 hold, 0 sell."""
    forward = adj[t + 1] / adj[t] - 1.0
    labels = np.ones(adj.shape[1], dtype=np.int64)
    labels[forward > LABEL_UP] = 2
    labels[forward < LABEL_DOWN] = 0
    return labels


# ---------------------------------------------------------------- training set

def training_universe(entry: dict) -> str:
    return UNIVERSE_LISTED if entry["id"] in LISTED_UNIVERSE_SCENARIOS else UNIVERSE_ALL_VALID


def ranking_note(universe: str) -> str:
    if universe == UNIVERSE_LISTED:
        return (
            "训练与推理的排名口径略有不同：训练时每天按当日已上市股票数排名（除以当日股票数减 1），"
            "推理时按 100 只股票排名（除以 99）。该差异需在规则页说明。"
        )
    return "训练与推理的排名口径相同：均按 100 只股票排名（除以 99）。"


def prepare_training(entry: dict) -> dict:
    """Training set for one scenario, built only from history before the season start.

    Day t uses features from rows t-20..t and the label from row t+1, so every stock in
    its sample needs a valid price on rows t-20..t+1. The label day t+1 must be before the
    season start. A stock that listed fewer than 21 trading days ago has no full feature
    window yet, so it is not in the sample until then.

    listed_on_each_day: the sample for day t is the pool stocks with valid prices on that span.
    Ranks, market mean returns and the rank divisor (stocks that day - 1) use only those stocks.
    pool_100_all_valid: day t is used only if all 100 pool stocks have valid prices on that span.

    Returns features, labels, one row per (day, stock) with row_day (index into calendar) and
    row_stock (index into pool), plus meta.
    """
    sid = entry["id"]
    season_start = entry["season_start"]
    start = training_start(entry)
    universe = training_universe(entry)
    pool = load_pool(sid)
    window = history_window(entry)
    calendar = benchmark_calendar(window)
    adj, vol = load_history(pool, window, calendar)
    valid = np.isfinite(adj) & np.isfinite(vol) & (adj > 0) & (vol >= 0)

    feature_blocks, label_blocks, day_blocks, stock_blocks, days = [], [], [], [], []
    for t in range(WARMUP_DAYS, len(calendar) - 1):
        if calendar[t] < start or calendar[t + 1] >= season_start:
            continue
        span_ok = valid[t - WARMUP_DAYS : t + 2].all(axis=0)
        if universe == UNIVERSE_ALL_VALID and not span_ok.all():
            continue
        cols = np.flatnonzero(span_ok)
        if len(cols) < 2:
            raise RuntimeError(f"{sid}: {len(cols)} stocks with prices on {calendar[t]}; ranks need at least 2")
        feature_blocks.append(compute_features(adj[:, cols], vol[:, cols], t))
        label_blocks.append(label_at(adj[:, cols], t))
        day_blocks.append(np.full(len(cols), t))
        stock_blocks.append(cols)
        days.append(t)
    if not days:
        raise RuntimeError(f"{sid}: no usable training days between {start} and {season_start}")

    daily = np.array([len(cols) for cols in stock_blocks])
    features = np.concatenate(feature_blocks)
    first_feature = calendar[days[0]]
    meta = {
        "scenario_id": sid,
        "training_universe": universe,
        "training_window_requested": f"{start}..{shift_days(season_start, -1)}",
        "first_feature_date": first_feature,
        "last_feature_date": calendar[days[-1]],
        "last_label_date": calendar[days[-1] + 1],
        "training_dates": len(days),
        "training_rows": int(features.shape[0]),
        "listed_per_day_min": int(daily.min()),
        "listed_per_day_max": int(daily.max()),
        "start_slip_days": (dt.date.fromisoformat(first_feature) - dt.date.fromisoformat(start)).days,
        "calendar_days_in_history": len(calendar),
        "season_start": season_start,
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

def train_model(features: np.ndarray, labels: np.ndarray):
    """Standardise with training statistics, then train with validate_fly_trader.py's optimiser."""
    mean = features.mean(axis=0)
    scale = features.std(axis=0)
    scale[scale < 1e-8] = 1.0
    model = TinyNeuralTrader(N_FEATURES, seed=INIT_SEED)
    model.fit((features - mean) / scale, labels, epochs=EPOCHS)
    return model, mean, scale


def model_payload(entry: dict, prep: dict, model, mean, scale) -> dict:
    meta = prep["meta"]
    snapshot = load_scenario_file(entry["id"])["membership_snapshot_date"]
    return {
        "architecture": "14-32-16-3 tanh MLP",
        "feature_names": FEATURE_NAMES,
        "feature_mean": mean.tolist(),
        "feature_scale": scale.tolist(),
        "parameters": {key: value.tolist() for key, value in model.params.items()},
        "metadata": {
            "scenario_id": entry["id"],
            "market": "US",
            "trained_on": f"{meta['first_feature_date']}..{meta['last_label_date']}",
            "training_window_requested": meta["training_window_requested"],
            "training_dates": meta["training_dates"],
            "training_rows": meta["training_rows"],
            "training_universe": meta["training_universe"],
            "inference_universe": INFERENCE_UNIVERSE,
            "listed_per_day_min": meta["listed_per_day_min"],
            "listed_per_day_max": meta["listed_per_day_max"],
            "ranking_note": ranking_note(meta["training_universe"]),
            "tested_on": f"{entry['season_start']}..{entry['season_end']}",
            "best_epochs": EPOCHS,
            "rebalance_every": REBALANCE_EVERY,
            "score_threshold": SCORE_THRESHOLD,
            "top_k": TOP_K,
            "seed": {"init": INIT_SEED, "shuffle": SHUFFLE_SEED},
            "pool": {
                "source": (
                    f"S&P 500 members on {snapshot} (fja05680/sp500), Yahoo daily bars; "
                    "top 100 by mean close x volume over the 60 trading days before season start"
                ),
                "membership_snapshot_date": snapshot,
                "size": len(prep["pool"]),
            },
            "label": {"horizon_days": 1, "buy_above": LABEL_UP, "sell_below": LABEL_DOWN},
            "loss": "class-weighted cross-entropy, L2 1e-4 on weights (validate_fly_trader.py)",
            "fee_rate_each_side": FEE_RATE,
            "note": "训练样本只包含场景开始日之前的数据",
            "purpose": "US scenario model for the entry version",
            "model_scope": "Compact neural trading agent; not a full Drosophila connectome simulation.",
        },
    }


class FlyNet:
    """Forward pass from a model JSON. Same maths as forward() and scoreStocks() in src/fly-model.js."""

    def __init__(self, model: dict):
        p = model["parameters"]
        self.mean = np.asarray(model["feature_mean"], dtype=float)
        self.scale = np.asarray(model["feature_scale"], dtype=float)
        self.W1, self.b1 = np.asarray(p["W1"], dtype=float), np.asarray(p["b1"], dtype=float)
        self.W2, self.b2 = np.asarray(p["W2"], dtype=float), np.asarray(p["b2"], dtype=float)
        self.W3, self.b3 = np.asarray(p["W3"], dtype=float), np.asarray(p["b3"], dtype=float)

    def probs(self, features: np.ndarray) -> np.ndarray:
        """features: (stocks, 14), already clipped. Returns (stocks, 3): sell, hold, buy."""
        x = (features - self.mean) / self.scale
        a1 = np.tanh(x @ self.W1 + self.b1)
        a2 = np.tanh(a1 @ self.W2 + self.b2)
        logits = a2 @ self.W3 + self.b3
        logits = logits - logits.max(axis=1, keepdims=True)
        exps = np.exp(logits)
        return exps / exps.sum(axis=1, keepdims=True)

    def scores(self, features: np.ndarray) -> np.ndarray:
        p = self.probs(features)
        return p[:, 2] - p[:, 0]


# ---------------------------------------------------------------- trading simulation (mirrors src/)

def decide_targets(scores, symbols, top_k: int = TOP_K, threshold: float = SCORE_THRESHOLD) -> np.ndarray:
    """Equal weights on the top_k stocks with score above threshold. Ties sorted by symbol."""
    candidates = [i for i in range(len(scores)) if scores[i] > threshold]
    candidates.sort(key=lambda i: (-scores[i], symbols[i]))
    chosen = candidates[:top_k]
    weights = np.zeros(len(scores))
    for i in chosen:
        weights[i] = 1.0 / len(chosen)
    return weights


def rebalance(cash: float, shares: np.ndarray, price: np.ndarray, weights: np.ndarray):
    """Mirror of rebalance() in src/trading-engine.js (US rules). Returns (cash, shares, fee)."""
    equity_now = cash + float(shares @ price)
    current = shares * price
    budget = equity_now
    for _ in range(MAX_FEE_ITERATIONS):
        traded = float(np.abs(weights * budget - current).sum())
        nxt = equity_now - FEE_RATE * traded
        change = abs(nxt - budget)
        budget = nxt
        if change < FEE_TOLERANCE:
            break
    else:
        raise RuntimeError("fee fixed-point iteration did not converge")
    target_value = weights * budget
    traded = float(np.abs(target_value - current).sum())
    fee = FEE_RATE * traded
    cash_after = equity_now - fee - float(target_value.sum())
    if cash_after < -CASH_TOLERANCE:
        raise RuntimeError(f"cash would be negative after rebalance: {cash_after}")
    new_shares = np.where(target_value > 0, target_value / price, 0.0)
    return max(cash_after, 0.0), new_shares, fee


def run_level(adj: np.ndarray, start: int, end: int, policy, rebalance_every: int = REBALANCE_EVERY) -> dict:
    """One level, mirroring runFlyLevel() in src/fly-level.js. policy(t) returns target weights.

    Rebalances on start, start + k, ... while t < end. The end day is valued but not traded.
    """
    n = adj.shape[1]
    cash, shares = INITIAL_CASH, np.zeros(n)
    curve, fees = [], 0.0
    for t in range(start, end + 1):
        price = adj[t]
        if t < end and (t - start) % rebalance_every == 0:
            cash, shares, fee = rebalance(cash, shares, price, policy(t))
            fees += fee
        curve.append(cash + float(shares @ price))
    return {"final_equity": curve[-1], "equity_curve": curve, "fees": fees}


# ---------------------------------------------------------------- JS engine check

NODE_LEVEL_SCRIPT = r"""
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [root, sid, levelsJson] = process.argv.slice(2);
const { runFlyLevel } = await import(pathToFileURL(`${root}/src/fly-level.js`).href);
const { US_RULES } = await import(pathToFileURL(`${root}/src/trading-engine.js`).href);
const scenario = JSON.parse(fs.readFileSync(`${root}/data/scenarios/US-${sid}.json`, 'utf8'));
const model = JSON.parse(fs.readFileSync(`${root}/data/models/US-${sid}.json`, 'utf8'));
const seriesByStock = scenario.pool.map((symbol) => scenario.series[symbol]);
const out = JSON.parse(levelsJson).map(([startIndex, endIndex]) =>
  runFlyLevel({ symbols: scenario.pool, seriesByStock, model, rules: US_RULES, startIndex, endIndex }).finalEquity,
);
console.log(JSON.stringify(out));
"""

NODE_FEATURE_SCRIPT = r"""
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [root, sid] = process.argv.slice(2);
const { computeFeatures } = await import(pathToFileURL(`${root}/src/fly-model.js`).href);
const scenario = JSON.parse(fs.readFileSync(`${root}/data/scenarios/US-${sid}.json`, 'utf8'));
const seriesByStock = scenario.pool.map((symbol) => scenario.series[symbol]);
const out = scenario.dates.map((_, t) => computeFeatures(seriesByStock, t));
console.log(JSON.stringify(out));
"""


def run_node(script: str, args: list[str]) -> str:
    proc = subprocess.run(
        ["node", "--input-type=module", "-", *args],
        input=script,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=900,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"node failed: {proc.stderr.strip()[:500]}")
    return proc.stdout


def js_level_final_equities(sid: str, levels_index: list[tuple[int, int]]) -> list[float]:
    out = run_node(NODE_LEVEL_SCRIPT, [str(ROOT), sid, json.dumps(levels_index)])
    return json.loads(out)


def js_features(sid: str) -> np.ndarray:
    out = run_node(NODE_FEATURE_SCRIPT, [str(ROOT), sid])
    return np.array(json.loads(out), dtype=float)


# ---------------------------------------------------------------- evaluation

def evaluate(entry: dict, payload: dict, model: dict) -> dict:
    """Fly, random and buy-and-hold results per level, the fly's mean action probabilities over the season,
    and the gap between this simulation and the JS engine."""
    net = FlyNet(model)
    adj, vol = scenario_arrays(payload)
    pool = payload["pool"]
    n = len(pool)
    position = {day: i for i, day in enumerate(payload["dates"])}
    levels = [(position[level["start"]], position[level["end"]]) for level in entry["levels"]]

    def fly_policy(t):
        return decide_targets(net.scores(compute_features(adj, vol, t)), pool)

    per_level = []
    for start, end in levels:
        fly = run_level(adj, start, end, fly_policy)
        rng = np.random.default_rng(RANDOM_SEED)
        rand = run_level(adj, start, end, lambda t: decide_targets(rng.random(n), pool))
        equal = run_level(adj, start, end, lambda t: np.full(n, 1.0 / n), rebalance_every=end - start + 1)
        per_level.append({
            "fly": fly["final_equity"],
            "random": rand["final_equity"],
            "buyhold": equal["final_equity"],
            "fly_fees": fly["fees"],
        })

    season_days = range(position[entry["season_start"]], position[entry["season_end"]] + 1)
    mean_probs = np.mean(
        [net.probs(compute_features(adj, vol, t)).mean(axis=0) for t in season_days], axis=0
    )

    js_equities = js_level_final_equities(entry["id"], levels)
    engine_gap = max(abs(js - row["fly"]) for js, row in zip(js_equities, per_level))
    return {
        "levels": per_level,
        "mean_probs": {"sell": float(mean_probs[0]), "hold": float(mean_probs[1]), "buy": float(mean_probs[2])},
        "engine_gap_usd": float(engine_gap),
        "js_final_equity": js_equities,
    }


def fit_scenario(entry: dict, prep: dict | None = None):
    prep = prep or prepare_training(entry)
    model, mean, scale = train_model(prep["features"], prep["labels"])
    return model_payload(entry, prep, model, mean, scale), prep


def pct(equity: float) -> float:
    return (equity / INITIAL_CASH - 1.0) * 100.0


def print_demo(entry: dict, prep: dict, result: dict) -> None:
    meta = prep["meta"]
    probs = result["mean_probs"]
    print(f"\n=== {entry['id']}  {entry['title']}  [{entry['regime']}]")
    print(f"training  {meta['first_feature_date']} .. {meta['last_label_date']} "
          f"(requested {meta['training_window_requested']})")
    print(f"          {meta['training_dates']} trading days; stocks per day "
          f"{meta['listed_per_day_min']}..{meta['listed_per_day_max']} (pool {len(prep['pool'])}); "
          f"{meta['training_rows']:,} rows")
    print(f"universe  training: {meta['training_universe']}; inference: {INFERENCE_UNIVERSE}")
    print(f"season    {entry['season_start']} .. {entry['season_end']}")
    print(f"mean action probability over season: sell {probs['sell']:.3f}  "
          f"hold {probs['hold']:.3f}  buy {probs['buy']:.3f}")
    print(f"  {'level':<6}{'fly':>10}{'random':>10}{'buy&hold':>10}   fly final equity (USD)")
    rows = result["levels"]
    for k, row in enumerate(rows, 1):
        print(f"  L{k:<5}{pct(row['fly']):>+9.2f}%{pct(row['random']):>+9.2f}%"
              f"{pct(row['buyhold']):>+9.2f}%   {row['fly']:,.2f}")
    mean_of = lambda key: float(np.mean([pct(r[key]) for r in rows]))  # noqa: E731
    print(f"  {'mean':<6}{mean_of('fly'):>+9.2f}%{mean_of('random'):>+9.2f}%{mean_of('buyhold'):>+9.2f}%")
    print(f"  fly fees paid: {sum(r['fly_fees'] for r in rows):,.2f} USD over {len(rows)} levels")
    print(f"  Python vs JS engine, max gap: {result['engine_gap_usd']:.6f} USD")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train the scenario fly models (Task 5).")
    parser.add_argument("--only", nargs="+", metavar="ID", help="train only these scenario ids; default: all")
    args = parser.parse_args(argv)
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    # Only US scenarios. The index also holds CN entries, which train_cn_models.py handles and which write CN-*.json.
    all_entries = [e for e in load_index_entries() if e.get("market") == "US"]
    if args.only:
        unknown = sorted(set(args.only) - {e["id"] for e in all_entries})
        if unknown:
            parser.error(f"unknown scenario id: {unknown}")
    selected = [e for e in all_entries if not args.only or e["id"] in args.only]
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    trained, skipped = [], []
    for entry in selected:
        sid = entry["id"]
        prep = prepare_training(entry)
        if prep["meta"]["start_slip_days"] > MAX_START_SLIP_DAYS:
            reason = (
                f"usable training history starts {prep['meta']['first_feature_date']}, "
                f"{prep['meta']['start_slip_days']} days after the requested start {training_start(entry)}; "
                f"only {prep['meta']['training_dates']} trading days qualify"
            )
            skipped.append((sid, reason))
            print(f"\nSKIPPED {sid}: {reason}")
            continue
        model_json, prep = fit_scenario(entry, prep)
        write_json(MODEL_DIR / f"US-{sid}.json", model_json)
        saved = read_json(MODEL_DIR / f"US-{sid}.json")
        result = evaluate(entry, load_scenario_file(sid), saved)
        if result["engine_gap_usd"] >= ENGINE_TOLERANCE_USD:
            raise RuntimeError(f"{sid}: Python and JS engines differ by {result['engine_gap_usd']} USD")
        print_demo(entry, prep, result)
        trained.append(sid)
    print(f"\nWrote {len(trained)} models to {MODEL_DIR}: {trained}")
    for sid, reason in skipped:
        print(f"Not trained: {sid}: {reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
