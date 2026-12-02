#!/usr/bin/env python3
# Local TSETMC price agent for Portfolio app. Python 3 standard library only.
import json, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from datetime import datetime, timezone

HOST = "127.0.0.1"
PORT = 8765
ORIGIN = "https://reza681.github.io"
URLS = [
    "http://old.tsetmc.com/tsev2/data/MarketWatchInit.aspx?h=0&r=0",
]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36"

def norm(s):
    return str(s or "").replace("ي", "ی").replace("ك", "ک").replace("\u200c", "").replace(" ", "").strip()

CHARTIX = {
    "gold": ("27501", "GOLDBAR"),
    "silver": ("35945", "SILVERBAR"),
    "bitumen": ("44056", "BITUMEN"),
}

def fetch_chartix():
    import re
    out = []
    for key, (asset_id, slug) in CHARTIX.items():
        try:
            url = "https://chartix.ir/market/bourse_kala/" + slug
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html"})
            with urllib.request.urlopen(req, timeout=15) as res:
                html = res.read(2_000_000).decode("utf-8", errors="replace")
            plain = re.sub(r"<[^>]+>", " ", html)
            plain = plain.replace("&nbsp;", " ").replace("&amp;", "&")
            plain = re.sub(r"\s+", " ", plain)
            m = re.search(r"([0-9][0-9,]*)\s*IRR", plain, re.I) or re.search(r"قیمت فعلی این نماد برابر با\s*([0-9][0-9,]*)", plain)
            price = int(m.group(1).replace(",", "")) if m else 0
            if price <= 0:
                raise RuntimeError("قیمت در صفحه چارتیکس پیدا نشد")
            out.append({"key": key, "id": asset_id, "ok": True, "price": price, "source": "chartix"})
        except Exception as exc:
            out.append({"key": key, "id": asset_id, "ok": False, "error": str(exc)[:180]})
    return out

def fetch_market_watch():
    last = None
    for url in URLS:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/plain,*/*", "Referer": "https://www.tsetmc.com/"})
            with urllib.request.urlopen(req, timeout=18) as res:
                body = res.read(25_000_000).decode("utf-8-sig", errors="replace")
            if "<html" in body[:500].lower() or "General Error" in body:
                raise RuntimeError("TSETMC پاسخ بازار را مسدود کرد یا HTML برگرداند")
            parts = body.split("@")
            if len(parts) < 3:
                raise RuntimeError("ساختار پاسخ MarketWatch معتبر نیست")
            rows = {}
            for row in parts[2].split(";"):
                cols = row.split(",")
                if len(cols) < 8:
                    continue
                symbol = norm(cols[2])
                if not symbol:
                    continue
                rows[symbol] = {"insCode": cols[0], "pClosing": cols[6], "pDrCotVal": cols[7], "date": parts[1].split(",")[0] if parts[1] else None}
            if not rows:
                raise RuntimeError("فهرست نمادهای بازار خالی است")
            return rows
        except Exception as exc:
            last = exc
    raise RuntimeError("دریافت یک‌جای دیده‌بان TSETMC ناموفق بود: " + str(last))

class Handler(BaseHTTPRequestHandler):
    def headers_out(self):
        origin = self.headers.get("Origin", "")
        self.send_header("Access-Control-Allow-Origin", ORIGIN if origin == ORIGIN else "null")
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")

    def send_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.headers_out()
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.headers_out()
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            self.send_json(200, {"ok": True, "service": "local-tsetmc-agent"})
        else:
            self.send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        if self.path != "/quotes":
            return self.send_json(404, {"ok": False, "error": "Not found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 100_000:
                return self.send_json(413, {"ok": False, "error": "درخواست بیش از حد بزرگ است"})
            body = json.loads(self.rfile.read(length) or b"{}")
            symbols = body.get("symbols") or []
            price_type = body.get("priceType", "pDrCotVal")
            if not isinstance(symbols, list) or len(symbols) > 100 or price_type not in ("pDrCotVal", "pClosing"):
                return self.send_json(400, {"ok": False, "error": "درخواست نامعتبر است"})
            market = fetch_market_watch()
            quotes = []
            for name in symbols:
                key = norm(name)
                item = market.get(key)
                if not item:
                    quotes.append({"name": name, "ok": False, "error": "نماد در دیده‌بان یک‌جای TSETMC پیدا نشد"})
                    continue
                try:
                    price = float(item.get(price_type) or 0)
                    if price <= 0:
                        raise ValueError()
                    quotes.append({"name": name, "ok": True, "price": price, "date": item.get("date"), "insCode": item.get("insCode")})
                except Exception:
                    quotes.append({"name": name, "ok": False, "error": "قیمت معتبر در پاسخ TSETMC نیست"})
            self.send_json(200, {"ok": True, "accepted": True, "source": "Local TSETMC MarketWatch + Chartix", "fetchedAt": datetime.now(timezone.utc).isoformat(), "marketCount": len(market), "quotes": quotes, "chartixQuotes": fetch_chartix()})
        except Exception as exc:
            self.send_json(502, {"ok": False, "error": str(exc)[:240]})

    def log_message(self, fmt, *args):
        print("[local-agent] " + (fmt % args))

if __name__ == "__main__":
    print("Local TSETMC agent listening at http://127.0.0.1:8765")
    print("Keep this window open while using the portfolio page.")
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
