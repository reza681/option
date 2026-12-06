#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch TSETMC ticks from GitHub Actions (not Cloudflare's geo-blocked egress)."""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "smart-money-results"
HOSTS = ["https://cdn.tsetmc.com/api/"]
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8",
    "Referer": "https://www.tsetmc.com/",
    "Origin": "https://www.tsetmc.com",
}

def norm(value):
    return re.sub(r"[\u200c\s]+", "", str(value or "")).replace("ي", "ی").replace("ك", "ک").strip()

def request_json(path, expected_key, timeout=25):
    errors = []
    for host in HOSTS:
        for attempt in range(2):
            try:
                request = urllib.request.Request(host + path, headers=HEADERS)
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    payload = json.loads(response.read().decode("utf-8-sig"))
                value = payload.get(expected_key) if isinstance(payload, dict) else None
                if value is None:
                    raise ValueError("کلید " + expected_key + " در پاسخ وجود ندارد")
                return payload
            except Exception as error:
                message = host + " " + str(error)
                errors.append(message)
                print("TSETMC request failed:", message, file=sys.stderr)
                if attempt == 0:
                    time.sleep(1.0)
    raise RuntimeError("هر دو میزبان TSETMC ناموفق بودند: " + " | ".join(errors)[-900:])

def as_int(value, default=0):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default

def fetch_result(symbol, threshold_toman, window_minutes, request_id):
    common = {
        "ok": False, "requestId": request_id, "symbol": symbol,
        "thresholdToman": threshold_toman, "windowMinutes": window_minutes,
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
    }
    try:
        path = "Instrument/GetInstrumentSearch/" + urllib.parse.quote(symbol, safe="")
        print("Searching TSETMC symbol:", symbol, flush=True)
        search = request_json(path, "instrumentSearch", timeout=25)
        wanted = norm(symbol)
        matches = [row for row in (search.get("instrumentSearch") or [])
                   if norm(row.get("lVal18AFC")) == wanted and row.get("insCode")]
        if not matches:
            return {**common, "stage": "symbol-search",
                    "error": "نماد دقیق «" + symbol + "» در فهرست TSETMC پیدا نشد."}
    except Exception as error:
        return {**common, "stage": "symbol-search", "error": "خطا در جست‌وجوی نماد: " + str(error)}

    # Duplicate / delisted tickers exist. Prefer the latest valid market record.
    candidates = []
    quote_errors = []
    matches.sort(key=lambda row: as_int(row.get("flow"), 99))
    for row in matches[:10]:
        code = str(row.get("insCode"))
        try:
            print("Getting TSETMC quote for", code, flush=True)
            quote_payload = request_json(
                "ClosingPrice/GetClosingPriceInfo/" + urllib.parse.quote(code, safe=""),
                "closingPriceInfo", timeout=20)
            quote = quote_payload.get("closingPriceInfo") or {}
            market_date = str(quote.get("dEven") or "")
            if not re.fullmatch(r"\d{8}", market_date):
                raise RuntimeError("تاریخ بازار در پاسخ قیمت وجود ندارد")
            candidates.append({"insCode": code, "marketDate": market_date,
                               "tradeCount": as_int(quote.get("zTotTran"))})
        except Exception as error:
            quote_errors.append(str(error))
        time.sleep(0.1)

    if not candidates:
        return {**common, "stage": "market-date",
                "error": "نماد پیدا شد، اما دریافت تاریخ آخرین جلسه ناموفق بود: " + " | ".join(quote_errors)[-700:]}
    candidates.sort(key=lambda item: (item["marketDate"], item["tradeCount"]), reverse=True)

    selected = None
    trade_payload = None
    trade_errors = []
    for candidate in candidates:
        code = candidate["insCode"]
        market_date = candidate["marketDate"]
        try:
            # First request the dated history (the source already validated
            # by our successful end-to-end smoke test).
            print("Fetching dated TSETMC history for", code, market_date, flush=True)
            history_payload = request_json(
                "Trade/GetTradeHistory/" + code + "/" + market_date + "/false",
                "tradeHistory",
                timeout=40,
            )
            history_rows = history_payload.get("tradeHistory")
            if isinstance(history_rows, list) and history_rows:
                trade_payload = history_payload
                selected = candidate
                break

            # During the live session the dated endpoint may be empty.
            # Fall back to the last-session ticks; their dEven may be zero,
            # so the market date from ClosingPrice/GetClosingPriceInfo is used.
            print("Dated history empty; falling back to GetTrade for", code, flush=True)
            latest_payload = request_json(
                "Trade/GetTrade/" + code,
                "trade",
                timeout=35,
            )
            latest_rows = latest_payload.get("trade")
            if isinstance(latest_rows, list) and latest_rows:
                trade_payload = {"tradeHistory": latest_rows}
                selected = candidate
                break
            raise RuntimeError("GetTradeHistory و GetTrade هر دو ریزمعامله‌ای برنگرداندند")
        except Exception as error:
            trade_errors.append(code + " (" + market_date + "): " + str(error))
            print("Trade fetch failed for", code, ":", str(error), flush=True)
            time.sleep(0.2)
    if not selected:
        return {**common, "stage": "trade-history",
                "error": "تاریخ بازار دریافت شد، اما ریزمعاملات دریافت نشد: " + " | ".join(trade_errors)[-700:]}

    market_date = selected["marketDate"]
    valid = []
    for row in (trade_payload.get("tradeHistory") or []):
        if not isinstance(row, dict):
            continue
        canceled = row.get("canceled")
        if canceled is True or str(canceled).lower() in ("1", "true", "yes"):
            continue
        price = as_int(row.get("pTran"))
        volume = as_int(row.get("qTitTran"))
        if price <= 0 or volume <= 0 or str(row.get("dEven") or market_date) != market_date:
            continue
        heven = as_int(row.get("hEven"))
        raw_time = str(heven).zfill(6)
        clock = raw_time[:2] + ":" + raw_time[2:4] + ":" + raw_time[4:6] if len(raw_time) == 6 else "—"
        valid.append({"time": clock, "hEven": heven, "priceIRR": price,
                      "volume": volume, "valueToman": price * volume / 10.0})

    def minute(item):
        return (item["hEven"] // 10000) * 60 + ((item["hEven"] % 10000) // 100)

    if window_minutes > 0 and valid:
        start = max(minute(item) for item in valid) - window_minutes
        window_rows = [item for item in valid if minute(item) >= start]
    else:
        window_rows = valid

    all_large = [item for item in valid if item["valueToman"] >= threshold_toman]
    large = [item for item in window_rows if item["valueToman"] >= threshold_toman]
    large.sort(key=lambda item: item["hEven"], reverse=True)
    return {
        **common, "ok": True, "stage": "complete",
        "insCode": selected["insCode"], "marketDate": market_date,
        "totalTrades": len(valid),
        "session": {"count": len(all_large), "valueToman": round(sum(x["valueToman"] for x in all_large))},
        "window": {"count": len(large), "valueToman": round(sum(x["valueToman"] for x in large))},
        "largeTrades": [{"time": x["time"], "priceIRR": x["priceIRR"],
                         "volume": x["volume"], "valueToman": round(x["valueToman"])} for x in large],
        "dataLimitations": {
            "uniqueInvestors": False, "direction": False,
            "reason": "داده عمومی ریزمعاملات شناسه یکتای خریدار/فروشنده یا سمت آغازگر معامله را ارائه نمی‌کند."
        }
    }

def main():
    symbol = str(os.getenv("INPUT_SYMBOL", "")).strip()[:60]
    threshold = int(os.getenv("INPUT_THRESHOLD_TOMAN", "200000000"))
    window = int(os.getenv("INPUT_WINDOW_MINUTES", "0"))
    request_id = str(os.getenv("INPUT_REQUEST_ID", "")).strip()
    if not re.fullmatch(r"[a-f0-9-]{36}", request_id):
        raise SystemExit("Invalid request_id")
    if not symbol or threshold < 1_000_000 or window not in (0, 5, 15, 30, 60):
        raise SystemExit("Invalid smart-money inputs")
    result = fetch_result(symbol, threshold, window, request_id)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_DIR / (request_id + ".json")
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Result written:", out_path)
    if not result.get("ok"):
        print("Smart-money fetch structured failure:", result.get("error"), file=sys.stderr)

if __name__ == "__main__":
    main()
