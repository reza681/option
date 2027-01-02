/**
 * Shared Cloudflare Worker:
 * 1) refresh-prices: dispatch the price workflow using env.GITHUB_TOKEN (Actions: write on option repo).
 * 2) sync-positions: update option1/data.json with the server-side GITHUB_TOKEN.
 * 3) sync-portfolio: update option1/portfolio.json with the same server-side token.
 * 4) refresh-portfolio-prices: chunked live quotes (Chartix + TSETMC); the first
 *    chunk is verified with Turnstile and returns a signed session token used by
 *    the remaining chunks (no repeated challenge). Symbol codes are cached in the
 *    isolate so repeat refreshes skip the slow TSETMC search step.
 *
 * Secrets:
 *   GITHUB_TOKEN         Fine-grained PAT with Actions: write on option and Contents: Read and write on option1.
 *   TURNSTILE_SECRET_KEY Cloudflare Turnstile secret.
 * Variables:
 *   ALLOWED_ORIGIN       https://reza681.github.io
 */
const OWNER = "reza681";
const REPO = "option";
const WORKFLOW = "prices.yml";
const API = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`;

const ALONEWS_KV_KEY = "alonews:latest:v1";
const ALONEWS_REFRESH_LOCK_KEY = "alonews:refresh-lock:v1";

function decodeTelegramText(value) {
  return String(value || "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/p>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

async function refreshAndStoreAlonews(env) {
  if (!env.TGJU_NEWS_KV) throw new Error("TGJU_NEWS_KV is not configured");
  const response = await fetch("https://t.me/s/alonews", {
    headers: {
      "Accept": "text/html",
      "User-Agent": "Mozilla/5.0 (compatible; AloNewsTicker/1.0)",
    },
    cf: { cacheTtl: 0 },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Telegram preview HTTP " + response.status);
  const html = await response.text();
  if (html.length > 5000000) throw new Error("Telegram preview response is too large");

  const posts = [];
  const postPattern = /data-post="(alonews\/\d+)"/g;
  const matches = [...html.matchAll(postPattern)];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : html.length;
    const segment = html.slice(start, end);
    const textMatch = segment.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/i);
    if (!textMatch) continue;
    const title = decodeTelegramText(textMatch[1]).slice(0, 500);
    if (!title) continue;
    posts.push({ title, url: "https://t.me/" + matches[i][1] });
  }

  const unique = [];
  const seen = new Set();
  for (const item of posts.reverse()) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    unique.push(item);
    if (unique.length >= 30) break;
  }
  if (!unique.length) throw new Error("No public AloNews posts could be parsed from Telegram");
  const snapshot = { news: unique, fetchedAt: new Date().toISOString(), source: "telegram-public-preview" };
  await env.TGJU_NEWS_KV.put(ALONEWS_KV_KEY, JSON.stringify(snapshot), { expirationTtl: 86400 });
  return snapshot;
}


const POSITIONS_OWNER = "reza681";
const POSITIONS_REPO = "option1";
const POSITIONS_PATH = "data.json";
const POSITIONS_API = `https://api.github.com/repos/${POSITIONS_OWNER}/${POSITIONS_REPO}/contents/${POSITIONS_PATH}`;



const CHARTIX_ASSETS = {
  "gold": { id: "27501", slug: "GOLDBAR" },
  "silver": { id: "35945", slug: "SILVERBAR" },
  "bitumen": { id: "44056", slug: "BITUMEN" },
};
function chartixText(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ");
}
async function fetchChartixBatch() {
  const entries = Object.entries(CHARTIX_ASSETS);
  const quotes = await Promise.all(entries.map(async ([key, asset]) => {
    try {
      const response = await fetch("https://chartix.ir/market/bourse_kala/" + asset.slug, {
        headers: { "Accept": "text/html", "User-Agent": "Mozilla/5.0 (compatible; PortfolioPriceBot/1.0)" },
        cf: { cacheTtl: 0 },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new Error("Chartix HTTP " + response.status);
      const html = await response.text();
      if (html.length > 2000000) throw new Error("Chartix response is too large");
      const plain = chartixText(html);
      const match = plain.match(/([0-9][0-9,]*)\s*IRR/i) || plain.match(/قیمت فعلی این نماد برابر با\s*([0-9][0-9,]*)/);
      const price = match ? Number(match[1].replace(/,/g, "")) : 0;
      if (!(price > 0)) throw new Error("قیمت در صفحه عمومی چارتیکس پیدا نشد");
      return { key, id: asset.id, ok: true, price, source: "chartix" };
    } catch (e) {
      return { key, id: asset.id, ok: false, error: String(e && e.message || e).slice(0, 180) };
    }
  }));
  return quotes;
}

function normTsetmc(s) {
  return String(s || "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/[\u200c\s]/g, "").trim();
}
// Cache of normalized symbol name -> insCode, kept in worker isolate memory.
// TSETMC search takes 15-25s from datacenter IPs; caching halves refresh time.
const CODE_CACHE = new Map();
const CODE_CACHE_MAX = 500;
function rememberCode(name, insCode) {
  const key = normTsetmc(name);
  if (!key || !insCode) return;
  if (CODE_CACHE.size >= CODE_CACHE_MAX) CODE_CACHE.delete(CODE_CACHE.keys().next().value);
  CODE_CACHE.set(key, insCode);
}

async function findInsCode(api, symbol) {
  const searchRes = await fetch(api + "Instrument/GetInstrumentSearch/" + encodeURIComponent(symbol), {
    headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl: 0 },
    signal: AbortSignal.timeout(20000),
  });
  if (!searchRes.ok) throw new Error("TSETMC search HTTP " + searchRes.status);
  const search = await searchRes.json();
  const wanted = normTsetmc(symbol);
  const candidates = Array.isArray(search.instrumentSearch) ? search.instrumentSearch : [];
  const match = candidates.find(x => normTsetmc(x.lVal18AFC) === wanted);
  if (!match || !match.insCode) throw new Error("نماد در TSETMC پیدا نشد");
  return match.insCode;
}

async function fetchTsetmcBatch(names, priceType) {
  if (!Array.isArray(names) || names.length > 100)
    return { ok: false, error: "Invalid symbol list." };
  const api = "https://cdn.tsetmc.com/api/";
  const results = new Array(names.length);
  async function fetchOne(name) {
    const symbol = String(name || "").slice(0, 100);
    try {
      // کش کد نماد: جستجوی TSETMC از IP خارجی ۱۵-۲۵ ثانیه طول می‌کشد؛
      // فقط بار اول جستجو می‌شود و دفعات بعد مستقیم قیمت گرفته می‌شود.
      let insCode = CODE_CACHE.get(normTsetmc(symbol)) || null;
      if (!insCode) {
        insCode = await findInsCode(api, symbol);
        rememberCode(symbol, insCode);
      }
      const quoteRes = await fetch(api + "ClosingPrice/GetClosingPriceInfo/" + encodeURIComponent(insCode), {
        headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" },
        cf: { cacheTtl: 0 },
        signal: AbortSignal.timeout(12000),
      });
      if (!quoteRes.ok) throw new Error("TSETMC quote HTTP " + quoteRes.status);
      const quote = await quoteRes.json();
      const info = quote.closingPriceInfo || {};
      const price = info[priceType] || info.pClosing;
      if (!(Number(price) > 0)) throw new Error("قیمت معتبر در پاسخ TSETMC نیست");
      return { name: symbol, ok: true, price: Number(price), date: info.dEven || null, insCode };
    } catch (e) {
      return { name: symbol, ok: false, error: String(e && e.message || e).slice(0, 180) };
    }
  }
  // حداکثر ۸ نماد هم‌زمان؛ درخواست‌ها در موج‌های محدود اجرا می‌شوند تا زمان انتظار کم شود، بدون ارسال همه نمادها به‌صورت یک‌باره.
  for (let i = 0; i < names.length; i += 8) {
    const batch = await Promise.all(names.slice(i, i + 8).map(fetchOne));
    batch.forEach((quote, j) => { results[i + j] = quote; });
  }
  return { ok: true, quotes: results };
}


const HISTORICAL_LIST_CACHE = new Map();
async function fetchTsetmcHistoricalPrice(api, insCode, isoDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || "")))
    throw new Error("تاریخ ارسالی نامعتبر است: " + isoDate);
  const target = isoDate.replace(/-/g, "");
  let lastError = "قیمت در روز انتخابی موجود نبود";

  // مسیر اول: تاریخچه کامل نماد؛ اگر TSETMC آن را برگرداند، سریع‌ترین راه است.
  try {
    let listPromise = HISTORICAL_LIST_CACHE.get(String(insCode));
    if (!listPromise) {
      listPromise = (async () => {
        const response = await fetch(api + "ClosingPrice/GetClosingPriceDailyList/" + encodeURIComponent(insCode) + "/0", {
          headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" },
          cf: { cacheTtl: 0 },
          signal: AbortSignal.timeout(18000),
        });
        if (!response.ok) throw new Error("TSETMC list HTTP " + response.status);
        const payload = await response.json();
        return Array.isArray(payload && payload.closingPriceDaily) ? payload.closingPriceDaily : [];
      })();
      HISTORICAL_LIST_CACHE.set(String(insCode), listPromise);
    }
    const rows = await listPromise;
    const valid = rows
      .filter(row => String(row && row.dEven || "") <= target && Number(row && row.pClosing) > 0)
      .sort((x, y) => Number(y.dEven) - Number(x.dEven));
    if (valid.length) return { price: Number(valid[0].pClosing), date: String(valid[0].dEven) };
    lastError = rows.length ? "در تاریخچه نماد، قیمت قبل از تاریخ انتخابی پیدا نشد" : "فهرست تاریخچه نماد خالی بود";
  } catch (error) {
    HISTORICAL_LIST_CACHE.delete(String(insCode));
    lastError = String(error && error.message || error);
  }

  // مسیر دوم: تاریخ مشخص؛ در تعطیلی یا نبود معامله تا ۳۵ روز قبل جست‌وجو می‌شود.
  const base = new Date(isoDate + "T12:00:00Z");
  for (let back = 0; back <= 35; back++) {
    const day = new Date(base);
    day.setUTCDate(day.getUTCDate() - back);
    const ymd = day.toISOString().slice(0, 10).replace(/-/g, "");
    const url = api + "ClosingPrice/GetClosingPriceDaily/" + encodeURIComponent(insCode) + "/" + ymd;
    try {
      const response = await fetch(url, {
        headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" },
        cf: { cacheTtl: 0 },
        signal: AbortSignal.timeout(18000),
      });
      if (!response.ok) {
        lastError = "TSETMC HTTP " + response.status;
        if ([401, 403, 429].includes(response.status)) break;
        continue;
      }
      const payload = await response.json();
      const raw = payload && payload.closingPriceDaily;
      const item = Array.isArray(raw) ? raw[0] : raw;
      const price = Number(item && item.pClosing);
      if (Number.isFinite(price) && price > 0) return { price, date: ymd };
      lastError = "قیمت پایانی برای " + ymd + " ثبت نشده بود";
    } catch (error) {
      lastError = String(error && error.message || error);
      break;
    }
  }
  throw new Error(lastError);
}
async function fetchTsetmcHistoricalBatch(items) {
  if (!Array.isArray(items) || items.length > 25)
    return { quotes: [], error: "فهرست نمادها نامعتبر است (حداکثر ۲۵ نماد)." };
  const api = "https://cdn.tsetmc.com/api/";
  const results = new Array(items.length);
  async function fetchOne(item) {
    const symbol = String(item && item.symbol || "").trim().slice(0, 100);
    try {
      if (!symbol) throw new Error("نام نماد خالی است.");
      let insCode = CODE_CACHE.get(normTsetmc(symbol)) || null;
      if (!insCode) {
        insCode = await findInsCode(api, symbol);
        rememberCode(symbol, insCode);
      }
      const needFrom = item.needFrom !== false;
      const needTo = item.needTo !== false;
      const values = await Promise.all([
        needFrom ? fetchTsetmcHistoricalPrice(api, insCode, item.fromDate) : Promise.resolve({ price: 0, date: null }),
        needTo ? fetchTsetmcHistoricalPrice(api, insCode, item.toDate) : Promise.resolve({ price: 0, date: null }),
      ]);
      return { symbol, ok: true, insCode, from: values[0], to: values[1] };
    } catch (error) {
      return { symbol, ok: false, error: String(error && error.message || error).slice(0, 240) };
    }
  }
  for (let i = 0; i < items.length; i += 4) {
    const batch = await Promise.all(items.slice(i, i + 4).map(fetchOne));
    batch.forEach((value, j) => { results[i + j] = value; });
  }
  return { quotes: results };
}

/*
 * Session tokens for chunked price refresh: one Turnstile verification at the
 * start of a refresh, then the worker issues an HMAC-signed short-lived
 * session token so the following chunks need no new challenge.
 */
const SESSION_TTL_MS = 15 * 60 * 1000;
const SESSION_MAX_USES = 40;
const SESSION_USES = new Map();
async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function issueSessionToken(env) {
  const exp = Date.now() + SESSION_TTL_MS;
  const sig = await hmacHex(String(env.TURNSTILE_SECRET_KEY || ""), "price-session:" + exp);
  return exp + "." + sig;
}
async function verifySessionToken(env, token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return { ok: false };
  const exp = Number(parts[0]);
  if (!Number.isSafeInteger(exp) || exp < Date.now()) return { ok: false };
  const expected = await hmacHex(String(env.TURNSTILE_SECRET_KEY || ""), "price-session:" + exp);
  const given = parts[1];
  if (given.length !== expected.length || given !== expected) return { ok: false };
  if (SESSION_USES.size > 500) SESSION_USES.clear();
  const uses = (SESSION_USES.get(String(token)) || 0) + 1;
  SESSION_USES.set(String(token), uses);
  if (uses > SESSION_MAX_USES)
    return { ok: false, error: "Session usage limit reached. Start a new refresh.", status: 429 };
  return { ok: true };
}

function corsHeaders(origin, allowedOrigin) {
  return {
    "Access-Control-Allow-Origin": origin === allowedOrigin ? origin : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}
async function verifyTurnstile(request, env, token, allowedOrigin, timeoutMs = 8000) {
  if (!env.TURNSTILE_SECRET_KEY || typeof token !== "string" || !token)
    return { ok: false, error: "Security verification is not configured or token is missing.", status: 400 };

  const verification = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      secret: env.TURNSTILE_SECRET_KEY,
      response: token,
      remoteip: request.headers.get("CF-Connecting-IP") || "",
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!verification.ok)
    throw new Error("Turnstile siteverify HTTP " + verification.status);
  const verdict = await verification.json().catch(() => ({}));
  let expectedHostname = "";
  try { expectedHostname = new URL(allowedOrigin).hostname; } catch {}
  if (!verdict.success || (expectedHostname && verdict.hostname !== expectedHostname))
    return { ok: false, error: "Security verification failed. Please try again.", status: 403 };
  return { ok: true };
}
function utf8ToBase64(value) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function decodeBase64Utf8(value) {
  const binary = atob(String(value || "").replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const RAHAVARD_ASSETS = [
  { key: "silver", id: "35945", name: "گواهی سپرده پیوسته شمش نقره 999.9" },
  { key: "gold", id: "27501", name: "گواهی سپرده پیوسته شمش طلای +995" },
  { key: "bitumen", id: "44056", name: "گواهی سپرده پیوسته قیر" },
];

async function fetchRahavardAsset(asset) {
  const url = "https://rahavard365.com/api/v2/asset/" + asset.id + "/header";
  const response = await fetch(url, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0 (compatible; PortfolioPriceBot/1.0)",
    },
    cf: { cacheTtl: 0 },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Rahavard HTTP " + response.status);
  const data = await response.json();
  const trade = data && data.data && data.data.last_trade;
  const price = Number(trade && trade.real_close_price);
  if (!(price > 0)) throw new Error("Rahavard returned no valid real_close_price");
  return {
    id: asset.id,
    name: asset.name,
    ok: true,
    price,
    change: Number(trade.real_close_price_change || 0),
    changePercent: Number(trade.real_close_price_change_percent || 0),
    endDateTime: trade.end_date_time || null,
  };
}

async function writePriceFileToGitHub(path, content, token) {
  const api = "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + path;
  const headers = githubHeaders(token);
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = await fetch(api + "?ref=main&_ts=" + Date.now(), {
      headers, cache: "no-store",
    });
    let sha = null;
    if (head.ok) {
      const current = await head.json().catch(() => ({}));
      sha = current.sha || null;
    } else if (head.status !== 404 && head.status !== 409) {
      throw new Error("GitHub read " + path + " failed: HTTP " + head.status);
    }
    const body = {
      message: "به‌روزرسانی خودکار قیمت‌ها از ره‌آورد",
      branch: "main",
      content: utf8ToBase64(content),
    };
    if (sha) body.sha = sha;
    const put = await fetch(api, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
    if (put.ok) return;
    const detail = await put.text().catch(() => "");
    if ((put.status === 409 || put.status === 422) && attempt === 0) continue;
    throw new Error("GitHub write " + path + " failed: HTTP " + put.status + " " + detail.slice(0, 180));
  }
  throw new Error("GitHub write conflict for " + path);
}

async function runScheduledRahavardUpdate(env) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  if (token.length < 20 || token.length > 500) throw new Error("GITHUB_TOKEN is missing or malformed");

  const previousResponse = await fetch(
    "https://raw.githubusercontent.com/" + OWNER + "/" + REPO + "/main/prices.json?ts=" + Date.now(),
    { cf: { cacheTtl: 0 }, signal: AbortSignal.timeout(12000) }
  );
  if (!previousResponse.ok) throw new Error("Could not read previous prices.json: HTTP " + previousResponse.status);
  const previous = await previousResponse.json();
  const oldAssets = previous && previous.assets && typeof previous.assets === "object" ? previous.assets : {};
  const next = { ...previous, assets: { ...oldAssets } };
  const now = new Date().toISOString();
  let changed = false;
  const results = await Promise.all(RAHAVARD_ASSETS.map(async asset => {
    const old = oldAssets[asset.key] || { id: asset.id, name: asset.name };
    try {
      const fresh = await fetchRahavardAsset(asset);
      const isChanged = !old.price ||
        Number(old.price) !== fresh.price ||
        String(old.endDateTime || "") !== String(fresh.endDateTime || "");
      next.assets[asset.key] = {
        ...fresh,
        fetchedAt: isChanged ? now : (old.fetchedAt || old.checkedAt || now),
        checkedAt: now,
        ok: true,
        error: null,
      };
      if (isChanged) changed = true;
      return { key: asset.key, ok: true, price: fresh.price, changed: isChanged };
    } catch (error) {
      const message = String(error && error.message || error).slice(0, 180);
      next.assets[asset.key] = {
        ...old,
        id: old.id || asset.id,
        name: old.name || asset.name,
        ok: false,
        checkedAt: now,
        error: message,
      };
      return { key: asset.key, ok: false, error: message };
    }
  }));

  // updatedAt remains the time of the latest price-data change.
  // lastCheckedAt records the latest scheduled check, even when prices are unchanged.
  if (changed || !previous.updatedAt) next.updatedAt = now;
  next.lastCheckedAt = now;
  next.lastCheckOk = results.every(result => result.ok);
  next.lastCheckResults = results;

  const pretty = JSON.stringify(next, null, 2);
  // One small JSON commit per scheduled check keeps monitoring current without
  // creating a second commit for the legacy JavaScript fallback on every run.
  await writePriceFileToGitHub("prices.json", pretty + "\n", token);

  // Keep the legacy fallback in sync only when an actual quote changed.
  if (changed) {
    await writePriceFileToGitHub(
      "prices.js",
      "// Auto-generated — do not edit manually\nwindow.__PRICES__ = " + pretty + ";\n",
      token
    );
  }
  console.log("Rahavard scheduled check completed", JSON.stringify({
    checkedAt: now, changed, ok: next.lastCheckOk, results
  }));
  return { ok: next.lastCheckOk, changed, results, lastCheckedAt: now };
}

function githubHeaders(token) {
  return {
    "Accept": "application/vnd.github+json",
    "Authorization": `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "option-portfolio-cloud-sync",
  };
}
async function syncPortfolio(body, env) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  const payload = body.payload;
  if (token.length < 20 || token.length > 500)
    return { ok: false, status: 500, error: "Worker secret GITHUB_TOKEN is missing or malformed." };
  if (!payload || payload.app !== "portfolio-pie" || payload.cloud !== 1 ||
      !payload.data || !Array.isArray(payload.data.assets) ||
      typeof payload.updatedAt !== "string")
    return { ok: false, status: 400, error: "The portfolio payload has an invalid structure." };
  const serialized = JSON.stringify(payload, null, 2);
  if (serialized.length > 700000)
    return { ok: false, status: 413, error: "The portfolio file is too large to upload." };
  const api = "https://api.github.com/repos/reza681/option1/contents/portfolio.json";
  const headers = githubHeaders(token);
  for (let attempt = 0; attempt < 2; attempt++) {
    let sha = null;
    const head = await fetch(api + "?ref=main&_ts=" + Date.now(), { headers, cache: "no-store" });
    if (head.ok) {
      const current = await head.json().catch(() => ({}));
      sha = current.sha || null;
    } else if (head.status !== 404 && head.status !== 409) {
      const detail = await head.text().catch(() => "");
      return { ok: false, status: head.status,
        error: head.status === 401 ? "GitHub token is invalid or expired." :
          head.status === 403 ? "GitHub denied access. The token needs Contents: Read and write on reza681/option1." :
          "Could not read the current portfolio file.", detail: detail.slice(0, 300) };
    }
    const putBody = {
      message: "به‌روزرسانی پورتفوی — " + new Date().toLocaleString("fa-IR", { hour12: false }),
      branch: "main", content: utf8ToBase64(serialized)
    };
    if (sha) putBody.sha = sha;
    const put = await fetch(api, { method: "PUT", headers, body: JSON.stringify(putBody) });
    if (put.ok) {
      const result = await put.json().catch(() => ({}));
      return { ok: true, status: put.status, commit: result.commit?.sha || null };
    }
    const detail = await put.text().catch(() => "");
    if (put.status === 409 && attempt === 0) continue;
    return { ok: false, status: put.status,
      error: put.status === 401 ? "GitHub token is invalid or expired." :
        put.status === 403 ? "GitHub denied writing. The token needs Contents: Read and write on reza681/option1." :
        put.status === 404 ? "Repository or portfolio.json not found for this token." :
        put.status === 422 ? "GitHub rejected the portfolio file update (422)." :
        "GitHub rejected the portfolio update.", detail: detail.slice(0, 300) };
  }
  return { ok: false, status: 409, error: "The portfolio file changed during upload. Please try again." };
}

async function syncAlgorithmUnit(body, env) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  const payload = body.payload;
  if (token.length < 20 || token.length > 500)
    return { ok: false, status: 500, error: "Worker secret GITHUB_TOKEN is missing or malformed." };
  if (!payload || payload.app !== "algorithm-unit" || payload.cloud !== 1 ||
      !payload.data || !Array.isArray(payload.data.trades) ||
      typeof payload.updatedAt !== "string")
    return { ok: false, status: 400, error: "The algorithm-unit payload has an invalid structure." };
  if (payload.data.trades.length > 30000)
    return { ok: false, status: 413, error: "Too many transactions in the algorithm-unit file." };

  const serialized = JSON.stringify(payload, null, 2);
  if (serialized.length > 700000)
    return { ok: false, status: 413, error: "The algorithm-unit file is too large to upload." };

  const api = "https://api.github.com/repos/reza681/option1/contents/algorithm-unit.json";
  const headers = githubHeaders(token);
  for (let attempt = 0; attempt < 2; attempt++) {
    let sha = null;
    const head = await fetch(api + "?ref=main&_ts=" + Date.now(), { headers, cache: "no-store" });
    let currentExists = false;
    if (head.ok) {
      const current = await head.json().catch(() => ({}));
      sha = current.sha || null;
      currentExists = !!sha;
      let currentUpdatedAt = "";
      try {
        const existing = JSON.parse(decodeBase64Utf8(current.content || ""));
        if (existing && existing.app === "algorithm-unit") currentUpdatedAt = String(existing.updatedAt || "");
      } catch {}
      const expectedUpdatedAt = body.expectedCloudUpdatedAt ? String(body.expectedCloudUpdatedAt) : "";
      if (currentUpdatedAt !== expectedUpdatedAt) {
        return { ok: false, status: 409, error: "A newer cloud version exists. Download it before uploading your changes." };
      }
    } else if (head.status === 404) {
      const expectedUpdatedAt = body.expectedCloudUpdatedAt ? String(body.expectedCloudUpdatedAt) : "";
      if (expectedUpdatedAt) {
        return { ok: false, status: 409, error: "The cloud file changed or was removed. Refresh before uploading." };
      }
    } else {
      const detail = await head.text().catch(() => "");
      return {
        ok: false,
        status: head.status,
        error: head.status === 401 ? "GitHub token is invalid or expired." :
          head.status === 403 ? "GitHub denied access. The token needs Contents: Read and write on reza681/option1." :
          "Could not read the current algorithm-unit file.",
        detail: detail.slice(0, 300),
      };
    }

    const putBody = {
      message: "همگام‌سازی معاملات واحد الگوریتم — " + new Date().toLocaleString("fa-IR", { hour12: false }),
      branch: "main",
      content: utf8ToBase64(serialized),
    };
    if (sha) putBody.sha = sha;

    const put = await fetch(api, {
      method: "PUT",
      headers,
      body: JSON.stringify(putBody),
    });
    if (put.ok) {
      const result = await put.json().catch(() => ({}));
      return { ok: true, status: put.status, commit: result.commit?.sha || null };
    }
    const detail = await put.text().catch(() => "");
    if (put.status === 409 && attempt === 0) continue;
    let message = "GitHub rejected the algorithm-unit cloud update.";
    if (put.status === 401) message = "GitHub token is invalid or expired.";
    else if (put.status === 403) message = "GitHub denied writing. The token needs Contents: Read and write on reza681/option1.";
    else if (put.status === 404) message = "Repository or algorithm-unit.json not found for this token.";
    else if (put.status === 409) message = "The cloud file changed during upload. Please try again.";
    else if (put.status === 422) message = "GitHub rejected the algorithm-unit file update (422).";
    return { ok: false, status: put.status, error: message, detail: detail.slice(0, 300) };
  }
  return { ok: false, status: 409, error: "The algorithm-unit cloud file changed during upload. Please try again." };
}

async function syncPositions(body, env) {
  // Reuse the server-side secret already used by the price workflow; never accept a GitHub token from the browser.
  const token = String(env.GITHUB_TOKEN || "").trim();
  const payload = body.payload;
  if (token.length < 20 || token.length > 500)
    return { ok: false, status: 500, error: "Worker secret GITHUB_TOKEN is missing or malformed." };
  if (!payload || payload.app !== "option-strategy-panel" || !payload.data ||
      !Array.isArray(payload.data.positions) || !Array.isArray(payload.data.closedStrategies))
    return { ok: false, status: 400, error: "The positions payload has an invalid structure." };

  const serialized = JSON.stringify(payload, null, 2);
  if (serialized.length > 700000)
    return { ok: false, status: 413, error: "The positions file is too large to upload." };

  const headers = githubHeaders(token);
  for (let attempt = 0; attempt < 2; attempt++) {
    let sha = null;
    const head = await fetch(POSITIONS_API + "?ref=main&_ts=" + Date.now(), {
      headers, cache: "no-store",
    });
    if (head.ok) {
      const current = await head.json().catch(() => ({}));
      sha = current.sha || null;
    } else if (head.status !== 404 && head.status !== 409) {
      const detail = await head.text().catch(() => "");
      return {
        ok: false,
        status: head.status,
        error: head.status === 401 ? "GitHub token is invalid or expired." :
          head.status === 403 ? "GitHub denied access. The token needs Contents: Read and write on reza681/option1." :
          head.status === 404 ? "Repository or data.json not found." : "Could not read the current cloud file.",
        detail: detail.slice(0, 300),
      };
    }

    const putBody = {
      message: "به‌روزرسانی موقعیت‌ها — " + new Date().toLocaleString("fa-IR", { hour12: false }),
      branch: "main",
      content: utf8ToBase64(serialized),
    };
    if (sha) putBody.sha = sha;

    const put = await fetch(POSITIONS_API, {
      method: "PUT",
      headers,
      body: JSON.stringify(putBody),
    });
    if (put.ok) {
      const result = await put.json().catch(() => ({}));
      return { ok: true, status: put.status, commit: result.commit?.sha || null };
    }
    const detail = await put.text().catch(() => "");
    if (put.status === 409 && attempt === 0) continue;
    let message = "GitHub rejected the cloud update.";
    if (put.status === 401) message = "GitHub token is invalid or expired.";
    else if (put.status === 403) message = "GitHub denied writing. The token needs Contents: Read and write on reza681/option1.";
    else if (put.status === 404) message = "Repository or data.json not found for this token.";
    else if (put.status === 409) message = "The cloud file changed during upload. Please try again.";
    else if (put.status === 422) message = "GitHub rejected the file update (422). Check token permissions and file SHA.";
    return { ok: false, status: put.status, error: message, detail: detail.slice(0, 300) };
  }
  return { ok: false, status: 409, error: "Cloud update conflicted twice. Please try again." };
}

const TGJU_NEWS_KV_KEY = "latest:v1";
const TGJU_NEWS_REFRESH_LOCK_KEY = "refresh-lock:v1";
const TGJU_NEWS_API = "https://api.tgju.org/v1/news/list?count=50";

function findTgjuNewsRows(payload) {
  const queue = [payload];
  const seen = new Set();
  const preferred = ["response", "items", "data", "news", "list", "results", "result"];
  while (queue.length) {
    const node = queue.shift();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      const rows = node.filter(item => item && typeof item === "object" && !Array.isArray(item) &&
        ["title", "name", "fa_title", "headline", "news_title", "subject", "title_fa"]
          .some(key => typeof item[key] === "string" && item[key].trim()));
      if (rows.length) return rows;
      for (const item of node) if (item && typeof item === "object") queue.push(item);
      continue;
    }
    const keys = [...preferred.filter(key => Object.prototype.hasOwnProperty.call(node, key)),
      ...Object.keys(node).filter(key => !preferred.includes(key))];
    for (let i = keys.length - 1; i >= 0; i--) {
      const value = node[keys[i]];
      if (value && typeof value === "object") queue.unshift(value);
    }
  }
  return [];
}

function normalizeTgjuNews(payload) {
  const rows = findTgjuNewsRows(payload);
  const seen = new Set();
  const news = [];
  for (const item of rows) {
    const title = String(item.title || item.name || item.fa_title || item.headline ||
      item.news_title || item.subject || item.title_fa || "").trim().replace(/\s+/g, " ").slice(0, 300);
    if (!title) continue;
    const rawUrl = String(item.url || item.link || item.permalink || item.href || "").trim();
    let url = "";
    try {
      if (rawUrl) {
        const parsed = new URL(rawUrl, "https://www.tgju.org");
        if (parsed.protocol === "https:" &&
          (parsed.hostname === "tgju.org" || parsed.hostname.endsWith(".tgju.org"))) url = parsed.href;
      }
    } catch {}
    const id = String(item.id || item.news_id || item.mid || "");
    const key = id || url || title;
    if (seen.has(key)) continue;
    seen.add(key);
    const publishedAt = item.publish_at || item.published_at || item.date || item.created_at || item.publishedAt || null;
    news.push({ id, title, url, publishedAt });
  }
  news.sort((a, b) => {
    const ta = Date.parse(a.publishedAt || "");
    const tb = Date.parse(b.publishedAt || "");
    if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
    if (Number.isFinite(ta)) return -1;
    if (Number.isFinite(tb)) return 1;
    return 0;
  });
  return news.slice(0, 50);
}

async function refreshAndStoreTgjuNews(env) {
  if (!env.TGJU_NEWS_KV) throw new Error("TGJU_NEWS_KV binding is not configured");
  const upstream = await fetch(TGJU_NEWS_API, {
    headers: {
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8",
      "Origin": "https://www.tgju.org",
      "Referer": "https://www.tgju.org/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
    },
    cf: { cacheTtl: 0 },
    signal: AbortSignal.timeout(15000),
  });
  if (!upstream.ok) throw new Error("TGJU news HTTP " + upstream.status);
  const payload = await upstream.json();
  const news = normalizeTgjuNews(payload);
  if (!news.length) throw new Error("TGJU returned no parsable news headlines; keeping the previous cache");
  const snapshot = {
    news,
    source: "TGJU",
    fetchedAt: new Date().toISOString(),
    count: news.length,
  };
  await env.TGJU_NEWS_KV.put(TGJU_NEWS_KV_KEY, JSON.stringify(snapshot), {
    expirationTtl: 7 * 24 * 60 * 60,
  });
  console.log("TGJU news cache refreshed", JSON.stringify({ count: news.length, fetchedAt: snapshot.fetchedAt }));
  return snapshot;
}


const SMART_MONEY_MARKET_KV_KEY = "smart-money:market:v1";
const SMART_MONEY_HISTORY_KV_KEY = "smart-money:history-indicators:v1";
const SMART_MONEY_MARKET_SOURCE = "TSETMC ClientType/GetClientTypeAll + ClosingPrice/GetMarketWatch";
const SMART_MONEY_HISTORY_BATCH_SIZE = 16;
const SMART_MONEY_HISTORY_REFRESH_MS = 20 * 60 * 60 * 1000;

function smartMoneyFirst(row, keys, fallback = null) {
  if (!row || typeof row !== "object") return fallback;
  for (const key of keys) {
    const value = row[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  const normalizedKeys = new Set(keys.map(key => String(key).toLowerCase()));
  for (const [key, value] of Object.entries(row)) {
    if (normalizedKeys.has(String(key).toLowerCase()) &&
        value !== undefined && value !== null && value !== "") return value;
  }
  return fallback;
}
function smartMoneyNumber(value, fallback = 0) {
  const normalized = typeof value === "string" ? value.replace(/[\\s,٬]/g, "") : value;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : fallback;
}
function smartMoneyDate(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return /^\d{8}$/.test(digits) && Number(digits) >= 19000101 && Number(digits) <= 29991231
    ? digits : "";
}
function smartMoneyAverage(rows, key, count) {
  const values = rows.slice(-count).map(row => smartMoneyNumber(row[key], 0)).filter(value => value > 0);
  return values.length === count ? values.reduce((sum, value) => sum + value, 0) / count : null;
}
function smartMoneyEma(values, period) {
  if (values.length < period) return [];
  const alpha = 2 / (period + 1);
  const result = new Array(values.length).fill(null);
  let ema = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[period - 1] = ema;
  for (let index = period; index < values.length; index++) {
    ema = values[index] * alpha + ema * (1 - alpha);
    result[index] = ema;
  }
  return result;
}
function calculateSmartMoneyHistoryIndicators(rawRows, marketDate) {
  if (!Array.isArray(rawRows)) return null;
  const rows = rawRows.map(row => ({
    date: smartMoneyDate(smartMoneyFirst(row, ["dEven", "deven", "date"], "")),
    close: smartMoneyNumber(smartMoneyFirst(row, ["pClosing", "pc", "close"], 0), 0),
    last: smartMoneyNumber(smartMoneyFirst(row, ["pDrCotVal", "pl"], 0), 0),
    high: smartMoneyNumber(smartMoneyFirst(row, ["priceMax", "pMax", "high"], 0), 0),
    low: smartMoneyNumber(smartMoneyFirst(row, ["priceMin", "pMin", "low"], 0), 0),
    open: smartMoneyNumber(smartMoneyFirst(row, ["priceFirst", "pFirst", "pf", "open"], 0), 0),
    yesterday: smartMoneyNumber(smartMoneyFirst(row, ["priceYesterday", "py", "yesterday"], 0), 0),
    volume: smartMoneyNumber(smartMoneyFirst(row, ["qTotTran5J", "qTotTran", "volume"], 0), 0),
    value: smartMoneyNumber(smartMoneyFirst(row, ["qTotCap", "value"], 0), 0),
    count: smartMoneyNumber(smartMoneyFirst(row, ["zTotTran", "count", "tno"], 0), 0),
  })).filter(row => row.date && (row.close > 0 || row.last > 0))
    .sort((a, b) => a.date.localeCompare(b.date)).slice(-60);
  if (!rows.length) return null;

  const latest = rows[rows.length - 1];
  const result = { historyDate: latest.date, latestDailyDate: latest.date };
  const latestClose = latest.close > 0 ? latest.close : latest.last;
  const latestLast = latest.last > 0 ? latest.last : latestClose;
  for (const [key, value] of Object.entries({
    latestClose,
    latestLast,
    latestHigh: latest.high,
    latestLow: latest.low,
    latestOpen: latest.open,
    latestYesterday: latest.yesterday,
    latestVolume: latest.volume,
    latestValue: latest.value,
    latestCount: latest.count,
  })) {
    if (Number.isFinite(value) && value > 0) result[key] = value;
  }

  for (const period of [5, 20, 60]) {
    const average = smartMoneyAverage(rows, "close", period);
    if (average !== null) result["ma" + period] = Math.round(average * 100) / 100;
  }

  // The baseline must contain the 20 sessions before the measured market day.
  // If today's row has not yet been published, the previous sessions remain in the baseline.
  const baselineDate = marketDate || latest.date;
  const completedRows = rows.filter(row => row.date < baselineDate);
  const averageVolume20 = smartMoneyAverage(completedRows, "volume", 20);
  if (averageVolume20 !== null) result.averageVolume20 = Math.round(averageVolume20);

  const closes = rows.map(row => row.close > 0 ? row.close : row.last);
  const ema12 = smartMoneyEma(closes, 12);
  const ema26 = smartMoneyEma(closes, 26);
  const macdValues = closes.map((_, index) =>
    ema12[index] === null || ema26[index] === null ? null : ema12[index] - ema26[index]);
  const validMacd = macdValues.filter(value => value !== null);
  const signalValues = smartMoneyEma(validMacd, 9);
  const macd = validMacd[validMacd.length - 1];
  const macdSignal = signalValues[signalValues.length - 1];
  if (Number.isFinite(macd) && Number.isFinite(macdSignal)) {
    result.macd = Math.round(macd * 100) / 100;
    result.macdSignal = Math.round(macdSignal * 100) / 100;
    result.macdHistogram = Math.round((macd - macdSignal) * 100) / 100;
  }

  if (rows.length >= 52) {
    const range = period => {
      const recent = rows.slice(-period);
      const highs = recent.map(row => row.high).filter(value => value > 0);
      const lows = recent.map(row => row.low).filter(value => value > 0);
      return highs.length === period && lows.length === period
        ? { high: Math.max(...highs), low: Math.min(...lows) }
        : null;
    };
    const nine = range(9), twentySix = range(26), fiftyTwo = range(52);
    if (nine && twentySix && fiftyTwo) {
      result.tenkanSen = (nine.high + nine.low) / 2;
      result.kijunSen = (twentySix.high + twentySix.low) / 2;
      result.senkouSpanA = (result.tenkanSen + result.kijunSen) / 2;
      result.senkouSpanB = (fiftyTwo.high + fiftyTwo.low) / 2;
    }
  }
  return result;
}
function smartMoneyLatestMarketDate(marketDates, clientRows) {
  const dates = Array.isArray(marketDates) ? marketDates.slice() : [];
  for (const row of Array.isArray(clientRows) ? clientRows : []) {
    const date = smartMoneyDate(smartMoneyFirst(row, ["dEven", "deven", "date", "recDate"], ""));
    if (date) dates.push(date);
  }
  return dates.sort().pop() || "";
}
function smartMoneyHistoryMatchesMarket(quote, historical, marketDate) {
  const targetDate = smartMoneyDate(
    smartMoneyFirst(quote, ["marketDate"], "") || marketDate || ""
  );
  const historyDate = smartMoneyDate(
    smartMoneyFirst(historical, ["latestDailyDate", "historyDate"], "")
  );
  return Boolean(targetDate && historyDate && targetDate === historyDate);
}
async function refreshSmartMoneyHistoryIndicators(env, marketByCode, marketDate, metrics) {
  const storage = env.TGJU_NEWS_KV;
  const now = Date.now();
  let state;
  try {
    state = await storage.get(SMART_MONEY_HISTORY_KV_KEY, "json");
  } catch (error) {
    console.error("Could not read smart-money daily history cache:", String(error && error.message || error));
    return {};
  }
  if (!state || typeof state !== "object" || !state.indicators || typeof state.indicators !== "object")
    state = { cursor: 0, indicators: {} };

  const codes = Array.from(marketByCode.keys()).sort();
  if (!codes.length) return state.indicators;
  const start = Math.max(0, Math.trunc(Number(state.cursor) || 0)) % codes.length;
  const selected = [];
  let nextCursor = start;
  for (let offset = 0; offset < codes.length && selected.length < SMART_MONEY_HISTORY_BATCH_SIZE; offset++) {
    const index = (start + offset) % codes.length;
    const code = codes[index];
    const entry = state.indicators[code];
    const lastAttempt = Date.parse(entry && entry.checkedAt || "");
    const retryDelay = entry && entry.error ? 60 * 60 * 1000 : SMART_MONEY_HISTORY_REFRESH_MS;
    const missingDailySnapshot = entry && !entry.latestDailyDate && !entry.error;
    const newMarketSession = Boolean(marketDate && entry && entry.requestedMarketDate !== marketDate);
    const currentSessionDataPending = Boolean(
      marketDate && entry && entry.requestedMarketDate === marketDate &&
      entry.latestDailyDate !== marketDate && Number.isFinite(lastAttempt) &&
      now - lastAttempt >= 60 * 60 * 1000
    );
    if (!entry || missingDailySnapshot || newMarketSession || currentSessionDataPending ||
        !Number.isFinite(lastAttempt) || now - lastAttempt >= retryDelay) {
      selected.push(code);
      nextCursor = (index + 1) % codes.length;
    }
  }

  let succeeded = 0, failed = 0, nextIndex = 0;
  const workers = Array.from({ length: Math.min(8, selected.length) }, async () => {
    while (nextIndex < selected.length) {
      const code = selected[nextIndex++];
      try {
        const quote = marketByCode.get(code);
        const thresholdDate = smartMoneyDate(quote && quote.marketDate || marketDate);
        const [payload, thresholdPayload] = await Promise.all([
          fetchSmartMoneyTsetmcJson(
            "ClosingPrice/GetClosingPriceDailyList/" + encodeURIComponent(code) + "/0",
            "closingPriceDaily", 18000, metrics
          ),
          thresholdDate
            ? fetchSmartMoneyTsetmcJson(
                "MarketData/GetStaticThreshold/" + encodeURIComponent(code) + "/" + thresholdDate,
                "staticThreshold", 14000, metrics
              ).catch(error => {
                console.warn("TSETMC static thresholds unavailable for " + code + ":", String(error && error.message || error));
                return null;
              })
            : Promise.resolve(null),
        ]);
        const rows = payload.closingPriceDaily;
        if (!Array.isArray(rows) || rows.length < 20)
          throw new Error("TSETMC returned fewer than 20 historical sessions");
        const indicators = calculateSmartMoneyHistoryIndicators(rows, quote && quote.marketDate || marketDate);
        if (!indicators) throw new Error("TSETMC history contained no valid daily prices");

        const thresholdRows = thresholdPayload && Array.isArray(thresholdPayload.staticThreshold)
          ? thresholdPayload.staticThreshold : [];
        const latestThreshold = thresholdRows
          .filter(row => row && smartMoneyNumber(row.psGelStaMax) > 0 && smartMoneyNumber(row.psGelStaMin) > 0)
          .sort((a, b) => smartMoneyNumber(b.hEven) - smartMoneyNumber(a.hEven))[0];
        if (latestThreshold) {
          indicators.upperLimitIRR = smartMoneyNumber(latestThreshold.psGelStaMax);
          indicators.lowerLimitIRR = smartMoneyNumber(latestThreshold.psGelStaMin);
        } else {
          const previous = state.indicators[code] || {};
          if (Number(previous.upperLimitIRR) > 0) indicators.upperLimitIRR = previous.upperLimitIRR;
          if (Number(previous.lowerLimitIRR) > 0) indicators.lowerLimitIRR = previous.lowerLimitIRR;
        }
        state.indicators[code] = {
          ...indicators,
          requestedMarketDate: marketDate || entry && entry.requestedMarketDate || "",
          checkedAt: new Date().toISOString(),
          error: "",
        };
        succeeded++;
      } catch (error) {
        const previous = state.indicators[code] || {};
        state.indicators[code] = {
          ...previous,
          requestedMarketDate: marketDate || previous.requestedMarketDate || "",
          checkedAt: new Date().toISOString(),
          error: String(error && error.message || error).slice(0, 180),
        };
        failed++;
      }
    }
  });
  await Promise.all(workers);
  state.cursor = nextCursor;
  state.updatedAt = new Date().toISOString();
  try {
    await storage.put(SMART_MONEY_HISTORY_KV_KEY, JSON.stringify(state), {
      expirationTtl: 30 * 24 * 60 * 60,
    });
  } catch (error) {
    console.error("Could not store smart-money daily history cache:", String(error && error.message || error));
  }
  console.log("Smart-money daily history refresh", JSON.stringify({
    selected: selected.length,
    succeeded,
    failed,
    available: Object.values(state.indicators).filter(item => item && item.ma20).length,
    nextCursor,
  }));
  return state.indicators;
}
async function fetchSmartMoneyTsetmcJson(path, expectedKey, timeoutMs = 25000, metrics = null) {
  const hosts = ["https://cdn.tsetmc.com/api/"];
  const failures = [];
  for (const host of hosts) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(host + path, {
          headers: {
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8",
            "Origin": "https://www.tsetmc.com",
            "Referer": "https://www.tsetmc.com/",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
          },
          cf: { cacheTtl: 0 },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) throw new Error("TSETMC HTTP " + response.status);
        const responseBytes = await response.arrayBuffer();
        const parseStarted = performance.now();
        const responseText = new TextDecoder().decode(responseBytes);
        const payload = JSON.parse(responseText);
        if (metrics) metrics.jsonParseMs += performance.now() - parseStarted;
        if (!payload || payload[expectedKey] === undefined || payload[expectedKey] === null)
          throw new Error("TSETMC response key missing: " + expectedKey);
        return payload;
      } catch (error) {
        failures.push(host + String(error && error.message || error));
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 900));
      }
    }
  }
  throw new Error("TSETMC request failed: " + failures.join(" | ").slice(-900));
}
async function buildSmartMoneyMarketSnapshot(env) {
  const metrics = { jsonParseMs: 0 };
  const marketPath = "ClosingPrice/GetMarketWatch?market=0&industrialGroup=" +
    "&paperTypes%5B0%5D=1&paperTypes%5B1%5D=2&paperTypes%5B2%5D=3" +
    "&paperTypes%5B3%5D=4&paperTypes%5B4%5D=5&paperTypes%5B5%5D=6" +
    "&paperTypes%5B6%5D=7&paperTypes%5B7%5D=8&paperTypes%5B8%5D=9" +
    "&showTraded=false&withBestLimits=false&hEven=0&RefID=0";
  const [marketPayload, clientPayload] = await Promise.all([
    fetchSmartMoneyTsetmcJson(marketPath, "marketwatch", 30000, metrics),
    fetchSmartMoneyTsetmcJson("ClientType/GetClientTypeAll", "clientTypeAllDto", 30000, metrics),
  ]);
  const marketRows = marketPayload.marketwatch;
  const clientRows = clientPayload.clientTypeAllDto;
  if (!Array.isArray(marketRows) || marketRows.length < 500)
    throw new Error("TSETMC market watch returned too few instruments");
  if (!Array.isArray(clientRows) || clientRows.length < 500)
    throw new Error("TSETMC client-type data returned too few rows");

  const marketByCode = new Map();
  const marketDates = [];
  for (const raw of marketRows) {
    if (!raw || typeof raw !== "object") continue;
    const nested = raw.instrument && typeof raw.instrument === "object" ? raw.instrument : {};
    const code = String(smartMoneyFirst(raw, ["insCode", "inscode"],
      smartMoneyFirst(nested, ["insCode", "inscode"], "")) || "");
    if (!code) continue;
    const symbol = String(smartMoneyFirst(raw,
      ["lva", "lVal18AFC", "l18", "lVal18", "symbol", "symbolName"],
      smartMoneyFirst(nested, ["lva", "lVal18AFC", "l18", "lVal18", "symbol"], "")) || "").trim();
    if (!symbol) continue;
    const name = String(smartMoneyFirst(raw,
      ["lvc", "lVal30", "l30", "name", "companyName"],
      smartMoneyFirst(nested, ["lvc", "lVal30", "l30", "name"], "")) || "").trim();
    const marketNumber = (keys) => {
      for (const priceRow of [raw, nested]) {
        const value = smartMoneyFirst(priceRow, keys, null);
        const candidate = smartMoneyNumber(value, 0);
        if (candidate > 0) return candidate;
      }
      return null;
    };
    const lastPriceIRR = marketNumber(["pDrCotVal", "pl", "last"]);
    const closingPriceIRR = marketNumber(["pClosing", "pc", "close"]);
    const yesterdayPriceIRR = marketNumber(["priceYesterday", "py", "yesterday"]);
    const priceIRR = lastPriceIRR || closingPriceIRR || yesterdayPriceIRR ||
      marketNumber(["priceFirst", "pFirst", "pf", "open"]) || 0;
    const tradeVolumeShares = marketNumber(["qTotTran5J", "qTotTran", "volume", "tvol"]);
    const tradeValueIRR = marketNumber(["qTotCap", "value", "tval"]);
    const tradeCount = marketNumber(["zTotTran", "count", "tno"]);
    const lowPriceIRR = marketNumber(["priceMin", "pMin", "low", "pmin"]);
    const highPriceIRR = marketNumber(["priceMax", "pMax", "high", "pmax"]);
    const openPriceIRR = marketNumber(["priceFirst", "pFirst", "pf", "open"]);
    const priceChangePercent = closingPriceIRR > 0 && yesterdayPriceIRR > 0
      ? Math.round(((closingPriceIRR / yesterdayPriceIRR) - 1) * 10000) / 100
      : null;
    let marketDate = "";
    for (const dateRow of [raw, nested]) {
      for (const key of ["dEven", "deven", "recDate", "date"]) {
        marketDate = smartMoneyDate(dateRow[key]);
        if (marketDate) break;
      }
      if (marketDate) break;
    }
    if (marketDate) marketDates.push(marketDate);
    marketByCode.set(code, {
      symbol, name, priceIRR, marketDate,
      lastPriceIRR, closingPriceIRR, yesterdayPriceIRR,
      tradeVolumeShares, tradeValueIRR, tradeCount,
      lowPriceIRR, highPriceIRR, openPriceIRR, priceChangePercent,
    });
  }

  const marketDate = smartMoneyLatestMarketDate(marketDates, clientRows);
  const historyIndicators = await refreshSmartMoneyHistoryIndicators(
    env, marketByCode, marketDate, metrics
  );
  const historyEntries = Object.values(historyIndicators).filter(item =>
    item && typeof item === "object" && (item.latestDailyDate || item.error || item.checkedAt)
  );
  const historyForMarketDateCount = historyEntries.filter(item =>
    marketDate && item.latestDailyDate === marketDate
  ).length;
  const historyErrorCount = historyEntries.filter(item => item.error).length;
  const calculationStarted = performance.now();
  const signals = [];
  let relativeVolumeCount = 0, pricePositionCount = 0, ma60Count = 0, macdCount = 0, ichimokuCount = 0, staticThresholdCount = 0;
  const clientDates = [];
  let missingMarketSymbols = 0;
  let missingPriceSymbols = 0;
  for (const client of clientRows) {
    if (!client || typeof client !== "object") continue;
    const code = String(smartMoneyFirst(client, ["insCode", "inscode"], "") || "");
    const quote = marketByCode.get(code);
    if (!code || !quote) { missingMarketSymbols++; continue; }
    const buyVolume = smartMoneyNumber(smartMoneyFirst(client,
      ["buy_I_Volume", "buyIVolume", "buy_n_volume"], 0));
    const sellVolume = smartMoneyNumber(smartMoneyFirst(client,
      ["sell_I_Volume", "sellIVolume", "sell_n_volume"], 0));
    const legalBuyVolume = smartMoneyNumber(smartMoneyFirst(client,
      ["buy_N_Volume", "buyNVolume", "buy_n_volume"], 0));
    const legalSellVolume = smartMoneyNumber(smartMoneyFirst(client,
      ["sell_N_Volume", "sellNVolume", "sell_n_volume"], 0));
    const realNetBuyVolume = buyVolume - sellVolume;
    const legalNetBuyVolume = legalBuyVolume - legalSellVolume;
    const buyCount = Math.trunc(smartMoneyNumber(smartMoneyFirst(client,
      ["buy_CountI", "buy_I_Count", "buyCountI"], 0)));
    const sellCount = Math.trunc(smartMoneyNumber(smartMoneyFirst(client,
      ["sell_CountI", "sell_I_Count", "sellCountI"], 0)));
    const historical = historyIndicators[code] || {};
    const historyMatchesMarket = smartMoneyHistoryMatchesMarket(quote, historical, marketDate);
    const historyForToday = historyMatchesMarket ? historical : {};
    const historyCloseIRR = smartMoneyNumber(historyForToday.latestClose);
    const historyLastIRR = smartMoneyNumber(historyForToday.latestLast);
    const priceIRR = smartMoneyNumber(quote.lastPriceIRR) ||
      smartMoneyNumber(quote.closingPriceIRR) || historyLastIRR || historyCloseIRR ||
      smartMoneyNumber(quote.priceIRR);
    if (!(priceIRR > 0)) { missingPriceSymbols++; continue; }

    const buyValueRaw = smartMoneyFirst(client, ["buy_I_Value", "buyIValue"], null);
    const sellValueRaw = smartMoneyFirst(client, ["sell_I_Value", "sellIValue"], null);
    let buyValueIRR = buyValueRaw !== null ? smartMoneyNumber(buyValueRaw) : buyVolume * priceIRR;
    let sellValueIRR = sellValueRaw !== null ? smartMoneyNumber(sellValueRaw) : sellVolume * priceIRR;
    if (!(buyValueIRR > 0) && buyVolume > 0) buyValueIRR = buyVolume * priceIRR;
    if (!(sellValueIRR > 0) && sellVolume > 0) sellValueIRR = sellVolume * priceIRR;

    const netValueToman = (buyValueIRR - sellValueIRR) / 10;
    const totalRealValue = (buyValueIRR + sellValueIRR) / 10;
    const flowPercent = totalRealValue > 0 ? netValueToman / totalRealValue * 100 : 0;
    const buyerAverage = buyCount > 0 ? buyVolume / buyCount : null;
    const sellerAverage = sellCount > 0 ? sellVolume / sellCount : null;
    const buyerPower = buyerAverage !== null && sellerAverage > 0 ? buyerAverage / sellerAverage : null;
    const direction = netValueToman > 0 ? "inflow" : netValueToman < 0 ? "outflow" : "neutral";
    const directionLabel = direction === "inflow" ? "ورود پول حقیقی" :
      direction === "outflow" ? "خروج پول حقیقی" : "متعادل";

    const clientDate = smartMoneyDate(smartMoneyFirst(client, ["dEven", "deven", "date", "recDate"], ""));
    if (clientDate) clientDates.push(clientDate);
    if (!(buyVolume || sellVolume || buyCount || sellCount)) continue;
    const currentLastPriceIRR = quote.lastPriceIRR || historyLastIRR || historyCloseIRR || null;
    const currentClosingPriceIRR = quote.closingPriceIRR || historyCloseIRR || null;
    const currentTradeVolumeShares = quote.tradeVolumeShares || historyForToday.latestVolume || null;
    const currentTradeValueIRR = quote.tradeValueIRR || historyForToday.latestValue || null;
    const currentTradeCount = quote.tradeCount || historyForToday.latestCount || null;
    const currentLowPriceIRR = quote.lowPriceIRR || historyForToday.latestLow || null;
    const currentHighPriceIRR = quote.highPriceIRR || historyForToday.latestHigh || null;
    const currentOpenPriceIRR = quote.openPriceIRR || historyForToday.latestOpen || null;
    const currentYesterdayPriceIRR = quote.yesterdayPriceIRR || historyForToday.latestYesterday || null;
    const currentPriceChangePercent = quote.priceChangePercent !== null && quote.priceChangePercent !== undefined
      ? quote.priceChangePercent
      : currentClosingPriceIRR > 0 && currentYesterdayPriceIRR > 0
        ? Math.round(((currentClosingPriceIRR / currentYesterdayPriceIRR) - 1) * 10000) / 100
        : null;
    const signal = {
      symbol: quote.symbol,
      name: quote.name,
      buyCount,
      sellCount,
      netFlowToman: Math.round(netValueToman),
      flowPercent: Math.round(flowPercent * 100) / 100,
      buyerPower: buyerPower !== null && Number.isFinite(buyerPower)
        ? Math.round(buyerPower * 1000) / 1000 : null,
      buyValueToman: Math.round(buyValueIRR / 10),
      sellValueToman: Math.round(sellValueIRR / 10),
      realNetBuyVolume,
      legalNetBuyVolume,
      buyPerCapitaToman: buyCount > 0 ? Math.round((buyValueIRR / 10) / buyCount) : null,
      sellPerCapitaToman: sellCount > 0 ? Math.round((sellValueIRR / 10) / sellCount) : null,
      lastPriceIRR: currentLastPriceIRR,
      closingPriceIRR: currentClosingPriceIRR,
      yesterdayPriceIRR: currentYesterdayPriceIRR,
      priceChangePercent: currentPriceChangePercent,
      tradeVolumeShares: currentTradeVolumeShares,
      tradeValueToman: currentTradeValueIRR ? Math.round(currentTradeValueIRR / 10) : null,
      tradeCount: currentTradeCount,
      lowPriceIRR: currentLowPriceIRR,
      highPriceIRR: currentHighPriceIRR,
      openPriceIRR: currentOpenPriceIRR,
      technicalDataDate: quote.marketDate || marketDate || historical.latestDailyDate || null,
      direction,
      directionLabel,
    };
    for (const key of [
      "ma5", "ma20", "ma60", "macd", "macdSignal", "macdHistogram",
      "tenkanSen", "kijunSen", "senkouSpanA", "senkouSpanB",
      "upperLimitIRR", "lowerLimitIRR",
    ]) {
      if (Number.isFinite(Number(historical[key]))) signal[key] = historical[key];
    }
    const currentVolume = smartMoneyNumber(currentTradeVolumeShares);
    if (Number(historical.averageVolume20) > 0 && currentVolume > 0)
      signal.relativeVolume = Math.round((currentVolume / historical.averageVolume20) * 100) / 100;
    if (signal.relativeVolume !== undefined) {
      signal.relativeVolumeDate = quote.marketDate || marketDate || historical.latestDailyDate || null;
      relativeVolumeCount++;
    }
    const dailyRange = Number(currentHighPriceIRR) - Number(currentLowPriceIRR);
    const priceForPosition = Number(currentLastPriceIRR) > 0
      ? Number(currentLastPriceIRR) : Number(currentClosingPriceIRR);
    if (dailyRange > 0 && priceForPosition > 0) {
      signal.pricePosition = Math.max(0, Math.min(1,
        (priceForPosition - Number(currentLowPriceIRR)) / dailyRange));
      signal.pricePositionDate = quote.marketDate || marketDate || historical.latestDailyDate || null;
      pricePositionCount++;
    }
    if (signal.upperLimitIRR > 0 && signal.lowerLimitIRR > 0) staticThresholdCount++;
    if (signal.ma60 !== undefined) ma60Count++;
    if (signal.macdHistogram !== undefined) macdCount++;
    if (signal.senkouSpanB !== undefined) ichimokuCount++;
    signals.push(signal);
  }

  if (signals.length < 500)
    throw new Error("TSETMC matched fewer than 500 usable symbols; previous snapshot retained");
  signals.sort((a, b) => Math.abs(b.netFlowToman) - Math.abs(a.netFlowToman));
  let snapshotMarketDate = [...marketDates, ...clientDates].sort().pop() || marketDate;
  const inflows = signals.filter(row => row.direction === "inflow");
  const outflows = signals.filter(row => row.direction === "outflow");
  const neutrals = signals.filter(row => row.direction === "neutral");
  const calculationMs = performance.now() - calculationStarted;
  const cpuEstimateMs = metrics.jsonParseMs + calculationMs;
  console.log("Smart-money CPU-stage timing", JSON.stringify({
    jsonParseMs: Math.round(metrics.jsonParseMs * 100) / 100,
    calculationMs: Math.round(calculationMs * 100) / 100,
    combinedEstimateMs: Math.round(cpuEstimateMs * 100) / 100,
    marketRows: marketRows.length,
    clientRows: clientRows.length,
    signals: signals.length,
  }));
  if (!marketDate) {
    try {
      const firstCode = marketByCode.keys().next().value;
      if (firstCode) {
        const quotePayload = await fetchSmartMoneyTsetmcJson(
          "ClosingPrice/GetClosingPriceInfo/" + encodeURIComponent(firstCode),
          "closingPriceInfo", 15000, metrics
        );
        const info = quotePayload.closingPriceInfo || {};
        snapshotMarketDate = smartMoneyDate(smartMoneyFirst(info, ["dEven", "deven", "recDate"], ""));
      }
    } catch (error) {
      console.warn("Smart-money market date fallback failed:", String(error && error.message || error));
    }
  }
  return {
    ok: true,
    mode: "market",
    source: SMART_MONEY_MARKET_SOURCE,
    fetchedAt: new Date().toISOString(),
    cpuEstimateMs: Math.round(cpuEstimateMs * 100) / 100,
    marketDate: snapshotMarketDate || "نامشخص",
    totalInstruments: marketByCode.size,
    matchedInstruments: signals.length,
    missingMarketSymbols,
    missingPriceSymbols,
    inflowCount: inflows.length,
    outflowCount: outflows.length,
    neutralCount: neutrals.length,
    totalNetFlowToman: Math.round(signals.reduce((sum, row) => sum + row.netFlowToman, 0)),
    technicalCoverage: {
      relativeVolume: relativeVolumeCount,
      pricePosition: pricePositionCount,
      movingAverages60: ma60Count,
      macd: macdCount,
      ichimoku: ichimokuCount,
      staticThresholds: staticThresholdCount,
      dailyHistoryStored: historyEntries.length,
      dailyHistoryForMarketDate: historyForMarketDateCount,
      dailyHistoryErrors: historyErrorCount,
      refreshBatchSize: SMART_MONEY_HISTORY_BATCH_SIZE,
    },
    signals,
    calculation: {
      direction: "خالص ارزش خرید حقیقی منهای ارزش فروش حقیقی",
      buyerPower: "میانگین حجم خرید هر کد حقیقی تقسیم بر میانگین حجم فروش هر کد حقیقی",
      estimatedValue: "در صورت نبود ارزش مستقیم در پاسخ TSETMC، حجم حقیقی در قیمت آخرین معامله/قیمت پایانی ضرب شده است.",
    },
    dataLimitations: {
      investorIdentity: false,
      exactTradeInitiator: false,
      reason: "این گزارش جریان خالص حقیقی‌ها را نشان می‌دهد و هویت اشخاص یا نیت سرمایه‌گذار را مشخص نمی‌کند.",
    },
  };
}
async function publishSmartMoneySnapshotToGitHub(snapshot, env) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  if (token.length < 20 || token.length > 500)
    throw new Error("GITHUB_TOKEN is missing or malformed for the smart-money GitHub mirror");
  const api = "https://api.github.com/repos/" + OWNER + "/" + REPO;
  const headers = githubHeaders(token);
  const serialized = JSON.stringify(snapshot);
  const call = async (url, method, body) => {
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const raw = await response.text().catch(() => "");
    let payload = {};
    try { payload = raw ? JSON.parse(raw) : {}; } catch {}
    if (!response.ok)
      throw new Error("GitHub " + method + " " + url.slice(api.length) +
        " failed: HTTP " + response.status + " " + String(payload.message || raw).slice(0, 220));
    return payload;
  };

  // Create a fresh root commit each time, so the data branch contains only the
  // latest snapshot instead of accumulating a 400 KB file every five minutes.
  const blob = await call(api + "/git/blobs", "POST", {
    content: serialized,
    encoding: "utf-8",
  });
  const tree = await call(api + "/git/trees", "POST", {
    tree: [{
      path: "smart-money-latest.json",
      mode: "100644",
      type: "blob",
      sha: blob.sha,
    }],
  });
  const commit = await call(api + "/git/commits", "POST", {
    message: "data: publish latest Cloudflare smart-money snapshot",
    tree: tree.sha,
    parents: [],
  });
  const refLookupUrl = api + "/git/ref/heads/smart-money-data";
  const refUpdateUrl = api + "/git/refs/heads/smart-money-data";
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await fetch(refLookupUrl, {
      headers,
      cf: { cacheTtl: 0 },
      signal: AbortSignal.timeout(10000),
    });
    if (current.status === 404) {
      try {
        await call(api + "/git/refs", "POST", {
          ref: "refs/heads/smart-money-data",
          sha: commit.sha,
        });
        return { branch: "smart-money-data", commit: commit.sha };
      } catch (error) {
        if (attempt === 0 && /HTTP 422|already exists/i.test(String(error))) continue;
        throw error;
      }
    }
    if (!current.ok)
      throw new Error("GitHub read smart-money-data branch failed: HTTP " + current.status);
    await call(refUpdateUrl, "PATCH", { sha: commit.sha, force: true });
    return { branch: "smart-money-data", commit: commit.sha };
  }
  throw new Error("Could not create or update the smart-money-data branch");
}

async function refreshAndStoreSmartMoneyMarket(env) {
  if (!env.TGJU_NEWS_KV)
    throw new Error("TGJU_NEWS_KV binding is not configured for the smart-money snapshot");
  const snapshot = await buildSmartMoneyMarketSnapshot(env);
  await env.TGJU_NEWS_KV.put(SMART_MONEY_MARKET_KV_KEY, JSON.stringify(snapshot), {
    expirationTtl: 14 * 24 * 60 * 60,
  });
  let githubMirror = null;
  try {
    githubMirror = await publishSmartMoneySnapshotToGitHub(snapshot, env);
  } catch (error) {
    // The KV snapshot remains available to the website even when GitHub's
    // optional mirror is temporarily unavailable (for example, token scope).
    console.error("Could not mirror smart-money snapshot to GitHub:", error);
  }
  console.log("Smart-money market snapshot stored", JSON.stringify({
    fetchedAt: snapshot.fetchedAt,
    marketDate: snapshot.marketDate,
    symbols: snapshot.matchedInstruments,
    inflow: snapshot.inflowCount,
    outflow: snapshot.outflowCount,
    githubMirror: githubMirror ? githubMirror.branch : "pending",
  }));
  return snapshot;
}

export default {
  async scheduled(controller, env, ctx) {
    const cronExpression = String(controller && controller.cron || "");
    // Run the market scan as a separate Cron invocation. This keeps its
    // TSETMC/GitHub subrequests separate from the existing portfolio price job.
    if (cronExpression === "*/5 * * * *") {
      ctx.waitUntil(
        refreshAndStoreSmartMoneyMarket(env).catch(error => {
          console.error("Scheduled smart-money market scan failed; keeping the previous snapshot:", error);
        })
      );
      return;
    }
    // The deployed Cloudflare Worker commonly has only the existing one-minute
    // Cron trigger. Keep that trigger compatible and run the market scan every
    // fifth minute from it, rather than silently requiring a second Cron entry.
    if (cronExpression && cronExpression !== "* * * * *") {
      console.warn("Ignoring unrecognized scheduled trigger:", cronExpression);
      return;
    }
    ctx.waitUntil(
      runScheduledRahavardUpdate(env).catch(error => {
        console.error("Scheduled Rahavard price update failed:", error);
      })
    );
    const scheduledAt = Number(controller && controller.scheduledTime) || Date.now();
    const scheduledMinute = new Date(scheduledAt).getUTCMinutes();
    if (scheduledMinute % 5 === 0) {
      ctx.waitUntil(
        refreshAndStoreSmartMoneyMarket(env).catch(error => {
          console.error("Scheduled smart-money market scan failed; keeping the previous snapshot:", error);
        })
      );
    }
    if (scheduledMinute % 10 === 0) {
      ctx.waitUntil(
        refreshAndStoreTgjuNews(env).catch(error => {
          console.error("Scheduled TGJU news refresh failed; keeping the last cached headlines:", error);
        })
      );
    }
    if (scheduledMinute % 10 === 0) {
      ctx.waitUntil(refreshAndStoreAlonews(env).catch(error => console.error("Scheduled AloNews refresh failed:", error)));
    }
  },
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = (env.ALLOWED_ORIGIN || "").replace(/\/$/, "");
    const cors = corsHeaders(origin, allowedOrigin);
    if (!allowedOrigin || origin !== allowedOrigin) return json({ error: "Origin is not allowed." }, 403, cors);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (request.method === "GET" && new URL(request.url).searchParams.get("action") === "smart-money-health") {
      return json({
        ok: true,
        service: "smart-money",
        build: "smart-money-cloudflare-cron-2026-12-16-r5",
        smartMoneyCronExpression: "* * * * *",
        smartMoneyIntervalMinutes: 5,
        historyBatchSize: SMART_MONEY_HISTORY_BATCH_SIZE,
        githubTokenConfigured: String(env.GITHUB_TOKEN || "").trim().length >= 20,
        turnstileConfigured: String(env.TURNSTILE_SECRET_KEY || "").trim().length >= 20,
        allowedOriginConfigured: !!allowedOrigin,
        smartMoneyStorageConfigured: !!env.TGJU_NEWS_KV,
        smartMoneyGitHubTokenPresent: String(env.GITHUB_TOKEN || "").trim().length >= 20,
      }, 200, cors);
    }

    if (request.method === "GET" && new URL(request.url).searchParams.get("action") === "smart-money-market-latest") {
      if (!env.TGJU_NEWS_KV)
        return json({ ok: false, error: "ذخیره‌ساز KV برای دادهٔ پول هوشمند متصل نیست." }, 503, cors);
      try {
        const snapshot = await env.TGJU_NEWS_KV.get(SMART_MONEY_MARKET_KV_KEY, "json");
        if (!snapshot || !snapshot.ok || !Array.isArray(snapshot.signals))
          return json({ ok: false, pending: true, error: "اولین اسکن خودکار بازار هنوز ذخیره نشده است." }, 202, cors);
        const fetchedAt = Date.parse(snapshot.fetchedAt || "");
        return new Response(JSON.stringify({
          ...snapshot,
          workerBuild: "smart-money-cloudflare-cron-2026-12-16-r5",
          smartMoneyCronExpression: "*/5 * * * *",
          historyBatchSize: SMART_MONEY_HISTORY_BATCH_SIZE,
          stale: !Number.isFinite(fetchedAt) || Date.now() - fetchedAt > 12 * 60 * 1000,
        }), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=30",
            ...cors,
          },
        });
      } catch (error) {
        console.error("Could not read smart-money KV snapshot:", error);
        return json({ ok: false, error: "خواندن snapshot پول هوشمند از KV ناموفق بود." }, 503, cors);
      }
    }

    if (request.method === "GET" && new URL(request.url).searchParams.get("action") === "smart-money-result") {
      const url = new URL(request.url);
      const requestId = String(url.searchParams.get("id") || "");
      if (!/^[a-f0-9-]{36}$/.test(requestId))
        return json({ ok: false, error: "شناسه درخواست نامعتبر است." }, 400, cors);
      try {
        const resultPath = "smart-money-results/" + requestId + ".json";
        const resultUrl = "https://raw.githubusercontent.com/reza681/option/main/" + resultPath + "?ts=" + Date.now();
        let result = null;
        const upstream = await fetch(resultUrl, {
          headers: { "Accept": "application/json", "User-Agent": "smart-money-result-proxy" },
          cf: { cacheTtl: 0 },
          signal: AbortSignal.timeout(9000),
        });
        if (upstream.ok) {
          result = await upstream.json();
        } else if (upstream.status === 404) {
          // Raw GitHub can briefly lag behind a successful Actions commit.
          // Confirm against the GitHub Contents API before telling the browser
          // that the job is still pending.
          const apiUrl = "https://api.github.com/repos/reza681/option/contents/" +
            resultPath + "?ref=main&_ts=" + Date.now();
          const apiResponse = await fetch(apiUrl, {
            headers: {
              "Accept": "application/vnd.github+json",
              "Authorization": "Bearer " + String(env.GITHUB_TOKEN || "").trim(),
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "portfolio-smart-money-result-proxy",
            },
            cf: { cacheTtl: 0 },
            signal: AbortSignal.timeout(9000),
          });
          if (apiResponse.status === 404)
            return json({ ok: false, pending: true, requestId }, 202, cors);
          if (!apiResponse.ok)
            return json({ ok: false, error: "خواندن نتیجه از GitHub API ناموفق بود: HTTP " + apiResponse.status }, 502, cors);
          const file = await apiResponse.json();
          if (file && file.encoding === "base64" && file.content) {
            result = JSON.parse(decodeBase64Utf8(file.content));
          } else if (file && typeof file.content === "string") {
            result = JSON.parse(file.content);
          }
        } else {
          return json({ ok: false, error: "خواندن نتیجه از مخزن ناموفق بود: HTTP " + upstream.status }, 502, cors);
        }
        if (!result || result.requestId !== requestId)
          return json({ ok: false, error: "شناسه نتیجه با درخواست مطابقت ندارد." }, 502, cors);
        return json(result, 200, cors);
      } catch (error) {
        console.error("Smart-money result read failed:", error);
        return json({ ok: false, error: "خطا در خواندن نتیجه: " + String(error && error.message || error).slice(0, 220) }, 502, cors);
      }
    }

    if (request.method === "GET" && new URL(request.url).searchParams.get("action") === "alonews-news") {
      try {
        if (!env.TGJU_NEWS_KV) return json({ news: [], status:"not-configured", message:"مخزن اخبار هنوز به Worker متصل نشده است." },200,cors);
        let snapshot = await env.TGJU_NEWS_KV.get(ALONEWS_KV_KEY,"json");
        const valid = snapshot && Array.isArray(snapshot.news) && snapshot.news.length;
        const fetchedAt = valid ? Date.parse(snapshot.fetchedAt || "") : NaN;
        if (!valid || !Number.isFinite(fetchedAt) || Date.now()-fetchedAt > 1200000) {
          const lock = await env.TGJU_NEWS_KV.get(ALONEWS_REFRESH_LOCK_KEY);
          if (!lock) {
            await env.TGJU_NEWS_KV.put(ALONEWS_REFRESH_LOCK_KEY,String(Date.now()),{expirationTtl:120});
            try { snapshot = await refreshAndStoreAlonews(env); } catch(error) { console.error("AloNews on-demand refresh failed:",error); }
          }
        }
        if (!snapshot || !Array.isArray(snapshot.news) || !snapshot.news.length) return json({news:[],status:"warming",message:"خبرهای الونیوز هنوز دریافت نشده‌اند؛ کمی بعد دوباره تلاش کنید."},200,cors);
        return new Response(JSON.stringify(snapshot),{status:200,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...cors}});
      } catch(error) {
        console.error("Could not read AloNews cache:",error);
        return json({news:[],status:"cache-error",message:"فعلاً امکان خواندن آرشیو اخبار الونیوز وجود ندارد."},200,cors);
      }
    }
    // Serve the stored snapshot. If it is missing/stale, one request seeds the cache.
    if (request.method === "GET" && new URL(request.url).searchParams.get("action") === "tgju-news") {
      try {
        if (!env.TGJU_NEWS_KV) {
          return json({ news: [], status: "not-configured", message: "مخزن اخبار هنوز به Worker متصل نشده است." }, 200, cors);
        }
        let snapshot = await env.TGJU_NEWS_KV.get(TGJU_NEWS_KV_KEY, "json");
        const hasNews = snapshot && Array.isArray(snapshot.news) && snapshot.news.length > 0;
        const fetchedAt = hasNews ? Date.parse(snapshot.fetchedAt || "") : NaN;
        const stale = !hasNews || !Number.isFinite(fetchedAt) || (Date.now() - fetchedAt > 20 * 60 * 1000);

        if (stale) {
          // KV is eventually consistent; this short lock prevents every Home visitor
          // from triggering a duplicate upstream request while the first one refreshes.
          const lock = await env.TGJU_NEWS_KV.get(TGJU_NEWS_REFRESH_LOCK_KEY);
          if (!lock) {
            await env.TGJU_NEWS_KV.put(TGJU_NEWS_REFRESH_LOCK_KEY, String(Date.now()), { expirationTtl: 120 });
            try {
              snapshot = await refreshAndStoreTgjuNews(env);
            } catch (refreshError) {
              console.error("On-demand TGJU cache seed failed:", refreshError);
              // Leave any previous snapshot untouched; the lock expires automatically.
            }
          }
        }

        if (!snapshot || !Array.isArray(snapshot.news) || !snapshot.news.length) {
          return json({
            news: [],
            status: "warming",
            message: "آرشیو خبرها هنوز خالی است؛ پس از اتصال KV و اجرای دریافت اولیه، خبرها نمایش داده می‌شوند."
          }, 200, cors);
        }
        return new Response(JSON.stringify(snapshot), {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...cors,
          },
        });
      } catch (error) {
        console.error("Could not read TGJU news cache:", error);
        return json({ news: [], status: "cache-error", message: "فعلاً امکان خواندن آرشیو اخبار وجود ندارد." }, 200, cors);
      }
    }
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON." }, 400, cors); }

    if (body?.action === "smart-money-trades" || body?.action === "smart-money-market") {
      let security;
      try {
        security = await verifyTurnstile(request, env, body?.turnstileToken, allowedOrigin, 8000);
      } catch (error) {
        console.error("Smart-money Turnstile verification timeout/failure:", error);
        return json({
          error: "تأیید امنیتی از سمت Cloudflare پاسخ نداد؛ دوباره تلاش کن.",
          stage: "turnstile",
          detail: String(error && error.message || error).slice(0, 180),
        }, 504, cors);
      }
      if (!security.ok) return json({ error: security.error, stage: "turnstile" }, security.status, cors);

      const marketScan = body?.action === "smart-money-market";
      const symbol = String(body?.symbol || "").trim().slice(0, 60);
      const thresholdToman = Number(body?.thresholdToman || 200000000);
      const windowMinutes = Number(body?.windowMinutes || 0);
      if (!marketScan && !symbol) return json({ error: "نام نماد را وارد کنید." }, 400, cors);
      if (!Number.isSafeInteger(thresholdToman) || thresholdToman < 1000000 || thresholdToman > 1000000000000)
        return json({ error: "آستانه ارزش معامله نامعتبر است." }, 400, cors);
      if (![0, 5, 15, 30, 60].includes(windowMinutes))
        return json({ error: "بازه زمانی انتخابی معتبر نیست." }, 400, cors);

      const token = String(env.GITHUB_TOKEN || "").trim();
      if (token.length < 20 || token.length > 500)
        return json({ error: "GITHUB_TOKEN در تنظیمات Worker موجود یا معتبر نیست." }, 500, cors);

      const requestId = crypto.randomUUID();
      const dispatchUrl = "https://api.github.com/repos/reza681/option/actions/workflows/smart-money.yml/dispatches";
      let upstream;
      try {
        upstream = await fetch(dispatchUrl, {
          method: "POST",
          headers: {
            "Accept": "application/vnd.github+json",
            "Authorization": "Bearer " + token,
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "portfolio-smart-money-worker",
          },
          body: JSON.stringify({
            ref: "main",
            inputs: {
              mode: marketScan ? "market" : "symbol",
              symbol: marketScan ? "" : symbol,
              threshold_toman: String(Math.round(thresholdToman)),
              window_minutes: String(windowMinutes),
              request_id: requestId,
            },
          }),
          signal: AbortSignal.timeout(10000),
        });
      } catch (error) {
        console.error("Smart-money GitHub dispatch timeout/failure:", error);
        return json({
          error: "ارتباط Worker با GitHub برای شروع پردازش برقرار نشد.",
          stage: "github-dispatch",
          detail: String(error && error.message || error).slice(0, 180),
        }, 504, cors);
      }

      if (upstream.status !== 204) {
        const detail = await upstream.text().catch(() => "");
        console.error("GitHub smart-money workflow dispatch failed:", upstream.status, detail.slice(0, 500));
        return json({
          error: "شروع پردازش در GitHub Actions ناموفق بود.",
          stage: "github-dispatch",
          detail: "HTTP " + upstream.status + " " + detail.slice(0, 220),
        }, 502, cors);
      }
      return json({ accepted: true, requestId, status: "queued", mode: marketScan ? "market" : "symbol" }, 202, cors);
    }

    if (body?.action === "algorithm-historical-prices") {
      let security = null, bySession = false;
      if (body?.sessionToken) {
        security = await verifySessionToken(env, body.sessionToken);
        bySession = !!security.ok;
      }
      if ((!security || !security.ok) && body?.sessionToken && !body?.turnstileToken) {
        const st = (security && security.status) || 401;
        return json({ error: (security && security.error) || "Session expired. Please verify again." }, st, cors);
      }
      if (!security || !security.ok) {
        security = await verifyTurnstile(request, env, body?.turnstileToken, allowedOrigin);
        if (!security.ok) return json({ error: security.error }, security.status, cors);
      }
      const historical = await fetchTsetmcHistoricalBatch(body?.items || []);
      const sessionToken = bySession ? String(body.sessionToken) : await issueSessionToken(env);
      return json({ accepted: true, quotes: historical.quotes || [], sessionToken }, 200, cors);
    }

    if (body?.action === "refresh-portfolio-prices") {
      // Chunked live quotes: the first chunk carries a Turnstile token; the worker
      // returns a signed short-lived session token so the remaining chunks need no
      // new challenge. TSETMC takes 15-25s per call from datacenter IPs, so small
      // chunks keep every browser request far below its own timeout.
      let security = null, bySession = false;
      if (body?.sessionToken) {
        security = await verifySessionToken(env, body.sessionToken);
        bySession = !!security.ok;
      }
      if ((!security || !security.ok) && body?.sessionToken && !body?.turnstileToken) {
        const st = (security && security.status) || 401;
        return json({ error: (security && security.error) || "Session expired. Please verify again.", status: st }, st, cors);
      }
      if (!security || !security.ok) {
        security = await verifyTurnstile(request, env, body?.turnstileToken, allowedOrigin);
        if (!security.ok) return json({ error: security.error }, security.status, cors);
      }
      const symbols = Array.isArray(body?.symbols) ? body.symbols.slice(0, 12) : [];
      const priceType = body?.priceType === "pDrCotVal" ? "pDrCotVal" : "pClosing";
      const withChartix = body?.withChartix !== false;
      const [chartixQuotes, tseResult] = await Promise.all([
        withChartix ? fetchChartixBatch() : Promise.resolve([]),
        symbols.length ? fetchTsetmcBatch(symbols, priceType) : Promise.resolve({ ok: true, quotes: [] }),
      ]);
      // Renew the session only on a fresh Turnstile verification; session-authenticated
      // chunks return the same token so the 15-minute window is anchored to the single
      // initial human verification and the per-token usage cap stays meaningful.
      const sessionToken = bySession ? String(body.sessionToken) : await issueSessionToken(env);
      return json({
        accepted: true, source: "chartix+tsetmc", chartixQuotes,
        quotes: tseResult.quotes || [], sessionToken,
      }, 200, cors);
    }

    if (body?.action === "sync-algorithm-unit") {
      let security = null, bySession = false;
      if (body?.sessionToken) {
        security = await verifySessionToken(env, body.sessionToken);
        bySession = !!security.ok;
      }
      if ((!security || !security.ok) && body?.sessionToken && !body?.turnstileToken) {
        const st = (security && security.status) || 401;
        return json({ error: (security && security.error) || "Session expired. Please verify again." }, st, cors);
      }
      if (!security || !security.ok) {
        security = await verifyTurnstile(request, env, body?.turnstileToken, allowedOrigin);
        if (!security.ok) return json({ error: security.error }, security.status, cors);
      }
      const result = await syncAlgorithmUnit(body, env);
      if (!result.ok) return json({ error: result.error, status: result.status, detail: result.detail || "" }, result.status >= 400 && result.status < 600 ? result.status : 502, cors);
      const sessionToken = bySession ? String(body.sessionToken) : await issueSessionToken(env);
      return json({ accepted: true, commit: result.commit, sessionToken }, 200, cors);
    }

    const security = await verifyTurnstile(request, env, body?.turnstileToken, allowedOrigin);
    if (!security.ok) return json({ error: security.error }, security.status, cors);

    if (body?.action === "refresh-prices") {
      if (!env.GITHUB_TOKEN) return json({ error: "Worker secret GITHUB_TOKEN is not configured." }, 500, cors);
      const upstream = await fetch(API, {
        method: "POST",
        headers: {
          "Accept": "application/vnd.github+json",
          "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "portfolio-price-refresh-worker",
        },
        body: JSON.stringify({ ref: "main" }),
      });
      if (upstream.status !== 204) {
        const detail = await upstream.text().catch(() => "");
        return json({ error: "GitHub rejected the workflow dispatch.", status: upstream.status, detail: detail.slice(0, 250) }, 502, cors);
      }
      const symbols = Array.isArray(body?.symbols) ? body.symbols : [];
      const priceType = body?.priceType === "pDrCotVal" ? "pDrCotVal" : "pClosing";
      const quoteResult = symbols.length ? await fetchTsetmcBatch(symbols, priceType) : { ok: true, quotes: [] };
      return json({ accepted: true, workflow: WORKFLOW, ...quoteResult }, 202, cors);
    }

    if (body?.action === "sync-positions") {
      const result = await syncPositions(body, env);
      if (!result.ok) return json({ error: result.error, status: result.status, detail: result.detail || "" }, result.status >= 400 && result.status < 600 ? result.status : 502, cors);
      return json({ accepted: true, commit: result.commit }, 200, cors);
    }

    if (body?.action === "sync-portfolio") {
      const result = await syncPortfolio(body, env);
      if (!result.ok) return json({ error: result.error, status: result.status, detail: result.detail || "" }, result.status >= 400 && result.status < 600 ? result.status : 502, cors);
      return json({ accepted: true, commit: result.commit }, 200, cors);
    }

    return json({ error: "Unknown action." }, 400, cors);
  },
};
