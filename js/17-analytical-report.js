/* ============================================================
   بخش ۳۱: گزارش تحلیلی موقعیت‌ها (به تفکیک استراتژی)
   جدول: نام استراتژی | سود/زیان آفست | سود/زیان اعمال در تاریخ اعمال | سود/زیان مانده تا اعمال
   ============================================================ */

// تزریق استایل‌های جدول تحلیلی
(function injectAnStyles(){
  if (document.getElementById('anStyles')) return;
  const style = document.createElement('style');
  style.id = 'anStyles';
  style.innerHTML = `
    #anTable { border-collapse: separate; border-spacing: 0; width: 100%; font-size: 13px; table-layout: fixed; }
    #anTable thead th { background: #1e293b; color: #fff; padding: 11px 6px; font-weight: 700; text-align: center; font-size: 12.5px; white-space: nowrap; position: sticky; top: 0; z-index: 2; border-bottom: 1px solid #0f172a; }
    #anTable tbody td { padding: 10px 6px; border-bottom: 1px solid #f1f5f9; text-align: center; vertical-align: middle; color: var(--ink-2); }
    #anTable tbody tr:nth-child(even) { background: #fafbfc; }
    #anTable tbody tr:hover { background: #eff6ff; }
    #anTable td.num { font-variant-numeric: tabular-nums; direction: ltr; }
    #anTable td.an-name { text-align: right; padding-inline-start: 12px; }
    #anTable .tag { display: inline-block; padding: 2px 8px; border-radius: 5px; font-size: 11px; font-weight: 800; }
    #anTable tr.an-total td { background: #e2e8f0 !important; color: var(--ink) !important; font-weight: 800; border-top: 2px solid #94a3b8 !important; border-bottom: 1px solid #94a3b8 !important; }
    html[data-theme="dark"] #anTable thead th { background: #0f1a2b; border-bottom-color: #1e293b; }
    html[data-theme="dark"] #anTable tbody td { border-bottom-color: #16233a; }
    html[data-theme="dark"] #anTable tbody tr:nth-child(even) { background: #0f1a2b; }
    html[data-theme="dark"] #anTable tbody tr:hover { background: #17253c; }
    html[data-theme="dark"] #anTable tr.an-total td { background: #16233a !important; }
  `;
  document.head.appendChild(style);
})();

function anPanelVisible(){
  const p = document.querySelector('[data-panel="analytical"]');
  return !!(p && !p.classList.contains('hidden'));
}

/* محاسبهٔ سطرهای تحلیلی به تفکیک استراتژی */
function anComputeRows(){
  const items = [];
  const groups = rpOpenStrategies();
  groups.forEach((positions, name) => {
    const rows = positions.map(p => {
      try { return computeSavedPositionRow(p); }
      catch(e){ return { missing: true, pos: p }; }
    });
    const it = { name, legs: positions.length, missing: 0, ok: false, offsetPnl: 0, exercisePnl: 0, expiries: [] };
    const expSet = new Set();
    rows.forEach(r => {
      if (!r || r.missing) { if (r && r.missing) it.missing++; return; }
      it.ok = true;
      if (r.expiryStr) expSet.add(String(r.expiryStr));
      /* ستون «سود و زیان آفست»: همان سود/زیان لحظه‌ای گزارش موقعیت‌ها */
      it.offsetPnl += (r.offsetPnl || 0);
      /* ستون «سود و زیان اعمال در تاریخ اعمال»: نتیجهٔ کل در سررسید بر اساس وضعیت (اعمال/سوخت) و ارزش ذاتی با قیمت فعلی دارایی پایه */
      if (r.isUnderlying) {
        it.exercisePnl += (r.offsetPnl || 0);
      } else if (r.assigned) {
        const intrinsic = (r.type === 'call') ? Math.max(0, r.S - r.K) : Math.max(0, r.K - r.S);
        it.exercisePnl += (r.direction === 'sell' ? (r.P_avg - intrinsic) : (intrinsic - r.P_avg)) * r.qty;
      } else {
        it.exercisePnl += (r.direction === 'sell' ? 1 : -1) * r.P_avg * r.qty;
      }
    });
    it.expiries = [...expSet].sort();
    it.remainingPnl = it.exercisePnl - it.offsetPnl; /* «مانده تا اعمال» = «اعمال در تاریخ اعمال» − «آفست» */
    items.push(it);
  });
  return items;
}

function renderAnalyticalReport(){
  const tbl = document.getElementById('anTable');
  if (!tbl) return;
  const statusEl = document.getElementById('anStatus');
  const summaryEl = document.getElementById('anSummary');
  const hintEl = document.getElementById('anTableHint');

  if (!state.options || !state.options.length){
    tbl.innerHTML = '<tbody><tr><td colspan="4" style="text-align:center;padding:36px;color:#64748b">ابتدا از بخش «تحلیل استراتژی» دکمه دریافت داده را بزنید.</td></tr></tbody>';
    if (summaryEl) summaryEl.innerHTML = '';
    if (hintEl) hintEl.textContent = '';
    if (statusEl) statusEl.innerHTML = '<span class="dot wait"></span>در انتظار داده';
    return;
  }

  const items = anComputeRows();
  if (!items.length){
    tbl.innerHTML = '<tbody><tr><td colspan="4" style="text-align:center;padding:36px;color:#64748b">هنوز موقعیتی ثبت نشده است. از تب «گزارش موقعیت‌ها» موقعیت اضافه کنید.</td></tr></tbody>';
    if (summaryEl) summaryEl.innerHTML = '';
    if (hintEl) hintEl.textContent = '';
    if (statusEl) statusEl.innerHTML = '<span class="dot ok"></span>آماده';
    return;
  }

  let tOffset = 0, tExercise = 0, tRemaining = 0, okCount = 0;
  items.forEach(it => {
    if (!it.ok) return;
    okCount++;
    tOffset += it.offsetPnl;
    tExercise += it.exercisePnl;
    tRemaining += it.remainingPnl;
  });

  if (summaryEl){
    const cls = v => (v >= 0 ? 'pos' : 'neg');
    summaryEl.innerHTML = `
      <div class="stat"><div class="k">تعداد استراتژی‌ها</div><div class="v">${items.length.toLocaleString('fa-IR')}</div></div>
      <div class="stat ${cls(tOffset)}"><div class="k">جمع سود / زیان آفست</div><div class="v ${cls(tOffset)}">${fmt0(tOffset)}</div></div>
      <div class="stat ${cls(tExercise)}"><div class="k">جمع سود / زیان اعمال در تاریخ اعمال</div><div class="v ${cls(tExercise)}">${fmt0(tExercise)}</div></div>
      <div class="stat ${cls(tRemaining)}"><div class="k">جمع سود / زیان مانده تا اعمال</div><div class="v ${cls(tRemaining)}">${fmt0(tRemaining)}</div></div>
    `;
  }

  const numCell = (v, ok) => ok ? `<td class="num ${v >= 0 ? 'pos' : 'neg'}"><b>${fmt0(v)}</b></td>` : '<td class="num" style="color:var(--muted)">—</td>';
  let tbody = '<tbody>';
  items.forEach(it => {
    const exp = it.expiries.length ? it.expiries.map(e => escapeHtml(e)).join('، ') : '—';
    const missNote = it.missing ? `<br><small style="color:var(--bad);font-size:10px">⚠ ${it.missing.toLocaleString('fa-IR')} پایهٔ بدون دادهٔ بازار</small>` : '';
    tbody += `<tr>
      <td class="an-name">
        <span class="tag" style="background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe">${escapeHtml(it.name)}</span>
        <br><small style="color:var(--muted);font-size:10px">سررسید: ${exp} · ${it.legs.toLocaleString('fa-IR')} پایه${missNote}</small>
      </td>
      ${numCell(it.offsetPnl, it.ok)}
      ${numCell(it.exercisePnl, it.ok)}
      ${numCell(it.remainingPnl, it.ok)}
    </tr>`;
  });
  tbody += `<tr class="an-total">
    <td class="an-name">جمع کل (${okCount.toLocaleString('fa-IR')} استراتژی)</td>
    <td class="num ${tOffset >= 0 ? 'pos' : 'neg'}"><b>${fmt0(tOffset)}</b></td>
    <td class="num ${tExercise >= 0 ? 'pos' : 'neg'}"><b>${fmt0(tExercise)}</b></td>
    <td class="num ${tRemaining >= 0 ? 'pos' : 'neg'}"><b>${fmt0(tRemaining)}</b></td>
  </tr>`;
  tbody += '</tbody>';

  tbl.innerHTML = `<colgroup>
    <col style="width: 34%">
    <col style="width: 22%">
    <col style="width: 22%">
    <col style="width: 22%">
  </colgroup><thead><tr>
    <th>نام استراتژی</th>
    <th>سود و زیان آفست</th>
    <th>سود و زیان اعمال در تاریخ اعمال</th>
    <th>سود و زیان مانده تا اعمال</th>
  </tr></thead>` + tbody;

  if (hintEl) hintEl.textContent = `${items.length} استراتژی | «مانده تا اعمال» = «اعمال در تاریخ اعمال» − «آفست»`;
  if (statusEl) statusEl.innerHTML = `<span class="dot ok"></span>${items.length} استراتژی`;
}

// اتصال رویدادها: باز شدن تب تحلیلی + تغییر موقعیت‌ها
(function bindAnalyticalEvents(){
  const rerender = () => { if (anPanelVisible()) renderAnalyticalReport(); };
  document.addEventListener('report-positions-changed', rerender);
  document.querySelectorAll('.nav-item').forEach(btn => {
    if (btn.dataset.view === 'analytical') btn.addEventListener('click', () => setTimeout(renderAnalyticalReport, 0));
  });
  try { if (anPanelVisible()) renderAnalyticalReport(); } catch(e){}
})();
