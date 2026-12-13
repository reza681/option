/* ============================================================
   پیش‌بینی سود آفست استراتژی فعال
   ============================================================ */
(function(){
  const canvas = document.getElementById('offsetForecastChart');
  const ctx = canvas.getContext('2d');
  const empty = document.getElementById('offsetForecastEmpty');
  const hint = document.getElementById('offsetForecastHint');
  const summary = document.getElementById('offsetForecastSummary');
  const legend = document.getElementById('offsetForecastLegend');
  const colors = ['#2563eb','#dc2626','#16a34a','#9333ea','#ea580c','#0891b2','#be123c','#4f46e5','#65a30d','#c026d3'];
  let forecast = null;
  let plot = null;

  function normalCdf(x){
    const b1 = 0.319381530, b2 = -0.356563782, b3 = 1.781477937;
    const b4 = -1.821255978, b5 = 1.330274429;
    const a = Math.abs(x), k = 1 / (1 + 0.2316419 * a);
    const tail = Math.exp(-a * a / 2) / Math.sqrt(2 * Math.PI) *
      (b1 * k + b2 * k ** 2 + b3 * k ** 3 + b4 * k ** 4 + b5 * k ** 5);
    return x >= 0 ? 1 - tail : tail;
  }

  function optionValue(type, spot, strike, rate, years, volatility){
    const intrinsic = type === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    if (years <= 0 || volatility <= 0) return intrinsic;
    const rootT = Math.sqrt(years);
    const d1 = (Math.log(spot / strike) + (rate + volatility * volatility / 2) * years) / (volatility * rootT);
    const d2 = d1 - volatility * rootT;
    if (type === 'call') return spot * normalCdf(d1) - strike * Math.exp(-rate * years) * normalCdf(d2);
    return strike * Math.exp(-rate * years) * normalCdf(-d2) - spot * normalCdf(-d1);
  }

  function impliedVolatility(type, marketPrice, spot, strike, rate, years){
    if (!(years > 0) || !(marketPrice > 0) || !(spot > 0) || !(strike > 0)) return 0.02;
    const intrinsic = type === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    if (marketPrice <= intrinsic + 0.001) return 0.02;
    let low = 0.001, high = 5;
    if (optionValue(type, spot, strike, rate, years, high) < marketPrice) return high;
    for (let i = 0; i < 70; i++){
      const mid = (low + high) / 2;
      if (optionValue(type, spot, strike, rate, years, mid) > marketPrice) high = mid;
      else low = mid;
    }
    return (low + high) / 2;
  }

  function activeLegs(){
    const spot = toNum(document.getElementById('underlyingPrice').value) || state.underlyingPrice;
    if (!(spot > 0)) throw new Error('قیمت دارایی پایه معتبر نیست؛ ابتدا داده‌های بازار را دریافت کنید.');
    const legs = [];
    for (const leg of state.legs){
      if (leg.position !== 'buy' && leg.position !== 'sell') continue;
      const direction = leg.position === 'buy' ? 1 : -1;
      const qty = Number(leg.qty);
      if (!(qty > 0)) throw new Error(`تعداد موقعیت «${leg.label}» باید بزرگ‌تر از صفر باشد.`);
      if (leg.kind === 'underlying'){
        legs.push({ kind: 'underlying', direction, qty, price: spot });
      } else if (leg.kind === 'call' || leg.kind === 'put'){
        const option = state.options.find(item => item.sym === leg.sym);
        if (!option) throw new Error(`برای موقعیت «${leg.label}» اختیار معتبری انتخاب نشده است.`);
        const price = option.price > 0 ? option.price : option.close;
        if (!(price > 0) || !(option.strike > 0)) throw new Error(`قیمت یا قیمت اعمال اختیار ${option.sym} معتبر نیست.`);
        legs.push({
          kind: leg.kind, direction, qty, price, strike: option.strike,
          days: Math.max(0, Number(option.days) || 0),
          volatility: impliedVolatility(leg.kind, price, spot, option.strike, Number(state.ytm) || 0, (Number(option.days) || 0) / 365),
          symbol: option.sym
        });
      }
    }
    const maxDays = Math.max(0, ...legs.filter(leg => leg.kind !== 'underlying').map(leg => leg.days));
    if (!legs.length) throw new Error('هیچ موقعیت خرید یا فروشی در استراتژی فعلی انتخاب نشده است.');
    if (!maxDays) throw new Error('برای پیش‌بینی تا سررسید، حداقل یک اختیار با روزهای باقی‌مانده انتخاب کنید.');
    return { legs, spot, maxDays };
  }

  function getDates(maxDays, interval){
    const dates = [];
    for (let day = 0; day < maxDays; day += interval) dates.push(day);
    if (!dates.length || dates[dates.length - 1] !== maxDays) dates.push(maxDays);
    return dates;
  }

  function jalaliDateAfter(days){
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + days);
    return jalaliStr(...gregorianToJalali(date.getFullYear(), date.getMonth() + 1, date.getDate()));
  }

  function calculate(){
    const { legs, spot, maxDays } = activeLegs();
    let minPrice = toNum(document.getElementById('offsetPriceMin').value);
    let maxPrice = toNum(document.getElementById('offsetPriceMax').value);
    if (!(minPrice > 0) || !(maxPrice > minPrice)){
      minPrice = Math.max(1, Math.floor(spot * 0.6));
      maxPrice = Math.ceil(spot * 1.4);
      document.getElementById('offsetPriceMin').value = minPrice;
      document.getElementById('offsetPriceMax').value = maxPrice;
    }
    const interval = Math.max(1, Math.floor(toNum(document.getElementById('offsetDayStep').value) || 7));
    document.getElementById('offsetDayStep').value = interval;
    const pricePoints = Array.from({length: 121}, (_, index) => minPrice + (maxPrice - minPrice) * index / 120);
    const dates = getDates(maxDays, interval);
    const rate = Number(state.ytm) || 0;
    const series = dates.map((day, index) => ({
      day,
      label: day === 0 ? `امروز (${jalaliDateAfter(0)})` : `${jalaliDateAfter(day)} · ${day} روز`,
      color: colors[index % colors.length],
      points: pricePoints.map(price => {
        let pnl = 0;
        for (const leg of legs){
          if (leg.kind === 'underlying'){
            pnl += leg.direction * (price - spot) * leg.qty;
          } else {
            const remainingDays = Math.max(0, leg.days - day);
            const value = optionValue(leg.kind, price, leg.strike, rate, remainingDays / 365, leg.volatility);
            pnl += leg.direction * (value - leg.price) * leg.qty;
          }
        }
        return { price, pnl };
      })
    }));
    forecast = { series, legs, spot, maxDays, minPrice, maxPrice };
    hint.textContent = `${legs.length} موقعیت فعال · سررسید نهایی ${maxDays} روز دیگر`;
    summary.textContent = `قیمت فعلی دارایی پایه: ${fmt0(spot)} · بازه قیمت سناریو: ${fmt0(minPrice)} تا ${fmt0(maxPrice)} · تعداد تاریخ‌های نمایش‌داده‌شده: ${dates.length}`;
    legend.innerHTML = series.map(item => `<span><i style="background:${item.color}"></i>${item.label}</span>`).join('');
    empty.hidden = true;
    drawChart();
  }

  function drawChart(){
    if (!forecast) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const width = rect.width, height = rect.height;
    const margin = { top: 24, right: 24, bottom: 58, left: 80 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const allValues = forecast.series.flatMap(item => item.points.map(point => point.pnl));
    let yMin = Math.min(0, ...allValues), yMax = Math.max(0, ...allValues);
    if (yMin === yMax){ yMin -= 1; yMax += 1; }
    const padding = (yMax - yMin) * 0.08;
    yMin -= padding; yMax += padding;
    const sx = price => margin.left + (price - forecast.minPrice) / (forecast.maxPrice - forecast.minPrice) * plotWidth;
    const sy = value => margin.top + (yMax - value) / (yMax - yMin) * plotHeight;
    const style = getComputedStyle(document.documentElement);
    const gridColor = style.getPropertyValue('--line').trim() || '#e5e7eb';
    const textColor = style.getPropertyValue('--muted').trim() || '#64748b';
    ctx.clearRect(0, 0, width, height);
    ctx.font = '12px Vazirmatn, Tahoma, sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 5; i++){
      const value = yMin + (yMax - yMin) * i / 5;
      const y = sy(value);
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(margin.left, y); ctx.lineTo(width - margin.right, y); ctx.stroke();
      ctx.fillStyle = textColor;
      ctx.fillText(fmt0(value), margin.left - 10, y);
    }
    for (let i = 0; i <= 4; i++){
      const price = forecast.minPrice + (forecast.maxPrice - forecast.minPrice) * i / 4;
      const x = sx(price);
      ctx.strokeStyle = gridColor;
      ctx.beginPath(); ctx.moveTo(x, margin.top); ctx.lineTo(x, height - margin.bottom); ctx.stroke();
      ctx.fillStyle = textColor;
      ctx.textAlign = 'center';
      ctx.fillText(fmt0(price), x, height - margin.bottom + 18);
    }
    ctx.strokeStyle = '#64748b';
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(margin.left, sy(0)); ctx.lineTo(width - margin.right, sy(0)); ctx.stroke();
    ctx.setLineDash([]);
    forecast.series.forEach(item => {
      ctx.strokeStyle = item.color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      item.points.forEach((point, index) => {
        const x = sx(point.price), y = sy(point.pnl);
        if (index === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    });
    ctx.save();
    ctx.fillStyle = textColor;
    ctx.textAlign = 'center';
    ctx.font = '13px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText('قیمت دارایی پایه', margin.left + plotWidth / 2, height - 12);
    ctx.translate(18, margin.top + plotHeight / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('سود / زیان آفست', 0, 0);
    ctx.restore();
    plot = { margin, plotWidth, minPrice: forecast.minPrice, maxPrice: forecast.maxPrice };
  }

  document.getElementById('offsetForecastBtn').addEventListener('click', () => {
    try {
      calculate();
    } catch (error){
      forecast = null;
      empty.hidden = false;
      empty.textContent = error.message;
      summary.textContent = '';
      legend.replaceChildren();
      hint.textContent = 'اطلاعات لازم برای پیش‌بینی کامل نیست.';
    }
  });

  canvas.addEventListener('mousemove', event => {
    if (!forecast || !plot) return;
    const bounds = canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const ratio = Math.max(0, Math.min(1, (x - plot.margin.left) / plot.plotWidth));
    const price = plot.minPrice + ratio * (plot.maxPrice - plot.minPrice);
    const index = Math.round(ratio * (forecast.series[0].points.length - 1));
    const lines = forecast.series.map(item => {
      const point = item.points[index];
      const color = point.pnl >= 0 ? '#4ade80' : '#f87171';
      return `<div style="display:flex;justify-content:space-between;gap:12px"><span>${item.label}</span><b style="color:${color}">${fmt0(point.pnl)}</b></div>`;
    }).join('');
    showChartTip(event.clientX, event.clientY, `<b>قیمت دارایی پایه: ${fmt0(price)}</b>${lines}`);
  });
  canvas.addEventListener('mouseleave', hideChartTip);
  window.addEventListener('resize', () => window.requestAnimationFrame(drawChart));

  window.renderOffsetForecast = function(){
    const spot = toNum(document.getElementById('underlyingPrice').value) || state.underlyingPrice;
    if (spot > 0){
      if (!document.getElementById('offsetPriceMin').value) document.getElementById('offsetPriceMin').value = Math.max(1, Math.floor(spot * 0.6));
      if (!document.getElementById('offsetPriceMax').value) document.getElementById('offsetPriceMax').value = Math.ceil(spot * 1.4);
    }
    if (forecast) {
      try { calculate(); }
      catch (error){
        forecast = null;
        empty.hidden = false;
        empty.textContent = error.message;
        summary.textContent = '';
        legend.replaceChildren();
      }
    }
  };
})();
