import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runFlyLevel } from '../src/fly-level.js';
import {
  CN_RULES,
  EX_TOLERANCE_YUAN,
  ORDER_FRACTIONS,
  REJECT,
  US_RULES,
  applyPlayerOrder,
  createAccount,
  equity,
  priceLimitBand,
  rebalance,
  settleExDates,
} from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const INITIAL = 10_000;
const S = '600000';
const DATE0 = '2024-03-04';
const DATE1 = '2024-03-05';

/**
 * 一个交易日的上下文：prevClose 为前一交易日不复权收盘价，prevAdjclose 为前一交易日后复权价，
 * adjclose 为当日后复权价。提供 adjclose 的测试必须同时提供 prevAdjclose。
 */
const dayOf = (date, { prevClose = {}, prevAdjclose = {}, adjclose = {}, ...extra } = {}) => ({
  date,
  prevClose,
  prevAdjclose,
  adjclose,
  suspended: {},
  ...extra,
});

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

const dateOf = (i) => new Date(Date.UTC(2024, 2, 1 + i)).toISOString().slice(0, 10);

test('priceBasis：美股为 adjclose，A 股为 trade_raw；其他取值直接报错', () => {
  assert.equal(US_RULES.priceBasis, 'adjclose');
  assert.equal(CN_RULES.priceBasis, 'trade_raw');
  assert.throws(() => rebalance(createAccount(INITIAL), {}, {}, { ...US_RULES, priceBasis: 'raw' }), TypeError);
});

test('整手按不复权价计算：不复权价 50 元时 1 手为 5000 元，而不是后复权价 80 元下的 8000 元', () => {
  const day = dayOf(DATE0, { prevClose: { [S]: 50 }, prevAdjclose: { [S]: 80 }, adjclose: { [S]: 80 } });
  const result = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 50 }, CN_RULES, { day });
  assert.equal(result.ok, true);
  assert.equal(result.trade.price, 50, '成交价为不复权收盘价');
  assert.equal(result.trade.shares, 100, '9995 元可买 1 手');
  assert.equal(result.trade.notional, 5000);
  assert.equal(result.trade.fee, 5, '5000 元的万 2.5 为 1.25 元，取最低 5 元');
  assert.equal(result.account.cash, INITIAL - 5000 - 5);
  assert.ok(Number.isInteger(result.account.shares[S]));
});

test('估值使用后复权价：后复权持股数 = 股数 × 成交价 ÷ 估值价，市值 = 后复权持股数 × 后复权价', () => {
  const day = dayOf(DATE0, { prevClose: { [S]: 50 }, prevAdjclose: { [S]: 80 }, adjclose: { [S]: 80 } });
  const { account } = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 50 }, CN_RULES, { day });
  assert.ok(Math.abs(account.units[S] - 62.5) < 1e-12, `后复权持股数应为 62.5，实际 ${account.units[S]}`);
  assert.ok(Math.abs(equity(account, { [S]: 80 }) - (account.cash + 62.5 * 80)) < 1e-9);
  // 只改变后复权价时，市值随之变化，变化量等于 后复权持股数 × 价格变化。
  assert.ok(Math.abs(equity(account, { [S]: 88 }) - equity(account, { [S]: 80 }) - 62.5 * 8) < 1e-9);
});

/** 按 25% 现金买入 100 股：不复权价与后复权价均为 20 元（建仓日因子为 1）。 */
const heldAfterBuy = () =>
  applyPlayerOrder(
    createAccount(INITIAL),
    { symbol: S, side: 'buy', fraction: 0.25 },
    { [S]: 20 },
    CN_RULES,
    { day: dayOf(DATE0, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20 } }) },
  ).account;

test('除权日（10 送 10）：持股数翻倍，市值连续，持仓市值的日收益等于后复权收益', () => {
  const acc0 = heldAfterBuy();
  assert.equal(acc0.shares[S], 100);
  // 除权日：不复权价 20 → 10.2（含当日 +2% 的行情），后复权价连续为 20.4。
  const settled = settleExDates(acc0, { [S]: 10.2 }, CN_RULES, {
    day: dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.4 } }),
  });
  const [record] = settled.adjustments;
  assert.equal(settled.account.shares[S], 200, '持股数翻倍');
  assert.ok(record.fractionShares < 1e-9, '10 送 10 没有零头');
  assert.ok(Math.abs(record.factorAfter - 2) < 1e-9, `复权因子应为 2，实际 ${record.factorAfter}`);
  assert.ok(Math.abs(settled.account.units[S] - 100) < 1e-9, '后复权持股数不变');
  // 市值连续：结算前后，同一后复权价下的总资产相等。
  assert.ok(Math.abs(equity(settled.account, { [S]: 20.4 }) - equity(acc0, { [S]: 20.4 })) < 1e-9);
  // 持仓市值的日收益：除权前 100 × 20，除权后 200 × 10.2，比值减 1 等于后复权收益 2%。
  const holdingBefore = acc0.shares[S] * 20;
  const holdingAfter = settled.account.shares[S] * 10.2;
  assert.ok(Math.abs(holdingAfter / holdingBefore - 1 - 0.02) < 1e-9);
});

test('零头以现金结算：精确股数 100.5 向下取整为 100 股，0.5 股按不复权收盘价 20 元计 10 元计入现金', () => {
  const acc0 = heldAfterBuy();
  // 复权因子由 1 变为 1.005：不复权收盘价 20.00，后复权价 20.10。
  const settled = settleExDates(acc0, { [S]: 20 }, CN_RULES, {
    day: dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.1 } }),
  });
  const [record] = settled.adjustments;
  assert.equal(record.exactShares.toFixed(9), '100.500000000');
  assert.equal(settled.account.shares[S], 100, '向下取整');
  assert.ok(Math.abs(record.fractionShares - 0.5) < 1e-9);
  assert.ok(Math.abs(record.cashInLieu - 10) < 1e-9);
  assert.ok(Math.abs(settled.account.cash - (acc0.cash + 10)) < 1e-9);
  // 账户恒等式：结算前后，现金加持仓估值不变。
  assert.ok(Math.abs(equity(settled.account, { [S]: 20.1 }) - equity(acc0, { [S]: 20.1 })) < 1e-9);
  assert.ok(Number.isInteger(settled.account.shares[S]));
});

test('复权价取整造成的小幅波动不触发结算；超过阈值的除权才结算', () => {
  const acc0 = heldAfterBuy();
  // 因子变化 0.05%，低于阈值 0.02 ÷ 后复权价 ≈ 0.1%：不结算。
  const quiet = settleExDates(acc0, { [S]: 20 }, CN_RULES, {
    day: dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.01 } }),
  });
  assert.equal(quiet.adjustments.length, 0);
  assert.equal(quiet.account.shares[S], 100);
  // 因子变化 0.25%，超过阈值：结算。
  assert.ok(0.0025 > EX_TOLERANCE_YUAN / 20.05);
  const loud = settleExDates(acc0, { [S]: 20 }, CN_RULES, {
    day: dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.05 } }),
  });
  assert.equal(loud.adjustments.length, 1);
});

test('美股规则不做除权结算：账户原样返回', () => {
  const account = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 20 }, US_RULES).account;
  const result = settleExDates(account, { [S]: 10 }, US_RULES, { day: dayOf(DATE1, { adjclose: { [S]: 10 } }) });
  assert.equal(result.account, account);
  assert.deepEqual(result.adjustments, []);
});

test('缺少后复权价时视为无复权；已按其他因子记账的仓位缺少后复权价则报错', () => {
  const adjusted = applyPlayerOrder(
    createAccount(INITIAL),
    { symbol: S, side: 'buy', fraction: 0.25 },
    { [S]: 10 },
    CN_RULES,
    { day: dayOf(DATE0, { prevClose: { [S]: 10 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20 } }) },
  );
  assert.equal(adjusted.account.shares[S], 200);
  assert.equal(adjusted.account.factorRef[S], 2);
  assert.throws(
    () => settleExDates(adjusted.account, { [S]: 10 }, CN_RULES, { day: { date: DATE1, prevClose: { [S]: 10 }, suspended: {} } }),
    RangeError,
  );
  const empty = settleExDates(createAccount(INITIAL), {}, CN_RULES, { day: { date: DATE1, prevClose: {}, suspended: {} } });
  assert.deepEqual(empty.adjustments, []);
});

test('除权后为 103 股（非整手）：卖出 100% 时可卖零股并清仓；卖出 50% 不足一手则拒绝', () => {
  const acc0 = heldAfterBuy();
  // 复权因子 1 → 1.03：精确股数 103，取整后仍为 103 股。
  const acc1 = settleExDates(acc0, { [S]: 20 }, CN_RULES, {
    day: dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.6 } }),
  }).account;
  assert.equal(acc1.shares[S], 103);
  const day2 = dayOf('2024-03-06', { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20.6 }, adjclose: { [S]: 20.6 } });
  const sold = applyPlayerOrder(acc1, { symbol: S, side: 'sell', fraction: 1 }, { [S]: 20 }, CN_RULES, { day: day2 });
  assert.equal(sold.ok, true);
  assert.equal(sold.trade.shares, 103);
  assert.equal(sold.account.shares[S], undefined);
  assert.equal(sold.account.units[S], undefined);
  const half = applyPlayerOrder(acc1, { symbol: S, side: 'sell', fraction: 0.5 }, { [S]: 20 }, CN_RULES, { day: day2 });
  assert.equal(half.ok, false);
  assert.equal(half.reason.code, REJECT.LOT_SIZE);
});

test('随机路径：除权结算、整手、T+1、涨跌停与停牌下，账户恒等式与整数股约束始终成立', () => {
  // **Validates: Requirements 1.2, 5.5**
  const SYMBOLS = ['600000', '000001', '300001', '688001'];
  const round2 = (x) => Math.round(x * 100) / 100;
  const rand = mulberry32(20261129);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  let adjPrev = {};
  let rawPrev = {};
  const factor = {};
  for (const s of SYMBOLS) {
    adjPrev[s] = round2(10 + rand() * 20);
    rawPrev[s] = adjPrev[s];
    factor[s] = 1;
  }
  let account = createAccount(1_000_000);
  const stats = { events: 0, trades: 0, liquidations: 0, blocked: new Set() };

  for (let i = 0; i < 60; i++) {
    const date = dateOf(i);
    const adj = {};
    const raw = {};
    const suspended = {};
    for (const s of SYMBOLS) {
      adj[s] = round2(adjPrev[s] * (1 + (rand() - 0.5) * 0.06));
      if (rand() < 0.05) factor[s] *= 1 + 0.05 + rand() * 0.9; // 除权：复权因子跳变
      suspended[s] = rand() < 0.05;
      if (suspended[s]) {
        raw[s] = rawPrev[s];
        adj[s] = adjPrev[s];
      } else {
        raw[s] = round2(adj[s] / factor[s]);
      }
    }
    const day = { date, prevClose: { ...rawPrev }, prevAdjclose: { ...adjPrev }, adjclose: adj, suspended, st: { '000001': true } };

    // 除权结算本身不改变估值。
    const settled = settleExDates(account, raw, CN_RULES, { day });
    assert.ok(Math.abs(equity(settled.account, adj) - equity(account, adj)) < 1e-6, `${date} 结算前后估值不连续`);
    stats.events += settled.adjustments.length;
    const pre = settled.account;

    // 一步操作：玩家下单，或调仓。
    let next;
    let fees = 0;
    if (rand() < 0.5) {
      const symbol = pick(SYMBOLS);
      const result = applyPlayerOrder(pre, { symbol, side: pick(['buy', 'sell']), fraction: pick(ORDER_FRACTIONS) }, raw, CN_RULES, { day });
      if (result.ok) {
        next = result.account;
        fees = result.trade.fee;
        stats.trades += 1;
      } else {
        assert.equal(result.account, pre, '被拒绝的订单不改变账户');
        stats.blocked.add(result.reason.code);
        next = pre;
      }
    } else {
      const weightsRaw = SYMBOLS.map(() => (rand() < 0.5 ? rand() : 0));
      const total = weightsRaw.reduce((a, b) => a + b, 0);
      const invested = rand();
      const targets = Object.fromEntries(SYMBOLS.map((s, j) => [s, total > 0 ? (weightsRaw[j] / total) * invested : 0]));
      const result = rebalance(pre, targets, raw, CN_RULES, { day });
      next = result.account;
      fees = result.fee;
      stats.trades += result.trades.length;
      result.blocked.forEach((b) => stats.blocked.add(b.code));
    }

    // 恒等式：结算后估值 − 手续费 + 清仓时不复权成交额与后复权估值之差 = 操作后估值。
    let gap = 0;
    for (const s of Object.keys(pre.shares)) {
      if (next.shares[s] === undefined) {
        gap += pre.shares[s] * raw[s] - pre.units[s] * adj[s];
        stats.liquidations += 1;
      }
    }
    assert.ok(Math.abs(equity(next, adj) - (equity(pre, adj) - fees + gap)) < 1e-6, `${date} 账户恒等式不成立`);

    assert.ok(next.cash >= -1e-6, `现金为负: ${next.cash}`);
    for (const s of Object.keys(next.shares)) {
      assert.ok(Number.isInteger(next.shares[s]) && next.shares[s] > 0, `${s} 持股 ${next.shares[s]} 不是正整数`);
      assert.ok(Number.isFinite(next.units[s]) && next.units[s] >= 0, `${s} 后复权持股数无效: ${next.units[s]}`);
    }
    for (const record of next.adjustments) {
      assert.ok(record.fractionShares >= 0 && record.fractionShares < 1, `零头应在 [0, 1) 股内: ${record.fractionShares}`);
      assert.ok(Math.abs(record.cashInLieu - record.fractionShares * record.tradePrice) < 1e-9);
    }
    const holdings = Object.keys(next.shares).reduce((sum, s) => sum + next.units[s] * adj[s], 0);
    assert.ok(holdings / equity(next, adj) <= 1 + 1e-9, '持仓权重和不超过 1');

    account = next;
    rawPrev = raw;
    adjPrev = adj;
  }

  assert.ok(stats.events > 0, '样本应包含除权结算');
  assert.ok(stats.trades > 0, '样本应包含成交');
  assert.ok(stats.liquidations > 0 || stats.blocked.size > 0, '样本应包含清仓或被拒绝的交易');
});

test('果蝇在 A 股规则下：成交价为不复权收盘价，估值为后复权价；整手成交，终值等于后复权估值', () => {
  const model = readJson('data/fly_model.json');
  const symbols = ['600000', '000001', '300001', '688001'];
  const rand = mulberry32(7);
  const seriesByStock = symbols.map(() => {
    let price = 10;
    return Array.from({ length: 60 }, (_, t) => {
      price = Math.max(1, Math.round(price * (1 + (rand() - 0.5) * 0.2) * 100) / 100);
      // 后复权价是不复权价的 2 倍（复权因子恒为 2，没有除权），用来区分两种价格。
      return { date: dateOf(t), open: price, high: price, low: price, close: price, adjclose: price * 2, volume: 1e6 * (1 + rand()), suspended: false };
    });
  });
  const result = runFlyLevel({ symbols, seriesByStock, model, rules: CN_RULES, startIndex: 5, endIndex: 45 });

  assert.equal(result.decisions.length, 14);
  for (const decision of result.decisions) {
    for (const trade of decision.trades) {
      const i = symbols.indexOf(trade.symbol);
      assert.equal(trade.price, seriesByStock[i][decision.dayIndex].close, '成交价为不复权收盘价');
      assert.ok(Math.abs(trade.shares / 100 - Math.round(trade.shares / 100)) < 1e-9, '成交为整手');
    }
  }
  assert.ok(result.decisions.some((d) => d.trades.some((t) => t.side === 'buy')));
  const lastAdj = Object.fromEntries(symbols.map((s, i) => [s, seriesByStock[i][45].adjclose]));
  assert.ok(Math.abs(result.finalEquity - equity(result.account, lastAdj)) < 1e-6);
  assert.deepEqual(result.adjustments, [], '样本中没有除权');
});

// ---------- 涨跌停基准（用户于 2026-11-29 确认方案 a：除权日用前一日后复权价 ÷ 当日复权因子）----------

const MAIN = S;
const CHINEXT = '300001';
const STAR = '688001';

/**
 * 除权日上下文：前一交易日不复权收盘 20 元、后复权价 20 元。当日不复权收盘为 price，后复权价为 price × factor，
 * 即当日复权因子为 factor（默认 2，对应 10 送 10）。
 */
const exDayAt = (date, price, factor = 2) =>
  dayOf(date, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: price * factor } });

test('除权日涨跌停基准（10 送 10）：前一日不复权收盘 20 元、当日不复权收盘 10 元、后复权价均为 20 元时，基准 10 元，涨停 11 元，跌停 9 元', () => {
  const day = dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20 } });
  assert.deepEqual(priceLimitBand(CN_RULES, day, S, 10), { basis: 10, pct: 0.1, up: 11, down: 9 });
});

test('普通交易日涨跌停基准为前一交易日不复权收盘价，即使后复权价与之不同', () => {
  // 复权因子恒为 1.5（无除权）：前一日不复权 20、后复权 30。
  const normal = dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 30 }, adjclose: { [S]: 31.5 } });
  assert.deepEqual(priceLimitBand(CN_RULES, normal, S, 21), { basis: 20, pct: 0.1, up: 22, down: 18 });

  // 当日不复权收盘 22 元（即涨停价），后复权价为 22 × 1.5 = 33 元，仍无除权。买入应被拒绝。
  const limitUp = dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 30 }, adjclose: { [S]: 33 } });
  const at22 = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 22 }, CN_RULES, { day: limitUp });
  assert.equal(at22.ok, false);
  assert.equal(at22.reason.code, REJECT.LIMIT_UP);
});

test('除权日买入涨停价 11 元被拒绝（LIMIT_UP），10.99 元可以买入；调仓中同样列为 blocked', () => {
  const at11 = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 11 }, CN_RULES, { day: exDayAt(DATE1, 11) });
  assert.equal(at11.ok, false);
  assert.equal(at11.reason.code, REJECT.LIMIT_UP);

  const at1099 = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 10.99 }, CN_RULES, {
    day: exDayAt(DATE1, 10.99),
  });
  assert.equal(at1099.ok, true);

  const planned = rebalance(createAccount(INITIAL), { [S]: 1 }, { [S]: 11 }, CN_RULES, { day: exDayAt(DATE1, 11) });
  assert.deepEqual(planned.trades, []);
  assert.deepEqual(planned.blocked, [{ symbol: S, side: 'buy', code: REJECT.LIMIT_UP }]);
});

test('除权日卖出跌停价 9 元被拒绝（LIMIT_DOWN），9.01 元可以卖出', () => {
  const held = applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 20 }, CN_RULES, {
    day: dayOf(DATE0, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20 } }),
  });
  assert.equal(held.ok, true);

  const at9 = applyPlayerOrder(held.account, { symbol: S, side: 'sell', fraction: 1 }, { [S]: 9 }, CN_RULES, { day: exDayAt(DATE1, 9) });
  assert.equal(at9.ok, false);
  assert.equal(at9.reason.code, REJECT.LIMIT_DOWN);

  const at901 = applyPlayerOrder(held.account, { symbol: S, side: 'sell', fraction: 1 }, { [S]: 9.01 }, CN_RULES, {
    day: exDayAt(DATE1, 9.01),
  });
  assert.equal(at901.ok, true);
});

test('涨跌幅按板块与 ST 区分：基准 10 元时，主板 11 元与 9 元，创业板与科创板 12 元与 8 元，ST 主板 10.5 元与 9.5 元', () => {
  const band = (symbol, extra = {}) =>
    priceLimitBand(
      CN_RULES,
      dayOf(DATE1, { prevClose: { [symbol]: 20 }, prevAdjclose: { [symbol]: 20 }, adjclose: { [symbol]: 20 }, ...extra }),
      symbol,
      10,
    );
  assert.deepEqual(band(MAIN), { basis: 10, pct: 0.1, up: 11, down: 9 });
  assert.deepEqual(band(CHINEXT), { basis: 10, pct: 0.2, up: 12, down: 8 });
  assert.deepEqual(band(STAR), { basis: 10, pct: 0.2, up: 12, down: 8 });
  assert.deepEqual(band(MAIN, { st: { [MAIN]: true } }), { basis: 10, pct: 0.05, up: 10.5, down: 9.5 });
});

test('除权识别阈值：复权因子变化不超过 0.02 ÷ 后复权价时按普通交易日计算；超过时基准为前一日后复权价 ÷ 当日复权因子', () => {
  // 因子由 1 变为 20.51 ÷ 20.5 ≈ 1.00049，低于阈值 0.02 ÷ 20.51 ≈ 0.00098：基准仍为前一日不复权收盘 20 元。
  const quiet = dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.51 } });
  assert.equal(priceLimitBand(CN_RULES, quiet, S, 20.5).basis, 20);

  // 因子由 1 变为 20.6 ÷ 20.5 ≈ 1.00488，超过阈值：基准 = 20 ÷ 1.00488 = 20 × 20.5 ÷ 20.6。
  const loud = dayOf(DATE1, { prevClose: { [S]: 20 }, prevAdjclose: { [S]: 20 }, adjclose: { [S]: 20.6 } });
  const band = priceLimitBand(CN_RULES, loud, S, 20.5);
  assert.ok(Math.abs(band.basis - (20 * 20.5) / 20.6) < 1e-12);
  assert.equal(band.up, Math.round(((20 * 20.5) / 20.6) * 1.1 * 100) / 100);
});

test('A 股规则提供后复权价时必须提供前一交易日后复权价，缺少则报错', () => {
  const day = dayOf(DATE1, { prevClose: { [S]: 20 }, adjclose: { [S]: 20 } });
  assert.throws(() => priceLimitBand(CN_RULES, day, S, 20), RangeError);
  assert.throws(
    () => applyPlayerOrder(createAccount(INITIAL), { symbol: S, side: 'buy', fraction: 1 }, { [S]: 20 }, CN_RULES, { day }),
    RangeError,
  );
});

test('果蝇 A 股关卡跨过除权日：fly-level 传入前一日后复权价，第 8 天（10 送 10）的调仓与结算不报错，净值不跳变', () => {
  const model = readJson('data/fly_model.json');
  const symbols = [S, '000001', CHINEXT, STAR];
  const EX_DAY = 8; // 关卡起点为 5，第 8 天是调仓日（每 3 个交易日一次）。
  const rand = mulberry32(11);
  const seriesByStock = symbols.map(() => {
    let cents = 1000;
    return Array.from({ length: 60 }, (_, t) => {
      // 价格取偶数分，使第 EX_DAY 天起的不复权价（÷2）恰为整分，复权因子不含舍入误差，只有第 EX_DAY 天除权。
      cents = Math.max(2, 2 * Math.round((cents * (1 + (rand() - 0.5) * 0.06)) / 2));
      const adjclose = cents / 100;
      // 后复权价连续；第 EX_DAY 天起复权因子为 2，不复权收盘价减半。
      const close = (t >= EX_DAY ? cents / 2 : cents) / 100;
      return { date: dateOf(t), open: close, high: close, low: close, close, adjclose, volume: 1e6, suspended: false };
    });
  });
  const result = runFlyLevel({ symbols, seriesByStock, model, rules: CN_RULES, startIndex: 5, endIndex: 45 });

  assert.ok(result.decisions.some((d) => d.dayIndex === EX_DAY), '第 8 天应为调仓日');
  assert.ok(result.adjustments.length > 0, '第 8 天应有持仓经过除权结算');
  assert.ok(result.adjustments.every((a) => a.date === dateOf(EX_DAY)), '样本中只有第 8 天除权');
  for (let t = 6; t <= 45; t++) {
    const jump = result.equityCurve[t - 5] / result.equityCurve[t - 6] - 1;
    assert.ok(Math.abs(jump) < 0.1, `第 ${t} 天净值相对前一日变化 ${jump}，除权日不应跳变`);
  }
  const exDecision = result.decisions.find((d) => d.dayIndex === EX_DAY);
  for (const trade of exDecision.trades) {
    const i = symbols.indexOf(trade.symbol);
    const day = dayOf(dateOf(EX_DAY), {
      prevClose: { [trade.symbol]: seriesByStock[i][EX_DAY - 1].close },
      prevAdjclose: { [trade.symbol]: seriesByStock[i][EX_DAY - 1].adjclose },
      adjclose: { [trade.symbol]: seriesByStock[i][EX_DAY].adjclose },
    });
    const band = priceLimitBand(CN_RULES, day, trade.symbol, trade.price);
    const expected = (seriesByStock[i][EX_DAY - 1].adjclose * trade.price) / seriesByStock[i][EX_DAY].adjclose;
    assert.ok(Math.abs(band.basis - expected) < 1e-9, `${trade.symbol} 除权日基准应为前一日后复权价 ÷ 当日复权因子`);
  }
});
