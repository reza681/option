/* ============================================================
   نمودار سه‌بعدی سود آفست استراتژی‌های ذخیره‌شده
   ============================================================ */
(function(){
  const canvas = document.getElementById('offsetForecastChart');
  const ctx = canvas.getContext('2d');
  const strategySelect = document.getElementById('offsetForecastStrategy');
  const empty = document.getElementById('offsetForecastEmpty');
  const hint = document.getElementById('offsetForecastHint');
  const summary = document.getElementById('offsetForecastSummary');
  const azimuthInput = document.getElementById('offsetAzimuth');
  const elevationInput = document.getElementById('offsetElevation');
  const azimuthOutput = document.getElementById('offsetAzimuthValue');
  const elevationOutput = document.getElementById('offsetElevationValue');
  const autoRangeInput = document.getElementById('offsetAutoRange');
  const minPriceInput = document.getElementById('offsetPriceMin');
  const maxPriceInput = document.getElementById('offsetPriceMax');
  const dayStepInput = document.getElementById('offsetDayStep');
  let forecast = null;
  let projectedPoints = [];
  let drag = null;
  let azimuth = -0.72;
  let elevation = 0.58;
  let zoom = 1;
  const MIN_ELEVATION = 5 * Math.PI / 180;
  const MAX_ELEVATION = 85 * Math.PI / 180;

  function syncRotationControls(){
    const degrees = ((azimuth * 180 / Math.PI) % 360 + 360) % 360;
    const azimuthDegrees = Math.round(degrees);
    const elevationDegrees = Math.round(elevation * 180 / Math.PI);
    azimuthInput.value = String(azimuthDegrees);
    elevationInput.value = String(elevationDegrees);
    azimuthOutput.value = `${azimuthDegrees}°`;
    elevationOutput.value = `${elevationDegrees}°`;
    azimuthOutput.textContent = `${azimuthDegrees}°`;
    elevationOutput.textContent = `${elevationDegrees}°`;
  }

  function wrapAzimuth(){
    azimuth = ((azimuth % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  }

  function bsPut(spot, strike, rate, years, volatility){
    if (years <= 0 || volatility <= 0) return Math.max(0, strike - spot);
    const rootT = Math.sqrt(years);
    const d1 = (Math.log(spot / strike) + (rate + volatility * volatility / 2) * years) / (volatility * rootT);
    const d2 = d1 - volatility * rootT;
    return strike * Math.exp(-rate * years) * normCdf(-d2) - spot * normCdf(-d1);
  }

  function optionValue(type, spot, strike, rate, years, volatility){
    return type === 'call'
      ? bsCall(spot, strike, rate, years, volatility)
      : bsPut(spot, strike, rate, years, volatility);
  }

  function impliedVolatility(type, marketPrice, spot, strike, rate, years){
    if (!(years > 0) || !(marketPrice > 0) || !(spot > 0) || !(strike > 0)) return 0.02;
    const intrinsic = type === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    if (marketPrice <= intrinsic + 0.001) return 0.02;
    let low = 0.001, high = 5;
    if (optionValue(type, spot, strike, rate, years, high) < marketPrice) return high;
    for (let i = 0; i < 70; i++){
      const mid = (low + high) / 2;
      const price = optionValue(type, spot, strike, rate, years, mid);
      if (price > marketPrice) high = mid;
      else low = mid;
    }
    return (low + high) / 2;
  }

  function strategyGroups(){
    const groups = new Map();
    for (const position of state.savedPositions || []){
      const name = String(position.strategyName || 'بدون نام');
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(position);
    }
    return new Map([...groups].sort(([a],[b]) => a.localeCompare(b, 'fa')));
  }

  function renderStrategyOptions(){
    const previous = strategySelect.value;
    const groups = strategyGroups();
    const options = [new Option('— انتخاب استراتژی فعال —', '')];
    for (const [name, positions] of groups){
      options.push(new Option(`${name} · ${positions.length} موقعیت`, name));
    }
    strategySelect.replaceChildren(...options);
    if (groups.has(previous)) strategySelect.value = previous;
    else strategySelect.value = '';
    if (forecast && !groups.has(previous)){
      forecast = null;
      projectedPoints = [];
      summary.textContent = '';
    }
    if (!groups.size){
      hint.textContent = 'ابتدا در «گزارش موقعیت‌ها» یک استراتژی فعال ایجاد کنید.';
      empty.textContent = 'استراتژی فعالی برای پیش‌بینی وجود ندارد؛ موقعیت‌ها را از بخش «گزارش موقعیت‌ها» اضافه کنید.';
      empty.hidden = false;
      forecast = null;
    } else {
      hint.textContent = `${groups.size} استراتژی فعال آمادهٔ انتخاب است.`;
      empty.textContent = 'یک استراتژی را انتخاب کنید؛ سپس برای چرخاندن نمودار، آن را با ماوس یا انگشت بکشید.';
      if (!forecast) empty.hidden = false;
    }
    return groups;
  }

  function buildLegs(strategyName){
    const positions = (state.savedPositions || []).filter(p => String(p.strategyName || 'بدون نام') === strategyName);
    if (!positions.length) throw new Error('استراتژی انتخاب‌شده موقعیت فعالی ندارد.');
    const resolved = positions.map(position => {
      if (!['buy','sell'].includes(position.direction) || !(Number(position.qty) > 0) ||
          !Number.isFinite(Number(position.avgPremium)) || Number(position.avgPremium) < 0){
        throw new Error(`اطلاعات ورود موقعیت «${position.sym || ''}» معتبر نیست.`);
      }
      if (position.type === 'underlying'){
        return { source: position, kind: 'underlying', underlying: position.sym };
      }
      const record = (state.options || []).find(option => option.sym === position.sym);
      const parsed = parseOptionName(position.sym);
      const underlying = record?.underlying || parsed?.underlying;
      const type = record?.type || parsed?.type;
      const strike = Number(record?.strike) || Number(parsed?.strike);
      if (!underlying || !['call','put'].includes(type) || !(strike > 0)){
        throw new Error(`مشخصات اختیار «${position.sym}» در داده‌های فعلی پیدا نشد.`);
      }
      return { source: position, record, kind: type, underlying, strike, parsed };
    });

    const underlyingSymbols = [...new Set(resolved.map(leg => leg.underlying).filter(Boolean))];
    if (underlyingSymbols.length !== 1){
      throw new Error('همهٔ موقعیت‌های استراتژی باید به یک دارایی پایه مربوط باشند.');
    }
    const underlying = underlyingSymbols[0];
    const asset = (state.market || []).find(item => item.sym === underlying && !item.isOption);
    const spot = Number(asset?.price) > 0 ? Number(asset.price) : Number(asset?.close);
    if (!(spot > 0)) throw new Error('قیمت فعلی دارایی پایه موجود نیست؛ ابتدا داده‌های بازار را دریافت کنید.');

    const rate = Number(state.ytm) || 0;
    const legs = resolved.map(item => {
      const position = item.source;
      const direction = position.direction === 'buy' ? 1 : -1;
      const qty = Number(position.qty);
      const entryPrice = Number(position.avgPremium);
      if (item.kind === 'underlying'){
        return { kind: 'underlying', direction, qty, entryPrice, symbol: position.sym };
      }
      const option = item.record;
      const days = Number.isFinite(Number(option?.days))
        ? Math.max(0, Number(option.days))
        : daysToExpiry(item.parsed?.expiry);
      const currentPrice = Number(option?.price) > 0
        ? Number(option.price)
        : Number(option?.close) > 0 ? Number(option.close) : entryPrice;
      const volatility = impliedVolatility(item.kind, currentPrice, spot, item.strike, rate, days / 365);
      return {
        kind: item.kind, direction, qty, entryPrice, strike: item.strike, days,
        volatility, symbol: position.sym
      };
    });
    const maxDays = Math.max(0, ...legs.filter(leg => leg.kind !== 'underlying').map(leg => leg.days));
    if (!(maxDays > 0)) throw new Error('این استراتژی اختیار سررسیددار با روزهای باقی‌مانده ندارد.');
    return { legs, spot, underlying, maxDays, strategyName };
  }

  function getDays(maxDays, interval){
    const days = [];
    for (let day = 0; day < maxDays; day += interval) days.push(day);
    if (!days.length || days[days.length - 1] !== maxDays) days.push(maxDays);
    return days;
  }

  function dateLabel(day){
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + day);
    return jalaliStr(...gregorianToJalali(date.getFullYear(), date.getMonth() + 1, date.getDate()));
  }

  function applyAutomaticPriceRange(spot){
    if (!autoRangeInput.checked) return false;
    const minPrice = Math.max(1, Math.floor(spot * 0.60));
    const maxPrice = Math.max(minPrice + 1, Math.ceil(spot * 1.40));
    minPriceInput.value = String(minPrice);
    maxPriceInput.value = String(maxPrice);
    return true;
  }

  function calculate(){
    const strategyName = strategySelect.value;
    if (!strategyName) throw new Error('ابتدا استراتژی موردنظر را انتخاب کنید.');
    const { legs, spot, underlying, maxDays } = buildLegs(strategyName);
    applyAutomaticPriceRange(spot);
    let minPrice = toNum(minPriceInput.value);
    let maxPrice = toNum(maxPriceInput.value);
    if (!(minPrice > 0) || !(maxPrice > minPrice)){
      minPrice = Math.max(1, Math.floor(spot * 0.6));
      maxPrice = Math.ceil(spot * 1.4);
      minPriceInput.value = minPrice;
      maxPriceInput.value = maxPrice;
    }
    const interval = Math.max(1, Math.floor(toNum(dayStepInput.value) || 1));
    dayStepInput.value = interval;
    const prices = Array.from({length: 41}, (_, index) => minPrice + (maxPrice - minPrice) * index / 40);
    const days = getDays(maxDays, interval);
    const rate = Number(state.ytm) || 0;
    const rows = days.map(day => ({
      day,
      date: dateLabel(day),
      points: prices.map(price => {
        let pnl = 0;
        for (const leg of legs){
          if (leg.kind === 'underlying'){
            pnl += leg.direction * (price - leg.entryPrice) * leg.qty;
          } else {
            const remainingDays = Math.max(0, leg.days - day);
            const value = optionValue(leg.kind, price, leg.strike, rate, remainingDays / 365, leg.volatility);
            pnl += leg.direction * (value - leg.entryPrice) * leg.qty;
          }
        }
        return { price, pnl };
      })
    }));
    forecast = { rows, legs, spot, underlying, maxDays, minPrice, maxPrice };
    hint.textContent = `${strategyName} · ${legs.length} موقعیت · تا ${maxDays} روز`;
    summary.textContent = `دارایی پایه: ${underlying} · قیمت فعلی: ${fmt0(spot)} · بازه سناریو: ${fmt0(minPrice)} تا ${fmt0(maxPrice)} · فاصله زمانی: ${interval} روز`;
    empty.hidden = true;
    drawSurface();
  }

  function pnlColor(value, maxAbs){
    const intensity = Math.min(1, Math.abs(value) / (maxAbs || 1));
    const target = value >= 0 ? [22, 163, 74] : [220, 38, 38];
    const white = 247;
    const factor = 0.2 + intensity * 0.8;
    const rgb = target.map(channel => Math.round(white + (channel - white) * factor));
    return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
  }

  function drawSurface(){
    if (!forecast) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const width = rect.width, height = rect.height;
    const values = [];
    for (const row of forecast.rows) for (const point of row.points) values.push(point.pnl);
    let minPnl = Infinity, maxPnl = -Infinity;
    for (const value of values){ minPnl = Math.min(minPnl, value); maxPnl = Math.max(maxPnl, value); }
    if (minPnl === maxPnl){ minPnl -= 1; maxPnl += 1; }
    const midpoint = (minPnl + maxPnl) / 2;
    const pnlRange = maxPnl - minPnl;
    const maxAbs = Math.max(Math.abs(minPnl), Math.abs(maxPnl), 1);
    const scale = Math.max(1, Math.min((width - 150) / 2.8, (height - 110) / 2.1)) * zoom;
    const centerX = width * 0.51, centerY = height * 0.55;
    const cosA = Math.cos(azimuth), sinA = Math.sin(azimuth);
    const cosE = Math.cos(elevation), sinE = Math.sin(elevation);
    const project = (x, y, z) => {
      const rotatedX = x * cosA - y * sinA;
      const rotatedY = x * sinA + y * cosA;
      return {
        x: centerX + rotatedX * scale,
        y: centerY - (rotatedY * cosE + z * sinE) * scale,
        depth: rotatedY * sinE - z * cosE
      };
    };
    const xCoord = index => (index / 40 - 0.5) * 1.5;
    const yCoord = day => (day / forecast.maxDays - 0.5) * 1.2;
    const zCoord = pnl => ((pnl - midpoint) / pnlRange) * 1.1;
    const points = forecast.rows.map(row => row.points.map((point, index) => ({
      ...project(xCoord(index), yCoord(row.day), zCoord(point.pnl)), ...point, day: row.day, date: row.date
    })));
    projectedPoints = points.flat();
    ctx.clearRect(0, 0, width, height);

    const faces = [];
    for (let row = 0; row < points.length - 1; row++){
      for (let col = 0; col < points[row].length - 1; col++){
        const a = points[row][col], b = points[row][col + 1];
        const c = points[row + 1][col + 1], d = points[row + 1][col];
        faces.push({ vertices: [a,b,c], pnl: (a.pnl+b.pnl+c.pnl)/3, depth: (a.depth+b.depth+c.depth)/3 });
        faces.push({ vertices: [a,c,d], pnl: (a.pnl+c.pnl+d.pnl)/3, depth: (a.depth+c.depth+d.depth)/3 });
      }
    }
    faces.sort((a,b) => a.depth - b.depth);
    for (const face of faces){
      ctx.beginPath();
      ctx.moveTo(face.vertices[0].x, face.vertices[0].y);
      ctx.lineTo(face.vertices[1].x, face.vertices[1].y);
      ctx.lineTo(face.vertices[2].x, face.vertices[2].y);
      ctx.closePath();
      ctx.fillStyle = pnlColor(face.pnl, maxAbs);
      ctx.fill();
      ctx.strokeStyle = 'rgba(51,65,85,.18)';
      ctx.lineWidth = 0.65;
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(15,23,42,.27)';
    ctx.lineWidth = 0.8;
    for (const row of points){
      ctx.beginPath();
      row.forEach((point,index) => index ? ctx.lineTo(point.x,point.y) : ctx.moveTo(point.x,point.y));
      ctx.stroke();
    }
    for (let col = 0; col < points[0].length; col++){
      ctx.beginPath();
      points.forEach((row,index) => index ? ctx.lineTo(row[col].x,row[col].y) : ctx.moveTo(row[col].x,row[col].y));
      ctx.stroke();
    }

    const zBottom = -0.55, zTop = 0.55, xLeft = -0.75, xRight = 0.75, yNear = -0.6, yFar = 0.6;
    const axes = [
      [project(xLeft,yNear,zBottom),project(xRight,yNear,zBottom)],
      [project(xLeft,yNear,zBottom),project(xLeft,yFar,zBottom)],
      [project(xLeft,yNear,zBottom),project(xLeft,yNear,zTop)]
    ];
    ctx.strokeStyle = '#475569';
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() || '#475569';
    ctx.lineWidth = 1.4;
    ctx.font = '11px Vazirmatn, Tahoma, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const axis of axes){
      ctx.beginPath(); ctx.moveTo(axis[0].x,axis[0].y); ctx.lineTo(axis[1].x,axis[1].y); ctx.stroke();
    }
    for (let i = 0; i <= 4; i++){
      const ratio = i / 4;
      const x = project(xLeft + (xRight-xLeft)*ratio,yNear,zBottom);
      const price = forecast.minPrice + (forecast.maxPrice-forecast.minPrice)*ratio;
      ctx.fillText(fmt0(price),x.x,x.y+14);
      const y = project(xLeft,yNear+(yFar-yNear)*ratio,zBottom);
      ctx.fillText(`${Math.round(forecast.maxDays*ratio)} روز`,y.x-8,y.y+13);
      const z = project(xLeft,yNear,zBottom+(zTop-zBottom)*ratio);
      const pnl = minPnl + pnlRange*ratio;
      ctx.textAlign = 'right';
      ctx.fillText(fmt0(pnl),z.x-7,z.y);
      ctx.textAlign = 'center';
    }
    ctx.font = '12px Vazirmatn, Tahoma, sans-serif';
    ctx.fillText('قیمت دارایی پایه',width*0.5,height-20);
    ctx.save();
    ctx.textAlign = 'left';
    ctx.fillText('زمان تا سررسید',12,20);
    ctx.textAlign = 'right';
    ctx.fillText('سود / زیان',width-12,20);
    ctx.restore();
  }

  function showPointTip(event){
    if (!forecast || !projectedPoints.length) return;
    const bounds = canvas.getBoundingClientRect();
    const x = event.clientX - bounds.left, y = event.clientY - bounds.top;
    let nearest = null, nearestDistance = Infinity;
    for (const point of projectedPoints){
      const distance = (point.x-x)**2 + (point.y-y)**2;
      if (distance < nearestDistance){ nearest = point; nearestDistance = distance; }
    }
    if (!nearest || nearestDistance > 32*32){ hideChartTip(); return; }
    const color = nearest.pnl >= 0 ? '#4ade80' : '#f87171';
    showChartTip(event.clientX,event.clientY,
      `<b>قیمت دارایی پایه: ${fmt0(nearest.price)}</b><br><span>تاریخ: ${nearest.date} · ${nearest.day} روز</span><br><b style="color:${color}">سود / زیان: ${fmt0(nearest.pnl)}</b>`);
  }

  function clearForecast(message){
    forecast = null;
    projectedPoints = [];
    summary.textContent = '';
    empty.textContent = message;
    empty.hidden = false;
  }

  document.getElementById('offsetForecastBtn').addEventListener('click', () => {
    try { calculate(); }
    catch (error){
      clearForecast(error.message);
      hint.textContent = 'اطلاعات لازم برای پیش‌بینی کامل نیست.';
    }
  });
  autoRangeInput.addEventListener('change', () => {
    if (!autoRangeInput.checked) return;
    const strategyName = strategySelect.value;
    if (!strategyName) return;
    try {
      const { spot } = buildLegs(strategyName);
      applyAutomaticPriceRange(spot);
      calculate();
    } catch (error){ clearForecast(error.message); }
  });
  minPriceInput.addEventListener('input', () => {
    if (autoRangeInput.checked) autoRangeInput.checked = false;
  });
  maxPriceInput.addEventListener('input', () => {
    if (autoRangeInput.checked) autoRangeInput.checked = false;
  });
  dayStepInput.addEventListener('change', () => {
    dayStepInput.value = String(Math.max(1, Math.floor(toNum(dayStepInput.value) || 1)));
  });
  strategySelect.addEventListener('change', () => {
    if (!strategySelect.value){ clearForecast('یک استراتژی فعال انتخاب کنید.'); return; }
    try { calculate(); }
    catch (error){ clearForecast(error.message); }
  });
  canvas.addEventListener('pointerdown', event => {
    event.preventDefault();
    drag = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
    hideChartTip();
  });
  canvas.addEventListener('pointermove', event => {
    if (drag && drag.pointerId === event.pointerId){
      event.preventDefault();
      azimuth += (event.clientX - drag.x) * 0.014;
      wrapAzimuth();
      elevation = Math.max(MIN_ELEVATION,Math.min(MAX_ELEVATION,elevation - (event.clientY-drag.y)*0.01));
      drag.x = event.clientX; drag.y = event.clientY;
      syncRotationControls();
      drawSurface();
    } else showPointTip(event);
  });
  const endDrag = () => { drag = null; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('lostpointercapture', endDrag);
  canvas.addEventListener('pointerleave', event => { if (!drag) hideChartTip(); });
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    zoom = Math.max(0.65, Math.min(1.6, zoom * (event.deltaY < 0 ? 1.08 : 0.92)));
    drawSurface();
  }, {passive:false});
  canvas.addEventListener('keydown', event => {
    const keyMap = {
      ArrowLeft: () => { azimuth -= 0.12; },
      ArrowRight: () => { azimuth += 0.12; },
      ArrowUp: () => { elevation = Math.min(MAX_ELEVATION, elevation + 0.10); },
      ArrowDown: () => { elevation = Math.max(MIN_ELEVATION, elevation - 0.10); },
      '+': () => { zoom = Math.min(1.6, zoom * 1.08); },
      '=': () => { zoom = Math.min(1.6, zoom * 1.08); },
      '-': () => { zoom = Math.max(0.65, zoom * 0.92); }
    };
    if (!keyMap[event.key]) return;
    event.preventDefault();
    keyMap[event.key]();
    wrapAzimuth();
    syncRotationControls();
    drawSurface();
  });
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label','سطح سه‌بعدی سود آفست؛ برای چرخش از کلیدهای جهتنما یا کشیدن ماوس استفاده کنید');

  function rotateBy(horizontal, vertical){
    azimuth += horizontal;
    wrapAzimuth();
    elevation = Math.max(MIN_ELEVATION,Math.min(MAX_ELEVATION,elevation + vertical));
    syncRotationControls();
    drawSurface();
  }
  document.getElementById('offsetRotateLeft').addEventListener('click', () => rotateBy(-0.18,0));
  document.getElementById('offsetRotateRight').addEventListener('click', () => rotateBy(0.18,0));
  document.getElementById('offsetRotateUp').addEventListener('click', () => rotateBy(0,0.12));
  document.getElementById('offsetRotateDown').addEventListener('click', () => rotateBy(0,-0.12));
  document.getElementById('offsetRotateReset').addEventListener('click', () => {
    azimuth = -0.72;
    elevation = 0.58;
    zoom = 1;
    syncRotationControls();
    drawSurface();
  });
  azimuthInput.addEventListener('input', () => {
    azimuth = Number(azimuthInput.value) * Math.PI / 180;
    syncRotationControls();
    drawSurface();
  });
  elevationInput.addEventListener('input', () => {
    elevation = Number(elevationInput.value) * Math.PI / 180;
    syncRotationControls();
    drawSurface();
  });
  window.addEventListener('resize', () => window.requestAnimationFrame(drawSurface));
  document.addEventListener('report-positions-changed', () => {
    const selected = strategySelect.value;
    const groups = renderStrategyOptions();
    if (selected && groups.has(selected)){
      try { calculate(); } catch (error){ clearForecast(error.message); }
    }
  });

  window.renderOffsetForecast = function(){
    const groups = renderStrategyOptions();
    if (forecast && groups.has(strategySelect.value)){
      try { calculate(); } catch (error){ clearForecast(error.message); }
    }
  };
  syncRotationControls();
  renderStrategyOptions();
})();
