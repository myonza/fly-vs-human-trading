"""导出果蝇 JS 移植的 golden 样本，供 tests/fly-model.test.js 比对。

用法（项目根目录）：
    .\\.venv\\Scripts\\python.exe scripts\\export_golden.py

特征直接调用 validate_fly_trader.make_features（参考实现）。
前向调用参考类 TinyNeuralTrader.forward，参数来自 data/fly_model.json。
本脚本只读取 data/market_data.json 与 data/fly_model.json，不改写它们。
输出 data/golden/fly_golden.json。
"""

import hashlib
import json
from pathlib import Path

import numpy as np

from validate_fly_trader import (
    DATA_PATH,
    FEATURE_NAMES,
    MODEL_PATH,
    TOP_K,
    TinyNeuralTrader,
    load_data,
    make_features,
)

ROOT = Path(__file__).resolve().parents[1]
GOLDEN_PATH = ROOT / "data" / "golden" / "fly_golden.json"
THRESHOLD = 0.0
REBALANCE_EVERY = 3
TOLERANCE = 1e-9
RSI_NAME_IN_MODEL = "rsi_14d"  # fly_model.json 中的旧名称，实际计算与 rsi_19d_simple 相同


def sha256_of(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def decide_targets(scores, symbols, top_k=TOP_K, threshold=THRESHOLD):
    """需求规则：选分数大于阈值且最高的最多 top_k 只，等权；同分按股票代码排序。"""
    order = sorted(range(len(scores)), key=lambda i: (-scores[i], symbols[i]))
    chosen = [i for i in order if scores[i] > threshold][:top_k]
    targets = np.zeros(len(scores))
    if chosen:
        targets[chosen] = 1.0 / len(chosen)
    return targets


def reference_targets(scores, top_k=TOP_K, threshold=THRESHOLD):
    """复刻 validate_fly_trader.simulate 的选股逻辑（argsort），用于交叉检查。"""
    chosen = np.argsort(scores)[-top_k:]
    positive = chosen[scores[chosen] > threshold]
    targets = np.zeros(len(scores))
    if len(positive):
        targets[positive] = 1.0 / len(positive)
    return targets


def stable_rank(values):
    """argsort(argsort(values)) / (N-1)，同值按下标升序断开。"""
    n = len(values)
    order = sorted(range(n), key=lambda i: (values[i], i))
    ranks = np.empty(n)
    ranks[order] = np.arange(n)
    return ranks / max(n - 1, 1)


def rank_inputs(prices, day):
    """返回用于排名特征的原始 ret5、ret20、volatility_20d，与 make_features 的定义一致。"""
    returns = np.zeros_like(prices)
    returns[1:] = prices[1:] / prices[:-1] - 1.0
    start20 = max(0, day - 19)
    window = returns[start20 + 1 : day + 1]
    volatility = window.std(axis=0) if len(window) > 1 else np.zeros(prices.shape[1])
    ret5 = prices[day] / prices[max(0, day - 4)] - 1.0
    ret20 = prices[day] / prices[max(0, day - 20)] - 1.0
    return ret5, ret20, volatility


def main():
    payload, dates, symbols, prices, _closes, volumes = load_data()
    features_all = make_features(prices, volumes)  # (T, N, 14)，已裁剪到 [-8, 8]

    model_json = json.loads(MODEL_PATH.read_text(encoding="utf-8"))
    if model_json["feature_names"] != FEATURE_NAMES:
        raise AssertionError(f"特征顺序与模型不一致: {model_json['feature_names']}")

    mean = np.asarray(model_json["feature_mean"], dtype=float)
    scale = np.asarray(model_json["feature_scale"], dtype=float)
    net = TinyNeuralTrader(len(FEATURE_NAMES))
    net.params = {key: np.asarray(value, dtype=float) for key, value in model_json["parameters"].items()}

    test_start = next(i for i, date in enumerate(dates) if date >= "2026-01-01")
    last = len(dates) - 1
    day_indices = sorted({0, 1, 19, 20, test_start, test_start + 1, test_start + 2, last})

    days = []
    max_rank_gap = 0
    for day in day_indices:
        raw = features_all[day]
        x = (raw - mean) / scale
        a1, a2, probs = net.forward(x)
        scores = probs[:, 2] - probs[:, 0]

        targets = decide_targets(scores, symbols)
        if not np.array_equal(targets, reference_targets(scores)):
            raise AssertionError(f"第 {day} 天: 需求规则与参考 argsort 选股结果不一致")

        ret5, ret20, volatility = rank_inputs(prices, day)
        for column, values in ((11, ret20), (12, ret5), (13, volatility)):
            gap = np.max(np.abs(stable_rank(values) - raw[:, column]))
            max_rank_gap = max(max_rank_gap, gap)
        if max_rank_gap > TOLERANCE:
            raise AssertionError(f"第 {day} 天: 排名特征与按下标断开的排名不一致，差值 {max_rank_gap}")

        ties = {
            "ret20": int(len(symbols) - len(np.unique(ret20))),
            "ret5": int(len(symbols) - len(np.unique(ret5))),
            "volatility": int(len(symbols) - len(np.unique(volatility))),
            "scores": int(len(symbols) - len(np.unique(scores))),
        }
        days.append(
            {
                "day_index": int(day),
                "date": dates[day],
                "is_rebalance_day": bool(day >= test_start and (day - test_start) % REBALANCE_EVERY == 0),
                "features": raw.tolist(),
                "a1": a1.tolist(),
                "a2": a2.tolist(),
                "probs": probs.tolist(),
                "scores": scores.tolist(),
                "targets": targets.tolist(),
                "chosen": [symbols[i] for i in np.flatnonzero(targets > 0)],
                "tie_counts": ties,
            }
        )
        chosen_text = ", ".join(f"{symbols[i]}={targets[i]:.4f}" for i in np.flatnonzero(targets > 0)) or "空仓"
        print(f"day {day:3d} {dates[day]} targets: {chosen_text}  ties: {ties}")

    golden = {
        "metadata": {
            "generated_by": "scripts/export_golden.py",
            "reference": "scripts/validate_fly_trader.py make_features 与 TinyNeuralTrader.forward",
            "data_file": "data/market_data.json",
            "data_sha256": sha256_of(DATA_PATH),
            "model_file": "data/fly_model.json",
            "model_sha256": sha256_of(MODEL_PATH),
            "numpy_version": np.__version__,
            "symbols": symbols,
            "feature_names": [
                "rsi_19d_simple" if name == RSI_NAME_IN_MODEL else name for name in FEATURE_NAMES
            ],
            "feature_name_in_model_index_6": RSI_NAME_IN_MODEL,
            "feature_clip": 8.0,
            "top_k": TOP_K,
            "threshold": THRESHOLD,
            "rebalance_every": REBALANCE_EVERY,
            "test_start_index": int(test_start),
            "tolerance": TOLERANCE,
        },
        "days": days,
    }
    GOLDEN_PATH.parent.mkdir(parents=True, exist_ok=True)
    GOLDEN_PATH.write_text(json.dumps(golden, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    print(f"wrote {GOLDEN_PATH} ({len(days)} days, max rank diff vs stable tie-break: {max_rank_gap})")


if __name__ == "__main__":
    main()
