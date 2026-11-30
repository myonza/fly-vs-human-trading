"""Fetch and cache A-share data for the CN scenarios (Task 10).

Steps, each resumable:
1. Current constituents of 沪深300, 中证500, 创业板指 and 科创50, merged and de-duplicated.
   Writes data/markets/cn/_candidates.json (source, fetch date, index membership per stock).
2. Trading calendar from the 沪深300 daily index. Writes data/markets/cn/_calendar.json.
3. Feasibility gate. Each scenario needs 120 trading steps (3 levels x 40). If any scenario fails,
   the run stops with exit code 2 and requests no stock data.
4. Per stock and per scenario window: Sina daily bars. Each window is recorded in the manifest with its
   outcome. A window already recorded as ok or no_data is not requested again. A window that ended in a
   network error is retried in a later run once (MAX_TRIES_PER_WINDOW). Each run handles at most
   BATCH_STOCKS stocks, in candidate order, that still have a pending window.

Two price bases use this pipeline (cc.PRICE_MODES), selected with --adjust:
- hfq (default): data/markets/cn/{code}-{scenario}.json and data/markets/cn/_manifest.json.
- raw (--adjust raw, which calls stock_zh_a_hist_sina with adjust=""): data/markets/cn/raw/{code}-{scenario}.json
  and data/markets/cn/raw/_manifest.json. A raw run reuses _candidates.json and _calendar.json and never
  requests index data. The codes in EXCLUDED_CODES (689009) are skipped.

Requests are paced 0.5-1.0 s apart (hfq) or 1.0-1.5 s apart (raw). Connection errors are retried up to
2 times, 3 s apart. After 3 consecutive requests fail on every retry, the run stops with exit code 3 and
does not retry further. The manifest is saved every 50 requests. Eastmoney endpoints are never called.

Run:  python scripts/fetch_cn_daily.py                 (hfq)
      python scripts/fetch_cn_daily.py --adjust raw    (unadjusted)
"""

from __future__ import annotations

import argparse
import datetime as dt
import math
import os
import random
import socket
import sys
import time
from collections import Counter

# OpenBLAS allocates per-thread buffers when numpy loads. On a machine with little free RAM this
# fails with "Memory allocation still failed", so limit it to one thread before akshare imports numpy.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import cn_common as cc  # noqa: E402


class StopRun(Exception):
    """A controlled stop. exit_code distinguishes a blocked scenario (2) from throttling (3)."""

    def __init__(self, message: str, exit_code: int = 1):
        super().__init__(message)
        self.exit_code = exit_code


def say(message: str = "") -> None:
    print(message, flush=True)


def pause(pause_range=cc.PAUSE_RANGE) -> None:
    time.sleep(random.uniform(*pause_range))


def as_float(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def call_with_retry(fn):
    """Run fn and retry connection errors. Returns (value, status, attempts, detail).

    status is 'ok', 'network' or 'timeout' (transient, still failing after all retries), or 'error'
    (not a connection problem; not retried).
    """
    attempts, detail, status = [], "", "network"
    for attempt in range(cc.MAX_RETRIES + 1):
        try:
            value = fn()
        except Exception as exc:  # noqa: BLE001 - classified below
            detail = f"{type(exc).__name__}: {exc}"[:200]
            if isinstance(exc, TimeoutError) or "timeout" in type(exc).__name__.lower():
                status = "timeout"
            elif isinstance(exc, OSError):
                status = "network"
            else:
                attempts.append("error")
                return None, "error", attempts, detail
            attempts.append(status)
            if attempt < cc.MAX_RETRIES:
                time.sleep(cc.RETRY_WAIT_SECONDS)
            continue
        attempts.append("ok")
        return value, "ok", attempts, ""
    return None, status, attempts, detail


# ---------------------------------------------------------------- step 1: candidates

def fetch_constituents(ak):
    members, per_index = {}, []
    for spec in cc.CONSTITUENT_INDEXES:
        if spec["source"] == "csindex":
            code_column, name_column = "成分券代码", "成分券名称"
            fetch = lambda index_code=spec["code"]: ak.index_stock_cons_csindex(symbol=index_code)  # noqa: E731
        else:
            code_column, name_column = "品种代码", "品种名称"
            fetch = lambda index_code=spec["code"]: ak.index_stock_cons(symbol=index_code)  # noqa: E731
        frame, status, attempts, detail = call_with_retry(fetch)
        pause()
        if status != "ok":
            raise StopRun(f"{spec['name']} 成分股获取失败（{status}）：{detail}")
        pairs = [(str(c).strip().zfill(6), str(n).strip()) for c, n in zip(frame[code_column], frame[name_column])]
        codes = [code for code, _ in pairs]
        if len(set(codes)) != len(codes) or len(codes) != spec["size"]:
            raise StopRun(f"{spec['name']} 成分数 {len(codes)}（唯一 {len(set(codes))}），应为 {spec['size']}")
        for code, name in pairs:
            item = members.setdefault(code, {"code": code, "name": name, "indexes": []})
            item["indexes"].append(spec["code"])
        per_index.append({"code": spec["code"], "name": spec["name"], "source": spec["source"],
                          "count": len(codes), "attempts": attempts})
        say(f"  {spec['name']} ({spec['code']}, {spec['source']}): {len(codes)} 只")
    return members, per_index


def build_candidates(ak):
    members, per_index = fetch_constituents(ak)
    rows = sorted(members.values(), key=lambda m: m["code"])
    overlap = sum(1 for m in rows if len(m["indexes"]) > 1)
    return {
        "generated_at": cc.now_iso(),
        "fetched_on": dt.date.today().isoformat(),
        "rule": "沪深300、中证500、创业板指、科创50 当前成分的并集（去重）。当前快照，存在前视偏差。",
        "sources": per_index,
        "union_count": len(rows),
        "in_more_than_one_index": overlap,
        "members": rows,
    }


# ---------------------------------------------------------------- step 2: calendar

def build_calendar(ak):
    frame, status, attempts, detail = call_with_retry(lambda: ak.index_zh_daily_sina(symbol=cc.CALENDAR_SYMBOL))
    pause()
    if status != "ok":
        raise StopRun(f"交易日历获取失败（{status}）：{detail}")
    closes = {}
    for day, close in zip(frame["date"], frame["close"]):
        value = as_float(close)
        if value is None or value <= 0:
            continue
        key = str(day)[:10]
        if key in closes:
            raise StopRun(f"交易日历有重复日期 {key}")
        closes[key] = value
    dates = sorted(closes)
    return {
        "source": cc.CALENDAR_SOURCE,
        "symbol": cc.CALENDAR_SYMBOL,
        "fetched_at": cc.now_iso(),
        "attempts": attempts,
        "first": dates[0],
        "last": dates[-1],
        "count": len(dates),
        "dates": dates,
        "closes": {day: closes[day] for day in dates},
    }


# ---------------------------------------------------------------- step 4: stock bars

def parse_history(frame, start: str, end: str):
    by_date, invalid, duplicates = {}, 0, 0
    for record in frame.to_dict("records"):
        day = str(record.get("date"))[:10]
        if not (start <= day <= end):
            continue
        close = as_float(record.get("close"))
        row = {
            "date": day,
            "open": as_float(record.get("open")),
            "high": as_float(record.get("high")),
            "low": as_float(record.get("low")),
            "close": close,
            "adjclose": close,  # hfq prices are already adjusted and raw prices are not, so adjclose equals close in both
            "volume": as_float(record.get("volume")),
            "amount": as_float(record.get("amount")),
            "suspended": False,
        }
        if not cc.is_valid_bar(row):
            invalid += 1
            continue
        if day in by_date:
            duplicates += 1
        by_date[day] = row
    return [by_date[day] for day in sorted(by_date)], {"invalid_rows": invalid, "duplicate_rows": duplicates}


def fetch_history(ak, code: str, window, adjust: str = "hfq"):
    start, end = window
    symbol = cc.sina_symbol(code)
    frame, status, attempts, detail = call_with_retry(
        lambda: ak.stock_zh_a_hist_sina(
            symbol=symbol,
            start_date=start.replace("-", ""),
            end_date=end.replace("-", ""),
            adjust=adjust,
        )
    )
    if status != "ok":
        return {"status": status, "rows": [], "attempts": attempts, "detail": detail, "dropped": {}}
    if frame is None or len(frame) == 0:
        return {"status": "no_data", "rows": [], "attempts": attempts, "detail": "", "dropped": {}}
    rows, dropped = parse_history(frame, start, end)
    if not rows:
        return {"status": "error", "rows": [], "attempts": attempts,
                "detail": f"{len(frame)} records, none valid in window", "dropped": dropped}
    return {"status": "ok", "rows": rows, "attempts": attempts, "detail": "", "dropped": dropped}


def write_bar_cache(code: str, scenario_id: str, window, name: str, result, mode: cc.PriceMode) -> None:
    cc.write_json(cc.cache_path(code, scenario_id, mode.cache_dir), {
        "code": code,
        "sina_symbol": cc.sina_symbol(code),
        "market": "CN",
        "name": name,
        "window": scenario_id,
        "window_start": window[0],
        "window_end": window[1],
        "source": mode.source,
        "adjust": mode.adjust,
        "field_notes": mode.field_notes,
        "dropped": result["dropped"],
        "fetched_at": cc.now_iso(),
        "rows": result["rows"],
    })


def pending_scenarios(code: str, scenarios, windows, manifest, mode: cc.PriceMode) -> list:
    """Scenario ids that still need a request for this stock.

    A window is settled when it is ok (with its cache file) or no_data for the current window, or when
    it has used MAX_TRIES_PER_WINDOW attempts without success.
    """
    pending = []
    for scenario in scenarios:
        sid = scenario["id"]
        window = list(windows[sid])
        record = manifest["stocks"].get(code, {}).get(sid)
        if record and record.get("window") == window:
            if record["status"] in cc.DONE_STATUSES and (
                    record["status"] == "no_data" or cc.cache_path(code, sid, mode.cache_dir).exists()):
                continue
            if record.get("tries", 1) >= cc.MAX_TRIES_PER_WINDOW:
                continue
        pending.append(sid)
    return pending


def run_histories(ak, members, scenarios, windows, manifest, mode: cc.PriceMode):
    counts = Counter()
    consecutive_transient = 0
    manifest["aborted"] = None
    batch = []
    for code in sorted(members):
        pending = pending_scenarios(code, scenarios, windows, manifest, mode)
        if pending:
            batch.append((code, pending))
        if len(batch) == cc.BATCH_STOCKS:
            break
    say(f"Batch: {len(batch)} stocks, {sum(len(p) for _, p in batch)} requests "
        f"(limit {cc.BATCH_STOCKS} stocks per run)")

    requests_made = 0
    for code, pending in batch:
        for sid in pending:
            window = windows[sid]
            previous = manifest["stocks"].get(code, {}).get(sid)
            same_window = previous is not None and previous.get("window") == list(window)
            tries = (previous.get("tries", 1) if same_window else 0) + 1

            result = fetch_history(ak, code, window, mode.adjust)
            pause(mode.pause_range)
            status = result["status"]
            if status == "ok":
                write_bar_cache(code, sid, window, members[code]["name"], result, mode)
            manifest["stocks"].setdefault(code, {})[sid] = {
                "status": status,
                "window": list(window),
                "tries": tries,
                "rows": len(result["rows"]),
                "attempts": result["attempts"],
                "detail": result["detail"],
                "dropped": result["dropped"],
                "fetched_at": cc.now_iso(),
            }
            counts[status] += 1
            requests_made += 1

            if status in cc.TRANSIENT_STATUSES:
                consecutive_transient += 1
                if consecutive_transient >= cc.ABORT_AFTER_TRANSIENT:
                    message = (
                        f"{consecutive_transient} 次连续请求在重试后仍失败（最后：{code} {sid}，{status}）。"
                        "疑似限流，已停止，未继续请求。"
                    )
                    manifest["aborted"] = message
                    raise StopRun(message, exit_code=3)
            else:
                consecutive_transient = 0

            if requests_made % cc.SAVE_EVERY_REQUESTS == 0:
                manifest["summary"] = summarize(manifest, members, scenarios)
                cc.save_manifest(manifest, mode.manifest_path)
                say(f"  progress: {requests_made} requests, {dict(counts)}")
    say(f"Requests made this run: {requests_made}")
    return counts


def summarize(manifest, members, scenarios):
    per_scenario, gave_up = {}, Counter()
    for scenario in scenarios:
        counter = Counter()
        for code in members:
            record = manifest["stocks"].get(code, {}).get(scenario["id"])
            counter[record["status"] if record else "not_requested"] += 1
            if (record and record["status"] not in cc.DONE_STATUSES
                    and record.get("tries", 1) >= cc.MAX_TRIES_PER_WINDOW):
                gave_up[scenario["id"]] += 1
        per_scenario[scenario["id"]] = dict(sorted(counter.items()))
    complete = sum(
        1 for code in members
        if all((manifest["stocks"].get(code, {}).get(sc["id"]) or {}).get("status") in cc.DONE_STATUSES
               for sc in scenarios)
    )
    return {
        "candidates": len(members),
        "complete_stocks": complete,
        "by_scenario": per_scenario,
        "gave_up_after_retry": dict(gave_up),
        "updated_at": cc.now_iso(),
    }


# ---------------------------------------------------------------- main

def run(manifest, members: dict, ak, mode: cc.PriceMode) -> int:
    """Run steps 1-4. Fills `members` in place. Raises StopRun for controlled stops.

    A mode with may_build_shared=False reuses the candidate and calendar files and stops if they are missing.
    """
    candidates = cc.read_json(cc.CANDIDATES_PATH)
    if candidates is None and not mode.may_build_shared:
        raise StopRun(f"{mode.name} 模式需要已有的 _candidates.json，请先运行 hfq 模式。")
    if candidates is None:
        say("Step 1: candidate constituents")
        candidates = build_candidates(ak)
        cc.write_json(cc.CANDIDATES_PATH, candidates, compact=False)
    say(f"Candidates: {candidates['union_count']} unique stocks "
        f"({candidates['in_more_than_one_index']} in more than one index)")
    members.update({m["code"]: m for m in candidates["members"]})
    for code in sorted(mode.excluded):
        if code in members:
            members.pop(code)
            say(f"Excluded for {mode.name}: {code} {cc.EXCLUDED_CODES[code]['name']}")

    calendar = cc.read_json(cc.CALENDAR_PATH)
    if calendar is None and not mode.may_build_shared:
        raise StopRun(f"{mode.name} 模式需要已有的 _calendar.json，请先运行 hfq 模式。")
    if calendar is None:
        say("Step 2: trading calendar (沪深300 index dates)")
        calendar = build_calendar(ak)
        cc.write_json(cc.CALENDAR_PATH, calendar)
    say(f"Calendar: {calendar['count']} trading days, {calendar['first']} .. {calendar['last']}")

    say("Step 3: feasibility gate")
    report = cc.check_scenarios(cc.SCENARIOS, calendar["dates"])
    for item in report:
        mark = "OK" if item["ok"] else "BLOCKED"
        say(f"  [{mark}] {item['id']}: {item['season_start']} .. {item['season_end']}, "
            f"{item['trading_days']} trading days (need {cc.REQUIRED_STEPS + 1}); {item['reason']}")
    if not all(item["ok"] for item in report):
        manifest["blocked"] = {
            "reason": "场景区间交易日不足，未请求个股数据。",
            "scenarios": [item for item in report if not item["ok"]],
            "checked_at": cc.now_iso(),
        }
        raise StopRun("至少一个场景的交易日不足 120 个。未请求个股数据。", exit_code=2)
    manifest["blocked"] = None

    windows = {sc["id"]: cc.training_window(sc, calendar["dates"]) for sc in cc.SCENARIOS}
    manifest["windows"] = {sid: list(window) for sid, window in windows.items()}
    say(f"Step 4: stock bars (Sina, {mode.label})")
    for sid, window in windows.items():
        say(f"  {sid}: fetch window {window[0]} .. {window[1]}")
    counts = run_histories(ak, members, cc.SCENARIOS, windows, manifest, mode)
    say(f"Done: {dict(counts)}")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Fetch A-share daily bars from Sina (see module docstring).")
    parser.add_argument("--adjust", choices=sorted(cc.PRICE_MODES), default="hfq",
                        help='hfq (default): back-adjusted. raw: unadjusted, calls adjust="".')
    args = parser.parse_args(argv)
    mode = cc.PRICE_MODES[args.adjust]

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    socket.setdefaulttimeout(cc.REQUEST_TIMEOUT)
    mode.cache_dir.mkdir(parents=True, exist_ok=True)
    import akshare as ak

    manifest = cc.load_manifest(mode.manifest_path, mode.source)
    members: dict = {}
    exit_code = 0
    try:
        exit_code = run(manifest, members, ak, mode)
    except StopRun as stop:
        say(f"STOP: {stop}")
        exit_code = stop.exit_code
    finally:
        if members:
            manifest["summary"] = summarize(manifest, members, cc.SCENARIOS)
        cc.save_manifest(manifest, mode.manifest_path)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
