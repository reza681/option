#!/usr/bin/env python3
"""fetch-prices.py — دریافت قیمت سه گواهی سپرده کالایی از ره‌آورد ۳۶۵"""

import json
import sys
import time
import urllib.request
import urllib.error
from datetime import datetime, timezone
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent if (SCRIPT_DIR.parent / '.git').exists() else SCRIPT_DIR
PRICES_JSON = REPO_ROOT / 'prices.json'
PRICES_JS = REPO_ROOT / 'prices.js'

ASSETS = [
    {'key': 'silver',  'id': '35945', 'name': 'گواهی سپرده پیوسته شمش نقره 999.9'},
    {'key': 'gold',    'id': '27501', 'name': 'گواهی سپرده پیوسته شمش طلای +995'},
    {'key': 'bitumen', 'id': '44056', 'name': 'گواهی سپرده پیوسته قیر'},
]

HEADERS = {
    'User-Agent': 'Mozilla/5.0 (compatible; PriceBot/1.0)',
    'Accept': 'application/json',
}

def fetch_one(asset, timeout=15):
    url = f"https://rahavard365.com/api/v2/asset/{asset['id']}/header"
    try:
        req = urllib.request.Request(url, headers=HEADERS)
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode('utf-8'))
        lt = (data.get('data') or {}).get('last_trade') or {}
        price = lt.get('real_close_price')
        if not isinstance(price, (int, float)):
            raise ValueError("real_close_price در پاسخ یافت نشد")
        return {
            'ok': True,
            'price': price,
            'change': lt.get('real_close_price_change', 0),
            'changePercent': lt.get('real_close_price_change_percent', 0),
            'endDateTime': lt.get('end_date_time'),
            'fetchedAt': datetime.now(timezone.utc).isoformat(),
        }
    except Exception as e:
        print(f"[{asset['key']}] خطا: {e}", file=sys.stderr)
        return {'ok': False, 'error': str(e)}

def load_previous():
    try:
        return json.loads(PRICES_JSON.read_text(encoding='utf-8'))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}

def main():
    print(f"Repo root: {REPO_ROOT}")
    prev = load_previous()
    result = {'updatedAt': datetime.now(timezone.utc).isoformat(), 'assets': {}}

    for asset in ASSETS:
        fresh = fetch_one(asset)
        if fresh['ok']:
            result['assets'][asset['key']] = {
                'id': asset['id'], 'name': asset['name'], **fresh,
            }
            print(f"✅ [{asset['key']}] {fresh['price']:,}")
        elif prev.get('assets', {}).get(asset['key']):
            result['assets'][asset['key']] = {
                **prev['assets'][asset['key']],
                'stale': True, 'lastError': fresh['error'],
            }
            print(f"⚠️  [{asset['key']}] استفاده از مقدار قبلی")
        else:
            result['assets'][asset['key']] = {
                'id': asset['id'], 'name': asset['name'],
                'ok': False, 'error': fresh['error'],
            }
        time.sleep(0.5)

    pretty = json.dumps(result, ensure_ascii=False, indent=2)
    PRICES_JSON.write_text(pretty + '\n', encoding='utf-8')
    print(f"✅ نوشته شد: {PRICES_JSON}")

    PRICES_JS.write_text(
        "// Auto-generated — do not edit manually\n"
        f"window.__PRICES__ = {pretty};\n"
        "export default window.__PRICES__;\n",
        encoding='utf-8'
    )
    print(f"✅ نوشته شد: {PRICES_JS}")
    print(f"🎉 به‌روزرسانی کامل شد: {result['updatedAt']}")

if __name__ == '__main__':
    main()
