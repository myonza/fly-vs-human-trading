/**
 * SVG 绘图：收盘价折线、带技术指标的 K 线、简化神经网络点阵。
 * 所有输入只来自 app-state.js 的 getView，因此只包含当前交易日及之前的数据。
 */

const CHART_LAYOUT = Object.freeze({
  width: 640,
  height: 260,
  padding: Object.freeze({ top: 14, right: 58, bottom: 26, left: 10 }),
});

const NEURAL_LAYER_1 = 32;
const NEURAL_LAYER_2 = 16;
const NEURAL_COLUMNS = 8;
const POS_COLOR = '#38bdf8';
const NEG_COLOR = '#f59e0b';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** 计算收盘价折线坐标。纵轴只使用传入 points 的 close。 */
export function priceGeometry(points, options = {}) {
  const { width, height, padding } = { ...CHART_LAYOUT, ...options };
  if (!Array.isArray(points) || points.length === 0) throw new RangeError('没有可绘制的收盘价');
  for (const point of points) {
    if (!(Number.isFinite(point.close) && point.close > 0)) {
      throw new RangeError(`${point.date} 的收盘价无效: ${point.close}`);
    }
  }

  const closes = points.map((point) => point.close);
  const low = Math.min(...closes);
  const high = Math.max(...closes);
  const margin = Math.max((high - low) * 0.08, high * 0.005);
  const yMin = low - margin;
  const yMax = high + margin;
  const left = padding.left;
  const right = width - padding.right;
  const top = padding.top;
  const bottom = height - padding.bottom;
  const x = (i) => (points.length === 1 ? (left + right) / 2 : left + (i / (points.length - 1)) * (right - left));
  const y = (value) => top + (1 - (value - yMin) / (yMax - yMin)) * (bottom - top);
  const ticks = [0, 1, 2, 3, 4].map((k) => yMin + ((yMax - yMin) * k) / 4);
  const coords = points.map((point, i) => ({ x: x(i), y: y(point.close), date: point.date, close: point.close }));
  return { coords, yMin, yMax, ticks, y, left, right, top, bottom, width, height };
}

/** 收盘价折线、买卖点和坐标轴。 */
export function priceChartSvg(chart, options = {}) {
  if (!chart || !Array.isArray(chart.points) || chart.points.length === 0) throw new RangeError('图表数据为空');
  const geometry = priceGeometry(chart.points, options);
  const english = options.locale === 'en' || options.locale === 'en-US';
  const { coords, y, left, right, top, bottom, width, height, ticks } = geometry;
  const first = chart.points[0];
  const last = chart.points[chart.points.length - 1];
  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${fmt(c.x)} ${fmt(c.y)}`).join(' ');
  const gridLines = ticks.map((value) => {
    const gy = y(value);
    return `<line class="grid" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(gy)}" y2="${fmt(gy)}"/>` +
      `<text class="tick" x="${fmt(right + 6)}" y="${fmt(gy + 4)}">${value.toFixed(2)}</text>`;
  }).join('');

  const indexByDate = new Map(chart.points.map((point, i) => [point.date, i]));
  const markers = (chart.markers ?? []).flatMap((marker) => {
    const i = indexByDate.get(marker.date);
    if (i === undefined) return [];
    const c = coords[i];
    const isPlayer = marker.actor === 'player';
    const cy = c.y + (isPlayer ? -14 : 14);
    const buy = marker.side === 'buy';
    const d = buy
      ? `M${fmt(c.x)} ${fmt(cy - 6)} L${fmt(c.x + 6)} ${fmt(cy + 5)} L${fmt(c.x - 6)} ${fmt(cy + 5)} Z`
      : `M${fmt(c.x)} ${fmt(cy + 6)} L${fmt(c.x + 6)} ${fmt(cy - 5)} L${fmt(c.x - 6)} ${fmt(cy - 5)} Z`;
    const title = english
      ? `${marker.date} ${isPlayer ? 'you' : 'fly brain'} ${buy ? 'buy' : 'sell'} ${chart.symbol} at ${Number(marker.price).toFixed(2)}`
      : `${marker.date} ${isPlayer ? '玩家' : '果蝇脑'}${buy ? '买入' : '卖出'} ${chart.symbol}，成交价 ${Number(marker.price).toFixed(2)}`;
    return [`<path class="marker ${isPlayer ? 'player' : 'fly'} ${buy ? 'buy' : 'sell'}" d="${d}"><title>${esc(title)}</title></path>`];
  }).join('');

  const lastCoord = coords[coords.length - 1];
  const label = english
    ? `${chart.symbol} ${chart.priceLabel ?? 'adjusted close'}, ${first.date} to ${last.date}, ${chart.points.length} trading days`
    : `${chart.symbol} ${chart.priceLabel ?? '复权收盘价'}，${first.date} 至 ${last.date}，共 ${chart.points.length} 个交易日`;
  return `<svg class="price-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">` +
    `${gridLines}` +
    `<path class="price-line" d="${linePath}" fill="none"/>` +
    `${markers}` +
    `<circle class="now" cx="${fmt(lastCoord.x)}" cy="${fmt(lastCoord.y)}" r="3.5"/>` +
    `<text class="axis" x="${fmt(left)}" y="${fmt(bottom + 18)}">${esc(first.date)}</text>` +
    `<text class="axis" x="${fmt(right)}" y="${fmt(bottom + 18)}" text-anchor="end">${esc(last.date)}</text>` +
    `</svg>`;
}

/**
 * K 线 + 成交量 + RSI + MACD + 均线 + 布林带。
 * options.indicators: { ma, volume, rsi, macd, bollinger }
 */
export function candlestickChartSvg(chart, options = {}) {
  if (!chart || !Array.isArray(chart.points) || chart.points.length === 0) throw new RangeError('K 线数据为空');
  const english = options.locale === 'en' || options.locale === 'en-US';
  const flags = { ma: true, volume: true, rsi: true, macd: false, bollinger: false, ...(options.indicators ?? {}) };
  const points = chart.points;
  for (const point of points) {
    for (const field of ['open', 'high', 'low', 'close']) {
      if (!(Number.isFinite(point[field]) && point[field] > 0)) throw new RangeError(`${point.date} 的 ${field} 无效`);
    }
    if (point.high < Math.max(point.open, point.close) || point.low > Math.min(point.open, point.close)) {
      throw new RangeError(`${point.date} 的 OHLC 关系无效`);
    }
  }

  const width = 760;
  const left = 10;
  const right = width - 70;
  const priceTop = 18;
  const priceHeight = 210;
  const priceBottom = priceTop + priceHeight;
  const panelGap = 14;
  const panelSpecs = [];
  if (flags.volume) panelSpecs.push({ key: 'volume', height: 52 });
  if (flags.rsi) panelSpecs.push({ key: 'rsi', height: 66 });
  if (flags.macd) panelSpecs.push({ key: 'macd', height: 66 });
  let cursor = priceBottom + panelGap;
  for (const panel of panelSpecs) {
    panel.top = cursor;
    panel.bottom = cursor + panel.height;
    cursor = panel.bottom + panelGap;
  }
  const height = Math.max(260, cursor + 18);
  const step = points.length === 1 ? 0 : (right - left) / (points.length - 1);
  const x = (index) => points.length === 1 ? (left + right) / 2 : left + index * step;
  const bodyWidth = Math.max(2.5, Math.min(11, step * 0.62 || 10));
  const series = (values) => {
    if (!Array.isArray(values)) return new Array(points.length).fill(null);
    return values.length === points.length ? values : values.slice(-points.length);
  };
  const indicators = chart.indicators ?? {};
  const ma5 = series(indicators.ma5);
  const ma20 = series(indicators.ma20);
  const volumeMa20 = series(indicators.volumeMa20);
  const rsi14 = series(indicators.rsi14);
  const macd = {
    dif: series(indicators.macd?.dif),
    dea: series(indicators.macd?.dea),
    hist: series(indicators.macd?.hist),
  };
  const bollinger = {
    upper: series(indicators.bollinger?.upper),
    middle: series(indicators.bollinger?.middle),
    lower: series(indicators.bollinger?.lower),
  };

  const priceValues = points.flatMap((point) => [point.low, point.high]);
  if (flags.bollinger) {
    for (const values of [bollinger.upper, bollinger.lower]) {
      for (const value of values) if (value !== null && Number.isFinite(value)) priceValues.push(value);
    }
  }
  const low = Math.min(...priceValues);
  const high = Math.max(...priceValues);
  const margin = Math.max((high - low) * 0.08, high * 0.005);
  const yMin = low - margin;
  const yMax = high + margin;
  const y = (value) => priceTop + (1 - (value - yMin) / (yMax - yMin)) * (priceBottom - priceTop);
  const ticks = [0, 1, 2, 3, 4].map((k) => yMin + ((yMax - yMin) * k) / 4);
  const grid = ticks.map((value) => {
    const gy = y(value);
    return `<line class="grid" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(gy)}" y2="${fmt(gy)}"/>` +
      `<text class="tick" x="${fmt(right + 6)}" y="${fmt(gy + 4)}">${value.toFixed(2)}</text>`;
  }).join('');

  const bollingerSvg = flags.bollinger ? `
    <path class="bollinger-area" d="${bandPath(bollinger.upper, bollinger.lower, x, y)}"/>
    <path class="indicator-line bollinger-upper" d="${linePath(bollinger.upper, x, y)}"/>
    <path class="indicator-line bollinger-lower" d="${linePath(bollinger.lower, x, y)}"/>
    <path class="indicator-line bollinger-middle" d="${linePath(bollinger.middle, x, y)}"/>` : '';

  const candles = points.map((point, index) => {
    const cx = x(index);
    const up = point.close >= point.open;
    const bodyTop = y(Math.max(point.open, point.close));
    const bodyBottom = y(Math.min(point.open, point.close));
    const bodyHeight = Math.max(1.5, bodyBottom - bodyTop);
    const title = english
      ? `${point.date} O ${point.open.toFixed(2)} H ${point.high.toFixed(2)} L ${point.low.toFixed(2)} C ${point.close.toFixed(2)} V ${Math.round(point.volume)}`
      : `${point.date} 开 ${point.open.toFixed(2)} 高 ${point.high.toFixed(2)} 低 ${point.low.toFixed(2)} 收 ${point.close.toFixed(2)} 量 ${Math.round(point.volume)}`;
    return `<g class="candle ${up ? 'up' : 'down'}" data-candle="${esc(point.date)}">
      <title>${esc(title)}</title>
      <line class="wick" x1="${fmt(cx)}" x2="${fmt(cx)}" y1="${fmt(y(point.high))}" y2="${fmt(y(point.low))}"/>
      <rect class="body" x="${fmt(cx - bodyWidth / 2)}" y="${fmt(bodyTop)}" width="${fmt(bodyWidth)}" height="${fmt(bodyHeight)}" rx="0.5"/>
    </g>`;
  }).join('');

  const maSvg = flags.ma ? `
    <path class="indicator-line ma5" data-indicator-line="ma5" d="${linePath(ma5, x, y)}"/>
    <path class="indicator-line ma20" data-indicator-line="ma20" d="${linePath(ma20, x, y)}"/>` : '';

  const indexByDate = new Map(points.map((point, index) => [point.date, index]));
  const markers = (chart.markers ?? []).flatMap((marker) => {
    const index = indexByDate.get(marker.date);
    if (index === undefined) return [];
    const point = points[index];
    const cx = x(index);
    const isPlayer = marker.actor === 'player';
    const cy = y(point.close) + (isPlayer ? -17 : 17);
    const buy = marker.side === 'buy';
    const d = buy
      ? `M${fmt(cx)} ${fmt(cy - 6)} L${fmt(cx + 6)} ${fmt(cy + 5)} L${fmt(cx - 6)} ${fmt(cy + 5)} Z`
      : `M${fmt(cx)} ${fmt(cy + 6)} L${fmt(cx + 6)} ${fmt(cy - 5)} L${fmt(cx - 6)} ${fmt(cy - 5)} Z`;
    const title = english
      ? `${marker.date} ${isPlayer ? 'you' : 'fly brain'} ${buy ? 'buy' : 'sell'} ${chart.symbol} at ${Number(marker.price).toFixed(2)}`
      : `${marker.date} ${isPlayer ? '玩家' : '果蝇脑'}${buy ? '买入' : '卖出'} ${chart.symbol}，成交价 ${Number(marker.price).toFixed(2)}`;
    return [`<path class="marker ${isPlayer ? 'player' : 'fly'} ${buy ? 'buy' : 'sell'}" d="${d}"><title>${esc(title)}</title></path>`];
  }).join('');

  const volumePanel = panelSpecs.find((panel) => panel.key === 'volume');
  let volumeSvg = '';
  if (volumePanel) {
    const maxVolume = Math.max(1, ...points.map((point) => Number.isFinite(point.volume) ? point.volume : 0));
    const vy = (value) => volumePanel.bottom - (value / maxVolume) * (volumePanel.bottom - volumePanel.top);
    const bars = points.map((point, index) => {
      const cx = x(index);
      const volumeHeight = (point.volume / maxVolume) * (volumePanel.bottom - volumePanel.top);
      return `<rect class="volume ${point.close >= point.open ? 'up' : 'down'}" x="${fmt(cx - bodyWidth / 2)}" y="${fmt(volumePanel.bottom - volumeHeight)}" width="${fmt(bodyWidth)}" height="${fmt(volumeHeight)}"/>`;
    }).join('');
    volumeSvg = `<g class="indicator-panel volume-panel" data-panel="volume">
      <text class="panel-label" x="${left}" y="${fmt(volumePanel.top - 5)}">${english ? 'VOLUME + MA20' : '成交量 + MA20'}</text>
      ${bars}
      <path class="indicator-line volume-ma20" d="${linePath(volumeMa20, x, vy)}"/>
    </g>`;
  }

  const rsiPanel = panelSpecs.find((panel) => panel.key === 'rsi');
  let rsiSvg = '';
  if (rsiPanel) {
    const ry = (value) => rsiPanel.bottom - (value / 100) * (rsiPanel.bottom - rsiPanel.top);
    const guides = [30, 50, 70].map((value) => `<line class="guide" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(ry(value))}" y2="${fmt(ry(value))}"/><text class="panel-tick" x="${fmt(right + 6)}" y="${fmt(ry(value) + 3)}">${value}</text>`).join('');
    const current = [...rsi14].reverse().find((value) => value !== null);
    rsiSvg = `<g class="indicator-panel rsi-panel" data-panel="rsi">
      <text class="panel-label" x="${left}" y="${fmt(rsiPanel.top - 5)}">RSI(14)</text>
      ${guides}
      <path class="indicator-line rsi-line" data-indicator-line="rsi14" d="${linePath(rsi14, x, ry)}"/>
      ${current === null ? '' : `<text class="panel-value" x="${fmt(right)}" y="${fmt(rsiPanel.top - 5)}" text-anchor="end">${current.toFixed(1)}</text>`}
    </g>`;
  }

  const macdPanel = panelSpecs.find((panel) => panel.key === 'macd');
  let macdSvg = '';
  if (macdPanel) {
    const values = [...macd.dif, ...macd.dea, ...macd.hist].filter((value) => value !== null && Number.isFinite(value));
    const min = Math.min(0, ...values);
    const max = Math.max(0, ...values);
    const span = Math.max(max - min, 1e-9);
    const my = (value) => macdPanel.top + (1 - (value - min) / span) * (macdPanel.bottom - macdPanel.top);
    const zeroY = my(0);
    const histBars = macd.hist.map((value, index) => {
      if (value === null) return '';
      const cx = x(index);
      const barY = my(value);
      return `<rect class="macd-hist ${value >= 0 ? 'up' : 'down'}" x="${fmt(cx - bodyWidth / 2)}" y="${fmt(Math.min(zeroY, barY))}" width="${fmt(bodyWidth)}" height="${fmt(Math.max(1, Math.abs(zeroY - barY)))}"/>`;
    }).join('');
    macdSvg = `<g class="indicator-panel macd-panel" data-panel="macd">
      <text class="panel-label" x="${left}" y="${fmt(macdPanel.top - 5)}">MACD(12,26,9)</text>
      <line class="guide zero" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(zeroY)}" y2="${fmt(zeroY)}"/>
      ${histBars}
      <path class="indicator-line macd-dif" data-indicator-line="macd-dif" d="${linePath(macd.dif, x, my)}"/>
      <path class="indicator-line macd-dea" data-indicator-line="macd-dea" d="${linePath(macd.dea, x, my)}"/>
    </g>`;
  }

  const first = points[0];
  const last = points[points.length - 1];
  const active = Object.entries(flags).filter(([, enabled]) => enabled).map(([key]) => key).join(', ');
  const label = english
    ? `${chart.symbol} candlestick chart with ${active}, ${first.date} to ${last.date}, ${points.length} trading days`
    : `${chart.symbol} K 线图，指标 ${active}，${first.date} 至 ${last.date}，共 ${points.length} 个交易日`;
  return `<svg class="price-chart candlestick-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">
    ${grid}
    ${bollingerSvg}
    ${candles}
    ${maSvg}
    ${markers}
    ${volumeSvg}
    ${rsiSvg}
    ${macdSvg}
    <text class="axis" x="${fmt(left)}" y="${fmt(height - 8)}">${esc(first.date)}</text>
    <text class="axis" x="${fmt(right)}" y="${fmt(height - 8)}" text-anchor="end">${esc(last.date)}</text>
  </svg>`;
}

/** 双方净值收益率走势对比图（玩家 vs 果蝇脑）。纵轴为相对初始资金的收益率。 */
export function equityChartSvg(curve, options = {}) {
  const { dates, player, fly, initialCash } = curve ?? {};
  if (!Array.isArray(dates) || dates.length === 0 || !Array.isArray(player) || !Array.isArray(fly)) {
    throw new RangeError('净值对比图数据不完整');
  }
  if (player.length !== dates.length || fly.length !== dates.length) {
    throw new RangeError('净值对比图日期与序列长度不一致');
  }
  if (!(Number.isFinite(initialCash) && initialCash > 0)) {
    throw new RangeError(`净值对比图初始资金无效: ${initialCash}`);
  }
  const toReturn = (value, i, name) => {
    if (!(Number.isFinite(value) && value >= 0)) {
      throw new RangeError(`${dates[i]} 的 ${name} 净值无效: ${value}`);
    }
    return value / initialCash - 1;
  };
  const playerRet = player.map((v, i) => toReturn(v, i, 'player'));
  const flyRet = fly.map((v, i) => toReturn(v, i, 'fly'));

  const english = options.locale === 'en' || options.locale === 'en-US';
  const width = options.width ?? 640;
  const height = options.height ?? (options.compact ? 148 : 200);
  const padding = { top: 14, right: 58, bottom: 24, left: 10 };
  const left = padding.left;
  const right = width - padding.right;
  const top = padding.top;
  const bottom = height - padding.bottom;

  const allValues = [0, ...playerRet, ...flyRet];
  const minVal = Math.min(...allValues);
  const maxVal = Math.max(...allValues);
  const span = Math.max(maxVal - minVal, 0.01);
  const pad = span * 0.12;
  const yMin = minVal - pad;
  const yMax = maxVal + pad;
  const x = (i) => (dates.length === 1 ? (left + right) / 2 : left + (i / (dates.length - 1)) * (right - left));
  const y = (value) => top + (1 - (value - yMin) / (yMax - yMin)) * (bottom - top);

  const ticks = [0, 1, 2].map((k) => yMin + ((yMax - yMin) * k) / 2);
  const formatPct = (val) => `${val > 0 ? '+' : val < 0 ? '-' : ''}${Math.abs(val * 100).toFixed(1)}%`;
  const grid = ticks.map((val) => {
    const gy = y(val);
    return `<line class="grid" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(gy)}" y2="${fmt(gy)}"/>` +
      `<text class="tick" x="${fmt(right + 6)}" y="${fmt(gy + 4)}">${formatPct(val)}</text>`;
  }).join('');
  const zeroY = y(0);
  const zeroLine = `<line class="equity-zero" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(zeroY)}" y2="${fmt(zeroY)}"/>`;
  const poly = (series) => series.map((val, i) => `${i === 0 ? 'M' : 'L'}${fmt(x(i))} ${fmt(y(val))}`).join(' ');
  const lastIdx = dates.length - 1;
  const pLastX = x(lastIdx);
  const pLastY = y(playerRet[lastIdx]);
  const fLastY = y(flyRet[lastIdx]);
  const firstDate = dates[0];
  const lastDate = dates[lastIdx];
  const label = english
    ? `Equity return comparison: player vs fly brain from ${firstDate} to ${lastDate}`
    : `总资产收益率对比：玩家与果蝇脑，${firstDate} 至 ${lastDate}`;

  return `<svg class="price-chart equity-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">` +
    `${grid}${zeroLine}` +
    `<path class="equity-line fly" data-equity-line="fly" d="${poly(flyRet)}" fill="none"/>` +
    `<path class="equity-line player" data-equity-line="player" d="${poly(playerRet)}" fill="none"/>` +
    `<circle class="equity-dot fly" cx="${fmt(pLastX)}" cy="${fmt(fLastY)}" r="3.5"/>` +
    `<circle class="equity-dot player" cx="${fmt(pLastX)}" cy="${fmt(pLastY)}" r="3.5"/>` +
    `<text class="axis" x="${fmt(left)}" y="${fmt(height - 7)}">${esc(firstDate)}</text>` +
    (dates.length > 1 ? `<text class="axis" x="${fmt(right)}" y="${fmt(height - 7)}" text-anchor="end">${esc(lastDate)}</text>` : '') +
    `</svg>`;
}

/** 简化神经网络的激活点阵：第一隐藏层 32 个点，第二隐藏层 16 个点。 */
export function neuralDotsSvg(neural, locale = 'zh-CN') {
  const english = locale === 'en' || locale === 'en-US';
  const { a1, a2 } = neural ?? {};
  requireActivations(a1, NEURAL_LAYER_1, 'a1');
  requireActivations(a2, NEURAL_LAYER_2, 'a2');
  const layer1 = dotLayer(a1, 'a1', { labelY: 12, firstRowY: 30, rowStep: 24, label: english ? `Hidden layer 1 · ${NEURAL_LAYER_1} nodes` : `第一隐藏层 ${NEURAL_LAYER_1} 个点` });
  const layer2 = dotLayer(a2, 'a2', { labelY: 126, firstRowY: 144, rowStep: 24, label: english ? `Hidden layer 2 · ${NEURAL_LAYER_2} nodes` : `第二隐藏层 ${NEURAL_LAYER_2} 个点` });
  const label = english
    ? `Simplified neural activity: ${neural.symbol}, through ${neural.date}, hidden layer 1 has ${NEURAL_LAYER_1} nodes, hidden layer 2 has ${NEURAL_LAYER_2} nodes`
    : `简化神经网络活动：${neural.symbol}，截至 ${neural.date}，第一隐藏层 ${NEURAL_LAYER_1} 个点，第二隐藏层 ${NEURAL_LAYER_2} 个点`;
  return `<svg class="neural-dots" viewBox="0 0 240 184" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">${layer1}${layer2}</svg>`;
}

function linePath(values, x, y) {
  let path = '';
  let open = false;
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) {
      open = false;
      return;
    }
    path += `${open ? 'L' : 'M'}${fmt(x(index))} ${fmt(y(value))}`;
    open = true;
  });
  return path;
}

function bandPath(upper, lower, x, y) {
  const indices = upper.map((value, index) => value !== null && lower[index] !== null ? index : -1).filter((index) => index >= 0);
  if (indices.length < 2) return '';
  const first = indices[0];
  const last = indices[indices.length - 1];
  const range = Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  const top = range.map((index) => `L${fmt(x(index))} ${fmt(y(upper[index]))}`).join('');
  const bottom = range.slice().reverse().map((index) => `L${fmt(x(index))} ${fmt(y(lower[index]))}`).join('');
  return `M${fmt(x(first))} ${fmt(y(upper[first]))}${top}${bottom}Z`;
}

function dotLayer(values, name, { labelY, firstRowY, rowStep, label }) {
  const dots = values.map((value, k) => {
    const col = k % NEURAL_COLUMNS;
    const row = Math.floor(k / NEURAL_COLUMNS);
    const cx = 30 + col * 26;
    const cy = firstRowY + row * rowStep;
    const fill = value >= 0 ? POS_COLOR : NEG_COLOR;
    const opacity = 0.1 + 0.9 * Math.abs(value);
    return `<circle cx="${cx}" cy="${cy}" r="9" fill="${fill}" fill-opacity="${opacity.toFixed(3)}" stroke="#334155" stroke-width="1"><title>${name}[${k}] = ${value.toFixed(3)}</title></circle>`;
  }).join('');
  return `<text class="layer-label" x="12" y="${labelY}">${esc(label)}</text>${dots}`;
}

function requireActivations(values, length, name) {
  if (!Array.isArray(values) || values.length !== length) throw new RangeError(`${name} 应为长度 ${length} 的数组`);
  for (const value of values) {
    if (!(Number.isFinite(value) && Math.abs(value) <= 1)) throw new RangeError(`${name} 含非法激活值: ${value}`);
  }
}

function fmt(value) {
  return Number(value).toFixed(1);
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}
