#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Fetch TSETMC smart-money / real-person flow data from GitHub Actions."""
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "smart-money-results"
HOSTS = ["https://cdn.tsetmc.com/api/", "https://cdn10.tsetmc.com/api/"]
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8",
    "Referer": "https://www.tsetmc.com/",
    "Origin": "https://www.tsetmc.com",
}


def norm(value):
    return re.sub(r"[\u200c\s]+", "", str(value or "")).replace("ي", "ی").replace("ك", "ک").strip()


def request_json(path, expected_key, timeout=30):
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
    raise RuntimeError("دریافت از TSETMC ناموفق بود: " + " | ".join(errors)[-1000:])


def as_int(value, default=0):
    try:
        number = float(value)
        return int(number) if math.isfinite(number) else default
    except (TypeError, ValueError):
        return default


def as_float(value, default=0.0):
    try:
        number = float(value)
        return number if math.isfinite(number) else default
    except (TypeError, ValueError):
        return default


def first_value(row, *keys, default=None):
    if not isinstance(row, dict):
        return default
    for key in keys:
        value = row.get(key)
        if value is not None and value != "":
            return value
    return default


def nested_instrument(row):
    if not isinstance(row, dict):
        return {}
    value = row.get("instrument")
    return value if isinstance(value, dict) else {}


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

    candidates = []
    quote_errors = []
    matches.sort(key=lambda row: as_int(row.get("flow"), 99))
    for row in matches[:10]:
        code = str(row.get("insCode"))
        try:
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
            history_payload = request_json(
                "Trade/GetTradeHistory/" + code + "/" + market_date + "/false",
                "tradeHistory", timeout=40)
            history_rows = history_payload.get("tradeHistory")
            if isinstance(history_rows, list) and history_rows:
                trade_payload = history_payload
                selected = candidate
                break
            latest_payload = request_json("Trade/GetTrade/" + code, "trade", timeout=35)
            latest_rows = latest_payload.get("trade")
            if isinstance(latest_rows, list) and latest_rows:
                trade_payload = {"tradeHistory": latest_rows}
                selected = candidate
                break
            raise RuntimeError("GetTradeHistory و GetTrade هر دو ریزمعامله‌ای برنگرداندند")
        except Exception as error:
            trade_errors.append(code + " (" + market_date + "): " + str(error))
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


def fetch_market_result(request_id):
    common = {
        "ok": False, "requestId": request_id, "mode": "market",
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
    }
    try:
        # MarketWatch supplies all active instruments and their latest/closing prices.
        market_path = (
            "ClosingPrice/GetMarketWatch?market=0&industrialGroup="
            "&paperTypes%5B0%5D=1&paperTypes%5B1%5D=2&paperTypes%5B2%5D=3"
            "&paperTypes%5B3%5D=4&paperTypes%5B4%5D=5&paperTypes%5B5%5D=6"
            "&paperTypes%5B6%5D=7&paperTypes%5B7%5D=8&paperTypes%5B8%5D=9"
            "&showTraded=false&withBestLimits=false&hEven=0&RefID=0"
        )
        print("Fetching TSETMC market watch...", flush=True)
        market_payload = request_json(market_path, "marketwatch", timeout=60)
        market_rows = market_payload.get("marketwatch") or []
        if not isinstance(market_rows, list) or not market_rows:
            raise RuntimeError("فهرست نمادهای بازار از TSETMC خالی برگشت")

        print("Fetching all TSETMC client-type records...", flush=True)
        client_payload = request_json("ClientType/GetClientTypeAll", "clientTypeAllDto", timeout=60)
        client_rows = client_payload.get("clientTypeAllDto") or []
        if not isinstance(client_rows, list) or not client_rows:
            raise RuntimeError("آمار خرید و فروش حقیقی/حقوقی از TSETMC خالی برگشت")

        # Diagnostic schema trace: TSETMC sometimes changes field casing / nesting.
        sample_market = next((row for row in market_rows if isinstance(row, dict)), {})
        sample_client = next((row for row in client_rows if isinstance(row, dict)), {})
        nested_sample = nested_instrument(sample_market)
        market_probe_keys = ("insCode", "inscode", "lVal18AFC", "lVal18", "lVal30", "pDrCotVal", "pl", "pClosing", "pc", "dEven", "recDate")
        client_probe_keys = ("insCode", "inscode", "dEven", "buy_I_Volume", "sell_I_Volume", "buy_CountI", "sell_CountI", "buy_I_Value", "sell_I_Value")
        print("TSETMC market-watch schema:", json.dumps({
            "keys": sorted(sample_market.keys()),
            "values": {key: sample_market.get(key) for key in market_probe_keys if key in sample_market},
            "nestedKeys": sorted(nested_sample.keys()) if isinstance(nested_sample, dict) else [],
            "nestedValues": {key: nested_sample.get(key) for key in market_probe_keys if key in nested_sample},
        }, ensure_ascii=False, default=str)[:2500], flush=True)
        print("TSETMC client-type schema:", json.dumps({
            "keys": sorted(sample_client.keys()),
            "values": {key: sample_client.get(key) for key in client_probe_keys if key in sample_client},
            "buySellValues": {key: value for key, value in sample_client.items() if any(part in str(key).lower() for part in ("buy", "sell"))},
        }, ensure_ascii=False, default=str)[:2500], flush=True)

        market_by_code = {}
        market_dates = []
        for raw in market_rows:
            if not isinstance(raw, dict):
                continue
            nested = nested_instrument(raw)
            code = str(first_value(raw, "insCode", "inscode", default=first_value(nested, "insCode", "inscode", default="")) or "")
            if not code:
                continue
            symbol = str(first_value(raw, "lva", "lVal18AFC", "l18", "lVal18", "symbol", "symbolName",
                                     default=first_value(nested, "lva", "lVal18AFC", "l18", "lVal18", "symbol", default="")) or "").strip()
            company = str(first_value(raw, "lvc", "lVal30", "l30", "name", "companyName",
                                      default=first_value(nested, "lvc", "lVal30", "l30", "name", default="")) or "").strip()
            # pDrCotVal can be zero while pClosing is available; use the first positive price.
            price = 0.0
            for price_row in (raw, nested):
                for price_key in ("pDrCotVal", "pClosing", "pl", "pc", "pcl", "pmo", "pmd"):
                    candidate_price = as_float(price_row.get(price_key))
                    if candidate_price > 0:
                        price = candidate_price
                        break
                if price > 0:
                    break
            date_value = ""
            for date_row in (raw, nested):
                for date_key in ("dEven", "deven", "recDate", "date"):
                    date_number = as_int(date_row.get(date_key))
                    if 19000101 <= date_number <= 29991231:
                        date_value = str(date_number)
                        break
                if date_value:
                    break
            if date_value:
                market_dates.append(date_value)
            market_by_code[code] = {
                "symbol": symbol or code,
                "name": company,
                "priceIRR": price,
                "marketDate": date_value,
                "flow": as_int(first_value(raw, "flow", default=first_value(nested, "flow", default=0))),
            }

        signals = []
        missing_market_symbols = 0
        for client in client_rows:
            if not isinstance(client, dict):
                continue
            code = str(first_value(client, "insCode", "inscode", default="") or "")
            quote = market_by_code.get(code)
            if not code or not quote:
                missing_market_symbols += 1
                continue

            buy_volume = as_float(first_value(client, "buy_I_Volume", "buyIVolume", "buy_n_volume", default=0))
            sell_volume = as_float(first_value(client, "sell_I_Volume", "sellIVolume", "sell_n_volume", default=0))
            buy_count = as_int(first_value(client, "buy_CountI", "buy_I_Count", "buyCountI", default=0))
            sell_count = as_int(first_value(client, "sell_CountI", "sell_I_Count", "sellCountI", default=0))
            price_irr = as_float(quote.get("priceIRR"))

            # Prefer explicit values if TSETMC supplies them; otherwise estimate value
            # from real-person volume multiplied by the current/closing price.
            buy_value_raw = first_value(client, "buy_I_Value", "buyIValue", default=None)
            sell_value_raw = first_value(client, "sell_I_Value", "sellIValue", default=None)
            buy_value_irr = as_float(buy_value_raw) if buy_value_raw is not None else buy_volume * price_irr
            sell_value_irr = as_float(sell_value_raw) if sell_value_raw is not None else sell_volume * price_irr
            if buy_value_irr <= 0 and buy_volume > 0 and price_irr > 0:
                buy_value_irr = buy_volume * price_irr
            if sell_value_irr <= 0 and sell_volume > 0 and price_irr > 0:
                sell_value_irr = sell_volume * price_irr

            buy_value_toman = buy_value_irr / 10.0
            sell_value_toman = sell_value_irr / 10.0
            net_value_toman = buy_value_toman - sell_value_toman
            total_real_value = buy_value_toman + sell_value_toman
            flow_percent = (net_value_toman / total_real_value * 100.0) if total_real_value > 0 else 0.0

            buyer_average = (buy_volume / buy_count) if buy_count > 0 else None
            seller_average = (sell_volume / sell_count) if sell_count > 0 else None
            buyer_power = (buyer_average / seller_average) if buyer_average is not None and seller_average and seller_average > 0 else None

            if net_value_toman > 0:
                direction = "inflow"
                direction_label = "ورود پول حقیقی"
            elif net_value_toman < 0:
                direction = "outflow"
                direction_label = "خروج پول حقیقی"
            else:
                direction = "neutral"
                direction_label = "متعادل"

            if buyer_power is None:
                power_label = "نامشخص"
            elif buyer_power > 1:
                power_label = "قدرت خریدار"
            elif buyer_power < 1:
                power_label = "قدرت فروشنده"
            else:
                power_label = "برابر"

            if not (buy_volume or sell_volume or buy_count or sell_count):
                continue

            signals.append({
                "insCode": code,
                "symbol": quote["symbol"],
                "name": quote["name"],
                "priceIRR": round(price_irr),
                "buyVolume": round(buy_volume),
                "sellVolume": round(sell_volume),
                "buyCount": buy_count,
                "sellCount": sell_count,
                "buyValueToman": round(buy_value_toman),
                "sellValueToman": round(sell_value_toman),
                "netFlowToman": round(net_value_toman),
                "flowPercent": round(flow_percent, 2),
                "buyerPower": round(buyer_power, 3) if buyer_power is not None and math.isfinite(buyer_power) else None,
                "powerLabel": power_label,
                "direction": direction,
                "directionLabel": direction_label,
                "flow": quote["flow"],
            })

        signals.sort(key=lambda item: abs(item["netFlowToman"]), reverse=True)
        client_dates = [
            str(first_value(row, "dEven", "deven", "date", "recDate", default="") or "")
            for row in client_rows if isinstance(row, dict)
        ]
        client_dates = [value for value in client_dates if re.fullmatch(r"\d{8}", value)]
        market_date = max(market_dates + client_dates) if (market_dates or client_dates) else "نامشخص"
        if market_date == "نامشخص" and signals:
            # Bulk market-watch rows may carry dEven=0 outside the live quote stream.
            # Resolve the current session date once through the single-instrument quote endpoint.
            try:
                latest_quote_payload = request_json(
                    "ClosingPrice/GetClosingPriceInfo/" + urllib.parse.quote(signals[0]["insCode"], safe=""),
                    "closingPriceInfo", timeout=20
                )
                latest_quote = latest_quote_payload.get("closingPriceInfo") or {}
                date_number = as_int(first_value(latest_quote, "dEven", "deven", "recDate", default=0))
                if 19000101 <= date_number <= 29991231:
                    market_date = str(date_number)
            except Exception as date_error:
                print("Could not resolve market date from single quote:", str(date_error), flush=True)
        inflows = [row for row in signals if row["direction"] == "inflow"]
        outflows = [row for row in signals if row["direction"] == "outflow"]
        neutrals = [row for row in signals if row["direction"] == "neutral"]
        return {
            **common,
            "ok": True,
            "stage": "complete",
            "diagnostics": {
                "marketWatchKeys": list(market_rows[0].keys()) if market_rows and isinstance(market_rows[0], dict) else [],
                "marketWatchSample": market_rows[0] if market_rows and isinstance(market_rows[0], dict) else {},
                "clientTypeKeys": list(client_rows[0].keys()) if client_rows and isinstance(client_rows[0], dict) else [],
                "clientTypeSample": client_rows[0] if client_rows and isinstance(client_rows[0], dict) else {},
                "clientNonZeroCount": sum(1 for row in client_rows if isinstance(row, dict) and any(as_float(row.get(k)) for k in ("buy_I_Volume","sell_I_Volume","buyIVolume","sellIVolume"))),
                "dateCandidates": market_dates[:5],
            },
            "source": "TSETMC ClientType/GetClientTypeAll + ClosingPrice/GetMarketWatch",
            "marketDate": market_date,
            "totalInstruments": len(market_by_code),
            "matchedInstruments": len(signals),
            "missingMarketSymbols": missing_market_symbols,
            "inflowCount": len(inflows),
            "outflowCount": len(outflows),
            "neutralCount": len(neutrals),
            "totalNetFlowToman": round(sum(row["netFlowToman"] for row in signals)),
            "signals": signals,
            "calculation": {
                "direction": "خالص ارزش خرید حقیقی منهای ارزش فروش حقیقی",
                "buyerPower": "میانگین حجم خرید هر کد حقیقی تقسیم بر میانگین حجم فروش هر کد حقیقی",
                "estimatedValue": "در صورت نبود ارزش مستقیم در پاسخ TSETMC، حجم حقیقی در قیمت آخرین معامله/پایانی ضرب شده است.",
            },
            "dataLimitations": {
                "investorIdentity": False,
                "exactTradeInitiator": False,
                "reason": "این گزارش جریان خالص حقیقی‌ها را نشان می‌دهد و هویت اشخاص یا نیت سرمایه‌گذار را مشخص نمی‌کند.",
            },
        }
    except Exception as error:
        return {**common, "stage": "market-scan",
                "error": "خطا در دریافت فهرست ورود و خروج پول حقیقی: " + str(error)[:900]}


def main():
    mode = str(os.getenv("INPUT_MODE") or "symbol").strip().lower()
    symbol = str(os.getenv("INPUT_SYMBOL", "")).strip()[:60]
    threshold = int(os.getenv("INPUT_THRESHOLD_TOMAN", "200000000"))
    window = int(os.getenv("INPUT_WINDOW_MINUTES", "0"))
    request_id = str(os.getenv("INPUT_REQUEST_ID", "")).strip()
    if not re.fullmatch(r"[a-f0-9-]{36}", request_id):
        raise SystemExit("Invalid request_id")
    if mode == "symbol" and norm(symbol).upper() in ("__MARKET__", "*", "MARKET"):
        # Backward compatibility: the currently deployed Cloudflare Worker only
        # dispatches the legacy symbol input, so this sentinel requests a full scan.
        mode = "market"
    if mode not in ("symbol", "market"):
        raise SystemExit("Invalid mode")
    if mode == "symbol" and not symbol:
        raise SystemExit("Symbol is required in symbol mode")
    if threshold < 1_000_000 or window not in (0, 5, 15, 30, 60):
        raise SystemExit("Invalid smart-money inputs")

    result = fetch_market_result(request_id) if mode == "market" else fetch_result(symbol, threshold, window, request_id)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_DIR / (request_id + ".json")
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Result written:", out_path)
    if not result.get("ok"):
        print("Smart-money fetch structured failure:", result.get("error"), file=sys.stderr)


if __name__ == "__main__":
    main()
