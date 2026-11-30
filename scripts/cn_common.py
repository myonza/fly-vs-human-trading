"""Shared settings and helpers for the A-share scenario pipeline (Task 10).

fetch_cn_daily.py caches index constituents, the trading calendar and per-stock daily bars
(Sina; adjust=hfq, plus adjust="" in raw/ for the unadjusted cache). build_cn_scenarios.py reads
that cache and writes data/scenarios/CN-*.json and the CN entries of data/scenarios/index.json.
This module uses the standard library only.
"""

from __future__ import annotations

import datetime as dt
import json
import math
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CN_DIR = ROOT / "data" / "markets" / "cn"
SCENARIO_DIR = ROOT / "data" / "scenarios"
INDEX_PATH = SCENARIO_DIR / "index.json"
CANDIDATES_PATH = CN_DIR / "_candidates.json"
CALENDAR_PATH = CN_DIR / "_calendar.json"
MANIFEST_PATH = CN_DIR / "_manifest.json"
RAW_DIR = CN_DIR / "raw"  # 不复权（adjust=""）缓存，与 hfq 缓存目录分开
RAW_MANIFEST_PATH = RAW_DIR / "_manifest.json"

HISTORY_SOURCE = "新浪财经日线（AKShare stock_zh_a_hist_sina，adjust=hfq）"
RAW_HISTORY_SOURCE = "新浪财经日线（AKShare stock_zh_a_hist_sina，adjust=\"\"，不复权）"
CALENDAR_SYMBOL = "sh000300"
CALENDAR_SOURCE = "新浪财经指数日线（AKShare index_zh_daily_sina sh000300），沪深300 交易日作为交易日历"
BENCHMARK = {"symbol": "sh000300", "name": "沪深300"}

# 人工排除的候选。仅用于数据无法获取且已确认错误类型的股票。构建时会核对清单中的股票在每个窗口都是 error。
EXCLUDED_CODES = {
    "689009": {
        "name": "九号公司",
        "reason": "三个窗口的行情获取均为 error（akshare 解析错误：ValueError: Length mismatch），数据不可用，本次构建排除。",
    },
}

# 成分股来源。成分数量由指数规则固定，抓取结果必须与之相等。
CONSTITUENT_INDEXES = (
    {"code": "000300", "name": "沪深300", "size": 300, "source": "csindex"},
    {"code": "000905", "name": "中证500", "size": 500, "source": "csindex"},
    {"code": "399006", "name": "创业板指", "size": 100, "source": "sina"},
    {"code": "000688", "name": "科创50", "size": 50, "source": "csindex"},
)

LOOKBACK_DAYS = 60            # 入选所需的开始前交易日
POOL_SIZE = 100
LEVEL_STEPS = 40              # 每关 40 个交易步长（41 个收盘点）
LEVEL_COUNT = 3
REQUIRED_STEPS = LEVEL_STEPS * LEVEL_COUNT   # 120 步；相邻关卡共用一个交易日
TRAINING_CALENDAR_DAYS = 730  # 窗口起点约为场景开始前 2 年，再向前取 60 个交易日
PAUSE_RANGE = (0.5, 1.0)      # hfq 每次请求后的随机间隔（秒）
RAW_PAUSE_RANGE = (1.0, 1.5)  # 不复权（raw）每次请求后的随机间隔（秒）
BATCH_STOCKS = 150            # 每次运行最多抓取的股票数（按候选池顺序，跳过已完成的）
MAX_RETRIES = 2               # 同一次请求内，连接错误最多重试 2 次
RETRY_WAIT_SECONDS = 3        # 每次重试前等待的秒数
ABORT_AFTER_TRANSIENT = 3     # 连续 3 次请求在重试后仍失败，即停止
MAX_TRIES_PER_WINDOW = 2      # 未完成的（网络错误等）窗口跨运行最多尝试 2 次：首次 + 1 次重试
SAVE_EVERY_REQUESTS = 50      # 每完成 50 次请求刷新一次 manifest
REQUEST_TIMEOUT = 30
TRANSIENT_STATUSES = frozenset({"network", "timeout"})
DONE_STATUSES = frozenset({"ok", "no_data"})

HFQ_FIELD_NOTES = (
    "open/high/low/close 为后复权；adjclose 与 close 相同（hfq 已复权）。"
    "volume 为股数，amount 为元，均未复权。无停牌字段，停牌日缺行。"
)
RAW_FIELD_NOTES = (
    "open/high/low/close 为不复权的成交价（新浪返回值已四舍五入到分）；adjclose 与 close 相同（未复权）。"
    "volume 为股数，amount 为元。无停牌字段，停牌日缺行。"
)


@dataclass(frozen=True)
class PriceMode:
    """One price basis for the daily bar cache.

    hfq: back-adjusted bars, for returns and valuation. Cache in CN_DIR, manifest in CN_DIR/_manifest.json.
    raw: unadjusted bars (adjust=""), for fills, lot size and price limits. Cache in CN_DIR/raw, manifest in
    CN_DIR/raw/_manifest.json.
    may_build_shared: whether a run may build _candidates.json and _calendar.json when they are missing.
    A raw run only reuses them, so it never requests index data.
    excluded: codes skipped in this mode (EXCLUDED_CODES for raw).
    """

    name: str
    label: str
    adjust: str
    cache_dir: Path
    manifest_path: Path
    source: str
    field_notes: str
    pause_range: tuple
    may_build_shared: bool
    excluded: frozenset = frozenset()


PRICE_MODES = {
    "hfq": PriceMode(
        name="hfq", label="hfq", adjust="hfq", cache_dir=CN_DIR, manifest_path=MANIFEST_PATH,
        source=HISTORY_SOURCE, field_notes=HFQ_FIELD_NOTES, pause_range=PAUSE_RANGE, may_build_shared=True,
    ),
    "raw": PriceMode(
        name="raw", label='adjust=""（不复权）', adjust="", cache_dir=RAW_DIR, manifest_path=RAW_MANIFEST_PATH,
        source=RAW_HISTORY_SOURCE, field_notes=RAW_FIELD_NOTES, pause_range=RAW_PAUSE_RANGE,
        may_build_shared=False, excluded=frozenset(EXCLUDED_CODES),
    ),
}

# 场景区间由用户于 2026-11-28 确认。每段 121 个交易日，拆成 3 关，每关 40 步。
# 交易日不足时，fetch_cn_daily.py 会停止，不请求个股数据。
SCENARIOS = (
    {
        "id": "2015-crash",
        "title": "2015 年 A 股股灾与救市",
        "regime": "bear",
        "season_start": "2015-06-01",
        "season_end": "2015-11-26",
        "rationale": "用户确认的区间：2015-06-01 至 2015-11-26，覆盖股灾与救市。",
    },
    {
        "id": "2020-covid",
        "title": "2020 年疫情冲击后的反转",
        "regime": "reversal",
        "season_start": "2020-02-03",
        "season_end": "2020-07-28",
        "rationale": "用户确认的区间：2020-02-03 至 2020-07-28，与美股 2020 场景对应。",
    },
    {
        "id": "2024-policy-rally",
        "title": "2024 年 9 月下旬政策行情",
        "regime": "bull",
        "season_start": "2024-09-24",
        "season_end": "2025-03-27",
        "rationale": "用户确认的区间：2024-09-24 至 2025-03-27，覆盖 2024 年 9 月下旬政策行情及其后续走势。",
    },
)

# 与 src/trading-engine.js 的 CN_RULES 默认值一致，字段名对齐设计文档 3.3。待核实项见 pending_verification。
CN_RULES_JSON = {
    "market": "CN",
    "fee_rate": 0,
    # 佣金：万 2.5，每笔最低 5 元，买卖双边（待核实）。
    "commission": {"rate": 0.00025, "min": 5, "sides": "both", "pending_verification": True},
    # 印花税（卖方），按成交日期取值，区间左闭右开（待核实）。2008-09-19 前买卖双边，这里只记卖方税率。
    "stamp_duty_sell": {
        "pending_verification": True,
        "periods": [
            {"until": "2008-09-19", "rate": 0.001},
            {"from": "2008-09-19", "until": "2023-08-28", "rate": 0.001},
            {"from": "2023-08-28", "rate": 0.0005},
        ],
    },
    "t_plus_one": True,
    "price_limit": {"main": 0.1, "chinext": 0.2, "star": 0.2, "st": 0.05},
    "lot_size": 100,
    "fractional_shares": False,
    # 价格口径（用户于 2026-11-28 确认方案 a）：成交、整手、最低佣金、涨跌停基准用不复权收盘价；
    # 收益与估值用后复权价。除权日持股数按复权因子调整，零头以现金结算（见 src/trading-engine.js）。
    "priceBasis": "trade_raw",
    "trade_price_field": "close",
    "valuation_price_field": "adjclose",
    "pending_verification": True,
}

# 除权识别阈值（元），与 src/trading-engine.js 的 EX_TOLERANCE_YUAN 一致：复权因子相对变化超过 0.02 ÷ 后复权价才算除权。
EX_TOLERANCE_YUAN = 0.02


# ---------------------------------------------------------------- dates, codes, rules

def shift_days(day: str, days: int) -> str:
    return (dt.date.fromisoformat(day) + dt.timedelta(days=days)).isoformat()


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


def sina_symbol(code: str) -> str:
    """Sina wants a market prefix: 6xxxxx is Shanghai, 0xxxxx and 3xxxxx are Shenzhen."""
    if len(code) != 6 or not code.isdigit():
        raise ValueError(f"invalid A-share code: {code!r}")
    return ("sh" if code.startswith("6") else "sz") + code


# 与 src/trading-engine.js 的 boardOf 一致。未登记的前缀抛错，不默认归入某个板块。
BOARD_BY_PREFIX = {
    "600": "main", "601": "main", "603": "main", "605": "main",
    "000": "main", "001": "main", "002": "main", "003": "main",
    "300": "chinext", "301": "chinext",
    "688": "star", "689": "star",
}


def board_of(code: str) -> str:
    board = BOARD_BY_PREFIX.get(code[:3]) if len(code) == 6 and code.isdigit() else None
    if board is None:
        raise ValueError(f"unknown A-share board for code {code!r}")
    return board


def stamp_duty_sell_rate(day: str) -> float:
    """Sell-side stamp duty rate on a date, from CN_RULES_JSON['stamp_duty_sell']."""
    for period in CN_RULES_JSON["stamp_duty_sell"]["periods"]:
        lower, upper = period.get("from"), period.get("until")
        if (lower is None or day >= lower) and (upper is None or day < upper):
            return period["rate"]
    raise ValueError(f"no stamp duty period covers {day}")


def is_valid_bar(row) -> bool:
    """A bar is usable when prices are finite and positive, and volume and amount are finite and non-negative."""
    if not isinstance(row, dict):
        return False
    for key in ("open", "high", "low", "close", "adjclose"):
        value = row.get(key)
        if not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            return False
    for key in ("volume", "amount"):
        value = row.get(key)
        if not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            return False
    return True


def ex_tolerance(adjclose: float) -> float:
    """Relative change of the adjustment factor (adjclose / close) that counts as an ex-date."""
    return EX_TOLERANCE_YUAN / adjclose


def count_ex_date_jumps(rows) -> int:
    """Days on which a row's adjustment factor moves beyond ex_tolerance. Suspended rows repeat the last factor."""
    count, prev = 0, None
    for row in rows:
        factor = row["adjclose"] / row["close"]
        if prev is not None and abs(factor / prev - 1) > ex_tolerance(row["adjclose"]):
            count += 1
        prev = factor
    return count


# ---------------------------------------------------------------- scenario calendar

def check_scenarios(scenarios, calendar):
    """Each scenario needs REQUIRED_STEPS trading steps after its start (3 levels x 40).

    Returns one report row per scenario. A row is ok only when start and end are trading days,
    at least LOOKBACK_DAYS trading days precede the start, and the span holds the required steps.
    """
    position = {day: i for i, day in enumerate(calendar)}
    report = []
    for scenario in scenarios:
        start, end = scenario["season_start"], scenario["season_end"]
        item = {"id": scenario["id"], "season_start": start, "season_end": end,
                "trading_days": None, "steps": None, "ok": False, "reason": ""}
        if start not in position or end not in position:
            item["reason"] = "season_start 或 season_end 不是交易日历中的交易日"
        elif position[start] < LOOKBACK_DAYS:
            item["reason"] = f"开始前不足 {LOOKBACK_DAYS} 个交易日"
        else:
            steps = position[end] - position[start]
            item["steps"] = steps
            item["trading_days"] = steps + 1
            if steps < REQUIRED_STEPS:
                item["reason"] = (
                    f"区间内 {steps + 1} 个交易日，不足 {REQUIRED_STEPS} 个"
                    f"（3 关 × 40 步需要 {REQUIRED_STEPS} 步）"
                )
            else:
                item["ok"] = True
        report.append(item)
    return report


def training_window(scenario, calendar):
    """[start, end] of the bars to fetch: about 2 years before season_start, plus LOOKBACK_DAYS trading days."""
    anchor = shift_days(scenario["season_start"], -TRAINING_CALENDAR_DAYS)
    first = next(i for i, day in enumerate(calendar) if day >= anchor)
    if first < LOOKBACK_DAYS:
        raise ValueError(f"{scenario['id']}: calendar starts too late for the training window")
    return calendar[first - LOOKBACK_DAYS], scenario["season_end"]


def levels_for(scenario, calendar):
    """Three 40-step levels from season_start. Adjacent levels share one endpoint day."""
    position = {day: i for i, day in enumerate(calendar)}
    i0 = position[scenario["season_start"]]
    return [
        {"index": k + 1, "start": calendar[i0 + k * LEVEL_STEPS], "end": calendar[i0 + (k + 1) * LEVEL_STEPS]}
        for k in range(LEVEL_COUNT)
    ]


# ---------------------------------------------------------------- files

def cache_path(code: str, scenario_id: str, base: Path = CN_DIR) -> Path:
    return base / f"{code}-{scenario_id}.json"


def write_json(path: Path, payload, compact: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if compact:
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    else:
        text = json.dumps(payload, ensure_ascii=False, indent=2)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text + "\n", encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path):
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def empty_manifest(source: str = HISTORY_SOURCE) -> dict:
    return {"version": 1, "source": source, "blocked": None, "aborted": None,
            "windows": {}, "stocks": {}, "summary": {}}


def load_manifest(path: Path = MANIFEST_PATH, source: str = HISTORY_SOURCE) -> dict:
    return read_json(path) or empty_manifest(source)


def save_manifest(manifest: dict, path: Path = MANIFEST_PATH) -> None:
    manifest["updated_at"] = now_iso()
    write_json(path, manifest, compact=False)
