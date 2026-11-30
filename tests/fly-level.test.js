import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeFeatures, decideTargets, scoreStocks } from '../src/fly-model.js';
import { runFlyLevel, suspendedAt, suspendedAtStart } from '../src/fly-level.js';
import { CN_RULES } from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const model = JSON.parse(readFileSync(path.join(ROOT, 'data/models/CN-2015-crash.json'), 'utf8'));

const START = 30;
const END = 50;

/** 固定种子的伪随机数，保证测试可复现。 */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dateOf = (t) => new Date(Date.UTC(2024, 0, 1 + t)).toISOString().slice(0, 10);

/** 六只主板股票的随机行情，60 个交易日。 */
function marketSeries(seed) {
  const rand = mulberry32(seed);
  return Array.from({ length: 6 }, () => {
    let price = 10 + rand() * 20;
    return Array.from({ length: 60 }, (_, t) => {
      price = Math.max(1, Math.round(price * (1 + (rand() - 0.5) * 0.1) * 100) / 100);
      return { date: dateOf(t), open: price, high: price, low: price, close: price, adjclose: price, volume: 1e6 * (1 + rand()), suspended: false };
    });
  });
}

const SYMBOLS = ['600021', '600022', '600023', '600024', '600025', '600026'];

function runWith(seriesByStock) {
  return runFlyLevel({
    symbols: SYMBOLS,
    seriesByStock,
    model,
    rules: CN_RULES,
    startIndex: START,
    endIndex: END,
  });
}

test('开始日停牌的股票只在开始日被排除：仍参与评分，开始日权重为 0 且不成交；之后调仓日的权重与对照组相同', () => {
  const base = marketSeries(20261126);
  const scores = scoreStocks(computeFeatures(base, START), model);
  const top = scores.indexOf(Math.max(...scores));
  assert.ok(scores[top] > 0, '构造前提：最高分须为正，否则测试无意义');

  // 对照：不停牌时，最高分股票在第一次调仓就被选中。
  const control = runWith(base);
  assert.ok(control.decisions[0].weights[top] > 0, '对照组中最高分股票应被选中');

  // 开始日停牌：同一行情，只把最高分股票在开始日标记为停牌。
  const halted = base.map((rows, i) =>
    i === top ? rows.map((row, t) => (t === START ? { ...row, suspended: true } : row)) : rows,
  );
  assert.deepEqual(suspendedAtStart(halted, START).map((flag, i) => (flag ? i : -1)).filter((i) => i >= 0), [top]);

  const result = runWith(halted);
  assert.equal(result.decisions[0].scores[top], scores[top], '停牌股票仍应有分数');
  assert.equal(result.decisions[0].weights[top], 0, '开始日停牌股票权重为 0');
  const tradedOnStart = result.decisions[0].trades.filter((trade) => trade.symbol === SYMBOLS[top]);
  assert.equal(tradedOnStart.length, 0, '开始日停牌股票当日不成交');

  // 排除只作用于开始日：此后各调仓日该股票未停牌，权重与对照组相同。
  for (const decision of result.decisions.slice(1)) {
    const expected = control.decisions.find((d) => d.dayIndex === decision.dayIndex);
    assert.deepEqual(decision.weights, expected.weights, `第 ${decision.dayIndex} 天权重不应受开始日停牌影响`);
  }
});

test('suspendedAtStart 只看关卡开始日的标记，开始日之后才停牌的股票不排除', () => {
  const base = marketSeries(7);
  const later = base.map((rows, i) =>
    i === 2 ? rows.map((row, t) => (t === START + 1 ? { ...row, suspended: true } : row)) : rows,
  );
  assert.deepEqual(suspendedAtStart(later, START), [false, false, false, false, false, false]);
  assert.deepEqual(suspendedAtStart(later, START + 1), [false, false, true, false, false, false]);
});

test('suspendedAt 按日返回停牌标记；suspendedAtStart 等同于开始日的 suspendedAt', () => {
  const base = marketSeries(7);
  const later = base.map((rows, i) =>
    i === 2 ? rows.map((row, t) => (t === START + 1 ? { ...row, suspended: true } : row)) : rows,
  );
  assert.deepEqual(suspendedAt(later, START), new Array(SYMBOLS.length).fill(false));
  assert.deepEqual(suspendedAt(later, START + 1), [false, false, true, false, false, false]);
  assert.deepEqual(suspendedAtStart(later, START + 1), suspendedAt(later, START + 1));
});

test('调仓日停牌的股票不被选中：开始日不停牌，只在之后的某个调仓日停牌；果蝇当日不买入它，其余调仓日不受影响', () => {
  const base = marketSeries(20261126);
  const control = runWith(base);

  // 第 START+3 日分数最高的股票。它在该日是对照组的选中股票，构造前提须成立。
  const scores = scoreStocks(computeFeatures(base, START + 3), model);
  const top = scores.indexOf(Math.max(...scores));
  assert.ok(scores[top] > 0, '构造前提：第 START+3 日最高分须为正');
  const controlDay = control.decisions.find((d) => d.dayIndex === START + 3);
  assert.ok(controlDay.weights[top] > 0, '对照组中该股票在第 START+3 日应被选中');

  // 只在第 START+3 日把该股票标记为停牌。开始日不停牌，价格与特征不变。
  const halted = base.map((rows, i) =>
    i === top ? rows.map((row, t) => (t === START + 3 ? { ...row, suspended: true } : row)) : rows,
  );
  assert.deepEqual(suspendedAtStart(halted, START), new Array(SYMBOLS.length).fill(false));
  assert.deepEqual(
    suspendedAt(halted, START + 3).map((flag, i) => (flag ? i : -1)).filter((i) => i >= 0),
    [top],
  );

  const result = runWith(halted);
  const day = result.decisions.find((d) => d.dayIndex === START + 3);
  assert.equal(day.scores[top], scores[top], '停牌股票仍应有分数');
  assert.equal(day.weights[top], 0, '调仓日停牌的股票权重为 0');
  assert.deepEqual(
    day.weights,
    decideTargets(day.scores, {
      topK: 3,
      threshold: 0,
      symbols: SYMBOLS,
      excluded: SYMBOLS.map((_, i) => i === top),
    }),
    '其余股票的权重与"排除该股票后重新选股"的结果一致',
  );
  assert.equal(day.trades.filter((trade) => trade.symbol === SYMBOLS[top]).length, 0, '停牌股票当日不成交');
  assert.equal(day.blocked.filter((b) => b.code === 'SUSPENDED' && b.side === 'buy').length, 0, '不应产生买入 SUSPENDED 拒绝');

  // 排除只作用于当日：权重只取决于分数，其余调仓日与对照组相同。
  for (const d of result.decisions.filter((x) => x.dayIndex !== START + 3)) {
    const expected = control.decisions.find((c) => c.dayIndex === d.dayIndex);
    assert.deepEqual(d.weights, expected.weights, `第 ${d.dayIndex} 天权重不应受第 ${START + 3} 天停牌影响`);
  }
});
