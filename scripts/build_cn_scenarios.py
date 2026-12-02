"""Build the A-share scenario files from the cache (Task 10).

Per scenario:
- Calendar: data/markets/cn/_calendar.json (沪深300 trading days). Levels are 40 steps each and
  adjacent levels share one day. The scenario spans 60 warm-up days plus 120 steps.
- Candidates: the unique constituents in _candidates.json (816). EXCLUDED_CODES are removed first (689009).
- Eligible: listed at season_start, with a valid bar on each of the 60 trading days before it.
- Rank: mean amount (元, unadjusted) over those 60 days, ties broken by code. Keep the top 100.
- Prices: open/high/low/close/volume/amount come from the raw cache (adjust="", unadjusted), and adjclose
  comes from the hfq cache (back-adjusted). Both caches must hold the same dates. A date missing from either
  cache, or whose volume or amount differs between them, is recorded in merge_bases(). A pool stock with such a
  date inside its window stops the build, so no date is silently filled.
- Series: every pool stock on the scenario dates. A trading day with no bar is suspended:
  price = last valid close (raw for the price fields, hfq for adjclose), volume = 0, amount = 0,
  suspended = true. check_series() then checks alignment.

Writes data/scenarios/CN-{id}.json, then merges the CN entries into data/scenarios/index.json.
The merge is refused if it would repeat a (market, id) pair (src/catalog.js requires unique ids per market).
US entries are never modified. Then prints a demo.
Run after fetch_cn_daily.py has finished every scenario:  python scripts/build_cn_scenarios.py
"""

from __future__ import annotations

import math
import sys

import cn_common as cc

CN_MARKET = {"label": "A 股地狱版", "difficulty": "hell", "currency": "CNY"}


class BuildError(Exception):
    """The cache is incomplete or inconsistent. The scenario is not written."""


def finite_positive(value) -> bool:
    return isinstance(value, (int, float)) and math.isfinite(value) and value > 0


def fill_series(by_date, dates):
    """Align one stock to the scenario dates. Returns (rows, meta).

    A date without a valid bar is suspended: the last valid close fills the price fields.
    The first date must have a valid bar, which eligibility guarantees for pool members.
    """
    rows, last_close, last_adjclose, last_trade = [], None, None, None
    filled = 0
    for day in dates:
        bar = by_date.get(day)
        if cc.is_valid_bar(bar):
            rows.append({
                "date": day,
                "open": bar["open"],
                "high": bar["high"],
                "low": bar["low"],
                "close": bar["close"],
                "adjclose": bar["adjclose"],
                "volume": bar["volume"],
                "amount": bar["amount"],
                "suspended": False,
            })
            last_close, last_adjclose, last_trade = bar["close"], bar["adjclose"], day
        else:
            if last_close is None:
                raise BuildError(f"no valid bar before {day}; the series cannot start with a gap")
            rows.append({
                "date": day,
                "open": last_close,
                "high": last_close,
                "low": last_close,
                "close": last_close,
                "adjclose": last_adjclose,
                "volume": 0,
                "amount": 0,
                "suspended": True,
            })
            filled += 1
    return rows, {"filled_rows": filled, "last_trade_date": last_trade}


def check_series(rows, dates, lookback=cc.LOOKBACK_DAYS):
    """Alignment check after the suspension fill. Raises BuildError on the first problem.

    Dates must match the scenario dates exactly. Prices must be finite and positive, and high >= low.
    A suspended row needs zero volume and amount, and a close equal to the previous row's close.
    No row inside the first `lookback` dates may be suspended.
    """
    if any(a >= b for a, b in zip(dates, dates[1:])):
        raise BuildError("scenario dates are not strictly increasing")
    if [row["date"] for row in rows] != dates:
        raise BuildError("series dates do not match the scenario dates")
    for i, row in enumerate(rows):
        day = row["date"]
        if not all(finite_positive(row[key]) for key in ("open", "high", "low", "close", "adjclose")):
            raise BuildError(f"{day}: a price is not finite and positive")
        if row["high"] < row["low"]:
            raise BuildError(f"{day}: high is below low")
        if not (math.isfinite(row["volume"]) and row["volume"] >= 0 and math.isfinite(row["amount"]) and row["amount"] >= 0):
            raise BuildError(f"{day}: volume or amount is negative or not finite")
        if row["suspended"]:
            if i < lookback:
                raise BuildError(f"{day}: suspended inside the lookback window")
            if row["volume"] != 0 or row["amount"] != 0:
                raise BuildError(f"{day}: suspended row has volume or amount")
            if row["close"] != rows[i - 1]["close"]:
                raise BuildError(f"{day}: suspended close is not the previous close")


def select_pool(calendar, start, members, rows_of):
    """Rank eligible stocks by mean amount over the LOOKBACK_DAYS trading days before start.

    members: candidate codes. rows_of(code) returns {date: bar} for the scenario window, or None
    when Sina has no data. Returns (ranked, stats). ranked holds the top POOL_SIZE entries.
    """
    i0 = calendar.index(start)
    if i0 < cc.LOOKBACK_DAYS:
        raise BuildError(f"fewer than {cc.LOOKBACK_DAYS} trading days before {start}")
    pre = calendar[i0 - cc.LOOKBACK_DAYS:i0]

    scored, listed, incomplete, no_data = [], 0, 0, 0
    for code in members:
        by_date = rows_of(code)
        if not by_date:
            no_data += 1
            continue
        first_row = min(by_date)
        if first_row <= start:
            listed += 1
        bars = [by_date.get(day) for day in pre]
        if not all(cc.is_valid_bar(bar) for bar in bars):
            incomplete += 1
            continue
        mean_amount = sum(bar["amount"] for bar in bars) / len(bars)
        scored.append({"code": code, "mean_amount_60d": mean_amount, "first_row_date": first_row})

    scored.sort(key=lambda item: (-item["mean_amount_60d"], item["code"]))
    ranked = scored[:cc.POOL_SIZE]
    for rank, item in enumerate(ranked, 1):
        item["rank"] = rank
        item["board"] = cc.board_of(item["code"])
    stats = {
        "candidates": len(members),
        "no_data": no_data,
        "listed_at_start": listed,
        "eligible_60d": len(scored),
        "incomplete_60d": incomplete,
    }
    return ranked, stats


def scenario_note(snapshot_date, stats, excluded_list):
    if excluded_list:
        names = "、".join(f"{item['code']}（{item['name']}）" for item in excluded_list)
        reasons = "".join(item["reason"] for item in excluded_list)
        exclusion = f"已排除 {names}：{reasons}"
    else:
        exclusion = "本场景没有人工排除的候选。"
    return (
        "虚拟资金演示，不构成投资建议。"
        f"候选池为 {snapshot_date} 快照中沪深300、中证500、创业板指、科创50 当前成分的并集，去重后 {stats['candidates']} 只。"
        "候选成分来自当前快照，存在前视偏差与幸存者偏差：开始后才纳入指数的股票已进入候选，开始后被剔除的股票未进入候选。"
        f"{exclusion}"
        f"另有 {stats['no_data']} 只候选在本场景窗口内没有行情记录（多为窗口开始前尚未上市），未入选。"
        f"场景开始日已上市、且开始前 {cc.LOOKBACK_DAYS} 个交易日每日都有行情的股票入选，共 {stats['eligible_60d']} 只，"
        f"按 {cc.LOOKBACK_DAYS} 日平均成交额（元，未复权）取前 {cc.POOL_SIZE} 只。选股只使用开始日之前的数据。"
        "上市日用新浪第一条数据近似。价格口径：open、high、low、close 为不复权成交价，成交、整手、涨跌停与停牌填充均用它；"
        "adjclose 为后复权价，用于收益与估值。成交量与成交额为未复权。"
        "停牌日（交易日历中有、股票缺行）用前一交易日价格填充，成交量与成交额记为 0，suspended 标记为 true。"
        "除权日持股数按复权因子调整，零头以现金结算。"
        "佣金与印花税参数待核实。涨跌停按代码前缀判断板块。普通交易日基准为前一交易日不复权收盘价；"
        "除权日基准为前一交易日后复权价 ÷ 当日复权因子（用户于 2026-11-29 确认），"
        "与交易所除权除息参考价可能有差异，待核实。ST 规则未启用，历史 ST 状态未取得。"
        "关卡按 40 个交易日切分，相邻关卡共用一个交易日。基准为沪深300指数。"
    )


def build_scenario(scenario, calendar, members, rows_of, closes, snapshot_date, excluded=None):
    """Build one scenario. members maps code -> {"name": ...}; excluded maps code -> {"name", "reason"}.

    Returns (payload, index_entry). Raises BuildError if the pool is short or a series is misaligned.
    """
    excluded = cc.EXCLUDED_CODES if excluded is None else excluded
    sid, start = scenario["id"], scenario["season_start"]
    i0 = calendar.index(start)
    i_end = i0 + cc.REQUIRED_STEPS
    if i_end >= len(calendar):
        raise BuildError(f"{sid}: calendar ends before the season end")
    levels = cc.levels_for(scenario, calendar)
    season_end = levels[-1]["end"]
    dates = calendar[i0 - cc.LOOKBACK_DAYS:i_end + 1]
    calendar_set = set(calendar)

    excluded_list = [
        {"code": code, "name": excluded[code]["name"], "reason": excluded[code]["reason"]}
        for code in sorted(excluded) if code in members
    ]
    active = {code: m for code, m in members.items() if code not in excluded}
    pool, stats = select_pool(calendar, start, list(active), rows_of)
    stats = {**stats, "candidates": len(members)}
    if len(pool) != cc.POOL_SIZE:
        raise BuildError(f"{sid}: {len(pool)} eligible stocks, need {cc.POOL_SIZE}")
    codes = [item["code"] for item in pool]
    if len(set(codes)) != len(codes):
        raise BuildError(f"{sid}: duplicate codes in the pool")
    mismatches = getattr(rows_of, "mismatches", {})
    bad_codes = [code for code in codes if mismatches.get(code)]
    if bad_codes:
        raise BuildError(
            f"{sid}: the raw and hfq caches disagree on dates for pool stocks {bad_codes[:5]}. "
            "Fix the cache before building; nothing was written."
        )

    series, pool_meta = {}, []
    for item in pool:
        code = item["code"]
        by_date = rows_of(code)
        stray = [day for day in by_date if dates[0] <= day <= dates[-1] and day not in calendar_set]
        if stray:
            raise BuildError(f"{sid}: {code} has rows on non-trading days, for example {stray[:3]}")
        rows, meta = fill_series(by_date, dates)
        try:
            check_series(rows, dates)
        except BuildError as exc:
            raise BuildError(f"{sid} {code}: {exc}") from exc
        series[code] = rows
        pool_meta.append({
            "rank": item["rank"],
            "code": code,
            "name": members[code]["name"],
            "board": item["board"],
            "mean_amount_60d": round(item["mean_amount_60d"], 2),
            "first_row_date": item["first_row_date"],
            **meta,
        })

    listed_rate = stats["listed_at_start"] / stats["candidates"]
    eligible_rate = stats["eligible_60d"] / stats["candidates"]
    dq = {
        "candidates": stats["candidates"],
        "excluded": excluded_list,
        "no_data": stats["no_data"],
        "listed_at_start": stats["listed_at_start"],
        "coverage_rate": round(listed_rate, 4),
        "eligible_60d": stats["eligible_60d"],
        "eligible_rate": round(eligible_rate, 4),
        "incomplete_60d": stats["incomplete_60d"],
        "pool_suspended_rows": sum(meta["filled_rows"] for meta in pool_meta),
        "pool_suspended_at_end": sum(1 for meta in pool_meta if meta["last_trade_date"] != dates[-1]),
        "pool_zero_volume_rows": sum(
            1 for code in codes for row in series[code] if not row["suspended"] and row["volume"] == 0
        ),
        "price_mismatch_rows_candidates": sum(len(v) for v in mismatches.values()),
        "ex_date_factor_jumps": sum(cc.count_ex_date_jumps(series[code]) for code in codes),
        "ex_date_stocks": sum(1 for code in codes if cc.count_ex_date_jumps(series[code]) > 0),
    }
    note = scenario_note(snapshot_date, stats, excluded_list)
    ret = (closes[season_end] / closes[start] - 1) * 100

    payload = {
        "id": sid,
        "market": "CN",
        "title": scenario["title"],
        "regime": scenario["regime"],
        "season_start": start,
        "season_end": season_end,
        "dates": dates,
        "pool": codes,
        "pool_meta": pool_meta,
        "names": {code: members[code]["name"] for code in codes},
        "candidate_snapshot": snapshot_date,
        "series": series,
        "rules": cc.CN_RULES_JSON,
        "note": note,
    }
    entry = {
        "id": sid,
        "market": "CN",
        "title": scenario["title"],
        "regime": scenario["regime"],
        "season_start": start,
        "season_end": season_end,
        "pool_rule": {
            "lookback_days": cc.LOOKBACK_DAYS,
            "metric": "mean_amount",
            "size": cc.POOL_SIZE,
            "amount_source": "amount_cny_unadjusted",
            "universe": (
                f"沪深300、中证500、创业板指、科创50 当前成分并集（去重后 {stats['candidates']} 只，"
                f"排除 {len(excluded_list)} 只），按场景开始日已上市与开始前 {cc.LOOKBACK_DAYS} 日完整数据筛选"
            ),
        },
        "levels": levels,
        "model": f"models/CN-{sid}.json",
        "data": f"scenarios/CN-{sid}.json",
        "benchmark": {"symbol": cc.BENCHMARK["symbol"], "name": cc.BENCHMARK["name"], "return_pct": round(ret, 2)},
        "rationale": scenario["rationale"],
        "data_quality": dq,
        "note": note,
    }
    return payload, entry


def merge_bases(raw_rows, hfq_rows):
    """Combine the unadjusted and back-adjusted bars of one stock and window.

    open/high/low/close/volume/amount come from the raw bar (fills, lots, limits, amounts). adjclose comes from
    the hfq bar's close, which is the back-adjusted price (returns and valuation). A date is kept only when both
    bars exist, both are valid, and volume and amount agree. Any other date is returned in `mismatched`.
    """
    raw_by = {row["date"]: row for row in raw_rows}
    hfq_by = {row["date"]: row for row in hfq_rows}
    merged, mismatched = {}, []
    for day in sorted(set(raw_by) | set(hfq_by)):
        raw, hfq = raw_by.get(day), hfq_by.get(day)
        if raw is None or hfq is None:
            mismatched.append({"date": day, "reason": "only in hfq" if raw is None else "only in raw"})
            continue
        if not (cc.is_valid_bar(raw) and cc.is_valid_bar(hfq)):
            mismatched.append({"date": day, "reason": "invalid bar"})
            continue
        if raw["volume"] != hfq["volume"] or raw["amount"] != hfq["amount"]:
            mismatched.append({"date": day, "reason": "volume or amount differs"})
            continue
        merged[day] = {
            "date": day,
            "open": raw["open"],
            "high": raw["high"],
            "low": raw["low"],
            "close": raw["close"],
            "adjclose": hfq["close"],
            "volume": raw["volume"],
            "amount": raw["amount"],
            "suspended": False,
        }
    return merged, mismatched


def make_rows_of(sid, window, hfq_manifest, raw_manifest):
    """Return rows_of(code) -> {date: merged bar} or None (no data) for one scenario.

    rows_of.mismatches maps each code to the dates that merge_bases() rejected. Raises BuildError when the
    two caches disagree on status or window, or when a cache file is missing.
    """
    cache, mismatches = {}, {}

    def rows_of(code):
        if code in cache:
            return cache[code]
        hfq_rec = hfq_manifest["stocks"].get(code, {}).get(sid)
        raw_rec = raw_manifest["stocks"].get(code, {}).get(sid)
        if hfq_rec is None or raw_rec is None:
            raise BuildError(f"{code} {sid}: not requested in both price bases. Run fetch_cn_daily.py (hfq and --adjust raw).")
        for label, rec in (("hfq", hfq_rec), ("raw", raw_rec)):
            if rec["window"] != list(window):
                raise BuildError(f"{code} {sid}: {label} cache is for {rec['window']}, config needs {list(window)}. Refetch.")
        if hfq_rec["status"] != raw_rec["status"]:
            raise BuildError(f"{code} {sid}: hfq status {hfq_rec['status']} but raw status {raw_rec['status']}")
        status = raw_rec["status"]
        if status == "no_data":
            result = None
        elif status == "ok":
            raw_payload = cc.read_json(cc.cache_path(code, sid, cc.RAW_DIR))
            hfq_payload = cc.read_json(cc.cache_path(code, sid))
            if raw_payload is None or hfq_payload is None:
                raise BuildError(f"{code} {sid}: manifest says ok but a cache file is missing")
            merged, bad = merge_bases(raw_payload["rows"], hfq_payload["rows"])
            if bad:
                mismatches[code] = bad
            result = merged or None
        else:
            raise BuildError(f"{code} {sid}: status {status}. Rerun scripts/fetch_cn_daily.py.")
        cache[code] = result
        return result

    rows_of.mismatches = mismatches
    return rows_of


def check_exclusions(manifest, members, excluded):
    """Every excluded stock must be a recorded error in every scenario window. Otherwise the exclusion is stale."""
    for code in sorted(excluded):
        if code not in members:
            continue
        for scenario in cc.SCENARIOS:
            record = manifest["stocks"].get(code, {}).get(scenario["id"])
            status = record["status"] if record else "not_requested"
            if status != "error":
                raise BuildError(
                    f"{code} is excluded, but its {scenario['id']} status is {status}; review EXCLUDED_CODES"
                )


def merge_index(existing, cn_entries):
    """Replace the CN entries and keep every other market entry as it was."""
    base = existing or {"version": 1, "markets": {}, "scenarios": []}
    kept = [s for s in base.get("scenarios", []) if s.get("market") != "CN"]
    return {
        **base,
        "markets": {**base.get("markets", {}), "CN": CN_MARKET},
        "scenarios": kept + list(cn_entries),
    }


def duplicate_keys(index):
    """(market, id) pairs that appear more than once. src/catalog.js rejects them; ids may repeat across markets."""
    keys = [(s.get("market"), s.get("id")) for s in index.get("scenarios", [])]
    return sorted({key for key in keys if keys.count(key) > 1})


def print_demo(payload, entry):
    dq = entry["data_quality"]
    print(f"\n=== CN {payload['id']}  {payload['title']}  [{payload['regime']}]")
    print(f"season {entry['season_start']} .. {entry['season_end']}; "
          f"沪深300 {entry['benchmark']['return_pct']:+.2f}% over the season")
    print(f"coverage: {dq['listed_at_start']}/{dq['candidates']} candidates listed with data at start "
          f"({dq['coverage_rate']:.1%}); eligible with {cc.LOOKBACK_DAYS} full trading days before start: "
          f"{dq['eligible_60d']}/{dq['candidates']} ({dq['eligible_rate']:.1%}); "
          f"no data in window: {dq['no_data']}; excluded: {len(dq['excluded'])}")
    print("pool top 10 (mean amount over the 60 trading days before start):")
    print(f"  {'rank':>4}  {'code':<6}  {'name':<10}  {'board':<7}  {'mean 亿元/日':>12}  {'last trade':>10}")
    for meta in payload["pool_meta"][:10]:
        print(f"  {meta['rank']:>4}  {meta['code']:<6}  {meta['name']:<10}  {meta['board']:<7}  "
              f"{meta['mean_amount_60d'] / 1e8:>12.2f}  {meta['last_trade_date']:>10}")
    print(f"price basis: trades on unadjusted close, valuation on adjclose; ex-date factor jumps in the pool: "
          f"{dq['ex_date_factor_jumps']} across {dq['ex_date_stocks']} stocks")
    print("levels:")
    for level in entry["levels"]:
        print(f"  L{level['index']}: {level['start']} -> {level['end']} (40 trading steps, 41 closes)")


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    candidates = cc.read_json(cc.CANDIDATES_PATH)
    calendar_file = cc.read_json(cc.CALENDAR_PATH)
    if candidates is None or calendar_file is None:
        print("ERROR: candidates or calendar missing. Run scripts/fetch_cn_daily.py first.")
        return 1
    calendar, closes = calendar_file["dates"], calendar_file["closes"]

    report = cc.check_scenarios(cc.SCENARIOS, calendar)
    if not all(item["ok"] for item in report):
        for item in report:
            if not item["ok"]:
                print(f"BLOCKED {item['id']}: {item['reason']}")
        return 2

    members = {m["code"]: m for m in candidates["members"]}
    hfq_manifest = cc.load_manifest()
    raw_manifest = cc.load_manifest(cc.RAW_MANIFEST_PATH, cc.RAW_HISTORY_SOURCE)
    built, mismatch_report = [], []
    try:
        check_exclusions(hfq_manifest, members, cc.EXCLUDED_CODES)
        for scenario in cc.SCENARIOS:
            window = cc.training_window(scenario, calendar)
            rows_of = make_rows_of(scenario["id"], window, hfq_manifest, raw_manifest)
            built.append(build_scenario(scenario, calendar, members, rows_of, closes, candidates["fetched_on"]))
            mismatch_report.append((scenario["id"], rows_of.mismatches))
    except BuildError as exc:
        print(f"ERROR: {exc}. Nothing was written.")
        return 1
    for sid, mismatches in mismatch_report:
        rows = sum(len(v) for v in mismatches.values())
        print(f"price basis check {sid}: {rows} mismatched date rows across {len(mismatches)} candidate stocks "
              "(raw vs hfq; dates, validity, volume, amount)")

    before = cc.read_json(cc.INDEX_PATH) or {}
    cn_entries = [entry for _, entry in built]
    merged = merge_index(before, cn_entries)
    dupes = duplicate_keys(merged)
    if dupes:
        print(f"ERROR: duplicate (market, id) pairs would be in {cc.INDEX_PATH.name}: {dupes}. Nothing was written.")
        return 1
    us_before = [s for s in before.get("scenarios", []) if s.get("market") != "CN"]

    for payload, _ in built:
        cc.write_json(cc.SCENARIO_DIR / f"CN-{payload['id']}.json", payload)
    cc.write_json(cc.INDEX_PATH, merged, compact=False)
    print(f"Wrote {len(built)} CN scenario files under {cc.SCENARIO_DIR}.")

    after = cc.read_json(cc.INDEX_PATH)
    us_after = [s for s in after["scenarios"] if s.get("market") != "CN"]
    if us_after != us_before:
        print("ERROR: non-CN entries in index.json changed. Restore them before continuing.")
        return 1
    print(f"Merged {len(cn_entries)} CN entries into {cc.INDEX_PATH.name}; {len(us_after)} non-CN entries unchanged.")
    for payload, entry in built:
        print_demo(payload, entry)
    return 0


if __name__ == "__main__":
    sys.exit(main())
