"""Attach company names to scenario stock pools.

US names come from Yahoo Finance's public symbol search endpoint. CN names are
already present in each scenario's pool_meta. The script is offline-safe after
names have been fetched once: existing data/stock_names.json is reused, and only
missing US symbols are requested.
"""
from __future__ import annotations

import concurrent.futures
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCENARIO_DIR = ROOT / "data" / "scenarios"
NAMES_PATH = ROOT / "data" / "stock_names.json"
SEARCH_URL = "https://query1.finance.yahoo.com/v1/finance/search?q={symbol}&quotesCount=1&newsCount=0"
MAX_WORKERS = 4


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, payload) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text + "\n", encoding="utf-8")
    tmp.replace(path)


def fetch_name(symbol: str) -> str:
    url = SEARCH_URL.format(symbol=urllib.parse.quote(symbol))
    last_error = None
    for attempt in range(3):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=20) as response:
                payload = json.load(response)
            quotes = payload.get("quotes") or []
            exact = next((q for q in quotes if str(q.get("symbol", "")).upper() == symbol.upper()), None)
            quote = exact or next((q for q in quotes if q.get("quoteType") == "EQUITY"), None)
            name = (quote or {}).get("longname") or (quote or {}).get("shortname")
            if name:
                return str(name).strip()
            last_error = RuntimeError("no equity name returned")
        except Exception as error:  # noqa: BLE001 - report and fall back to ticker
            last_error = error
        time.sleep(0.4 * (attempt + 1))
    print(f"WARN {symbol}: {last_error}; using ticker")
    return symbol


def main() -> None:
    scenarios = [read_json(path) for path in sorted(SCENARIO_DIR.glob("*.json")) if path.name != "index.json"]
    us_symbols = sorted({symbol for scenario in scenarios if scenario["market"] == "US" for symbol in scenario["pool"]})
    cn_names = {}
    for scenario in scenarios:
        if scenario["market"] != "CN":
            continue
        for item in scenario.get("pool_meta", []):
            if item.get("code") and item.get("name"):
                cn_names[item["code"]] = item["name"]

    names = read_json(NAMES_PATH) if NAMES_PATH.exists() else {"US": {}, "CN": cn_names}
    names.setdefault("US", {})
    names["CN"] = {**names.get("CN", {}), **cn_names}
    missing = [symbol for symbol in us_symbols if not names["US"].get(symbol)]

    if missing:
        print(f"Fetching {len(missing)} US company names...")
        with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
            fetched = list(executor.map(fetch_name, missing))
        names["US"].update(dict(zip(missing, fetched)))

    write_json(NAMES_PATH, names)
    updated = 0
    for path in sorted(SCENARIO_DIR.glob("*.json")):
        if path.name == "index.json":
            continue
        scenario = read_json(path)
        market = scenario["market"]
        scenario["names"] = {symbol: names[market].get(symbol, symbol) for symbol in scenario["pool"]}
        write_json(path, scenario)
        updated += 1

    print(f"Updated {updated} scenario files; US {len(us_symbols)} symbols, CN {len(cn_names)} names.")


if __name__ == "__main__":
    main()
