import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runBuyHold, runRandomLevel, selectBuyHoldSet } from '../scripts/cn-benchmark.js';
import { CN_RULES } from '../src/trading-engine.js';

const INITIAL = 100_000;
const START = 60; // 开始日下标，之前 60 行为回看窗口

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

/** 由收盘价序列生成行。后复权价与不复权收盘价相同（无除权）。 */
function rowsFrom(prices, { amount, suspended = [] }) {
  return prices.map((close, t) => ({
    date: dateOf(t),
    open: close,
    high: close,
    low: close,
    close,
    adjclose: close,
    volume: 1e6,
    amount,
    suspended: suspended.includes(t),
  }));
}

test('买入持有集合：按平均成交额贪心加入，超出 100000÷|S| 的股票被跳过，之后更便宜的股票仍可加入', () => {
  // 成交额从高到低为 A、B、C、D、E。开始日收盘价：A 300、B 600、C 200、D 150、E 400（元，一手成本为 ×100）。
  const symbols = ['600001', '600002', '600003', '600004', '600005'];
  const prices = [300, 600, 200, 150, 400];
  const amounts = [5e8, 4.5e8, 4e8, 3e8, 2e8];
  const seriesByStock = prices.map((p, i) => rowsFrom(Array(START + 1).fill(p), { amount: amounts[i] }));

  const set = selectBuyHoldSet({ symbols, seriesByStock, rules: CN_RULES, startIndex: START });
  // A 入选（1 只，上限 100000）。B 入选后 2 只，上限 50000，B 的一手 60000 超限，跳过。
  // C 入选（2 只，上限 50000）。D 入选（3 只，上限 33333），E 入选后 4 只，上限 25000，A 的一手 30000 超限，跳过。
  assert.deepEqual(set.symbols, ['600001', '600003', '600004']);
  assert.ok(Math.abs(set.capPerStock - INITIAL / 3) < 1e-9);
  assert.equal(set.eligibleCount, 5);
  assert.deepEqual(set.untradableAtStart, { suspended: [], limitUp: [] });
});

test('买入持有集合：开始日停牌或涨停的股票不进入集合，且不计入上限的股票数', () => {
  const symbols = ['600011', '600012', '600013', '600014'];
  // 600011 成交额最高但开始日停牌；600012 成交额次高，开始日涨停（前收 10，收 11，涨停价 11）。
  const suspended = rowsFrom(Array(START + 1).fill(10), { amount: 9e8, suspended: [START] });
  const limitUpPrices = Array(START + 1).fill(10);
  limitUpPrices[START] = 11;
  const limitUp = rowsFrom(limitUpPrices, { amount: 8e8 });
  const normal1 = rowsFrom(Array(START + 1).fill(10), { amount: 5e8 });
  const normal2 = rowsFrom(Array(START + 1).fill(10), { amount: 4e8 });
  const seriesByStock = [suspended, limitUp, normal1, normal2];

  const set = selectBuyHoldSet({ symbols, seriesByStock, rules: CN_RULES, startIndex: START });
  assert.deepEqual(set.untradableAtStart, { suspended: ['600011'], limitUp: ['600012'] });
  assert.equal(set.eligibleCount, 2);
  assert.deepEqual(set.symbols, ['600013', '600014']);
  assert.equal(set.capPerStock, INITIAL / 2);
});

test('买入持有集合：回看窗口不足 60 个交易日时抛错', () => {
  const symbols = ['600001'];
  const seriesByStock = [rowsFrom(Array(START + 1).fill(10), { amount: 1e8 })];
  assert.throws(() => selectBuyHoldSet({ symbols, seriesByStock, rules: CN_RULES, startIndex: START - 1 }), RangeError);
});

test('买入持有：集合中每只股票的价格都满足一手可买，等权（误差不超过一手），且之后不调仓', () => {
  const rand = mulberry32(42);
  const N = 6;
  const n = START + 1 + 120; // 三关，每关 40 个交易日，相邻关卡共用一天
  const symbols = Array.from({ length: N }, (_, i) => `60010${i + 1}`);
  const seriesByStock = symbols.map((_, i) => {
    let price = 5 + rand() * 60;
    const prices = Array.from({ length: n }, () => {
      price = Math.max(1, Math.round(price * (1 + (rand() - 0.5) * 0.06) * 100) / 100);
      return price;
    });
    return rowsFrom(prices, { amount: 1e8 * (i + 1) });
  });
  const levels = [
    { startIndex: START, endIndex: START + 40 },
    { startIndex: START + 40, endIndex: START + 80 },
    { startIndex: START + 80, endIndex: START + 120 },
  ];

  const { summary, levels: levelOut } = runBuyHold({ symbols, seriesByStock, rules: CN_RULES, levels });
  const size = summary.size;
  assert.ok(size >= 1 && size <= N, `集合规模 ${size}`);
  assert.equal(summary.selected.length, size);
  assert.ok(Math.abs(summary.capPerStock - INITIAL / size) < 1e-9);

  // 每只入选股票的开始日收盘价 × 100 不超过上限。
  const index = new Map(symbols.map((s, i) => [s, i]));
  for (const symbol of summary.selected) {
    const close = seriesByStock[index.get(symbol)][START].close;
    assert.ok(close * 100 <= summary.capPerStock + 1e-9, `${symbol} 一手成本 ${close * 100} 超过上限`);
  }

  // 入选股票都在开始日买入，或只因不足一手（LOT_SIZE）未买入。其他原因不应出现。
  const bought = summary.initialBuys;
  assert.equal(bought.length + (summary.blocked.LOT_SIZE ?? 0), size);
  assert.equal(Object.keys(summary.blocked).filter((code) => code !== 'LOT_SIZE').length, 0);
  assert.equal(summary.trades, bought.length, '买入持有只在建仓日成交，之后不调仓');
  assert.equal(summary.holdingsEnd, new Set(bought.map((b) => b.symbol)).size);

  // 等权：每笔买入金额不超过 上限，且彼此相差不超过一手的成本。
  const maxLot = Math.max(...summary.selected.map((s) => seriesByStock[index.get(s)][START].close * 100));
  const notionals = bought.map((b) => b.notional);
  for (const notional of notionals) assert.ok(notional <= summary.capPerStock + 1e-6);
  assert.ok(Math.max(...notionals) - Math.min(...notionals) <= maxLot + 1e-6, '买入金额的差异超过一手');

  assert.equal(levelOut.length, 3);
  for (const row of levelOut) {
    assert.ok(Number.isFinite(row.finalEquity) && row.finalEquity > 0);
    assert.ok(row.maxDrawdown <= 0);
  }
});
test('随机对照：调仓日停牌的股票不被买入，排除后仍选满 3 只，其余入选股票不变', () => {
  const rand = mulberry32(11);
  const symbols = ['600301', '600302', '600303', '600304', '600305', '600306'];
  const n = START + 7; // 调仓日为 START 与 START+3，终点为 START+6
  const seriesByStock = symbols.map(() => {
    let price = 10 + rand() * 20;
    const prices = Array.from({ length: n }, () => {
      price = Math.max(1, Math.round(price * (1 + (rand() - 0.5) * 0.04) * 100) / 100);
      return price;
    });
    return rowsFrom(prices, { amount: 1e8 });
  });
  const level = { symbols, rules: CN_RULES, startIndex: START, endIndex: START + 6 };
  const firstDay = dateOf(START);
  const buysOn = (result, date) => result.history.filter((trade) => trade.side === 'buy' && trade.date === date);

  // 对照：不停牌时，第一个调仓日随机选中 3 只。取其中一只作为停牌对象。
  const control = runRandomLevel({ ...level, seriesByStock });
  const picked = buysOn(control, firstDay).map((trade) => trade.symbol);
  assert.equal(picked.length, 3, '构造前提：对照组第一个调仓日应买入 3 只');
  const target = picked[0];
  const k = symbols.indexOf(target);

  // 实验：该股票在第一个调仓日停牌（价格不变，只标记）。
  const halted = seriesByStock.map((rows, i) =>
    i === k ? rows.map((row, t) => (t === START ? { ...row, suspended: true } : row)) : rows,
  );
  const result = runRandomLevel({ ...level, seriesByStock: halted });

  const bought = buysOn(result, firstDay).map((trade) => trade.symbol);
  assert.equal(bought.includes(target), false, '停牌股票在停牌日不被买入');
  assert.equal(bought.length, 3, '排除停牌股票后仍在当日选满 3 只');
  // 去掉被排除的股票后，原来入选的另外两只仍在前 3 名内，因此仍被选中。
  assert.ok(bought.includes(picked[1]) && bought.includes(picked[2]), '其余入选股票不变');
  assert.equal(result.blocked.SUSPENDED ?? 0, 0, '随机对照不应产生 SUSPENDED 拒绝');
});
