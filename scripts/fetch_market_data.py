import datetime as dt
import json
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "market_data.json"
SYMBOLS = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA", "JPM", "XOM", "WMT"]
START = int(dt.datetime(2024, 1, 1, tzinfo=dt.timezone.utc).timestamp())
END = int(dt.datetime(2026, 11, 26, tzinfo=dt.timezone.utc).timestamp())


def fetch(symbol):
    url = (
        f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
        f"?period1={START}&period2={END}&interval=1d&events=history"
    )
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        payload = json.load(response)
    result = payload["chart"]["result"][0]
    quote = result["indicators"]["quote"][0]
    adjusted = result["indicators"].get("adjclose", [{}])[0].get("adjclose", quote["close"])
    rows = []
    for index, timestamp in enumerate(result["timestamp"]):
        close = quote["close"][index]
        if close is None:
            continue
        rows.append(
            {
                "date": dt.datetime.fromtimestamp(timestamp, dt.timezone.utc).date().isoformat(),
                "open": quote["open"][index],
                "high": quote["high"][index],
                "low": quote["low"][index],
                "close": close,
                "adjclose": adjusted[index] if adjusted[index] is not None else close,
                "volume": quote["volume"][index],
            }
        )
    if len(rows) < 500:
        raise RuntimeError(f"{symbol}: only {len(rows)} rows")
    if any(row["adjclose"] <= 0 or row["close"] <= 0 for row in rows):
        raise RuntimeError(f"{symbol}: non-positive price")
    return rows


def main():
    series = {}
    for symbol in SYMBOLS:
        series[symbol] = fetch(symbol)
        print(f"{symbol}: {len(series[symbol])} rows")
        time.sleep(0.25)

    common_dates = sorted(set.intersection(*(set(row["date"] for row in rows) for rows in series.values())))
    by_date = {symbol: {row["date"]: row for row in rows} for symbol, rows in series.items()}
    aligned = {}
    for symbol in SYMBOLS:
        aligned[symbol] = [by_date[symbol][date] for date in common_dates]

    data = {
        "metadata": {
            "source": "Yahoo Finance public chart API",
            "source_url": "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}",
            "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            "start": common_dates[0],
            "end": common_dates[-1],
            "common_trading_days": len(common_dates),
            "price_field": "adjclose",
            "note": "Adjusted close is used for paper-trading valuation; raw OHLC is retained for charts.",
        },
        "dates": common_dates,
        "symbols": SYMBOLS,
        "series": aligned,
    }
    OUT.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"Saved {OUT} ({OUT.stat().st_size:,} bytes), {len(common_dates)} common days")


if __name__ == "__main__":
    main()
