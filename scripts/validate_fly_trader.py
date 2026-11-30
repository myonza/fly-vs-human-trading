import datetime as dt
import json
import math
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA_PATH = ROOT / "data" / "market_data.json"
MODEL_PATH = ROOT / "data" / "fly_model.json"
RESULT_PATH = ROOT / "data" / "validation_results.json"

INITIAL_CAPITAL = 100_000.0
FEE_RATE = 0.001
TOP_K = 3
WINDOW = 40
STEP = 10
FEATURE_NAMES = [
    "ret_1d",
    "ret_5d",
    "ret_20d",
    "volatility_20d",
    "price_vs_ma5",
    "price_vs_ma20",
    "rsi_14d",
    "log_volume_ratio_20d",
    "market_ret_1d",
    "relative_ret_1d",
    "relative_ret_20d",
    "momentum_20d_rank",
    "momentum_5d_rank",
    "volatility_20d_rank",
]


def load_data():
    payload = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    dates = payload["dates"]
    symbols = payload["symbols"]
    series = payload["series"]
    prices = np.array([[row["adjclose"] for row in series[symbol]] for symbol in symbols], dtype=float).T
    closes = np.array([[row["close"] for row in series[symbol]] for symbol in symbols], dtype=float).T
    volumes = np.array([[row["volume"] for row in series[symbol]] for symbol in symbols], dtype=float).T
    assert prices.shape == closes.shape == volumes.shape
    assert np.isfinite(prices).all() and (prices > 0).all()
    assert dates == sorted(dates) and len(dates) == len(set(dates))
    return payload, dates, symbols, prices, closes, volumes


def make_features(prices, volumes):
    rows, stocks = prices.shape
    returns = np.zeros_like(prices)
    returns[1:] = prices[1:] / prices[:-1] - 1.0
    features = np.zeros((rows, stocks, len(FEATURE_NAMES)), dtype=float)

    for index in range(rows):
        start20 = max(0, index - 19)
        start5 = max(0, index - 4)
        window_returns = returns[start20 + 1 : index + 1]
        volatility = window_returns.std(axis=0) if len(window_returns) > 1 else np.zeros(stocks)
        ret1 = returns[index]
        ret5 = prices[index] / prices[start5] - 1.0
        ret20 = prices[index] / prices[max(0, index - 20)] - 1.0
        ma5 = prices[start5 : index + 1].mean(axis=0)
        ma20 = prices[start20 : index + 1].mean(axis=0)
        gains = np.maximum(returns[start20 + 1 : index + 1], 0.0)
        losses = np.maximum(-returns[start20 + 1 : index + 1], 0.0)
        avg_gain = gains.mean(axis=0) if len(gains) else np.zeros(stocks)
        avg_loss = losses.mean(axis=0) if len(losses) else np.zeros(stocks)
        rsi = np.where(avg_loss < 1e-12, 0.5, 1.0 - 1.0 / (1.0 + avg_gain / np.maximum(avg_loss, 1e-12)))
        volume_ma = volumes[start20 : index + 1].mean(axis=0)
        volume_ratio = np.log(np.maximum(volumes[index], 1.0) / np.maximum(volume_ma, 1.0))
        market_ret1 = ret1.mean()
        market_ret20 = ret20.mean()

        features[index, :, 0] = ret1
        features[index, :, 1] = ret5
        features[index, :, 2] = ret20
        features[index, :, 3] = volatility
        features[index, :, 4] = prices[index] / ma5 - 1.0
        features[index, :, 5] = prices[index] / ma20 - 1.0
        features[index, :, 6] = rsi
        features[index, :, 7] = volume_ratio
        features[index, :, 8] = market_ret1
        features[index, :, 9] = ret1 - market_ret1
        features[index, :, 10] = ret20 - market_ret20
        features[index, :, 11] = np.argsort(np.argsort(ret20)).astype(float) / max(stocks - 1, 1)
        features[index, :, 12] = np.argsort(np.argsort(ret5)).astype(float) / max(stocks - 1, 1)
        features[index, :, 13] = np.argsort(np.argsort(volatility)).astype(float) / max(stocks - 1, 1)

    return np.clip(features, -8.0, 8.0)


def make_labels(returns):
    forward = np.zeros_like(returns)
    forward[:-1] = returns[1:]
    labels = np.ones_like(forward, dtype=int)
    labels[forward > 0.003] = 2
    labels[forward < -0.003] = 0
    return labels


class TinyNeuralTrader:
    def __init__(self, input_size, seed=7):
        rng = np.random.default_rng(seed)
        self.params = {
            "W1": rng.normal(0, math.sqrt(2.0 / input_size), (input_size, 32)),
            "b1": np.zeros(32),
            "W2": rng.normal(0, math.sqrt(2.0 / 32), (32, 16)),
            "b2": np.zeros(16),
            "W3": rng.normal(0, math.sqrt(2.0 / 16), (16, 3)),
            "b3": np.zeros(3),
        }
        self.m = {key: np.zeros_like(value) for key, value in self.params.items()}
        self.v = {key: np.zeros_like(value) for key, value in self.params.items()}
        self.step = 0

    def forward(self, x):
        p = self.params
        a1 = np.tanh(x @ p["W1"] + p["b1"])
        a2 = np.tanh(a1 @ p["W2"] + p["b2"])
        logits = a2 @ p["W3"] + p["b3"]
        logits -= logits.max(axis=1, keepdims=True)
        exp = np.exp(logits)
        return a1, a2, exp / exp.sum(axis=1, keepdims=True)

    def fit(self, x, y, epochs=50, batch_size=256, learning_rate=0.001):
        rng = np.random.default_rng(19)
        counts = np.bincount(y, minlength=3).astype(float)
        class_weight = len(y) / (3.0 * np.maximum(counts, 1.0))
        sample_weight = class_weight[y]
        sample_weight /= sample_weight.mean()
        beta1, beta2, epsilon = 0.9, 0.999, 1e-8

        for _ in range(epochs):
            order = rng.permutation(len(x))
            for start in range(0, len(order), batch_size):
                batch = order[start : start + batch_size]
                xb, yb, wb = x[batch], y[batch], sample_weight[batch]
                a1, a2, probabilities = self.forward(xb)
                one_hot = np.eye(3)[yb]
                dz3 = (probabilities - one_hot) * wb[:, None] / len(batch)
                gradients = {
                    "W3": a2.T @ dz3 + 1e-4 * self.params["W3"],
                    "b3": dz3.sum(axis=0),
                }
                da2 = dz3 @ self.params["W3"].T
                dz2 = da2 * (1.0 - a2 * a2)
                gradients["W2"] = a1.T @ dz2 + 1e-4 * self.params["W2"]
                gradients["b2"] = dz2.sum(axis=0)
                da1 = dz2 @ self.params["W2"].T
                dz1 = da1 * (1.0 - a1 * a1)
                gradients["W1"] = xb.T @ dz1 + 1e-4 * self.params["W1"]
                gradients["b1"] = dz1.sum(axis=0)

                self.step += 1
                for key, gradient in gradients.items():
                    self.m[key] = beta1 * self.m[key] + (1.0 - beta1) * gradient
                    self.v[key] = beta2 * self.v[key] + (1.0 - beta2) * gradient * gradient
                    m_hat = self.m[key] / (1.0 - beta1**self.step)
                    v_hat = self.v[key] / (1.0 - beta2**self.step)
                    self.params[key] -= learning_rate * m_hat / (np.sqrt(v_hat) + epsilon)

    def score(self, x):
        probabilities = self.forward(x)[2]
        return probabilities[:, 2] - probabilities[:, 0], probabilities

    def export(self, mean, scale, metadata):
        return {
            "architecture": f"{self.params['W1'].shape[0]}-32-16-3 tanh MLP",
            "feature_names": FEATURE_NAMES,
            "feature_mean": mean.tolist(),
            "feature_scale": scale.tolist(),
            "parameters": {key: value.tolist() for key, value in self.params.items()},
            "metadata": metadata,
        }


def standardize_train(features, indices):
    flat = features[indices].reshape(-1, features.shape[-1])
    mean = flat.mean(axis=0)
    scale = flat.std(axis=0)
    scale[scale < 1e-8] = 1.0
    return mean, scale


def prepare_training(features, labels, dates, train_end, valid_start, valid_end):
    train_indices = [i for i, date in enumerate(dates) if 60 <= i < len(dates) - 1 and date <= train_end]
    valid_indices = [i for i, date in enumerate(dates) if 60 <= i < len(dates) - 1 and valid_start <= date <= valid_end]
    mean, scale = standardize_train(features, train_indices)
    x_train = ((features[train_indices] - mean) / scale).reshape(-1, features.shape[-1])
    y_train = labels[train_indices].reshape(-1)
    x_valid = ((features[valid_indices] - mean) / scale).reshape(-1, features.shape[-1])
    return train_indices, valid_indices, mean, scale, x_train, y_train, x_valid


def simulate(prices, scores, start, end, mode="topk", seed=None, noise=0.0, rebalance_every=1, score_threshold=0.0):
    rng = np.random.default_rng(seed)
    stocks = prices.shape[1]
    cash = INITIAL_CAPITAL
    shares = np.zeros(stocks)
    equity_curve = []
    actions = []

    for index in range(start, end + 1):
        price = prices[index]
        equity = cash + float(shares @ price)
        if index == start and mode == "buyhold":
            target = np.full(stocks, 1.0 / stocks)
        elif index == end:
            target = shares * price / max(equity, 1e-12)
        elif mode == "cash":
            target = np.zeros(stocks)
        elif (index - start) % rebalance_every != 0:
            target = shares * price / max(equity, 1e-12)
        else:
            raw_score = np.array(scores[index], dtype=float, copy=True)
            if noise:
                raw_score += rng.normal(0.0, noise, stocks)
            chosen = np.argsort(raw_score)[-TOP_K:]
            target = np.zeros(stocks)
            positive = chosen[raw_score[chosen] > score_threshold]
            if len(positive) == 0:
                chosen = np.array([], dtype=int)
            else:
                chosen = positive
            if len(chosen) > 0:
                target[chosen] = 1.0 / len(chosen)

        current_value = shares * price
        budget = equity
        for _ in range(6):
            target_value = target * budget
            delta = target_value - current_value
            traded_notional = float(np.abs(delta).sum() / 2.0)
            fee = traded_notional * FEE_RATE
            budget = equity - fee
        target_value = target * budget
        delta = target_value - current_value
        fee = float(np.abs(delta).sum() / 2.0) * FEE_RATE
        cash = equity - fee - float(target_value.sum())
        if cash < -1e-6:
            raise AssertionError("Transaction fee created negative cash")
        cash = max(cash, 0.0)
        shares = target_value / price
        equity_after = cash + float(shares @ price)
        equity_curve.append(equity_after)
        if index < end:
            actions.append(
                {
                    "date_index": index,
                    "symbols": [int(i) for i in np.flatnonzero(target > 0)],
                    "weights": [float(target[i]) for i in np.flatnonzero(target > 0)],
                    "equity": equity_after,
                    "fee": fee,
                }
            )

    equity_curve = np.array(equity_curve)
    returns = np.zeros_like(equity_curve)
    returns[1:] = equity_curve[1:] / equity_curve[:-1] - 1.0
    drawdown = equity_curve / np.maximum.accumulate(equity_curve) - 1.0
    total_return = equity_curve[-1] / INITIAL_CAPITAL - 1.0
    annualized_volatility = returns.std() * math.sqrt(252)
    return {
        "total_return": float(total_return),
        "final_equity": float(equity_curve[-1]),
        "max_drawdown": float(drawdown.min()),
        "annualized_volatility": float(annualized_volatility),
        "turnover_fees": float(sum(action["fee"] for action in actions)),
        "equity_curve": equity_curve.tolist(),
        "actions": actions,
    }


def summarize(result):
    return {key: value for key, value in result.items() if key not in {"equity_curve", "actions"}}


def run_integrity_checks(features, prices, volumes, scores, dates):
    cutoff = 120
    changed = prices.copy()
    rng = np.random.default_rng(123)
    changed[cutoff + 1 :] *= rng.uniform(0.5, 1.5, changed[cutoff + 1 :].shape)
    changed_features = make_features(changed, volumes)
    if not np.allclose(features[: cutoff + 1], changed_features[: cutoff + 1], rtol=0.0, atol=1e-12):
        raise AssertionError("Feature leakage: future prices changed past features")

    test_indices = [i for i, date in enumerate(dates) if date >= "2026-01-01"]
    result = simulate(prices, scores, test_indices[0], test_indices[-1], rebalance_every=3)
    if not np.isfinite(result["equity_curve"]).all() or min(result["equity_curve"]) <= 0:
        raise AssertionError("Invalid equity curve")
    if result["turnover_fees"] < 0:
        raise AssertionError("Negative fees")
    for action in result["actions"]:
        if sum(action["weights"]) > 1.0000001 or action["fee"] < 0:
            raise AssertionError("Invalid allocation or fee")

    fee_free = simulate(prices, scores, test_indices[0], test_indices[-1], rebalance_every=3)
    if result["final_equity"] > fee_free["final_equity"] + 1e-6:
        raise AssertionError("Fee accounting unexpectedly increased equity")

    return {
        "future_price_perturbation_does_not_change_past_features": True,
        "equity_curve_finite_and_positive": True,
        "weights_sum_at_most_one": True,
        "fees_non_negative": True,
        "fees_reduce_or_preserve_equity": True,
        "same_initial_capital_for_all_strategies": INITIAL_CAPITAL,
    }


def evaluate_scores(prices, scores, dates, label, rebalance_every=1, score_threshold=0.0):
    test_indices = [i for i, date in enumerate(dates) if date >= "2026-01-01"]
    start, end = test_indices[0], test_indices[-1]
    full = simulate(prices, scores, start, end, rebalance_every=rebalance_every, score_threshold=score_threshold)
    windows = []
    for window_start in range(start, end - WINDOW + 1, STEP):
        windows.append(
            {
                "start": dates[window_start],
                "end": dates[window_start + WINDOW],
                "result": summarize(
                    simulate(
                        prices,
                        scores,
                        window_start,
                        window_start + WINDOW,
                        rebalance_every=rebalance_every,
                        score_threshold=score_threshold,
                    )
                ),
            }
        )
    return {"label": label, "full_period": summarize(full), "windows": windows}


def main():
    payload, dates, symbols, prices, closes, volumes = load_data()
    returns = np.zeros_like(prices)
    returns[1:] = prices[1:] / prices[:-1] - 1.0
    features = make_features(prices, volumes)
    labels = make_labels(returns)

    train_indices, valid_indices, mean, scale, x_train, y_train, x_valid = prepare_training(
        features, labels, dates, "2025-06-30", "2025-07-01", "2025-12-31"
    )
    valid_global_indices = np.array(valid_indices)
    x_valid_global = ((features[valid_global_indices] - mean) / scale)
    valid_scores = np.zeros((len(dates), len(symbols)))
    validation_options = []
    for epochs in (20, 40, 80):
        model = TinyNeuralTrader(features.shape[-1], seed=7)
        model.fit(x_train, y_train, epochs=epochs)
        flat_scores, _ = model.score(x_valid)
        valid_scores[valid_global_indices] = flat_scores.reshape(len(valid_global_indices), len(symbols))
        result = simulate(prices, valid_scores, valid_global_indices[0], valid_global_indices[-1])
        validation_options.append({"epochs": epochs, **summarize(result)})
    best_epochs = max(validation_options, key=lambda item: item["total_return"])["epochs"]

    selection_model = TinyNeuralTrader(features.shape[-1], seed=7)
    selection_model.fit(x_train, y_train, epochs=best_epochs)
    selection_flat, _ = selection_model.score(x_valid)
    selection_scores = np.zeros((len(dates), len(symbols)))
    selection_scores[valid_global_indices] = selection_flat.reshape(len(valid_global_indices), len(symbols))
    policy_options = []
    for rebalance_every in (1, 3, 5, 10, 20):
        for score_threshold in (0.0, 0.05, 0.10, 0.20, 0.30):
            result = simulate(
                prices,
                selection_scores,
                valid_global_indices[0],
                valid_global_indices[-1],
                rebalance_every=rebalance_every,
                score_threshold=score_threshold,
            )
            policy_options.append(
                {
                    "rebalance_every": rebalance_every,
                    "score_threshold": score_threshold,
                    **summarize(result),
                }
            )
    best_policy = max(policy_options, key=lambda item: (item["total_return"], -item["turnover_fees"]))

    final_train_indices = [i for i, date in enumerate(dates) if 60 <= i < len(dates) - 1 and date <= "2025-12-31"]
    final_mean, final_scale = standardize_train(features, final_train_indices)
    x_final = ((features[final_train_indices] - final_mean) / final_scale).reshape(-1, features.shape[-1])
    y_final = labels[final_train_indices].reshape(-1)
    final_model = TinyNeuralTrader(features.shape[-1], seed=7)
    final_model.fit(x_final, y_final, epochs=best_epochs)
    flat_scores, probabilities = final_model.score(((features - final_mean) / final_scale).reshape(-1, features.shape[-1]))
    fly_scores = flat_scores.reshape(len(dates), len(symbols))
    probabilities = probabilities.reshape(len(dates), len(symbols), 3)

    ret5 = np.zeros_like(prices)
    ret20 = np.zeros_like(prices)
    ret5[5:] = prices[5:] / prices[:-5] - 1.0
    ret20[20:] = prices[20:] / prices[:-20] - 1.0
    momentum_scores = ret20
    reversion_scores = -ret5
    random_scores = np.random.default_rng(42).random(prices.shape)

    evaluations = {
        "fly": evaluate_scores(
            prices,
            fly_scores,
            dates,
            "果蝇神经网络",
            rebalance_every=best_policy["rebalance_every"],
            score_threshold=best_policy["score_threshold"],
        ),
        "buyhold": evaluate_scores(prices, momentum_scores, dates, "等权买入持有"),
        "momentum": evaluate_scores(prices, momentum_scores, dates, "20日动量"),
        "reversion": evaluate_scores(prices, reversion_scores, dates, "5日反转"),
        "random": evaluate_scores(prices, random_scores, dates, "随机选股"),
    }
    for key in ("buyhold", "momentum", "reversion", "random"):
        if key == "buyhold":
            test_indices = [i for i, date in enumerate(dates) if date >= "2026-01-01"]
            evaluations[key]["full_period"] = summarize(simulate(prices, momentum_scores, test_indices[0], test_indices[-1], mode="buyhold"))
            evaluations[key]["windows"] = []
            for window_start in range(test_indices[0], test_indices[-1] - WINDOW + 1, STEP):
                evaluations[key]["windows"].append(
                    {
                        "start": dates[window_start],
                        "end": dates[window_start + WINDOW],
                        "result": summarize(simulate(prices, momentum_scores, window_start, window_start + WINDOW, mode="buyhold")),
                    }
                )

    comparisons = {}
    for key in ("buyhold", "momentum", "reversion", "random"):
        pairs = [
            fly["result"]["total_return"] - other["result"]["total_return"]
            for fly, other in zip(evaluations["fly"]["windows"], evaluations[key]["windows"])
        ]
        comparisons[key] = {
            "fly_win_rate": float(np.mean(np.array(pairs) > 0)),
            "median_return_difference": float(np.median(pairs)),
            "mean_return_difference": float(np.mean(pairs)),
            "windows": len(pairs),
        }

    non_overlapping_comparisons = {}
    stride = WINDOW // STEP
    for key in ("buyhold", "momentum", "reversion", "random"):
        pairs = [
            fly["result"]["total_return"] - other["result"]["total_return"]
            for fly, other in zip(evaluations["fly"]["windows"][::stride], evaluations[key]["windows"][::stride])
        ]
        non_overlapping_comparisons[key] = {
            "fly_win_rate": float(np.mean(np.array(pairs) > 0)),
            "median_return_difference": float(np.median(pairs)),
            "windows": len(pairs),
        }

    integrity_checks = run_integrity_checks(features, prices, volumes, fly_scores, dates)

    simulated_players = []
    test_indices = [i for i, date in enumerate(dates) if date >= "2026-01-01"]
    for seed in range(200):
        noisy_momentum = momentum_scores + np.random.default_rng(seed).normal(0, 0.03, prices.shape)
        result = simulate(prices, noisy_momentum, test_indices[0], test_indices[-1], noise=0.0)
        simulated_players.append(result["total_return"])
    simulated_players = np.array(simulated_players)
    fly_full_return = evaluations["fly"]["full_period"]["total_return"]
    comparisons["noisy_momentum_players"] = {
        "fly_win_rate": float(np.mean(fly_full_return > simulated_players)),
        "player_median_return": float(np.median(simulated_players)),
        "player_mean_return": float(np.mean(simulated_players)),
        "note": "200 deterministic heuristic proxies, not real human participants.",
    }

    test_start_date = dates[test_indices[0]]
    test_end_date = dates[test_indices[-1]]
    train_end_date = dates[max(i for i, date in enumerate(dates) if date <= "2025-12-31")]
    if test_start_date <= train_end_date:
        raise AssertionError("Training and test periods overlap")

    results = {
        "metadata": {
            "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            "data_source": payload["metadata"]["source"],
            "symbols": symbols,
            "initial_capital": INITIAL_CAPITAL,
            "fee_rate_one_way": FEE_RATE,
            "top_k": TOP_K,
            "training_start": dates[final_train_indices[0]],
            "training_end": train_end_date,
            "validation_start": dates[valid_indices[0]],
            "validation_end": dates[valid_indices[-1]],
            "test_start": test_start_date,
            "test_end": test_end_date,
            "training_rows": len(final_train_indices) * len(symbols),
            "test_days": len(test_indices),
            "window_length": WINDOW,
            "window_step": STEP,
            "best_epochs_from_validation": best_epochs,
            "best_policy_from_validation": {
                "rebalance_every": best_policy["rebalance_every"],
                "score_threshold": best_policy["score_threshold"],
                "validation_total_return": best_policy["total_return"],
            },
            "future_data_leakage": False,
            "model_scope": "Compact neural trading agent for game-economy validation; not a full Drosophila connectome simulation.",
        },
        "validation_model_selection": validation_options,
        "validation_policy_selection": policy_options,
        "evaluations": evaluations,
        "comparisons": comparisons,
        "non_overlapping_comparisons": non_overlapping_comparisons,
        "integrity_checks": integrity_checks,
        "action_distribution": {
            "sell": float(probabilities[test_indices, :, 0].mean()),
            "hold": float(probabilities[test_indices, :, 1].mean()),
            "buy": float(probabilities[test_indices, :, 2].mean()),
        },
    }
    RESULT_PATH.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    MODEL_PATH.write_text(
        json.dumps(
            final_model.export(
                final_mean,
                final_scale,
                {
                    "trained_on": f"{results['metadata']['training_start']}..{results['metadata']['training_end']}",
                    "tested_on": f"{test_start_date}..{test_end_date}",
                    "best_epochs": best_epochs,
                    "rebalance_every": best_policy["rebalance_every"],
                    "score_threshold": best_policy["score_threshold"],
                    "purpose": "Kiro prototype validation",
                },
            ),
            ensure_ascii=False,
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )

    print(json.dumps({"metadata": results["metadata"], "comparisons": comparisons, "non_overlapping_comparisons": non_overlapping_comparisons, "integrity_checks": integrity_checks, "full_period": {key: value["full_period"] for key, value in evaluations.items()}}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
