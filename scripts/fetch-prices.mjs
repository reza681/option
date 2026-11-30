// fetch-prices.mjs
import { writeFile, readFile } from 'node:fs/promises';

const ASSETS = [
  { key: 'silver',  id: '35945', name: 'گواهی سپرده پیوسته شمش نقره 999.9' },
  { key: 'gold',    id: '27501', name: 'گواهی سپرده پیوسته شمش طلای +995' },
  { key: 'bitumen', id: '44056', name: 'گواهی سپرده پیوسته قیر' },
];

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; PriceBot/1.0)',
  'Accept': 'application/json',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const safeFmt = (n) => {
  try { return Number(n).toLocaleString('fa-IR'); }
  catch { return String(n); }
};

async function fetchOne(asset) {
  const url = `https://rahavard365.com/api/v2/asset/${asset.id}/header`;
  try {
    const res = await fetch(url, { headers: HEADERS });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const json = await res.json();
    const lt = json?.data?.last_trade;
    const price = lt?.real_close_price;

    if (typeof price !== 'number') {
      throw new Error('real_close_price در پاسخ یافت نشد');
    }

    return {
      ok: true,
      price,
      change: lt.real_close_price_change ?? 0,
      changePercent: lt.real_close_price_change_percent ?? 0,
      endDateTime: lt.end_date_time ?? null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.error(`[${asset.key}] خطا در دریافت: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

async function loadPrevious() {
  try {
    return JSON.parse(await readFile('prices.json', 'utf8'));
  } catch {
    return {};
  }
}

async function main() {
  const prev = await loadPrevious();
  const result = { updatedAt: new Date().toISOString(), assets: {} };

  for (const asset of ASSETS) {
    const fresh = await fetchOne(asset);

    if (fresh.ok) {
      result.assets[asset.key] = { id: asset.id, name: asset.name, ...fresh };
      console.log(`[${asset.key}] ${safeFmt(fresh.price)}`);
    } else if (prev?.assets?.[asset.key]) {
      result.assets[asset.key] = {
        ...prev.assets[asset.key],
        stale: true,
        lastError: fresh.error,
      };
      console.warn(`[${asset.key}] استفاده از مقدار قبلی (stale)`);
    } else {
      result.assets[asset.key] = {
        id: asset.id, name: asset.name, ok: false, error: fresh.error,
      };
    }
    await sleep(500);
  }

  const pretty = JSON.stringify(result, null, 2);

  await writeFile('prices.json', pretty + '\n', 'utf8');
  console.log('✅ prices.json نوشته شد');

  await writeFile(
    'prices.js',
    `// Auto-generated — do not edit manually\n` +
      `window.__PRICES__ = ${pretty};\n` +
      `export default window.__PRICES__;\n`,
    'utf8'
  );
  console.log('✅ prices.js نوشته شد');

  console.log(`🎉 همه چیز به‌روزرسانی شد: ${result.updatedAt}`);
}

main().catch((err) => {
  console.error('❌ Fatal:', err);
  process.exit(1);
});
