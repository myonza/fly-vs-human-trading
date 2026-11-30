"""Tests for the A-share scenario pipeline (Task 10). Standard library and assert only.

Run:  python scripts/test_cn_scenarios.py

Synthetic tests always run and do not touch data/. Tests named data_cn_* and data_index_* read the
CN files and index.json. They are reported as SKIPPED until build_cn_scenarios.py has written them.
data_us_* tests always run: they check the US entries and files against the hashes recorded before
the Task 10 changes.
"""

from __future__ import annotations

import contextlib
import copy
import datetime as dt
import hashlib
import io
import json
import math
import random
import shutil
import subprocess
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

import build_cn_scenarios as bs  # noqa: E402
import build_scenarios as us_build  # noqa: E402
import cn_common as cc  # noqa: E402

SYNTH_START = 160                       # season_start index in the synthetic calendar
SYNTH_END = SYNTH_START + cc.REQUIRED_STEPS
EXCLUDED = "689009"
SAMPLE_CODES = ["600519", "000001", "300750", "688001", "689009", "002594", "603288", "605111", "301001", "003816"]
SAMPLE_DATES = ["2008-09-18", "2008-09-19", "2015-06-01", "2015-08-31", "2020-02-03",
                "2023-08-25", "2023-08-28", "2024-09-24", "2024-12-31"]
# Recorded before the Task 10 changes: sha256 of the canonical JSON of the US entries, and of each US file. The entries digest was re-recorded after the Task 13 universe text fix (text only, no values changed).
US_ENTRIES_SHA256 = "a566d972c0b6d3c8253532cf2324500b3127b2f0d8c021050ed7cd5c07944cb4"
US_FILE_SHA256 = {
    "US-2008-crisis.json": "80db0809a2f598a4fe6f451b436eeb96036ff23737c109daac2b1289f6526748",
    "US-2020-covid.json": "5d1d81f5c5ad3880ea513c8a41e55852c369313d2dd88dc55bad770bba483c79",
    "US-2023-ai.json": "ac1358bbcf24483f751800b8e7c90d811836a0e307efb8fb16565647ecfb9215",
}


# ---------------------------------------------------------------- helpers

def sha256_file(path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def us_entries_sha256(index) -> str:
    entries = [s for s in index["scenarios"] if s.get("market") != "CN"]
    canon = json.dumps(entries, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()


def weekday_calendar(count: int, first: str) -> list[str]:
    days, day = [], dt.date.fromisoformat(first)
    while len(days) < count:
        if day.weekday() < 5:
            days.append(day.isoformat())
        day += dt.timedelta(days=1)
    return days


def synthetic_universe(calendar, seed: int = 20261126):
    """120 stocks with deliberate defects, plus two codes that have no data.

    late: first row after the season start. short: first row inside the lookback.
    gap: one lookback day missing. suspended: gaps inside the scenario.
    """
    rng = random.Random(seed)
    main = [f"60{i:04d}" for i in range(100)]
    chinext = [f"300{i:03d}" for i in range(10)]
    star = [f"688{i:03d}" for i in range(10)]
    codes = main + chinext + star
    roles = {
        "late": codes[0:5],
        "short": codes[5:8],
        "gap": codes[8:10],
        "no_data": codes[10:12],
        "suspended": codes[12:22],
    }
    last = min(len(calendar), SYNTH_END + 30)
    bars = {}
    for code in codes:
        if code in roles["no_data"]:
            continue
        first = SYNTH_START + 10 if code in roles["late"] else SYNTH_START - 40 if code in roles["short"] else 0
        price = rng.uniform(5, 50)
        volume_scale = rng.uniform(1e5, 1e7)
        by_date = {}
        for i in range(first, last):
            price *= math.exp(rng.gauss(0, 0.02))
            close = round(price, 4)
            open_ = round(close * (1 + rng.gauss(0, 0.005)), 4)
            volume = int(volume_scale * rng.uniform(0.5, 1.5))
            by_date[calendar[i]] = {
                "date": calendar[i],
                "open": open_,
                "high": round(max(open_, close) * 1.01, 4),
                "low": round(min(open_, close) * 0.99, 4),
                "close": close,
                "adjclose": close,
                "volume": volume,
                "amount": close * volume,
                "suspended": False,
            }
        if code in roles["gap"]:
            by_date.pop(calendar[SYNTH_START - 5], None)
        if code in roles["suspended"]:
            for i in rng.sample(range(SYNTH_START + 1, SYNTH_END - 1), 5):
                by_date.pop(calendar[i], None)
        bars[code] = by_date
    return codes, bars, roles


_SYNTH = None


def synthetic_build():
    """Build the synthetic scenario once and reuse it across tests."""
    global _SYNTH
    if _SYNTH is None:
        calendar = weekday_calendar(400, "2014-01-06")
        codes, bars, roles = synthetic_universe(calendar)
        members = {code: {"name": f"样本{code}"} for code in codes}
        scenario = {
            "id": "synthetic",
            "title": "synthetic",
            "regime": "bear",
            "season_start": calendar[SYNTH_START],
            "season_end": calendar[SYNTH_END],
            "rationale": "test fixture",
        }
        closes = {day: 3000.0 + i for i, day in enumerate(calendar)}
        payload, entry = bs.build_scenario(
            scenario, calendar, members, lambda code: bars.get(code), closes, "2026-01-01")
        _SYNTH = {"calendar": calendar, "codes": codes, "bars": bars, "roles": roles,
                  "members": members, "scenario": scenario, "closes": closes,
                  "payload": payload, "entry": entry}
    return _SYNTH


def node_engine(codes=(), dates=()):
    """Read CN_RULES, stampDutyRate and boardOf from src/trading-engine.js through node."""
    if shutil.which("node") is None:
        raise AssertionError("node is required to compare against src/trading-engine.js")
    url = (cc.ROOT / "src" / "trading-engine.js").as_uri()
    script = (
        f"import({json.dumps(url)}).then((m) => {{"
        f"  const r = m.CN_RULES; const dates = {json.dumps(list(dates))}; const codes = {json.dumps(list(codes))};"
        "  console.log(JSON.stringify({"
        "    feeRate: r.feeRate, commissionRate: r.commissionRate, commissionMin: r.commissionMin,"
        "    lotSize: r.lotSize, tPlusOne: r.tPlusOne, allowFractionalShares: r.allowFractionalShares,"
        "    priceLimit: r.priceLimit, priceBasis: r.priceBasis,"
        "    stamp: dates.map((d) => [d, r.stampDutyRate(d)]),"
        "    boards: codes.map((c) => [c, m.boardOf(c)]) }));"
        "});"
    )
    proc = subprocess.run(["node", "-e", script], cwd=cc.ROOT, capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


# ---------------------------------------------------------------- unit tests

def test_sina_symbol_and_board():
    assert cc.sina_symbol("600519") == "sh600519"
    assert cc.sina_symbol("689009") == "sh689009"
    assert cc.sina_symbol("000001") == "sz000001"
    assert cc.sina_symbol("300750") == "sz300750"
    for bad in ["6005", "60051A", "", "1234567"]:
        try:
            cc.sina_symbol(bad)
        except ValueError:
            continue
        raise AssertionError(f"expected ValueError for {bad!r}")
    assert cc.board_of("600519") == "main"
    assert cc.board_of("000001") == "main"
    assert cc.board_of("300750") == "chinext"
    assert cc.board_of("301001") == "chinext"
    assert cc.board_of("688001") == "star"
    assert cc.board_of("689009") == "star"
    try:
        cc.board_of("400001")
    except ValueError:
        return
    raise AssertionError("an unknown prefix must raise")


def test_feasibility_gate_needs_120_steps():
    calendar = weekday_calendar(1000, "2010-01-04")
    ok = {"id": "a", "season_start": calendar[200], "season_end": calendar[320]}
    short = {"id": "b", "season_start": calendar[200], "season_end": calendar[319]}
    early = {"id": "c", "season_start": calendar[30], "season_end": calendar[150]}
    report = cc.check_scenarios([ok, short, early], calendar)
    assert report[0]["ok"] and report[0]["steps"] == 120 and report[0]["trading_days"] == 121
    assert not report[1]["ok"] and report[1]["steps"] == 119
    assert not report[2]["ok"] and "开始前不足" in report[2]["reason"]
    assert not cc.check_scenarios([{"id": "d", "season_start": "2000-01-03", "season_end": calendar[320]}],
                                  calendar)[0]["ok"]


def test_cn_rule_fields_follow_design():
    rules = cc.CN_RULES_JSON
    assert rules["market"] == "CN" and rules["fee_rate"] == 0
    assert rules["commission"]["rate"] == 0.00025 and rules["commission"]["min"] == 5
    assert rules["commission"]["pending_verification"] is True
    assert rules["t_plus_one"] is True and rules["lot_size"] == 100
    assert rules["priceBasis"] == "trade_raw" and rules["valuation_price_field"] == "adjclose"
    assert rules["price_limit"] == {"main": 0.1, "chinext": 0.2, "star": 0.2, "st": 0.05}
    assert rules["stamp_duty_sell"]["pending_verification"] is True
    assert rules["pending_verification"] is True


def test_stamp_duty_sell_rate_by_date():
    assert cc.stamp_duty_sell_rate("2008-09-18") == 0.001
    assert cc.stamp_duty_sell_rate("2008-09-19") == 0.001
    assert cc.stamp_duty_sell_rate("2015-06-01") == 0.001
    assert cc.stamp_duty_sell_rate("2023-08-27") == 0.001
    assert cc.stamp_duty_sell_rate("2023-08-28") == 0.0005
    assert cc.stamp_duty_sell_rate("2025-03-27") == 0.0005


def test_rules_match_engine_cn_rules():
    engine = node_engine(SAMPLE_CODES, SAMPLE_DATES)
    rules = cc.CN_RULES_JSON
    assert engine["feeRate"] == rules["fee_rate"]
    assert engine["commissionRate"] == rules["commission"]["rate"]
    assert engine["commissionMin"] == rules["commission"]["min"]
    assert engine["lotSize"] == rules["lot_size"]
    assert engine["tPlusOne"] == rules["t_plus_one"]
    assert engine["allowFractionalShares"] == rules["fractional_shares"]
    assert engine["priceLimit"] == rules["price_limit"]
    assert engine["priceBasis"] == rules["priceBasis"]
    for day, rates in engine["stamp"]:
        assert cc.stamp_duty_sell_rate(day) == rates["sell"], f"stamp duty differs on {day}"
    for code, board in engine["boards"]:
        assert cc.board_of(code) == board, code


def test_training_window_starts_two_years_plus_lookback():
    calendar = weekday_calendar(1000, "2010-01-04")
    scenario = {"id": "w", "season_start": calendar[700], "season_end": calendar[700 + 120]}
    lo, hi = cc.training_window(scenario, calendar)
    anchor = cc.shift_days(scenario["season_start"], -cc.TRAINING_CALENDAR_DAYS)
    assert hi == scenario["season_end"]
    assert lo < anchor, (lo, anchor)
    first = calendar.index(lo) + cc.LOOKBACK_DAYS
    assert calendar[first] >= anchor and calendar[first - 1] < anchor


def test_fill_series_marks_missing_days_suspended():
    dates = ["d1", "d2", "d3", "d4"]

    def bar(day, close, volume):
        return {"date": day, "open": close, "high": close, "low": close, "close": close,
                "adjclose": close, "volume": volume, "amount": close * volume, "suspended": False}

    rows, meta = bs.fill_series({"d1": bar("d1", 10.0, 100), "d3": bar("d3", 12.0, 50)}, dates)
    assert [r["suspended"] for r in rows] == [False, True, False, True]
    assert rows[1]["close"] == 10.0 and rows[1]["volume"] == 0 and rows[1]["amount"] == 0
    assert rows[3]["close"] == 12.0 and rows[3]["adjclose"] == 12.0
    assert meta == {"filled_rows": 2, "last_trade_date": "d3"}
    try:
        bs.fill_series({"d2": bar("d2", 10.0, 1)}, dates)
    except bs.BuildError:
        return
    raise AssertionError("a series that starts with a gap must raise")


def test_check_series_rejects_misaligned_rows():
    dates = ["d1", "d2", "d3"]

    def bar(day, close, volume=10, suspended=False):
        return {"date": day, "open": close, "high": close, "low": close, "close": close,
                "adjclose": close, "volume": volume, "amount": close * volume, "suspended": suspended}

    def rejects(rows, lookback=0):
        try:
            bs.check_series(rows, dates, lookback=lookback)
        except bs.BuildError:
            return True
        return False

    good = [bar("d1", 10.0), bar("d2", 10.0, 0, True), bar("d3", 11.0)]
    good[1]["amount"] = 0
    bs.check_series(good, dates, lookback=0)
    assert rejects([bar("d1", 10.0), bar("d2", 10.0), bar("x", 11.0)])
    assert rejects([bar("d1", 10.0), bar("d2", 10.0, 5, True), bar("d3", 11.0)])
    bad_close = [bar("d1", 10.0), bar("d2", 9.0, 0, True), bar("d3", 11.0)]
    bad_close[1]["amount"] = 0
    assert rejects(bad_close)
    assert rejects(good, lookback=2)
    high_below_low = copy.deepcopy(good)
    high_below_low[0]["high"] = 9.0
    assert rejects(high_below_low)
    not_finite = copy.deepcopy(good)
    not_finite[2]["close"] = float("nan")
    assert rejects(not_finite)


def test_select_pool_ranks_eligible_and_excludes_defects():
    calendar = weekday_calendar(200, "2014-01-06")
    start = calendar[100]
    pre = calendar[40:100]

    def bars(amount, days):
        return {d: {"date": d, "open": 10.0, "high": 10.0, "low": 10.0, "close": 10.0, "adjclose": 10.0,
                    "volume": amount / 10.0, "amount": amount, "suspended": False}
                for d in days}

    # Codes are valid main-board codes (board_of is strict). Names in comments follow the original fixture.
    data = {
        "600002": bars(3e8, pre),                  # B
        "600001": bars(3e8, pre),                  # A: ties with B, code order decides
        "600003": bars(5e8, pre[1:]),              # C: one lookback day missing
        "600004": bars(9e8, pre[40:]),             # D: listed inside the lookback
        "600005": bars(1e8, pre),                  # E
        "600006": {},                              # F: no data
        "600007": bars(7e8, calendar[101:150]),    # G: listed after the season start
    }
    ranked, stats = bs.select_pool(calendar, start, list(data), lambda code: data[code] or None)
    assert [r["code"] for r in ranked] == ["600001", "600002", "600005"], ranked
    assert [r["rank"] for r in ranked] == [1, 2, 3]
    assert stats == {"candidates": 7, "no_data": 1, "listed_at_start": 5, "eligible_60d": 3, "incomplete_60d": 3}, stats


def test_synthetic_pool_is_top100_and_excludes_defects():
    fixture = synthetic_build()
    payload, roles = fixture["payload"], fixture["roles"]
    pool = payload["pool"]
    assert len(pool) == cc.POOL_SIZE == len(set(pool))
    for group in ("late", "short", "gap", "no_data"):
        assert not set(pool) & set(roles[group]), f"{group} stocks must not be in the pool"

    calendar, bars = fixture["calendar"], fixture["bars"]
    pre = calendar[SYNTH_START - cc.LOOKBACK_DAYS:SYNTH_START]
    expected = {}
    for code in fixture["codes"]:
        by_date = bars.get(code)
        if not by_date or not all(d in by_date for d in pre):
            continue
        expected[code] = sum(by_date[d]["amount"] for d in pre) / len(pre)
    top = sorted(expected, key=lambda c: (-expected[c], c))[:cc.POOL_SIZE]
    assert pool == top
    means = [m["mean_amount_60d"] for m in payload["pool_meta"]]
    assert means == sorted(means, reverse=True)
    assert all(m["first_row_date"] <= fixture["scenario"]["season_start"] for m in payload["pool_meta"])


def test_excluded_stock_is_removed_before_ranking():
    fixture = synthetic_build()
    target = fixture["payload"]["pool"][0]
    payload, entry = bs.build_scenario(
        fixture["scenario"], fixture["calendar"], fixture["members"],
        lambda code: fixture["bars"].get(code), fixture["closes"], "2026-01-01",
        excluded={target: {"name": "测试股", "reason": "测试排除"}})
    assert target not in payload["pool"]
    assert len(payload["pool"]) == cc.POOL_SIZE
    dq = entry["data_quality"]
    assert dq["candidates"] == len(fixture["members"])
    assert [x["code"] for x in dq["excluded"]] == [target]
    assert f"{target}（测试股）" in entry["note"]


def test_synthetic_series_alignment_and_values():
    fixture = synthetic_build()
    payload, bars = fixture["payload"], fixture["bars"]
    dates = payload["dates"]
    calendar = fixture["calendar"]
    assert dates == calendar[SYNTH_START - cc.LOOKBACK_DAYS:SYNTH_END + 1]
    assert len(dates) == cc.LOOKBACK_DAYS + 1 + cc.REQUIRED_STEPS
    for code in payload["pool"]:
        rows = payload["series"][code]
        bs.check_series(rows, dates)
        for row in rows:
            if not row["suspended"]:
                assert row["date"] in bars[code]


def test_synthetic_suspended_days_use_previous_close():
    fixture = synthetic_build()
    for code in fixture["roles"]["suspended"]:
        rows, _ = bs.fill_series(fixture["bars"][code], fixture["payload"]["dates"])
        missing = [i for i, d in enumerate(fixture["payload"]["dates"]) if d not in fixture["bars"][code]]
        assert missing, code
        for i in missing:
            assert rows[i]["suspended"] is True
            assert rows[i]["close"] == rows[i - 1]["close"]
            assert rows[i]["volume"] == 0 and rows[i]["amount"] == 0


def test_synthetic_pool_survives_post_start_perturbation():
    fixture = synthetic_build()
    rng = random.Random(7)
    start = fixture["scenario"]["season_start"]
    perturbed = copy.deepcopy(fixture["bars"])
    changed = 0
    for by_date in perturbed.values():
        for day, bar in by_date.items():
            if day >= start:
                factor = rng.uniform(0.2, 5.0)
                for key in ("open", "high", "low", "close", "adjclose"):
                    bar[key] *= factor
                bar["volume"] = int(bar["volume"] * rng.uniform(0.2, 5.0))
                bar["amount"] = bar["close"] * bar["volume"] * rng.uniform(0.5, 2.0)
                changed += 1
    assert changed > 0
    payload, _ = bs.build_scenario(fixture["scenario"], fixture["calendar"], fixture["members"],
                                   lambda code: perturbed.get(code), fixture["closes"], "2026-01-01")
    assert payload["pool"] == fixture["payload"]["pool"]
    assert [m["mean_amount_60d"] for m in payload["pool_meta"]] == \
        [m["mean_amount_60d"] for m in fixture["payload"]["pool_meta"]]


def test_synthetic_levels_are_40_steps_and_share_endpoints():
    fixture = synthetic_build()
    entry, calendar = fixture["entry"], fixture["calendar"]
    position = {d: i for i, d in enumerate(calendar)}
    levels = entry["levels"]
    assert len(levels) == cc.LEVEL_COUNT
    assert levels[0]["start"] == entry["season_start"] and levels[-1]["end"] == entry["season_end"]
    for k, level in enumerate(levels):
        assert position[level["end"]] - position[level["start"]] == cc.LEVEL_STEPS
        closes = [d for d in fixture["payload"]["dates"] if level["start"] <= d <= level["end"]]
        assert len(closes) == cc.LEVEL_STEPS + 1
        if k:
            assert level["start"] == levels[k - 1]["end"]


def test_synthetic_payload_rules_and_index_entry():
    fixture = synthetic_build()
    payload, entry = fixture["payload"], fixture["entry"]
    assert payload["rules"] == cc.CN_RULES_JSON
    assert entry["benchmark"]["symbol"] == "sh000300"
    dq = entry["data_quality"]
    assert dq["eligible_60d"] + dq["incomplete_60d"] + dq["no_data"] == dq["candidates"] - len(dq["excluded"])
    assert dq["eligible_rate"] == round(dq["eligible_60d"] / dq["candidates"], 4)
    assert dq["coverage_rate"] == round(dq["listed_at_start"] / dq["candidates"], 4)
    assert dq["pool_suspended_rows"] == sum(m["filled_rows"] for m in payload["pool_meta"])
    assert "前视偏差" in entry["note"] and entry["note"] == payload["note"]
    assert "没有人工排除的候选" in entry["note"]


def test_cn_merge_replaces_cn_and_keeps_us():
    us = [{"id": "2008-crisis", "market": "US"}, {"id": "2020-covid", "market": "US"}]
    existing = {"version": 1, "markets": {"US": {"label": "美股入门版"}},
                "scenarios": us + [{"id": "stale", "market": "CN"}]}
    new_cn = [{"id": "2015-crash", "market": "CN"}]
    merged = bs.merge_index(copy.deepcopy(existing), new_cn)
    assert merged["scenarios"] == us + new_cn
    assert merged["markets"]["US"] == {"label": "美股入门版"} and "CN" in merged["markets"]
    again = bs.merge_index(copy.deepcopy(merged), new_cn)
    assert again["scenarios"] == us + new_cn


def test_scenario_ids_must_be_unique_within_a_market():
    us = {"id": "2020-covid", "market": "US"}
    index = {"scenarios": [us, {"id": "2015-crash", "market": "CN"}]}
    merged = bs.merge_index(copy.deepcopy(index), [{"id": "2020-covid", "market": "CN"},
                                                   {"id": "2024-policy-rally", "market": "CN"}])
    assert bs.duplicate_keys(merged) == [], "the same id in two markets is allowed"
    assert bs.duplicate_keys({"scenarios": [{"id": "x", "market": "CN"}, {"id": "x", "market": "CN"}]}) == [("CN", "x")]


def test_us_merge_replaces_us_and_keeps_cn():
    cn = {"id": "2015-crash", "market": "CN"}
    existing = {"version": 1, "generated_by": "old", "markets": {"US": {"label": "old"}, "CN": bs.CN_MARKET},
                "scenarios": [{"id": "2008-crisis", "market": "US", "v": 1}, cn]}
    new_us = [{"id": "2008-crisis", "market": "US", "v": 2}]
    merged = us_build.merge_index(copy.deepcopy(existing), new_us)
    assert merged["scenarios"] == new_us + [cn]
    assert merged["markets"]["CN"] == bs.CN_MARKET
    assert merged["markets"]["US"] == us_build.US_MARKET
    assert merged["generated_by"] == "scripts/build_scenarios.py"


def test_price_modes_keep_raw_cache_separate():
    hfq, raw = cc.PRICE_MODES["hfq"], cc.PRICE_MODES["raw"]
    assert hfq.adjust == "hfq" and hfq.cache_dir == cc.CN_DIR and hfq.manifest_path == cc.MANIFEST_PATH
    assert hfq.pause_range == cc.PAUSE_RANGE and hfq.may_build_shared and hfq.excluded == frozenset()
    assert raw.adjust == "" and raw.cache_dir == cc.CN_DIR / "raw"
    assert raw.manifest_path == cc.CN_DIR / "raw" / "_manifest.json" and raw.source == cc.RAW_HISTORY_SOURCE
    assert raw.pause_range == cc.RAW_PAUSE_RANGE == (1.0, 1.5)
    assert raw.excluded == {"689009"} and not raw.may_build_shared
    assert cc.cache_path("600519", "2015-crash", raw.cache_dir) == cc.CN_DIR / "raw" / "600519-2015-crash.json"
    assert cc.cache_path("600519", "2015-crash") == cc.CN_DIR / "600519-2015-crash.json"
    assert cc.empty_manifest(raw.source)["source"] == raw.source
    assert cc.empty_manifest()["source"] == cc.HISTORY_SOURCE


def test_merge_bases_takes_prices_from_raw_and_adjclose_from_hfq():
    def raw_bar(day, close, volume=100):
        return {"date": day, "open": close, "high": close + 0.5, "low": close - 0.5, "close": close,
                "adjclose": close, "volume": volume, "amount": close * volume, "suspended": False}

    raw = [raw_bar("d1", 10.0), raw_bar("d2", 11.0), raw_bar("d3", 12.0), raw_bar("d5", 13.0)]
    # The hfq bars carry back-adjusted prices (doubled here) but the same volume and amount as the raw bars.
    hfq = [
        {**raw_bar("d1", 20.0), "amount": 1000.0, "high": 20.5, "low": 19.5},
        {**raw_bar("d2", 22.0), "amount": 1100.0},
        {**raw_bar("d3", 24.0, volume=999), "amount": 1200.0},
    ]
    merged, mismatched = bs.merge_bases(raw, hfq)
    assert sorted(merged) == ["d1", "d2"], sorted(merged)
    assert merged["d1"]["close"] == 10.0 and merged["d1"]["adjclose"] == 20.0
    assert merged["d1"]["high"] == 10.5 and merged["d1"]["volume"] == 100 and merged["d1"]["suspended"] is False
    assert {(m["date"], m["reason"]) for m in mismatched} == {("d3", "volume or amount differs"), ("d5", "only in raw")}


# ---------------------------------------------------------------- data tests (need built CN files)

def cn_payloads():
    return [cc.read_json(cc.SCENARIO_DIR / f"CN-{s['id']}.json") for s in cc.SCENARIOS]


def data_index_cn_entries():
    index = cc.read_json(cc.INDEX_PATH)
    assert us_entries_sha256(index) == US_ENTRIES_SHA256, "US entries in index.json changed"
    keys = [(s["market"], s["id"]) for s in index["scenarios"]]
    assert len(keys) == len(set(keys)), f"(market, id) must be unique: {keys}"
    assert index["markets"]["CN"] == bs.CN_MARKET
    cn = [s for s in index["scenarios"] if s["market"] == "CN"]
    assert [s["id"] for s in cn] == [s["id"] for s in cc.SCENARIOS]
    position = {d: i for i, d in enumerate(cc.read_json(cc.CALENDAR_PATH)["dates"])}
    payloads = cn_payloads()
    for entry, scenario, payload in zip(cn, cc.SCENARIOS, payloads):
        assert entry["season_start"] == scenario["season_start"] and entry["season_end"] == scenario["season_end"]
        assert entry["data"] == f"scenarios/CN-{scenario['id']}.json"
        levels = entry["levels"]
        assert [lv["index"] for lv in levels] == [1, 2, 3]
        assert levels[0]["start"] == entry["season_start"] and levels[-1]["end"] == entry["season_end"]
        for k, lv in enumerate(levels):
            assert position[lv["end"]] - position[lv["start"]] == cc.LEVEL_STEPS, (entry["id"], lv)
            assert len([d for d in payload["dates"] if lv["start"] <= d <= lv["end"]]) == cc.LEVEL_STEPS + 1
            if k:
                assert lv["start"] == levels[k - 1]["end"]
        dq = entry["data_quality"]
        assert dq["candidates"] == 816
        assert [x["code"] for x in dq["excluded"]] == [EXCLUDED]
        assert EXCLUDED in entry["note"] and "已排除" in entry["note"]
        assert "前视偏差" in entry["note"] and "尚未上市" in entry["note"] and "沪深300" in entry["note"]
        assert entry["note"] == payload["note"]


def data_cn_payload_and_pool():
    candidates = {m["code"] for m in cc.read_json(cc.CANDIDATES_PATH)["members"]}
    calendar = cc.read_json(cc.CALENDAR_PATH)["dates"]
    position = {d: i for i, d in enumerate(calendar)}
    manifest = cc.load_manifest()
    for scenario, payload in zip(cc.SCENARIOS, cn_payloads()):
        sid, start = scenario["id"], scenario["season_start"]
        assert payload["id"] == sid and payload["market"] == "CN"
        assert payload["season_end"] == scenario["season_end"]
        i0 = position[start]
        assert payload["dates"] == calendar[i0 - cc.LOOKBACK_DAYS:i0 + cc.REQUIRED_STEPS + 1], sid
        pool = payload["pool"]
        assert len(pool) == cc.POOL_SIZE == len(set(pool)), sid
        assert EXCLUDED not in pool
        assert set(pool) <= candidates - {EXCLUDED}
        assert set(payload["series"]) == set(pool)
        meta = payload["pool_meta"]
        assert [m["code"] for m in meta] == pool
        assert [m["rank"] for m in meta] == list(range(1, cc.POOL_SIZE + 1))
        means = [m["mean_amount_60d"] for m in meta]
        assert means == sorted(means, reverse=True)
        for m in meta:
            assert m["first_row_date"] <= start, (sid, m["code"])
            assert manifest["stocks"][m["code"]][sid]["status"] == "ok"
        assert payload["rules"] == cc.CN_RULES_JSON


def data_cn_series_alignment():
    for payload in cn_payloads():
        for code in payload["pool"]:
            rows = payload["series"][code]
            assert [r["date"] for r in rows] == payload["dates"], (payload["id"], code)
            bs.check_series(rows, payload["dates"])


def data_cn_prices_match_raw_and_hfq_caches():
    """open/high/low/close and volume/amount come from the raw cache. adjclose comes from the hfq cache.
    Both caches hold the same dates, so no pool stock has a date that only one cache has."""
    for payload in cn_payloads():
        sid = payload["id"]
        for code in payload["pool"]:
            raw = {r["date"]: r for r in cc.read_json(cc.cache_path(code, sid, cc.RAW_DIR))["rows"]}
            hfq = {r["date"]: r for r in cc.read_json(cc.cache_path(code, sid))["rows"]}
            assert set(raw) == set(hfq), (sid, code, "raw and hfq dates differ")
            rows = payload["series"][code]
            for i, row in enumerate(rows):
                day = row["date"]
                if day in raw:
                    assert not row["suspended"], (sid, code, day)
                    for key in ("open", "high", "low", "close", "volume", "amount"):
                        assert row[key] == raw[day][key], (sid, code, day, key)
                    assert row["adjclose"] == hfq[day]["close"], (sid, code, day, "adjclose must be the hfq price")
                else:
                    assert row["suspended"] is True, (sid, code, day)
                    assert row["volume"] == 0 and row["amount"] == 0, (sid, code, day)
                    assert row["close"] == rows[i - 1]["close"], (sid, code, day)
                    assert row["adjclose"] == rows[i - 1]["adjclose"], (sid, code, day)


def data_cn_close_is_unadjusted():
    """close is the unadjusted price, so adjclose / close is the back-adjustment factor. It is at least 1, up to the
    cent rounding of the hfq bars, and above 1.05 for some pool stocks. That rules out close being the hfq price."""
    for payload in cn_payloads():
        above = 0
        for code in payload["pool"]:
            rows = payload["series"][code]
            for row in rows:
                factor = row["adjclose"] / row["close"]
                assert factor >= 1 - cc.ex_tolerance(row["adjclose"]), (payload["id"], code, row["date"], factor)
            above += any(row["adjclose"] / row["close"] > 1.05 for row in rows)
        assert above > 0, f"{payload['id']}: no pool stock has an adjustment factor above 1.05"


def data_cn_factor_moves_on_ex_dates():
    """The adjustment factor changes only on ex-dates. Day-to-day changes beyond the rounding tolerance are the
    ex-dates, the count matches index.json, and every scenario has at least one."""
    index = cc.read_json(cc.INDEX_PATH)
    cn = {s["id"]: s for s in index["scenarios"] if s["market"] == "CN"}
    for payload in cn_payloads():
        jumps = 0
        for code in payload["pool"]:
            prev = None
            for row in payload["series"][code]:
                factor = row["adjclose"] / row["close"]
                if prev is not None:
                    change = factor / prev - 1
                    tolerance = cc.ex_tolerance(row["adjclose"])
                    assert change >= -tolerance, (payload["id"], code, row["date"], change)
                    if abs(change) > tolerance:
                        jumps += 1
                prev = factor
        assert jumps == cn[payload["id"]]["data_quality"]["ex_date_factor_jumps"], payload["id"]
        assert jumps > 0, payload["id"]


def data_cn_pool_survives_perturbation():
    calendar = cc.read_json(cc.CALENDAR_PATH)["dates"]
    candidates = [m["code"] for m in cc.read_json(cc.CANDIDATES_PATH)["members"] if m["code"] not in cc.EXCLUDED_CODES]
    hfq_manifest = cc.load_manifest()
    raw_manifest = cc.load_manifest(cc.RAW_MANIFEST_PATH, cc.RAW_HISTORY_SOURCE)
    rng = random.Random(20261126)
    for scenario, payload in zip(cc.SCENARIOS, cn_payloads()):
        sid, start = scenario["id"], scenario["season_start"]
        rows_of = bs.make_rows_of(sid, cc.training_window(scenario, calendar), hfq_manifest, raw_manifest)
        rows = {code: rows_of(code) for code in candidates}
        perturbed = copy.deepcopy(rows)
        for by_date in perturbed.values():
            for day, bar in (by_date or {}).items():
                if day >= start:
                    factor = rng.uniform(0.2, 5.0)
                    for key in ("open", "high", "low", "close", "adjclose"):
                        bar[key] *= factor
                    bar["volume"] = int(bar["volume"] * rng.uniform(0.2, 5.0))
                    bar["amount"] *= rng.uniform(0.2, 5.0)
        base, base_stats = bs.select_pool(calendar, start, candidates, lambda c: rows.get(c) or None)
        other, other_stats = bs.select_pool(calendar, start, candidates, lambda c: perturbed.get(c) or None)
        assert [r["code"] for r in base] == payload["pool"] == [r["code"] for r in other], sid
        assert base_stats == other_stats, sid


def data_cn_rules_match_engine():
    payloads = cn_payloads()
    dates = sorted({d for p in payloads for d in p["dates"]})
    codes = sorted({c for p in payloads for c in p["pool"]})
    engine = node_engine(codes, dates)
    rules = cc.CN_RULES_JSON
    for p in payloads:
        assert p["rules"] == rules, p["id"]
    assert engine["feeRate"] == rules["fee_rate"]
    assert engine["commissionRate"] == rules["commission"]["rate"] and engine["commissionMin"] == rules["commission"]["min"]
    assert engine["lotSize"] == rules["lot_size"] and engine["tPlusOne"] == rules["t_plus_one"]
    assert engine["priceBasis"] == rules["priceBasis"]
    assert engine["allowFractionalShares"] == rules["fractional_shares"]
    assert engine["priceLimit"] == rules["price_limit"]
    for day, rates in engine["stamp"]:
        assert cc.stamp_duty_sell_rate(day) == rates["sell"], day
    for code, board in engine["boards"]:
        assert cc.board_of(code) == board, code


def data_us_scenarios_untouched():
    index = cc.read_json(cc.INDEX_PATH)
    us = [s["id"] for s in index["scenarios"] if s["market"] == "US"]
    assert us == ["2008-crisis", "2020-covid", "2023-ai"], us
    assert us_entries_sha256(index) == US_ENTRIES_SHA256
    for name, digest in US_FILE_SHA256.items():
        assert sha256_file(cc.SCENARIO_DIR / name) == digest, name


def data_us_merge_write_keeps_us_entries():
    """Run the modified US build with file writes captured, so nothing on disk changes."""
    captured = []
    real_write = us_build.write_json
    us_build.write_json = lambda path, payload, compact=True: captured.append((Path(path), payload))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            rc = us_build.main()
    finally:
        us_build.write_json = real_write
    assert rc == 0
    index = next(payload for path, payload in captured if path.name == "index.json")
    assert us_entries_sha256(index) == US_ENTRIES_SHA256, "US build changed the US entries"
    current = cc.read_json(cc.INDEX_PATH)
    assert [s for s in index["scenarios"] if s["market"] != "US"] == \
        [s for s in current["scenarios"] if s["market"] != "US"], "non-US entries must be kept"


# ---------------------------------------------------------------- runner

TESTS = [
    test_sina_symbol_and_board,
    test_feasibility_gate_needs_120_steps,
    test_cn_rule_fields_follow_design,
    test_stamp_duty_sell_rate_by_date,
    test_rules_match_engine_cn_rules,
    test_training_window_starts_two_years_plus_lookback,
    test_fill_series_marks_missing_days_suspended,
    test_check_series_rejects_misaligned_rows,
    test_select_pool_ranks_eligible_and_excludes_defects,
    test_synthetic_pool_is_top100_and_excludes_defects,
    test_excluded_stock_is_removed_before_ranking,
    test_synthetic_series_alignment_and_values,
    test_synthetic_suspended_days_use_previous_close,
    test_synthetic_pool_survives_post_start_perturbation,
    test_synthetic_levels_are_40_steps_and_share_endpoints,
    test_synthetic_payload_rules_and_index_entry,
    test_cn_merge_replaces_cn_and_keeps_us,
    test_scenario_ids_must_be_unique_within_a_market,
    test_us_merge_replaces_us_and_keeps_cn,
    test_price_modes_keep_raw_cache_separate,
    test_merge_bases_takes_prices_from_raw_and_adjclose_from_hfq,
    data_us_scenarios_untouched,
    data_us_merge_write_keeps_us_entries,
    data_index_cn_entries,
    data_cn_payload_and_pool,
    data_cn_series_alignment,
    data_cn_prices_match_raw_and_hfq_caches,
    data_cn_close_is_unadjusted,
    data_cn_factor_moves_on_ex_dates,
    data_cn_pool_survives_perturbation,
    data_cn_rules_match_engine,
]


def has_cn_data() -> bool:
    return (cc.CANDIDATES_PATH.exists() and cc.CALENDAR_PATH.exists()
            and all((cc.SCENARIO_DIR / f"CN-{s['id']}.json").exists() for s in cc.SCENARIOS))


def main() -> int:
    passed = failed = skipped = 0
    for test in TESTS:
        name = test.__name__
        if name.startswith(("data_cn_", "data_index_")) and not has_cn_data():
            skipped += 1
            print(f"SKIP {name} (CN scenario files not built yet)")
            continue
        try:
            test()
        except Exception:  # noqa: BLE001 - report every failure, then exit non-zero
            failed += 1
            print(f"FAIL {name}")
            traceback.print_exc()
            continue
        passed += 1
        print(f"PASS {name}")
    print(f"{passed} passed, {failed} failed, {skipped} skipped")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
