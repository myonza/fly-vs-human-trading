/**
 * SVG 绘图：收盘价线与买卖点，以及简化神经网络的激活点阵。纯函数，只返回字符串，不访问 DOM，不引入图表库。
 *
 * 输入只来自 app-state.js 的 getView（chart、neural 字段），因此只包含当前交易日及之前的数据。
 * 纵轴范围只由已显示的收盘价决定。未来价格不会改变坐标轴，也不会出现在 SVG 中。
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

/**
 * 计算坐标。纵轴为 [最低收盘 − 边距, 最高收盘 + 边距]，只使用传入的 points。
 *
 * @param {{ date: string, close: number }[]} points 已显示的收盘价，按日期升序
 * @param {{ width?: number, height?: number, padding?: object }} [options]
 * @returns {{ coords: { x: number, y: number, date: string, close: number }[], yMin: number, yMax: number, ticks: number[], y: (v: number) => number, left: number, right: number, top: number, bottom: number, width: number, height: number }}
 */
export function priceGeometry(points, options = {}) {
  const { width, height, padding } = { ...CHART_LAYOUT, ...options };
  if (!Array.isArray(points) || points.length === 0) {
    throw new RangeError('没有可绘制的收盘价');
  }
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

/**
 * 收盘价线、买卖点和坐标轴的 SVG。买卖点按日期对齐到收盘价线上；玩家标记画在线上方，果蝇标记画在线下方。
 *
 * @param {{ symbol: string, points: { date: string, close: number }[], markers: object[] }} chart getView().chart
 * @param {object} [options] 尺寸覆盖（测试用）
 * @returns {string} <svg> 字符串
 */
export function priceChartSvg(chart, options = {}) {
  if (!chart || !Array.isArray(chart.points) || chart.points.length === 0) {
    throw new RangeError('图表数据为空');
  }
  const geometry = priceGeometry(chart.points, options);
  const { coords, y, left, right, top, bottom, width, height, ticks } = geometry;
  const first = chart.points[0];
  const last = chart.points[chart.points.length - 1];

  const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${fmt(c.x)} ${fmt(c.y)}`).join(' ');
  const gridLines = ticks
    .map((value) => {
      const gy = y(value);
      return `<line class="grid" x1="${fmt(left)}" x2="${fmt(right)}" y1="${fmt(gy)}" y2="${fmt(gy)}"/>` +
        `<text class="tick" x="${fmt(right + 6)}" y="${fmt(gy + 4)}">${value.toFixed(2)}</text>`;
    })
    .join('');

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
    const title = `${marker.date} ${isPlayer ? '玩家' : '果蝇'}${buy ? '买入' : '卖出'} ${chart.symbol}，成交价 ${Number(marker.price).toFixed(2)}`;
    return [`<path class="marker ${isPlayer ? 'player' : 'fly'} ${buy ? 'buy' : 'sell'}" d="${d}"><title>${esc(title)}</title></path>`];
  });

  const lastCoord = coords[coords.length - 1];
  const label = `${chart.symbol} ${chart.priceLabel ?? '复权收盘价'}，${first.date} 至 ${last.date}，共 ${chart.points.length} 个交易日`;

  return `<svg class="price-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">` +
    `${gridLines}` +
    `<path class="price-line" d="${linePath}" fill="none"/>` +
    `${markers.join('')}` +
    `<circle class="now" cx="${fmt(lastCoord.x)}" cy="${fmt(lastCoord.y)}" r="3.5"/>` +
    `<text class="axis" x="${fmt(left)}" y="${fmt(bottom + 18)}">${esc(first.date)}</text>` +
    `<text class="axis" x="${fmt(right)}" y="${fmt(bottom + 18)}" text-anchor="end">${esc(last.date)}</text>` +
    `</svg>`;
}

/**
 * 简化神经网络的激活点阵：第一隐藏层 32 个点，第二隐藏层 16 个点。
 * 颜色表示正负（正为蓝，负为橙），亮度（不透明度）由 |激活值| 决定。激活值来自 fly-model.js 的 forward。
 *
 * @param {{ symbol: string, date: string, a1: number[], a2: number[] }} neural getView().neural
 * @returns {string} <svg> 字符串
 */
export function neuralDotsSvg(neural) {
  const { a1, a2 } = neural ?? {};
  requireActivations(a1, NEURAL_LAYER_1, 'a1');
  requireActivations(a2, NEURAL_LAYER_2, 'a2');

  const layer1 = dotLayer(a1, 'a1', { labelY: 12, firstRowY: 30, rowStep: 24, label: `第一隐藏层 ${NEURAL_LAYER_1} 个点` });
  const layer2 = dotLayer(a2, 'a2', { labelY: 126, firstRowY: 144, rowStep: 24, label: `第二隐藏层 ${NEURAL_LAYER_2} 个点` });
  const label = `简化神经网络活动：${neural.symbol}，截至 ${neural.date}，第一隐藏层 ${NEURAL_LAYER_1} 个点，第二隐藏层 ${NEURAL_LAYER_2} 个点`;

  return `<svg class="neural-dots" viewBox="0 0 240 184" role="img" aria-label="${esc(label)}" xmlns="http://www.w3.org/2000/svg">` +
    layer1 +
    layer2 +
    `</svg>`;
}

function dotLayer(values, name, { labelY, firstRowY, rowStep, label }) {
  const dots = values
    .map((value, k) => {
      const col = k % NEURAL_COLUMNS;
      const row = Math.floor(k / NEURAL_COLUMNS);
      const cx = 30 + col * 26;
      const cy = firstRowY + row * rowStep;
      const fill = value >= 0 ? POS_COLOR : NEG_COLOR;
      const opacity = 0.1 + 0.9 * Math.abs(value);
      return `<circle cx="${cx}" cy="${cy}" r="9" fill="${fill}" fill-opacity="${opacity.toFixed(3)}" stroke="#334155" stroke-width="1">` +
        `<title>${name}[${k}] = ${value.toFixed(3)}</title></circle>`;
    })
    .join('');
  return `<text class="layer-label" x="12" y="${labelY}">${esc(label)}</text>${dots}`;
}

function requireActivations(values, length, name) {
  if (!Array.isArray(values) || values.length !== length) {
    throw new RangeError(`${name} 应为长度 ${length} 的数组`);
  }
  for (const value of values) {
    if (!(Number.isFinite(value) && Math.abs(value) <= 1)) {
      throw new RangeError(`${name} 含非法激活值: ${value}`);
    }
  }
}

function fmt(value) {
  return Number(value).toFixed(1);
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}
