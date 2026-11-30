import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runFlyLevel } from '../src/fly-level.js';
import { decideTargets } from '../src/fly-model.js';
import {
  ORDER_FRACTIONS,
  REJECT,
  US_RULES,
  applyPlayerOrder,
  createAccount,
  equity,
  maxDrawdown,
  rebalance,
} from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const INITIAL = 100_000;
const FEE = US_RULES.feeRate;
const market = readJson('data/market_data.json');
const model = readJson('data/fly_model.json');
const baseline = readJson('tests/fixtures/level-baseline-per-side.json');
const seriesByStock = market.symbols.map((symbol) => market.series[symbol]);

const indexOfDate = (date) => {
  const index = market.dates.indexOf(date);
  assert.ok(index >= 0, `日期不在数据中: ${date}`);
  return index;
};
const pricesAt = (day) => Object.fromEntries(market.symbols.map((symbol) => [symbol, market.series[symbol][day].adjclose]));

/** 用美股规则（每边费用）运行一个关卡：每 3 个交易日调仓，最多 3 只，无正分时空仓。 */
function runLevel(level, series = seriesByStock) {
  return runFlyLevel({
    symbols: market.symbols,
    seriesByStock: series,
    model,
    rules: US_RULES,
    startIndex: indexOfDate(level.start),
    endIndex: indexOfDate(level.end),
    rebalanceEvery: 3,
    threshold: 0,
  });
}

const tradeCount = (result) => result.decisions.reduce((sum, d) => sum + d.trades.length, 0);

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

// ---------- 账户与净值 ----------

test('createAccount 返回空仓账户；初始资金必须为正数', () => {
  assert.deepEqual(createAccount(INITIAL), { cash: INITIAL, shares: {}, history: [], feesPaid: 0 });
  for (const bad of [0, -1, NaN, Infinity]) {
    assert.throws(() => createAccount(bad), RangeError, `初始资金 ${bad} 应被拒绝`);
  }
});

test('equity 为现金加持仓市值；持仓股票缺少有效价格时抛错，不按 0 估值', () => {
  const account = { cash: 1000, shares: { AAPL: 2, MSFT: 0.5 }, history: [], feesPaid: 0 };
  assert.equal(equity(account, { AAPL: 100, MSFT: 300 }), 1000 + 200 + 150);
  assert.throws(() => equity(account, { AAPL: 100 }), RangeError);
  assert.throws(() => equity(account, { AAPL: 100, MSFT: 0 }), RangeError);
  assert.throws(() => equity(account, { AAPL: 100, MSFT: NaN }), RangeError);
});

test('maxDrawdown：按历史最高点计算最大跌幅，返回值不大于 0', () => {
  assert.equal(maxDrawdown([100, 120, 90, 110]), 90 / 120 - 1);
  assert.equal(maxDrawdown([1, 2, 3]), 0);
  assert.equal(maxDrawdown([]), 0);
  assert.throws(() => maxDrawdown([100, 0]), RangeError);
  assert.throws(() => maxDrawdown([100, NaN]), RangeError);
});

test('规则参数不支持的 A 股规则直接报错，不静默忽略', () => {
  const account = createAccount(INITIAL);
  const prices = { AAPL: 100 };
  const targets = { AAPL: 0.5 };
  assert.throws(() => rebalance(account, targets, prices, { ...US_RULES, tPlusOne: true }), RangeError);
  assert.throws(() => rebalance(account, targets, prices, { ...US_RULES, priceLimit: 0.1 }), RangeError);
  assert.throws(() => rebalance(account, targets, prices, { ...US_RULES, allowFractionalShares: false }), RangeError);
  assert.throws(() => rebalance(account, targets, prices, { ...US_RULES, feeRate: -0.001 }), RangeError);
});

// ---------- 果蝇调仓 ----------

test('单边买入：手续费为成交额的 0.1%，成交额加手续费等于初始资金，现金接近 0', () => {
  const prices = { AAPL: 100 };
  const { account, trades, fee } = rebalance(createAccount(INITIAL), { AAPL: 1 }, prices, US_RULES);
  // 全现金买入：成交额 B 与手续费 rate·B 之和等于初始资金，所以 B = E / (1 + rate)。
  const notional = INITIAL / (1 + FEE);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].side, 'buy');
  assert.ok(Math.abs(trades[0].notional - notional) < 1e-6, `成交额 ${trades[0].notional}，期望 ${notional}`);
  assert.ok(Math.abs(trades[0].fee / trades[0].notional - FEE) < 1e-12, '单笔手续费应为成交额的 0.1%');
  assert.ok(Math.abs(fee - FEE * notional) < 1e-6, `手续费 ${fee}，期望 ${FEE * notional}`);
  assert.ok(Math.abs(account.feesPaid - fee) < 1e-12);
  assert.ok(account.cash >= 0 && account.cash < 1e-6, `买入后现金应接近 0，实际 ${account.cash}`);
  assert.ok(Math.abs(equity(account, prices) - (INITIAL - fee)) < 1e-6, '调仓后总资产 = 初始资金 − 手续费');
});

test('卖出全部：调仓到空仓与玩家卖出 100% 的手续费都是卖出额的 0.1%', () => {
  const prices = { AAPL: 100 };
  const held = rebalance(createAccount(INITIAL), { AAPL: 1 }, prices, US_RULES).account;
  const value = equity(held, prices);

  const viaRebalance = rebalance(held, {}, prices, US_RULES);
  assert.equal(viaRebalance.trades.length, 1);
  assert.equal(viaRebalance.trades[0].side, 'sell');
  assert.ok(Math.abs(viaRebalance.trades[0].notional - value) < 1e-9);
  assert.ok(Math.abs(viaRebalance.trades[0].fee / viaRebalance.trades[0].notional - FEE) < 1e-12);
  assert.ok(Math.abs(viaRebalance.fee - FEE * value) < 1e-9);
  assert.ok(Math.abs(viaRebalance.account.cash - value * (1 - FEE)) < 1e-6, '现金 = 卖出额 − 手续费');
  assert.deepEqual(viaRebalance.account.shares, {});

  const viaPlayer = applyPlayerOrder(held, { symbol: 'AAPL', side: 'sell', fraction: 1 }, prices, US_RULES);
  assert.equal(viaPlayer.ok, true);
  assert.ok(Math.abs(viaPlayer.trade.fee / viaPlayer.trade.notional - FEE) < 1e-12);
  assert.ok(Math.abs(viaPlayer.account.cash - value * (1 - FEE)) < 1e-6);
});

test('轮换仓位：AAPL 全仓换成 MSFT 全仓，卖出和买入两侧都收费，总手续费为 2·rate·E/(1+rate)', () => {
  const prices = { AAPL: 100, MSFT: 300 };
  const held = rebalance(createAccount(INITIAL), { AAPL: 1 }, prices, US_RULES).account;
  const value = equity(held, prices);
  const { account, trades, fee } = rebalance(held, { MSFT: 1 }, prices, US_RULES);

  const sell = trades.find((t) => t.side === 'sell');
  const buy = trades.find((t) => t.side === 'buy');
  assert.ok(sell && buy, '应同时产生卖出和买入');
  assert.equal(sell.symbol, 'AAPL');
  assert.equal(buy.symbol, 'MSFT');
  assert.ok(Math.abs(sell.fee - FEE * sell.notional) < 1e-9, '卖出一侧应收费');
  assert.ok(Math.abs(buy.fee - FEE * buy.notional) < 1e-9, '买入一侧应收费');
  // 卖出额为 E。买入额 B 满足 B = E − rate·(E + B)，即 B = E(1 − rate)/(1 + rate)。
  assert.ok(Math.abs(buy.notional - (value * (1 - FEE)) / (1 + FEE)) < 1e-6);
  assert.ok(Math.abs(fee - (2 * FEE * value) / (1 + FEE)) < 1e-6);
  assert.ok(Math.abs(account.cash) < 1e-6);
});

test('调仓后：现金 ≥ 0，权重和 ≤ 1，手续费 ≥ 0，成交记录的手续费之和等于总手续费', () => {
  const prices = { AAPL: 100, MSFT: 300, NVDA: 50 };
  const first = rebalance(createAccount(INITIAL), { AAPL: 1 / 3, MSFT: 1 / 3, NVDA: 1 / 3 }, prices, US_RULES);
  const second = rebalance(first.account, { AAPL: 0.6, NVDA: 0.4 }, prices, US_RULES);
  const { account, trades, fee } = second;
  assert.ok(account.cash >= 0);
  assert.ok(fee >= 0);
  const holdings = Object.entries(account.shares).reduce((sum, [s, q]) => sum + q * prices[s], 0);
  assert.ok(holdings / equity(account, prices) <= 1 + 1e-9);
  assert.ok(Math.abs(equity(account, prices) - (account.cash + holdings)) < 1e-9);
  assert.ok(Math.abs(trades.reduce((sum, t) => sum + t.fee, 0) - fee) < 1e-9);
  assert.ok(!('MSFT' in account.shares), '目标权重为 0 的股票应被清仓');
});

test('目标全为 0 时清仓转为现金，并支付卖出差额的手续费', () => {
  const prices = { AAPL: 100, MSFT: 300 };
  const held = rebalance(createAccount(INITIAL), { AAPL: 0.5, MSFT: 0.5 }, prices, US_RULES).account;
  const total = equity(held, prices);
  const { account, fee } = rebalance(held, {}, prices, US_RULES);
  assert.deepEqual(account.shares, {});
  assert.ok(fee > 0);
  assert.ok(Math.abs(account.cash - (total - fee)) < 1e-6);
});

test('调仓不修改传入的账户', () => {
  const prices = { AAPL: 100, MSFT: 300 };
  const account = rebalance(createAccount(INITIAL), { AAPL: 0.5 }, prices, US_RULES).account;
  const snapshot = JSON.stringify(account);
  rebalance(account, { MSFT: 1 }, prices, US_RULES);
  assert.equal(JSON.stringify(account), snapshot);
});

test('调仓的非法输入被拒绝：负权重、非有限权重、权重和超过 1', () => {
  const account = createAccount(INITIAL);
  const prices = { AAPL: 100, MSFT: 300 };
  assert.throws(() => rebalance(account, { AAPL: -0.1 }, prices, US_RULES), RangeError);
  assert.throws(() => rebalance(account, { AAPL: NaN }, prices, US_RULES), RangeError);
  assert.throws(() => rebalance(account, { AAPL: 0.7, MSFT: 0.5 }, prices, US_RULES), RangeError);
});

test('调仓时价格缺失、为 0 或为 NaN 抛错，不以 0 估值', () => {
  const account = createAccount(INITIAL);
  assert.throws(() => rebalance(account, { AAPL: 1 }, {}, US_RULES), RangeError);
  assert.throws(() => rebalance(account, { AAPL: 1 }, { AAPL: 0 }, US_RULES), RangeError);
  assert.throws(() => rebalance(account, { AAPL: 1 }, { AAPL: NaN }, US_RULES), RangeError);
  const held = rebalance(account, { AAPL: 1 }, { AAPL: 100 }, US_RULES).account;
  assert.throws(() => rebalance(held, {}, { AAPL: 0 }, US_RULES), RangeError, '持仓股票价格为 0 时不能清仓');
});

test('关卡终点（isLastDay）调仓不交易，原样返回账户', () => {
  const held = rebalance(createAccount(INITIAL), { AAPL: 1 }, { AAPL: 100 }, US_RULES).account;
  const result = rebalance(held, { MSFT: 1 }, { AAPL: 120, MSFT: 300 }, US_RULES, { isLastDay: true });
  assert.equal(result.account, held);
  assert.deepEqual(result.trades, []);
  assert.equal(result.fee, 0);
});

test('平局：同分时按股票代码升序选股，调仓结果与输入顺序无关', () => {
  const symbols = ['NVDA', 'MSFT', 'AAPL'];
  const prices = { AAPL: 100, MSFT: 300, NVDA: 50 };
  const weights = decideTargets([-0.1, 0.5, 0.5], { topK: 1, symbols });
  assert.deepEqual(weights, [0, 0, 1], 'MSFT 与 AAPL 同分，按代码升序应选 AAPL');
  const targets = Object.fromEntries(symbols.map((s, i) => [s, weights[i]]));
  assert.deepEqual(Object.keys(rebalance(createAccount(INITIAL), targets, prices, US_RULES).account.shares), ['AAPL']);
});

test('模型没有正分股票：目标全为 0，已持仓被清仓为现金', () => {
  const symbols = market.symbols;
  const prices = pricesAt(100);
  const held = rebalance(createAccount(INITIAL), { AAPL: 0.5, MSFT: 0.5 }, prices, US_RULES).account;
  const weights = decideTargets(
    symbols.map(() => -0.1),
    { topK: 3, threshold: 0, symbols },
  );
  assert.ok(weights.every((w) => w === 0));
  const targets = Object.fromEntries(symbols.map((s, i) => [s, weights[i]]));
  const { account, fee } = rebalance(held, targets, prices, US_RULES);
  assert.deepEqual(account.shares, {});
  assert.ok(Math.abs(account.cash - (equity(held, prices) - fee)) < 1e-6);
});

// ---------- 玩家下单 ----------

test('买入 25%、50%、100%：按现金比例支出，手续费从支出中扣除', () => {
  const prices = { AAPL: 100 };
  for (const fraction of [0.25, 0.5]) {
    const { ok, account, trade } = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'buy', fraction }, prices, US_RULES);
    assert.equal(ok, true);
    const spend = INITIAL * fraction;
    assert.ok(Math.abs(account.cash - (INITIAL - spend)) < 1e-9);
    assert.ok(Math.abs(trade.notional + trade.fee - spend) < 1e-9, '成交金额 + 手续费 = 支出');
    assert.ok(Math.abs(account.shares.AAPL - trade.notional / 100) < 1e-12);
    assert.ok(Math.abs(account.feesPaid - trade.fee) < 1e-12);
  }
});

test('买入 100% 后仍需支付手续费：现金恰好为 0，不为负', () => {
  const { ok, account, trade } = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'buy', fraction: 1 }, { AAPL: 100 }, US_RULES);
  assert.equal(ok, true);
  assert.equal(account.cash, 0);
  assert.ok(Math.abs(trade.notional - INITIAL / (1 + FEE)) < 1e-9);
  assert.ok(Math.abs(trade.fee - (INITIAL / (1 + FEE)) * FEE) < 1e-9);
  assert.ok(Math.abs(trade.notional + trade.fee - INITIAL) < 1e-9);
});

test('卖出 25%、50%、100%：按持仓市值比例卖出，手续费从卖出所得中扣除', () => {
  const prices = { AAPL: 100 };
  const bought = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'buy', fraction: 1 }, prices, US_RULES).account;
  const quarter = applyPlayerOrder(bought, { symbol: 'AAPL', side: 'sell', fraction: 0.25 }, prices, US_RULES);
  assert.equal(quarter.ok, true);
  assert.ok(Math.abs(quarter.account.shares.AAPL - bought.shares.AAPL * 0.75) < 1e-9);
  assert.ok(Math.abs(quarter.account.cash - quarter.trade.notional + quarter.trade.fee) < 1e-9);

  const all = applyPlayerOrder(bought, { symbol: 'AAPL', side: 'sell', fraction: 1 }, prices, US_RULES);
  assert.equal(all.ok, true);
  assert.deepEqual(all.account.shares, {}, '卖出全部后持仓应消失，不留残余股数');
  // 买入 100%、卖出 100%：最终现金 = 初始资金 × (1 − rate) / (1 + rate)
  assert.ok(Math.abs(all.account.cash - (INITIAL * (1 - FEE)) / (1 + FEE)) < 1e-6);
});

test('空仓卖出被拒绝（NO_POSITION），账户保持不变', () => {
  const account = createAccount(INITIAL);
  const result = applyPlayerOrder(account, { symbol: 'AAPL', side: 'sell', fraction: 0.5 }, { AAPL: 100 }, US_RULES);
  assert.equal(result.ok, false);
  assert.equal(result.reason.code, REJECT.NO_POSITION);
  assert.equal(result.account, account);
});

test('现金为 0 时买入被拒绝（INSUFFICIENT_CASH）', () => {
  const prices = { AAPL: 100, MSFT: 300 };
  const spent = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'buy', fraction: 1 }, prices, US_RULES).account;
  const result = applyPlayerOrder(spent, { symbol: 'MSFT', side: 'buy', fraction: 0.25 }, prices, US_RULES);
  assert.equal(result.ok, false);
  assert.equal(result.reason.code, REJECT.INSUFFICIENT_CASH);
  assert.equal(result.account, spent);
});

test('非法比例被拒绝（INVALID_FRACTION）：只接受 25%、50%、100%', () => {
  const account = createAccount(INITIAL);
  for (const fraction of [0, 0.1, 0.3, -0.5, 1.5, 2, NaN, undefined, '0.5']) {
    const result = applyPlayerOrder(account, { symbol: 'AAPL', side: 'buy', fraction }, { AAPL: 100 }, US_RULES);
    assert.equal(result.ok, false, `比例 ${fraction} 应被拒绝`);
    assert.equal(result.reason.code, REJECT.INVALID_FRACTION);
  }
  assert.deepEqual([...ORDER_FRACTIONS], [0.25, 0.5, 1]);
});

test('非法方向被拒绝（INVALID_SIDE）', () => {
  const result = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'short', fraction: 0.5 }, { AAPL: 100 }, US_RULES);
  assert.equal(result.ok, false);
  assert.equal(result.reason.code, REJECT.INVALID_SIDE);
});

test('价格缺失、为 0、为负或为 NaN 时订单被拒绝（INVALID_PRICE）', () => {
  const account = createAccount(INITIAL);
  for (const prices of [{}, { AAPL: 0 }, { AAPL: -5 }, { AAPL: NaN }, { AAPL: null }]) {
    const result = applyPlayerOrder(account, { symbol: 'AAPL', side: 'buy', fraction: 0.5 }, prices, US_RULES);
    assert.equal(result.ok, false);
    assert.equal(result.reason.code, REJECT.INVALID_PRICE);
  }
});

test('关卡终点的订单全部被拒绝（LEVEL_ENDED）', () => {
  const held = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'buy', fraction: 0.5 }, { AAPL: 100 }, US_RULES).account;
  for (const side of ['buy', 'sell']) {
    const result = applyPlayerOrder(held, { symbol: 'AAPL', side, fraction: 0.5 }, { AAPL: 100 }, US_RULES, { isLastDay: true });
    assert.equal(result.ok, false);
    assert.equal(result.reason.code, REJECT.LEVEL_ENDED);
    assert.equal(result.account, held);
  }
});

test('重复点击：连续两次买入 100%，第二次因现金为 0 被拒绝；连续两次卖出 100%，第二次因无持仓被拒绝', () => {
  const prices = { AAPL: 100 };
  let account = createAccount(INITIAL);
  const firstBuy = applyPlayerOrder(account, { symbol: 'AAPL', side: 'buy', fraction: 1 }, prices, US_RULES);
  account = firstBuy.account;
  const secondBuy = applyPlayerOrder(account, { symbol: 'AAPL', side: 'buy', fraction: 1 }, prices, US_RULES);
  assert.equal(secondBuy.reason.code, REJECT.INSUFFICIENT_CASH);

  const firstSell = applyPlayerOrder(account, { symbol: 'AAPL', side: 'sell', fraction: 1 }, prices, US_RULES);
  const secondSell = applyPlayerOrder(firstSell.account, { symbol: 'AAPL', side: 'sell', fraction: 1 }, prices, US_RULES);
  assert.equal(secondSell.reason.code, REJECT.NO_POSITION);
});

test('重复点击买入 25%：每次按剩余现金计算，四次后现金为 初始 × 0.75⁴，不会超支', () => {
  let account = createAccount(INITIAL);
  for (let i = 0; i < 4; i++) {
    const result = applyPlayerOrder(account, { symbol: 'AAPL', side: 'buy', fraction: 0.25 }, { AAPL: 100 }, US_RULES);
    assert.equal(result.ok, true);
    account = result.account;
    assert.ok(account.cash >= 0);
  }
  assert.ok(Math.abs(account.cash - INITIAL * 0.75 ** 4) < 1e-9);
});

// ---------- 账户不变量（Property 4）----------

test('Property 4 账户不变量：随机玩家订单与果蝇调仓交错执行，每一步都满足现金、权重、手续费约束', () => {
  // **Validates: Requirements 5.5, 5.6**
  const rand = mulberry32(20261126);
  const randomOrder = () => ({
    symbol: market.symbols[Math.floor(rand() * market.symbols.length)],
    side: rand() < 0.5 ? 'buy' : 'sell',
    // 约 10% 的订单使用非法比例，用来检查拒绝不会改变账户。
    fraction: rand() < 0.1 ? 0.3 : ORDER_FRACTIONS[Math.floor(rand() * ORDER_FRACTIONS.length)],
  });
  const randomTargets = () => {
    const raw = market.symbols.map(() => (rand() < 0.4 ? 0 : rand()));
    const total = raw.reduce((a, b) => a + b, 0);
    const invested = rand();
    return Object.fromEntries(market.symbols.map((s, i) => [s, total > 0 ? (raw[i] / total) * invested : 0]));
  };
  const assertInvariants = (account, prices, previousFees, label) => {
    assert.ok(Number.isFinite(account.cash) && account.cash >= 0, `${label}: 现金为负 ${account.cash}`);
    assert.ok(account.feesPaid >= 0 && account.feesPaid >= previousFees, `${label}: 累计手续费应非负且不减少`);
    let holdings = 0;
    for (const [symbol, quantity] of Object.entries(account.shares)) {
      assert.ok(Number.isFinite(quantity) && quantity > 0, `${label}: ${symbol} 持股数无效 ${quantity}`);
      holdings += quantity * prices[symbol];
    }
    const total = account.cash + holdings;
    assert.ok(Math.abs(equity(account, prices) - total) < 1e-6, `${label}: 总资产应等于现金加持仓市值`);
    assert.ok(holdings / total <= 1 + 1e-9, `${label}: 权重和超过 1`);
  };

  const days = market.dates.length;
  for (let trial = 0; trial < 150; trial++) {
    const startDay = Math.floor(rand() * (days - 41));
    let account = createAccount(INITIAL);
    for (let day = startDay; day < startDay + 40; day++) {
      const prices = pricesAt(day);
      const actions = 1 + Math.floor(rand() * 3);
      for (let a = 0; a < actions; a++) {
        const before = account;
        const previousFees = account.feesPaid;
        if (rand() < 0.5) {
          const result = applyPlayerOrder(account, randomOrder(), prices, US_RULES);
          if (!result.ok) assert.equal(result.account, before, `trial ${trial}: 被拒绝的订单改变了账户`);
          account = result.account;
        } else {
          account = rebalance(account, randomTargets(), prices, US_RULES).account;
        }
        assertInvariants(account, prices, previousFees, `trial ${trial} day ${day}`);
      }
    }

    // 终点：不再开新仓，也不交易。
    const endPrices = pricesAt(startDay + 40);
    const rejected = applyPlayerOrder(account, { symbol: market.symbols[0], side: 'buy', fraction: 0.5 }, endPrices, US_RULES, { isLastDay: true });
    assert.equal(rejected.reason.code, REJECT.LEVEL_ENDED);
    const held = rebalance(account, randomTargets(), endPrices, US_RULES, { isLastDay: true });
    assert.equal(held.account, account);
    assert.equal(held.fee, 0);
  }
});

// ---------- 五关回归（每边费用约定）----------

test('五关基准回归：最终资产、手续费误差 < 0.01 美元，最大回撤误差 < 1e-6，成交笔数一致', () => {
  // **Validates: Requirements 5.2, 5.5**
  assert.equal(model.metadata.rebalance_every, 3);
  assert.equal(model.metadata.score_threshold, 0);
  assert.equal(baseline.levels.length, 5);
  for (const expected of baseline.levels) {
    const result = runLevel(expected);
    const label = `第 ${expected.index} 关 ${expected.start}..${expected.end}`;
    assert.ok(Math.abs(result.finalEquity - expected.finalEquity) < 0.01, `${label}: 最终资产 ${result.finalEquity}，基准 ${expected.finalEquity}`);
    assert.ok(Math.abs(result.feesPaid - expected.feesPaid) < 0.01, `${label}: 手续费 ${result.feesPaid}，基准 ${expected.feesPaid}`);
    assert.ok(Math.abs(result.maxDrawdown - expected.maxDrawdown) < 1e-6, `${label}: 最大回撤 ${result.maxDrawdown}，基准 ${expected.maxDrawdown}`);
    assert.equal(tradeCount(result), expected.tradeCount, `${label}: 成交笔数`);
  }
});

test('五关手续费等于全部成交额的 0.1%（每边计费，无半费折扣）', () => {
  for (const level of baseline.levels) {
    const result = runLevel(level);
    const notional = result.decisions.flatMap((d) => d.trades).reduce((sum, t) => sum + t.notional, 0);
    assert.ok(Math.abs(result.feesPaid - FEE * notional) < 1e-6, `第 ${level.index} 关: 手续费 ${result.feesPaid}，成交额 × 0.1% = ${FEE * notional}`);
  }
});

test('关卡：41 个净值点；调仓只发生在起点及之后每 3 个交易日，终点不调仓', () => {
  const level = baseline.levels[0];
  const startIndex = indexOfDate(level.start);
  const endIndex = indexOfDate(level.end);
  const result = runLevel(level);
  assert.equal(result.equityCurve.length, endIndex - startIndex + 1);
  assert.deepEqual(
    result.decisions.map((d) => d.dayIndex),
    Array.from({ length: 14 }, (_, k) => startIndex + 3 * k),
  );
  assert.ok(result.decisions.every((d) => d.dayIndex < endIndex));
  assert.equal(result.maxDrawdown, maxDrawdown(result.equityCurve));
});

test('果蝇决策可复现：相同输入两次运行结果逐位一致', () => {
  const level = baseline.levels[3];
  assert.deepEqual(runLevel(level), runLevel(level));
});

test('关卡结果不依赖终点之后的价格（未来不泄露）', () => {
  const level = baseline.levels[1];
  const endIndex = indexOfDate(level.end);
  const rand = mulberry32(99);
  const changed = seriesByStock.map((rows) =>
    rows.map((row, t) => (t > endIndex ? { ...row, adjclose: row.adjclose * (0.5 + rand()), close: row.close * 3 } : row)),
  );
  const original = runLevel(level);
  const perturbed = runLevel(level, changed);
  assert.equal(perturbed.finalEquity, original.finalEquity);
  assert.deepEqual(perturbed.equityCurve, original.equityCurve);
  assert.deepEqual(perturbed.decisions, original.decisions);
});
