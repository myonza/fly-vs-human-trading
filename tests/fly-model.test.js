import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FEATURE_CLIP,
  FEATURE_NAMES,
  computeFeatures,
  decideTargets,
  forward,
  prepareInput,
  scoreStocks,
} from '../src/fly-model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const TOLERANCE = 1e-9;
const market = readJson('data/market_data.json');
const model = readJson('data/fly_model.json');
const golden = readJson('data/golden/fly_golden.json');
const seriesByStock = market.symbols.map((symbol) => market.series[symbol]);

/** 逐元素比较两个一维数组，返回最大绝对误差。 */
function maxAbsError(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: 长度不一致`);
  let worst = 0;
  actual.forEach((value, i) => {
    const err = Math.abs(value - expected[i]);
    assert.ok(err < TOLERANCE, `${label}[${i}]: JS=${value}, golden=${expected[i]}, 误差=${err}`);
    worst = Math.max(worst, err);
  });
  return worst;
}

/** 构造单只股票的日线行（只含测试需要的字段）。 */
function rowsFromPrices(prices, volume = 1000) {
  return prices.map((adjclose, i) => ({ date: `D${i}`, adjclose, volume }));
}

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

function shuffled(items, rand) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('特征名顺序固定为 14 维，且与模型文件只在第 7 项命名不同', () => {
  assert.equal(FEATURE_NAMES.length, 14);
  assert.equal(FEATURE_NAMES[6], 'rsi_19d_simple');
  assert.equal(FEATURE_NAMES[13], 'volatility_20d_rank');
  assert.equal(model.feature_names[6], 'rsi_14d');
  assert.deepEqual(
    model.feature_names.filter((_, i) => i !== 6),
    FEATURE_NAMES.filter((_, i) => i !== 6),
  );
  assert.deepEqual(golden.metadata.feature_names, FEATURE_NAMES);
  assert.deepEqual(golden.metadata.symbols, market.symbols);
});

test('computeFeatures 与 Python make_features 的 golden 样本一致（误差 < 1e-9）', (t) => {
  let worst = 0;
  for (const day of golden.days) {
    const features = computeFeatures(seriesByStock, day.day_index);
    assert.equal(features.length, market.symbols.length);
    features.forEach((row, stock) => {
      worst = Math.max(worst, maxAbsError(row, day.features[stock], `第 ${day.day_index} 天 股票 ${stock} 特征`));
    });
  }
  t.diagnostic(`特征最大绝对误差: ${worst}`);
});

test('forward 的 a1、a2、probs、score 与 golden 样本一致（误差 < 1e-9）', (t) => {
  let worst = 0;
  for (const day of golden.days) {
    day.features.forEach((featureRow, stock) => {
      const out = forward(prepareInput(featureRow, model), model);
      const label = `第 ${day.day_index} 天 股票 ${stock}`;
      worst = Math.max(
        worst,
        maxAbsError(out.a1, day.a1[stock], `${label} a1`),
        maxAbsError(out.a2, day.a2[stock], `${label} a2`),
        maxAbsError(out.probs, day.probs[stock], `${label} probs`),
      );
      assert.ok(Math.abs(out.score - day.scores[stock]) < TOLERANCE, `${label} score`);
    });
  }
  t.diagnostic(`前向最大绝对误差: ${worst}`);
});

test('scoreStocks(computeFeatures(...)) 与 golden 分数一致（误差 < 1e-9）', (t) => {
  let worst = 0;
  for (const day of golden.days) {
    const scores = scoreStocks(computeFeatures(seriesByStock, day.day_index), model);
    worst = Math.max(worst, maxAbsError(scores, day.scores, `第 ${day.day_index} 天 分数`));
  }
  t.diagnostic(`分数最大绝对误差: ${worst}`);
});

test('decideTargets 与 golden 目标权重一致，且 golden 含非空仓的调仓日', (t) => {
  assert.ok(golden.days.some((day) => day.targets.some((w) => w > 0)));
  let worst = 0;
  for (const day of golden.days) {
    const scores = scoreStocks(computeFeatures(seriesByStock, day.day_index), model);
    const targets = decideTargets(scores, { topK: 3, threshold: 0, symbols: market.symbols });
    worst = Math.max(worst, maxAbsError(targets, day.targets, `第 ${day.day_index} 天 权重`));
  }
  t.diagnostic(`权重最大绝对误差: ${worst}`);
});

test('第 0 天：收益类为 0，RSI 为 0.5，排名同值按下标断开', () => {
  const features = computeFeatures(seriesByStock, 0);
  features.forEach((row, i) => {
    assert.deepEqual(row, [0, 0, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, i / 9, i / 9, i / 9]);
  });
});

test('volatility_20d 为总体标准差（ddof=0）', () => {
  // 两个日收益：+0.1 和 -0.1。总体标准差为 0.1，样本标准差为 0.1414。
  const features = computeFeatures([rowsFromPrices([100, 110, 99])], 2);
  assert.ok(Math.abs(features[0][3] - 0.1) < 1e-12);
});

test('RSI：只涨时平均跌幅为 0 输出 0.5，只跌时平均涨幅为 0 输出 0', () => {
  const up = Array.from({ length: 21 }, (_, i) => 100 + i);
  const down = Array.from({ length: 21 }, (_, i) => 100 - i);
  assert.equal(computeFeatures([rowsFromPrices(up)], 20)[0][6], 0.5);
  assert.equal(computeFeatures([rowsFromPrices(down)], 20)[0][6], 0);
});

test('特征裁剪到 [-8, 8]：单日涨幅 999 倍输出 8', () => {
  const features = computeFeatures([rowsFromPrices([1, 1000])], 1);
  assert.equal(features[0][0], FEATURE_CLIP);
  assert.equal(features[0][1], FEATURE_CLIP);
});

test('computeFeatures 不读取 dayIndex 之后的数据', () => {
  const day = 300;
  const changed = seriesByStock.map((rows) =>
    rows.map((row, t) => (t > day ? { ...row, adjclose: row.adjclose * 1.7, volume: row.volume * 3 } : row)),
  );
  assert.deepEqual(computeFeatures(changed, day), computeFeatures(seriesByStock, day));
});

test('computeFeatures 对越界或日期未对齐的输入抛出错误', () => {
  assert.throws(() => computeFeatures(seriesByStock, market.dates.length), RangeError);
  assert.throws(() => computeFeatures(seriesByStock, -1), RangeError);
  const misaligned = [rowsFromPrices([1, 2, 3]), rowsFromPrices([1, 2, 3]).map((r, i) => ({ ...r, date: `X${i}` }))];
  assert.throws(() => computeFeatures(misaligned, 1), RangeError);
});

test('forward：a1、a2 长度为 32、16，probs 为有效概率，score = P(买入) − P(卖出)', () => {
  const x = prepareInput(computeFeatures(seriesByStock, 400)[0], model);
  const out = forward(x, model);
  assert.equal(out.a1.length, 32);
  assert.equal(out.a2.length, 16);
  assert.ok(out.a1.every((v) => Math.abs(v) <= 1));
  assert.ok(Math.abs(out.probs.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(out.probs.every((p) => p > 0 && p < 1));
  assert.equal(out.score, out.probs[2] - out.probs[0]);
});

test('decideTargets：取分数最高的 topK 只，等权', () => {
  const scores = [0.1, 0.5, 0.3, 0.9, 0.2];
  const symbols = ['E', 'D', 'C', 'B', 'A'];
  assert.deepEqual(decideTargets(scores, { topK: 3, symbols }), [0, 1 / 3, 1 / 3, 1 / 3, 0]);
});

test('decideTargets：同分按股票代码升序断开', () => {
  const scores = [0.5, 0.5, 0.2];
  const symbols = ['MSFT', 'AAPL', 'NVDA'];
  assert.deepEqual(decideTargets(scores, { topK: 1, symbols }), [0, 1, 0]);
  assert.deepEqual(decideTargets(scores, { topK: 2, symbols }), [0.5, 0.5, 0]);
});

test('decideTargets：阈值严格大于，无正分或分数等于阈值时全部为 0', () => {
  assert.deepEqual(decideTargets([0, 0.3, -0.2]), [0, 1, 0]);
  assert.deepEqual(decideTargets([0, 0.3, -0.2], { threshold: 0.3 }), [0, 0, 0]);
  assert.deepEqual(decideTargets([-0.1, -0.2]), [0, 0]);
  assert.deepEqual(decideTargets([]), []);
});

test('decideTargets 对非法参数抛出错误', () => {
  assert.throws(() => decideTargets([0.1], { topK: 0 }), RangeError);
  assert.throws(() => decideTargets([0.1, NaN]), RangeError);
  assert.throws(() => decideTargets([0.1, 0.2], { symbols: ['A'] }), RangeError);
});

test('Property 3 果蝇可复现：相同输入输出逐位一致，且结果与输入顺序无关（同分按代码排序）', () => {
  // **Validates: Requirements 4.4, 4.5**
  const rand = mulberry32(20261126);
  const codePool = Array.from({ length: 40 }, (_, i) => String(600000 + i * 7));
  for (let trial = 0; trial < 300; trial++) {
    const n = 1 + Math.floor(rand() * 20);
    const symbols = shuffled(codePool, rand).slice(0, n);
    // 分数取 0.1 的整数倍，制造大量同分，以覆盖代码排序。
    const scores = Array.from({ length: n }, () => Math.round((rand() * 2 - 1) * 5) / 10);
    const topK = 1 + Math.floor(rand() * 5);
    const threshold = rand() < 0.5 ? 0 : 0.2;
    const options = { topK, threshold, symbols };

    const first = decideTargets(scores, options);
    assert.deepEqual(decideTargets(scores, options), first, `trial ${trial}: 重复调用结果不一致`);

    const selected = first.filter((w) => w > 0);
    assert.ok(selected.length <= topK, `trial ${trial}: 选中数超过 topK`);
    first.forEach((w, i) => {
      if (w > 0) assert.ok(scores[i] > threshold, `trial ${trial}: 选中了未过阈值的股票`);
    });
    if (selected.length > 0) {
      assert.ok(Math.abs(selected.reduce((a, b) => a + b, 0) - 1) < 1e-12, `trial ${trial}: 权重和不为 1`);
      assert.ok(selected.every((w) => w === selected[0]), `trial ${trial}: 权重不等权`);
    } else {
      assert.ok(first.every((w) => w === 0), `trial ${trial}: 无候选时权重不全为 0`);
    }

    const order = shuffled([...Array(n).keys()], rand);
    const permuted = decideTargets(
      order.map((i) => scores[i]),
      { topK, threshold, symbols: order.map((i) => symbols[i]) },
    );
    const byCode = (weights, codes) => Object.fromEntries(codes.map((code, i) => [code, weights[i]]));
    assert.deepEqual(
      byCode(permuted, order.map((i) => symbols[i])),
      byCode(first, symbols),
      `trial ${trial}: 输入顺序改变后选股结果不同`,
    );
  }
});

test('decideTargets：excluded 为 true 的股票不参与选股；未传入或全为 false 时与原结果相同', () => {
  const scores = [0.9, 0.5, 0.3];
  assert.deepEqual(decideTargets(scores, { topK: 1 }), [1, 0, 0]);
  assert.deepEqual(decideTargets(scores, { topK: 1, excluded: [false, false, false] }), [1, 0, 0]);
  assert.deepEqual(decideTargets(scores, { topK: 1, excluded: [true, false, false] }), [0, 1, 0]);
  assert.deepEqual(decideTargets(scores, { topK: 2, excluded: [true, false, true] }), [0, 1, 0]);
  assert.deepEqual(decideTargets(scores, { topK: 3, excluded: [true, true, true] }), [0, 0, 0]);
});

test('decideTargets 对非法 excluded 抛出错误', () => {
  assert.throws(() => decideTargets([0.1, 0.2], { excluded: [true] }), RangeError);
  assert.throws(() => decideTargets([0.1, 0.2], { excluded: [1, 0] }), TypeError);
});
