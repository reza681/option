// قیمت گواهی‌های ره‌آورد۳۶۵ را می‌گیرد و در prices.json / prices.js می‌نویسد (روی GitHub Actions اجرا می‌شود)
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const IDS = [35945, 27501, 44056];
const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'fa,en;q=0.9',
  'Referer': 'https://rahavard365.com/',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// استخراج قیمت با چند مسیر جایگزین (اگر روزی ساختار پاسخ API عوض شد، باز هم کار کند)
const priceOf = j => {
  const d = (j && j.data) || {};
  const lt = d.last_trade || {};
  return (
    lt.real_close_price ?? lt.close_price ?? lt.price ??
    d.close_price ?? d.last_close_price ?? null
  );
};

// داده قبلی را نگه دار تا اگر دریافت این بار شکست خورد، قیمت‌های قبلی از بین نروند
let out = { updated: null, prices: {}, fetched: {} };
if (existsSync('prices.json')) {
  try {
    const old = JSON.parse(readFileSync('prices.json', 'utf8'));
    out = { updated: null, prices: {}, fetched: {}, ...old };
  } catch {}
}

let ok = 0;
const failed = [];
for (const id of IDS) {
  let p = null, err = '';
  for (let a = 1; a <= 3 && !p; a++) {              // تا ۳ بار تلاش با فاصله
    try {
      const r = await fetch(`https://rahavard365.com/api/v2/asset/${id}/header`, { headers: HEADERS });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      p = priceOf(await r.json());
      if (!p) throw new Error('قیمتی در پاسخ API نبود');
    } catch (e) {
      err = e.message;
      if (a < 3) await sleep(1500 * a);
    }
  }
  if (p) { out.prices[id] = p; out.fetched[id] = new Date().toISOString(); ok++; }
  else failed.push(id + ' (' + err + ')');
}

console.log(`دریافت موفق: ${ok} از ${IDS.length}`);
if (failed.length) console.error('خطا برای: ' + failed.join(' , '));
if (!ok) {
  console.error('هیچ قیمتی دریافت نشد؛ فایل قبلی دست‌نخورده ماند تا قدیمی‌بودن داده‌ها پنهان نشود');
  process.exit(1);   // اجرای workflow قرمز می‌شود و زود متوجه مشکل می‌شوید
}

out.updated = new Date().toISOString();
writeFileSync('prices.json', JSON.stringify(out, null, 1) + '\n');
writeFileSync('prices.js', 'window.RV_PRICES = ' + JSON.stringify(out) + ';\n');
console.log(JSON.stringify(out));
