import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHART_LOOKBACK_DAYS, createLevelGame } from '../src/app-state.js';
import { candlestickChartSvg, equityChartSvg, neuralDotsSvg, priceChartSvg, priceGeometry } from '../src/chart.js';
import { computeFeatures, forward, prepareInput } from '../src/fly-model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const indexFile = readJson('data/scenarios/index.json');
const entry = indexFile.scenarios.find((s) => s.market === 'US' && s.id === '2020-covid');
const data = readJson(`data/${entry.data}`);
const model = readJson(`data/${entry.model}`);
const { dates, pool } = data;
const startIndex = dates.indexOf(entry.levels[0].start);
const SYMBOL = pool[4];

function newGame(source = data) {
  return createLevelGame({ entry, data: source, model, levelIndex: 0 });
}

/** 连续锁定 n 天，每天确认"今日不操作"。 */
function holdDays(game, n) {
  for (let i = 0; i < n; i++) {
    assert.equal(game.chooseHold().ok, true);
    assert.equal(game.lockAndAdvance().ok, true);
  }
}

test('历史 K 线包含关卡前预热行情，但不渲染未来日期', () => {
  const game = newGame();
  holdDays(game, 10);
  const today = startIndex + 10;
  const view = game.getView({ selectedSymbol: SYMBOL });

  assert.equal(view.chart.points.length, CHART_LOOKBACK_DAYS, '显示当前交易日前最近 60 个交易日');
  assert.equal(view.chart.points[0].date, dates[today - CHART_LOOKBACK_DAYS + 1]);
  assert.equal(view.chart.points.at(-1).date, dates[today]);

  const svg = priceChartSvg(view.chart);
  const candles = candlestickChartSvg(view.chart);
  for (const future of dates.slice(today + 1)) {
    assert.ok(!svg.includes(future), `SVG 不应包含未来日期 ${future}`);
    assert.ok(!candles.includes(future), `K 线不应包含未来日期 ${future}`);
    assert.ok(!JSON.stringify(view).includes(`"${future}"`), `界面数据不应包含未来日期 ${future}`);
  }
});

test('改动未来价格不改变当日的图表、神经点阵和股票列表', () => {
  const today = 12;
  const mutated = structuredClone(data);
  for (const symbol of pool) {
    for (let i = startIndex + today + 1; i < dates.length; i++) {
      const row = mutated.series[symbol][i];
      for (const field of ['open', 'high', 'low', 'close', 'adjclose']) row[field] *= 3;
      row.volume = row.volume * 5 + 1;
    }
  }

  const original = newGame();
  const altered = newGame(mutated);
  holdDays(original, today);
  holdDays(altered, today);
  const a = original.getView({ selectedSymbol: SYMBOL });
  const b = altered.getView({ selectedSymbol: SYMBOL });

  assert.equal(priceChartSvg(a.chart), priceChartSvg(b.chart), '未来价格改变后，图表必须逐字相同');
  assert.equal(candlestickChartSvg(a.chart), candlestickChartSvg(b.chart), '未来价格改变后，K 线必须逐字相同');
  assert.equal(neuralDotsSvg(a.neural), neuralDotsSvg(b.neural), '未来价格改变后，神经点阵必须逐字相同');
  assert.deepEqual(a.stocks, b.stocks);
});

test('纵轴只由已显示的收盘价决定，且包含所有已显示的收盘价', () => {
  const game = newGame();
  holdDays(game, 6);
  const { chart } = game.getView({ selectedSymbol: SYMBOL });
  const closes = chart.points.map((p) => p.close);
  const low = Math.min(...closes);
  const high = Math.max(...closes);
  const geometry = priceGeometry(chart.points);

  assert.ok(geometry.yMin <= low && geometry.yMax >= high);
  const span = high - low;
  assert.ok(low - geometry.yMin <= span * 0.1 + high * 0.005, '下边距不应超过价格范围的约 8%');
  assert.ok(geometry.yMax - high <= span * 0.1 + high * 0.005, '上边距不应超过价格范围的约 8%');
});

test('买卖点只标在已发生的成交上：玩家买入在锁定后的当日显示，果蝇买入在调仓日显示', () => {
  const game = newGame();
  assert.equal(game.chooseOrder({ symbol: SYMBOL, side: 'buy', fraction: 0.25 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);
  const view = game.getView({ selectedSymbol: SYMBOL });
  const playerMarkers = view.chart.markers.filter((m) => m.actor === 'player');
  assert.equal(playerMarkers.length, 1);
  assert.equal(playerMarkers[0].date, dates[startIndex]);
  assert.equal(playerMarkers[0].side, 'buy');
  assert.ok(priceChartSvg(view.chart).includes('class="marker player buy"'));

  const fresh = newGame();
  holdDays(fresh, 1);
  const flyTrades = fresh.getView().lastLock.fly.trades;
  assert.ok(flyTrades.length > 0, '关卡起点是调仓日，果蝇应有成交');
  const flySymbol = flyTrades[0].symbol;
  const withFly = fresh.getView({ selectedSymbol: flySymbol });
  const flyMarker = withFly.chart.markers.find((m) => m.actor === 'fly');
  assert.ok(flyMarker, '果蝇在起点的成交应出现在对应股票的图表上');
  assert.equal(flyMarker.date, dates[startIndex]);
  assert.ok(priceChartSvg(withFly.chart).includes('class="marker fly '));
});

test('K 线包含 OHLC、成交量和买卖点，单根蜡烛也可渲染', () => {
  const game = newGame();
  game.chooseOrder({ symbol: SYMBOL, side: 'buy', fraction: 0.25 });
  game.lockAndAdvance();
  const { chart } = game.getView({ selectedSymbol: SYMBOL });
  const svg = candlestickChartSvg(chart, { locale: 'en' });

  assert.equal((svg.match(/data-candle=/g) ?? []).length, chart.points.length);
  assert.equal((svg.match(/class="wick"/g) ?? []).length, chart.points.length);
  assert.equal((svg.match(/class="body"/g) ?? []).length, chart.points.length);
  assert.equal((svg.match(/class="volume /g) ?? []).length, chart.points.length);
  assert.ok(svg.includes('class="marker player buy"'));
  assert.ok(svg.includes('candlestick chart'));
  assert.ok(svg.includes('data-indicator-line="ma5"'));
  assert.ok(svg.includes('data-indicator-line="rsi14"'));
  assert.ok(!svg.includes('data-panel="macd"'));
  assert.ok(!svg.includes('bollinger-area'));

  const all = candlestickChartSvg(chart, {
    locale: 'en',
    indicators: { ma: true, volume: true, rsi: true, macd: true, bollinger: true },
  });
  assert.ok(all.includes('data-panel="macd"'));
  assert.ok(all.includes('data-indicator-line="macd-dif"'));
  assert.ok(all.includes('bollinger-area'));

  const noVolume = candlestickChartSvg(chart, { indicators: { ma: false, volume: false, rsi: false, macd: false, bollinger: false } });
  assert.ok(!noVolume.includes('data-panel="volume"'));
  assert.ok(!noVolume.includes('data-indicator-line="ma5"'));

  const point = chart.points[0];
  const single = candlestickChartSvg({ ...chart, points: [point], markers: [] });
  assert.ok(single.includes('data-candle='));
});

test('K 线拒绝缺失或矛盾的 OHLC', () => {
  const base = { date: dates[startIndex], open: 10, high: 12, low: 8, close: 11, volume: 100 };
  assert.throws(() => candlestickChartSvg({ symbol: SYMBOL, points: [{ ...base, high: 9 }], markers: [] }), RangeError);
  assert.throws(() => candlestickChartSvg({ symbol: SYMBOL, points: [{ ...base, low: 0 }], markers: [] }), RangeError);
});

test('神经点阵：第一层 32 个点、第二层 16 个点，激活值与按完整序列重算的前向结果一致', () => {
  const game = newGame();
  holdDays(game, 3);
  const view = game.getView({ selectedSymbol: SYMBOL });
  const neural = view.neural;

  assert.equal(neural.a1.length, 32);
  assert.equal(neural.a2.length, 16);
  assert.ok(neural.a1.every((v) => Math.abs(v) < 1), 'tanh 输出应在 (-1, 1) 内');
  assert.ok(neural.a2.every((v) => Math.abs(v) < 1));
  assert.equal(neural.date, dates[startIndex + 2], '点阵对应最近一次锁定的交易日');
  assert.ok(Math.abs(neural.probs.reduce((a, b) => a + b, 0) - 1) < 1e-12);

  const seriesByStock = pool.map((symbol) => data.series[symbol]);
  const day = dates.indexOf(neural.date);
  const features = computeFeatures(seriesByStock, day);
  const independent = forward(prepareInput(features[pool.indexOf(SYMBOL)], model), model);
  for (let k = 0; k < 32; k++) assert.ok(Math.abs(neural.a1[k] - independent.a1[k]) < 1e-12, `a1[${k}]`);
  for (let k = 0; k < 16; k++) assert.ok(Math.abs(neural.a2[k] - independent.a2[k]) < 1e-12, `a2[${k}]`);
  assert.ok(Math.abs(neural.score - independent.score) < 1e-12);
});

test('神经点阵在第一次锁定前不显示，且 SVG 含 48 个点并标注"简化神经网络活动"', () => {
  const game = newGame();
  assert.equal(game.getView({ selectedSymbol: SYMBOL }).neural, null, '锁定前不应有神经数据');

  holdDays(game, 1);
  const svg = neuralDotsSvg(game.getView({ selectedSymbol: SYMBOL }).neural);
  assert.equal((svg.match(/<circle /g) ?? []).length, 48);
  assert.ok(svg.includes('简化神经网络活动'));
  assert.ok(svg.includes('第一隐藏层 32 个点'));
  assert.ok(svg.includes('第二隐藏层 16 个点'));
});

test('神经点阵拒绝长度不对或激活值越界的输入', () => {
  const base = { symbol: SYMBOL, date: dates[startIndex], a1: new Array(32).fill(0), a2: new Array(16).fill(0) };
  assert.throws(() => neuralDotsSvg({ ...base, a1: new Array(31).fill(0) }), RangeError);
  assert.throws(() => neuralDotsSvg({ ...base, a2: new Array(17).fill(0) }), RangeError);
  assert.throws(() => neuralDotsSvg({ ...base, a1: [1.5, ...new Array(31).fill(0)] }), RangeError);
});

test('图表拒绝空数据和非正的收盘价', () => {
  assert.throws(() => priceChartSvg({ symbol: SYMBOL, points: [], markers: [] }), RangeError);
  assert.throws(() => priceGeometry([{ date: dates[startIndex], close: 0 }]), RangeError);
  const single = priceChartSvg({ symbol: SYMBOL, points: [{ date: dates[startIndex], close: 50 }], markers: [] });
  assert.ok(single.includes('class="now"'), '只有一个收盘价时仍应渲染当前点');
});

test('净值对比图支持单日与多日曲线，且不包含未来日期或受未来价格影响', () => {
  const game = newGame();
  const day1 = game.getView({ selectedSymbol: SYMBOL }).equityCurve;
  assert.equal(day1.dates.length, 1);
  const day1Svg = equityChartSvg(day1);
  assert.ok(day1Svg.includes('data-equity-line="player"'));
  assert.ok(day1Svg.includes('data-equity-line="fly"'));

  const mutated = structuredClone(data);
  const today = 8;
  for (const symbol of pool) {
    for (let i = startIndex + today + 1; i < dates.length; i++) {
      for (const field of ['open', 'high', 'low', 'close', 'adjclose']) mutated.series[symbol][i][field] *= 2;
    }
  }
  const altered = newGame(mutated);
  holdDays(game, today);
  holdDays(altered, today);
  const aCurve = game.getView().equityCurve;
  const bCurve = altered.getView().equityCurve;
  assert.equal(aCurve.dates.length, today + 1);
  assert.deepEqual(aCurve, bCurve);
  assert.equal(equityChartSvg(aCurve), equityChartSvg(bCurve));
  assert.throws(() => equityChartSvg({ dates: [], player: [], fly: [], initialCash: 100 }), RangeError);
});
