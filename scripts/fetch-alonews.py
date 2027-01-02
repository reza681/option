#!/usr/bin/env python3
"""Fetch public AloNews Telegram preview and publish a compact JSON snapshot."""
import html
import json
import re
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

URL = "https://t.me/s/alonews"
OUT = Path("alonews-news.json")
MAX_ITEMS = 30

def decode_text(value):
    value = re.sub(r"<br\\s*/?>|</p>", " ", value, flags=re.I)
    value = re.sub(r"<[^>]*>", " ", value)
    return re.sub(r"\\s+", " ", html.unescape(value)).strip()

def fetch():
    request = urllib.request.Request(URL, headers={
        "User-Agent": "Mozilla/5.0 (compatible; AloNewsGitHubBot/1.0)",
        "Accept": "text/html",
    })
    with urllib.request.urlopen(request, timeout=25) as response:
        body = response.read(5_000_001)
    if len(body) > 5_000_000:
        raise RuntimeError("Telegram response too large")
    page = body.decode("utf-8", errors="replace")

    matches = list(re.finditer(r'data-post=["\\'](alonews/\\d+)["\\']', page))
    posts = []
    for i, match in enumerate(matches):
        end = matches[i + 1].start() if i + 1 < len(matches) else len(page)
        segment = page[match.end():end]
        found = re.search(
            r'tgme_widget_message_text[^>]*>([\\s\\S]*?)</div>',
            segment, re.I
        )
        if not found:
            continue
        title = decode_text(found.group(1))[:500]
        if title:
            posts.append({
                "title": title,
                "url": "https://t.me/" + match.group(1),
            })

    unique = []
    seen = set()
    for item in reversed(posts):
        if item["url"] in seen:
            continue
        seen.add(item["url"])
        unique.append(item)
        if len(unique) >= MAX_ITEMS:
            break
    if not unique:
        raise RuntimeError("No public AloNews posts parsed; refusing to overwrite last good snapshot")

    return {
        "news": unique,
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "source": "telegram-public-preview",
        "status": "ok",
    }

if __name__ == "__main__":
    try:
        snapshot = fetch()
        OUT.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\\n", encoding="utf-8")
        print(f"Published {len(snapshot['news'])} AloNews posts.")
    except Exception as exc:
        print(f"AloNews fetch failed: {exc}", file=sys.stderr)
        raise
