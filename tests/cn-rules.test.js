import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runFlyLevel } from '../src/fly-level.js';
import {
  CN_RULES,
  ORDER_FRACTIONS,
  REJECT,
  US_RULES,
  applyPlayerOrder,
  boardOf,
  createAccount,
  equity,
  rebalance,
  stampDutyRate,
} from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const INITIAL = 100_000;
const MAIN = '600000';
const CHINEXT = '300001';
const STAR = '688001';

/** 构造一个交易日的上下文。 */
const dayOf = (date, { prevClose = {}, suspended = {}, ...extra } = {}) => ({ date, prevClose, suspended, ...extra });
/** 佣金：万 2.5，最低 5 元。 */
const commissionOn = (notional) => Math.max(CN_RULES.commissionRate * notional, CN_RULES.commissionMin);
const buyAll = (account, symbol, price, day) =>
  applyPlayerOrder(account, { symbol, side: 'buy', fraction: 1 }, { [symbol]: price }, CN_RULES, { day });
const sellAll = (account, symbol, price, day) =>
  applyPlayerOrder(account, { symbol, side: 'sell', fraction: 1 }, { [symbol]: price }, CN_RULES, { day });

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

// ---------- 板块、印花税 ----------

test('boardOf：按代码前缀区分主板、创业板、科创板；无法识别的代码抛错', () => {
  assert.equal(boardOf('600519'), 'main');
  assert.equal(boardOf('000001'), 'main');
  assert.equal(boardOf('002594'), 'main');
  assert.equal(boardOf('300750'), 'chinext');
  assert.equal(boardOf('688981'), 'star');
  for (const bad of ['830001', '4300001', '60000', 'AAPL', '']) {
    assert.throws(() => boardOf(bad), RangeError, `代码 ${bad} 应被拒绝`);
  }
});

test('印花税按日期取税率（待核实节点）：2008-09-19 前双边，之后卖方；2023-08-28 起减半', () => {
  assert.deepEqual(stampDutyRate('2008-09-18'), { buy: 0.001, sell: 0.001 });
  assert.deepEqual(stampDutyRate('2008-09-19'), { buy: 0, sell: 0.001 });
  assert.deepEqual(stampDutyRate('2015-07-01'), { buy: 0, sell: 0.001 });
  assert.deepEqual(stampDutyRate('2023-08-25'), { buy: 0, sell: 0.001 });
  assert.deepEqual(stampDutyRate('2023-08-28'), { buy: 0, sell: 0.0005 });
  assert.throws(() => stampDutyRate('2024/01/01'), RangeError);
});

// ---------- T+1 ----------

test('T+1：当日买入的股票当日不能卖出（T_PLUS_ONE），次日可以全部卖出', () => {
  const d1 = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } });
  const bought = buyAll(createAccount(INITIAL), MAIN, 10, d1);
  assert.equal(bought.ok, true);

  const blocked = sellAll(bought.account, MAIN, 10, d1);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason.code, REJECT.T_PLUS_ONE);
  assert.equal(blocked.account, bought.account);

  const d2 = dayOf('2024-03-05', { prevClose: { [MAIN]: 10 } });
  const sold = sellAll(bought.account, MAIN, 10.2, d2);
  assert.equal(sold.ok, true);
  assert.equal(sold.trade.shares, bought.trade.shares);
  const notional = sold.trade.shares * 10.2;
  assert.ok(Math.abs(sold.trade.fee - (commissionOn(notional) + 0.0005 * notional)) < 1e-9);
  assert.deepEqual(sold.account.shares, {});
});

test('T+1：卖出数量不超过前日持仓（当日买入的部分不计入可卖数量）', () => {
  const d1 = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } });
  const first = applyPlayerOrder(createAccount(INITIAL), { symbol: MAIN, side: 'buy', fraction: 0.5 }, { [MAIN]: 10 }, CN_RULES, { day: d1 });
  assert.equal(first.trade.shares, 4900);

  const d2 = dayOf('2024-03-05', { prevClose: { [MAIN]: 10 } });
  const second = buyAll(first.account, MAIN, 10, d2);
  assert.equal(second.trade.shares, 5000);
  assert.equal(second.account.shares[MAIN], 9900);

  const sold = sellAll(second.account, MAIN, 10, d2);
  assert.equal(sold.ok, true);
  assert.equal(sold.trade.shares, 4900, '只能卖出前日持有的 4900 股');
  assert.equal(sold.account.shares[MAIN], 5000, '当日买入的 5000 股仍保留');
});

test('T+1：调仓要求清仓当日买入的股票时，卖出被跳过并列入 blocked；次日可清仓', () => {
  const d1 = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } });
  const held = rebalance(createAccount(INITIAL), { [MAIN]: 1 }, { [MAIN]: 10 }, CN_RULES, { day: d1 });
  assert.equal(held.trades.length, 1);

  const flat = rebalance(held.account, {}, { [MAIN]: 10 }, CN_RULES, { day: d1 });
  assert.deepEqual(flat.trades, []);
  assert.deepEqual(flat.blocked, [{ symbol: MAIN, side: 'sell', code: REJECT.T_PLUS_ONE }]);
  assert.equal(flat.account.shares[MAIN], held.account.shares[MAIN]);

  const d2 = dayOf('2024-03-05', { prevClose: { [MAIN]: 10 } });
  const next = rebalance(held.account, {}, { [MAIN]: 10.1 }, CN_RULES, { day: d2 });
  assert.equal(next.trades.length, 1);
  assert.equal(next.trades[0].side, 'sell');
  assert.deepEqual(next.account.shares, {});
});

// ---------- 涨跌停 ----------

test('涨停不能买入：收盘价达到主板 10% 涨停价时买入被拒绝（LIMIT_UP），低一分仍可买', () => {
  const limitUp = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } });
  const rejected = buyAll(createAccount(INITIAL), MAIN, 11, limitUp);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason.code, REJECT.LIMIT_UP);

  assert.equal(buyAll(createAccount(INITIAL), MAIN, 10.99, limitUp).ok, true);

  const planned = rebalance(createAccount(INITIAL), { [MAIN]: 1 }, { [MAIN]: 11 }, CN_RULES, { day: limitUp });
  assert.deepEqual(planned.trades, []);
  assert.deepEqual(planned.blocked, [{ symbol: MAIN, side: 'buy', code: REJECT.LIMIT_UP }]);
  assert.equal(planned.account.cash, INITIAL);
});

test('跌停不能卖出：主板 10%、创业板 20%、科创板 20% 的跌停价各不相同', () => {
  const cases = [
    { symbol: MAIN, close: 9.0, limited: true, label: '主板跌至 9.00（-10%）' },
    { symbol: MAIN, close: 9.01, limited: false, label: '主板 9.01' },
    { symbol: CHINEXT, close: 9.0, limited: false, label: '创业板 9.00（-10%，未到 20%）' },
    { symbol: CHINEXT, close: 8.0, limited: true, label: '创业板跌至 8.00（-20%）' },
    { symbol: STAR, close: 8.5, limited: false, label: '科创板 8.50（-15%）' },
    { symbol: STAR, close: 8.0, limited: true, label: '科创板跌至 8.00（-20%）' },
  ];
  for (const c of cases) {
    const bought = buyAll(createAccount(INITIAL), c.symbol, 10, dayOf('2024-03-04', { prevClose: { [c.symbol]: 10 } }));
    const day = dayOf('2024-03-05', { prevClose: { [c.symbol]: 10 } });
    const result = sellAll(bought.account, c.symbol, c.close, day);
    if (c.limited) {
      assert.equal(result.ok, false, c.label);
      assert.equal(result.reason.code, REJECT.LIMIT_DOWN, c.label);
    } else {
      assert.equal(result.ok, true, c.label);
    }
  }
});

test('涨跌幅按 ST 标记与板块覆盖：ST 为 5%，day.board 可改板块，day.noPriceLimit 取消涨跌幅', () => {
  const st = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 }, st: { [MAIN]: true } });
  assert.equal(buyAll(createAccount(INITIAL), MAIN, 10.5, st).reason.code, REJECT.LIMIT_UP, 'ST 在 10.50 涨停');
  assert.equal(buyAll(createAccount(INITIAL), MAIN, 10.49, st).ok, true);

  const stChinext = dayOf('2024-03-04', { prevClose: { [CHINEXT]: 10 }, st: { [CHINEXT]: true } });
  assert.equal(buyAll(createAccount(INITIAL), CHINEXT, 10.5, stChinext).reason.code, REJECT.LIMIT_UP, '创业板 ST 也按 5%');

  const overridden = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 }, board: { [MAIN]: 'chinext' } });
  assert.equal(buyAll(createAccount(INITIAL), MAIN, 11, overridden).ok, true, '覆盖为创业板后 11.00 不是涨停');

  const noLimit = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 }, noPriceLimit: { [MAIN]: true } });
  assert.equal(buyAll(createAccount(INITIAL), MAIN, 11, noLimit).ok, true, '取消涨跌幅后 11.00 可买');
});

// ---------- 整手、佣金、印花税 ----------

test('整手：目标金额不足 100 股时不成交，金额留作现金；买入按整手向下取整', () => {
  const day = dayOf('2024-03-04', { prevClose: { [MAIN]: 50 } });
  const small = rebalance(createAccount(INITIAL), { [MAIN]: 0.01 }, { [MAIN]: 50 }, CN_RULES, { day });
  assert.deepEqual(small.trades, []);
  assert.deepEqual(small.blocked, [{ symbol: MAIN, side: 'buy', code: REJECT.LOT_SIZE }]);
  assert.equal(small.account.cash, INITIAL);

  const lowCash = applyPlayerOrder(createAccount(1000), { symbol: MAIN, side: 'buy', fraction: 1 }, { [MAIN]: 50 }, CN_RULES, { day });
  assert.equal(lowCash.ok, false);
  assert.equal(lowCash.reason.code, REJECT.LOT_SIZE);

  const dayTen = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } });
  const all = buyAll(createAccount(INITIAL), MAIN, 10, dayTen);
  assert.equal(all.trade.shares % 100, 0);
  assert.ok(all.account.cash > 0, '不足一手的余额留作现金');
  assert.ok(Math.abs(all.account.cash - (INITIAL - all.trade.notional - all.trade.fee)) < 1e-9);
});

test('佣金：每笔最低 5 元；成交额较大时按万 2.5 计', () => {
  const day = dayOf('2024-03-04', { prevClose: { [MAIN]: 5 } });
  const small = applyPlayerOrder(createAccount(2000), { symbol: MAIN, side: 'buy', fraction: 0.5 }, { [MAIN]: 5 }, CN_RULES, { day });
  assert.equal(small.ok, true);
  assert.equal(small.trade.shares, 100);
  assert.equal(small.trade.notional, 500);
  assert.equal(small.trade.fee, 5, '按比例只有 0.125 元，取最低 5 元');
  assert.equal(small.account.cash, 2000 - 500 - 5);

  const large = buyAll(createAccount(INITIAL), MAIN, 10, dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } }));
  assert.ok(Math.abs(large.trade.fee - CN_RULES.commissionRate * large.trade.notional) < 1e-9);
});

test('印花税：卖出收取，买入不收；2023-08-28 前后税率从 0.1% 变为 0.05%', () => {
  const held = buyAll(createAccount(INITIAL), MAIN, 10, dayOf('2023-08-22', { prevClose: { [MAIN]: 10 } }));
  assert.ok(Math.abs(held.trade.fee - commissionOn(held.trade.notional)) < 1e-9, '买入只收佣金');
  const notional = held.trade.shares * 10;

  const before = sellAll(held.account, MAIN, 10, dayOf('2023-08-25', { prevClose: { [MAIN]: 10 } }));
  const after = sellAll(held.account, MAIN, 10, dayOf('2023-08-28', { prevClose: { [MAIN]: 10 } }));
  assert.ok(Math.abs(before.trade.fee - (commissionOn(notional) + 0.001 * notional)) < 1e-9, '2023-08-25 卖出税率 0.1%');
  assert.ok(Math.abs(after.trade.fee - (commissionOn(notional) + 0.0005 * notional)) < 1e-9, '2023-08-28 卖出税率 0.05%');
  assert.ok(after.trade.fee < before.trade.fee);
});

// ---------- 停牌 ----------

test('停牌：停牌日买卖都被拒绝（SUSPENDED），调仓不交易停牌股票', () => {
  const held = buyAll(createAccount(INITIAL), MAIN, 10, dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } })).account;
  const halted = dayOf('2024-03-05', { prevClose: { [MAIN]: 10 }, suspended: { [MAIN]: true } });

  for (const side of ['buy', 'sell']) {
    const result = applyPlayerOrder(held, { symbol: MAIN, side, fraction: 0.5 }, { [MAIN]: 10 }, CN_RULES, { day: halted });
    assert.equal(result.ok, false, `${side} 应被拒绝`);
    assert.equal(result.reason.code, REJECT.SUSPENDED);
  }

  const planned = rebalance(held, {}, { [MAIN]: 10 }, CN_RULES, { day: halted });
  assert.deepEqual(planned.trades, []);
  assert.deepEqual(planned.blocked, [{ symbol: MAIN, side: 'sell', code: REJECT.SUSPENDED }]);
  assert.equal(planned.account.shares[MAIN], held.shares[MAIN]);
});

// ---------- 输入校验 ----------

test('A 股规则缺少 day、日期格式错误或前收盘价缺失时抛错，不静默跳过规则', () => {
  const account = createAccount(INITIAL);
  assert.throws(() => applyPlayerOrder(account, { symbol: MAIN, side: 'buy', fraction: 1 }, { [MAIN]: 10 }, CN_RULES), RangeError);
  assert.throws(() => rebalance(account, { [MAIN]: 1 }, { [MAIN]: 10 }, CN_RULES), RangeError);
  assert.throws(
    () => applyPlayerOrder(account, { symbol: MAIN, side: 'buy', fraction: 1 }, { [MAIN]: 10 }, CN_RULES, { day: { date: '2024/03/04', prevClose: { [MAIN]: 10 } } }),
    RangeError,
  );
  assert.throws(() => buyAll(account, MAIN, 10, dayOf('2024-03-04')), RangeError, '缺少前收盘价');
});

test('不支持或互相矛盾的规则参数直接报错', () => {
  const account = createAccount(INITIAL);
  const day = dayOf('2024-03-04', { prevClose: { [MAIN]: 10 } });
  const bad = [
    { ...CN_RULES, lotSize: 0 },
    { ...CN_RULES, lotSize: 100.5 },
    { ...US_RULES, lotSize: 100 },
    { ...CN_RULES, allowFractionalShares: undefined },
    { ...CN_RULES, priceLimit: { main: 0.1, chinext: 0.2, star: 0.2 } },
    { ...CN_RULES, priceLimit: { main: 0.1, chinext: 0.2, star: 1.5, st: 0.05 } },
    { ...CN_RULES, commissionRate: -0.1 },
    { ...CN_RULES, commissionMin: -5 },
    { ...CN_RULES, stampDutyRate: 0.001 },
  ];
  for (const rules of bad) {
    assert.throws(
      () => rebalance(account, { [MAIN]: 1 }, { [MAIN]: 10 }, rules, { day }),
      (error) => error instanceof RangeError || error instanceof TypeError,
    );
  }
});

// ---------- 美股不受 A 股规则影响 ----------

test('美股规则不设涨跌停与整手：涨停价仍可买入，小数股照常成交，跌停价仍可卖出', () => {
  const day = dayOf('2024-03-04', { prevClose: { AAPL: 10 } });
  const bought = applyPlayerOrder(createAccount(INITIAL), { symbol: 'AAPL', side: 'buy', fraction: 1 }, { AAPL: 11 }, US_RULES, { day });
  assert.equal(bought.ok, true);
  assert.ok(!Number.isInteger(bought.trade.shares), '美股允许小数股');

  const sold = applyPlayerOrder(bought.account, { symbol: 'AAPL', side: 'sell', fraction: 1 }, { AAPL: 9 }, US_RULES, {
    day: dayOf('2024-03-04', { prevClose: { AAPL: 10 } }),
  });
  assert.equal(sold.ok, true, '美股无 T+1，当日可卖');
});

// ---------- 不变量（Property 7）----------

test('Property 7 A 股账户不变量：随机日线、随机玩家订单与调仓下，整手、T+1、涨跌停、停牌与现金约束始终成立', () => {
  // **Validates: Requirements 1.2**
  const SYMBOLS = [MAIN, '000001', CHINEXT, STAR];
  const PCT = { [MAIN]: 0.1, '000001': 0.1, [CHINEXT]: 0.2, [STAR]: 0.2 };
  const MOVES = [-0.2, -0.1, -0.05, -0.02, 0, 0.02, 0.05, 0.1, 0.2];
  const rand = mulberry32(20261127);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const seen = new Set();

  for (let trial = 0; trial < 25; trial++) {
    let account = createAccount(INITIAL);
    let prevClose = Object.fromEntries(SYMBOLS.map((s) => [s, 10]));
    for (let i = 0; i < 25; i++) {
      const date = dateOf(i);
      const st = { '000001': rand() < 0.3 };
      const suspended = Object.fromEntries(SYMBOLS.map((s) => [s, rand() < 0.1]));
      const close = Object.fromEntries(
        SYMBOLS.map((s) => [s, suspended[s] ? prevClose[s] : Math.max(1, Math.round(prevClose[s] * (1 + pick(MOVES)) * 100) / 100)]),
      );
      const day = { date, prevClose, suspended, st };
      const pctOf = (s) => (st[s] ? 0.05 : PCT[s]);
      const hitsUp = (s) => Math.round(close[s] * 100) >= Math.round(prevClose[s] * (1 + pctOf(s)) * 100);
      const hitsDown = (s) => Math.round(close[s] * 100) <= Math.round(prevClose[s] * (1 - pctOf(s)) * 100);

      const checkTrade = (trade) => {
        const { symbol, side, shares, notional, fee } = trade;
        assert.ok(Math.abs(shares / 100 - Math.round(shares / 100)) < 1e-9, `${symbol} 成交 ${shares} 股不是整手`);
        assert.equal(trade.date, date);
        assert.equal(suspended[symbol], false, `${symbol} 停牌日不应成交`);
        if (side === 'buy') assert.equal(hitsUp(symbol), false, `${symbol} 涨停日不应买入`);
        if (side === 'sell') assert.equal(hitsDown(symbol), false, `${symbol} 跌停日不应卖出`);
        const stamp = side === 'sell' ? 0.0005 * notional : 0;
        assert.ok(Math.abs(fee - (commissionOn(notional) + stamp)) < 1e-9, `${symbol} 手续费与佣金、印花税公式不符`);
      };

      const checkAccount = (acc) => {
        assert.ok(Number.isFinite(acc.cash) && acc.cash >= -1e-9, `现金为负: ${acc.cash}`);
        let boughtToday = {};
        for (const trade of acc.history) {
          if (trade.side === 'buy' && trade.date === date) boughtToday[trade.symbol] = (boughtToday[trade.symbol] ?? 0) + trade.shares;
        }
        for (const [symbol, quantity] of Object.entries(acc.shares)) {
          assert.ok(quantity > 0);
          assert.ok(Math.abs(quantity / 100 - Math.round(quantity / 100)) < 1e-9, `${symbol} 持股 ${quantity} 不是整手`);
          assert.ok((boughtToday[symbol] ?? 0) <= quantity + 1e-9, `${symbol} 当日买入股数超过持仓，违反 T+1`);
        }
        const holdings = Object.entries(acc.shares).reduce((sum, [s, q]) => sum + q * close[s], 0);
        assert.ok(Math.abs(equity(acc, close) - (acc.cash + holdings)) < 1e-6);
        const feesInHistory = acc.history.reduce((sum, t) => sum + t.fee, 0);
        assert.ok(Math.abs(acc.feesPaid - feesInHistory) < 1e-6, '累计手续费应等于成交记录之和');
      };

      const ops = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < ops; k++) {
        const before = account;
        if (rand() < 0.5) {
          const symbol = pick(SYMBOLS);
          const result = applyPlayerOrder(account, { symbol, side: pick(['buy', 'sell']), fraction: pick(ORDER_FRACTIONS) }, close, CN_RULES, { day });
          if (result.ok) {
            checkTrade(result.trade);
            account = result.account;
          } else {
            assert.equal(result.account, before, '被拒绝的订单不改变账户');
            seen.add(result.reason.code);
          }
        } else {
          const raw = SYMBOLS.map(() => (rand() < 0.5 ? rand() : 0));
          const total = raw.reduce((a, b) => a + b, 0);
          const invested = rand();
          const targets = Object.fromEntries(SYMBOLS.map((s, j) => [s, total > 0 ? (raw[j] / total) * invested : 0]));
          const result = rebalance(account, targets, close, CN_RULES, { day });
          result.trades.forEach(checkTrade);
          result.blocked.forEach((b) => seen.add(b.code));
          account = result.account;
        }
        checkAccount(account);
      }
      prevClose = close;
    }
  }

  // 随机样本应覆盖各类限制，否则测试没有检查到对应规则。
  for (const code of [REJECT.T_PLUS_ONE, REJECT.LIMIT_UP, REJECT.LIMIT_DOWN, REJECT.SUSPENDED, REJECT.LOT_SIZE]) {
    assert.ok(seen.has(code), `随机样本未触发 ${code}`);
  }
});

// ---------- 果蝇在 A 股规则下调仓 ----------

test('果蝇在 A 股规则下调仓：成交为整手，每笔佣金不低于 5 元，卖出收取印花税', () => {
  const model = readJson('data/fly_model.json');
  const symbols = [MAIN, '000001', CHINEXT, STAR];
  const rand = mulberry32(7);
  const seriesByStock = symbols.map(() => {
    let price = 10;
    return Array.from({ length: 60 }, (_, t) => {
      price = Math.max(1, Math.round(price * (1 + (rand() - 0.5) * 0.2) * 100) / 100);
      return { date: dateOf(t), open: price, high: price, low: price, close: price, adjclose: price, volume: 1e6 * (1 + rand()), suspended: false };
    });
  });
  const result = runFlyLevel({
    symbols,
    seriesByStock,
    model,
    rules: CN_RULES,
    startIndex: 5,
    endIndex: 45,
    flags: { st: { '000001': true } },
  });

  assert.equal(result.decisions.length, 14, '每 3 个交易日一次调仓决策');
  const trades = result.decisions.flatMap((d) => d.trades);
  for (const trade of trades) {
    assert.ok(Math.abs(trade.shares / 100 - Math.round(trade.shares / 100)) < 1e-9, `成交 ${trade.shares} 股不是整手`);
    assert.ok(trade.fee >= CN_RULES.commissionMin - 1e-9, '佣金不低于 5 元');
    if (trade.side === 'sell') {
      assert.ok(Math.abs(trade.fee - (commissionOn(trade.notional) + 0.0005 * trade.notional)) < 1e-9);
    }
  }
  assert.ok(trades.some((t) => t.side === 'buy'), '样本中应有买入成交');
  assert.ok(result.account.cash >= 0);
  const lastClose = Object.fromEntries(symbols.map((s, i) => [s, seriesByStock[i][45].adjclose]));
  assert.ok(Math.abs(result.finalEquity - equity(result.account, lastClose)) < 1e-6);
  assert.ok(Math.abs(result.feesPaid - result.account.feesPaid) < 1e-9);
});
