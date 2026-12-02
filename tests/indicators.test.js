import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  bollingerBands,
  computeIndicatorSeries,
  exponentialMovingAverage,
  macd,
  movingAverage,
  relativeStrengthIndex,
} from '../src/indicators.js';

const closes = Array.from({ length: 40 }, (_, index) => 100 + index * 0.8 + Math.sin(index / 2) * 3);

test('移动平均与 EMA 在不足周期时返回 null', () => {
  const ma5 = movingAverage(closes, 5);
  assert.equal(ma5[3], null);
  assert.ok(Number.isFinite(ma5[4]));
  assert.ok(Math.abs(ma5[4] - closes.slice(0, 5).reduce((a, b) => a + b, 0) / 5) < 1e-12);

  const ema3 = exponentialMovingAverage(closes, 3);
  assert.equal(ema3[1], null);
  assert.ok(Number.isFinite(ema3[2]));
});

test('RSI 只使用过去数据，单边上涨为 100、单边下跌为 0', () => {
  assert.equal(relativeStrengthIndex(Array.from({ length: 20 }, (_, i) => 100 + i), 14).at(-1), 100);
  assert.equal(relativeStrengthIndex(Array.from({ length: 20 }, (_, i) => 100 - i), 14).at(-1), 0);
  const prefix = relativeStrengthIndex(closes.slice(0, 30), 14);
  const full = relativeStrengthIndex(closes, 14);
  assert.deepEqual(prefix, full.slice(0, 30));
});

test('布林带中轨等于 SMA20，上下轨围绕中轨', () => {
  const bands = bollingerBands(closes, 20, 2);
  const ma20 = movingAverage(closes, 20);
  assert.deepEqual(bands.middle, ma20);
  for (let i = 19; i < closes.length; i++) {
    assert.ok(bands.upper[i] > bands.middle[i]);
    assert.ok(bands.lower[i] < bands.middle[i]);
  }
});

test('MACD 输出 DIF、DEA、柱且前缀不随未来数据变化', () => {
  const value = macd(closes);
  assert.equal(value.dif.length, closes.length);
  assert.equal(value.dea.length, closes.length);
  assert.equal(value.hist.length, closes.length);
  assert.ok(value.dif.some((item) => item !== null));
  assert.ok(value.dea.some((item) => item !== null));
  assert.deepEqual(macd(closes.slice(0, 30)).dif, value.dif.slice(0, 30));
});

test('完整指标序列与输入等长，未来数据不改变过去指标', () => {
  const points = closes.map((close, index) => ({ close, volume: 1000 + index * 10 }));
  const full = computeIndicatorSeries(points);
  const prefix = computeIndicatorSeries(points.slice(0, 30));
  for (const key of ['ma5', 'ma20', 'volumeMa20', 'rsi14']) {
    assert.equal(full[key].length, points.length);
    assert.deepEqual(prefix[key], full[key].slice(0, 30));
  }
  assert.deepEqual(prefix.macd.dif, full.macd.dif.slice(0, 30));
  assert.deepEqual(prefix.bollinger.upper, full.bollinger.upper.slice(0, 30));
});
