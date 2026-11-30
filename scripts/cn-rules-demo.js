/**
 * A 股规则演示：用构造的三日数据，展示被拒绝的买卖（T+1、涨停、跌停、整手、停牌）及拒绝原因。
 *
 * 数据为手工构造，不来自行情，不访问任何接口。
 * 用法（项目根目录）：node scripts/cn-rules-demo.js
 */
import { CN_RULES, applyPlayerOrder, createAccount, rebalance } from '../src/trading-engine.js';

const MAIN = '600000'; // 主板，涨跌幅 10%
const CHINEXT = '300001'; // 创业板，涨跌幅 20%
const INITIAL = 100_000;

let account = createAccount(INITIAL);

const money = (x) => x.toFixed(2);

function show(date, label, result) {
  if (result.ok) {
    const { trade } = result;
    const side = trade.side === 'buy' ? '买入' : '卖出';
    console.log(
      `[${date}] ${label} → 成交 ${side} ${trade.symbol} ${trade.shares} 股 @${money(trade.price)}，成交额 ${money(trade.notional)}，手续费 ${money(trade.fee)}`,
    );
    account = result.account;
  } else {
    console.log(`[${date}] ${label} → 拒绝 ${result.reason.code}：${result.reason.message}`);
  }
}

function order(date, label, symbol, side, fraction, prices, prevClose, extra = {}) {
  const day = { date, prevClose, suspended: {}, ...extra };
  show(date, label, applyPlayerOrder(account, { symbol, side, fraction }, prices, CN_RULES, { day }));
}

console.log(`A 股规则演示（地狱版规则，费用：佣金万 2.5 最低 5 元，印花税卖方 0.05%）。虚拟资金 ${INITIAL}。`);
console.log('');

// 第 1 日：前收盘 10.00，收盘 10.00，无涨跌停。
const day1 = '2024-03-04';
const prev1 = { [MAIN]: 10, [CHINEXT]: 10 };
order(day1, '买入 600000 100%', MAIN, 'buy', 1, { [MAIN]: 10, [CHINEXT]: 10 }, prev1);
order(day1, '卖出 600000 100%（当日买入）', MAIN, 'sell', 1, { [MAIN]: 10, [CHINEXT]: 10 }, prev1);
order(day1, '买入 300001 25%（资金约 975 元，不足 1 手）', CHINEXT, 'buy', 0.25, { [MAIN]: 10, [CHINEXT]: 10 }, prev1);

// 果蝇式调仓：要求清仓当日买入的 600000，卖出被 T+1 跳过。
{
  const day = { date: day1, prevClose: prev1, suspended: {} };
  const flat = rebalance(account, {}, { [MAIN]: 10, [CHINEXT]: 10 }, CN_RULES, { day });
  console.log(`[${day1}] 调仓目标全部清仓 → 成交 ${flat.trades.length} 笔，未成交：${flat.blocked
    .map((b) => `${b.symbol} ${b.side === 'sell' ? '卖出' : '买入'} ${b.code}`)
    .join('，')}`);
}
console.log('');

// 第 2 日：600000 收盘 11.00（主板涨停），300001 收盘 10.00。
const day2 = '2024-03-05';
const prev2 = { [MAIN]: 10, [CHINEXT]: 10 };
const close2 = { [MAIN]: 11, [CHINEXT]: 10 };
order(day2, '买入 600000 50%（涨停）', MAIN, 'buy', 0.5, close2, prev2);
order(day2, '卖出 600000 50%', MAIN, 'sell', 0.5, close2, prev2);
order(day2, '买入 300001 100%', CHINEXT, 'buy', 1, close2, prev2);
console.log('');

// 第 3 日：600000 停牌（价格用前值 11.00 填充）；300001 收盘 8.00（创业板跌停）。
const day3 = '2024-03-06';
const prev3 = { [MAIN]: 11, [CHINEXT]: 10 };
const close3 = { [MAIN]: 11, [CHINEXT]: 8 };
order(day3, '卖出 600000 50%（停牌）', MAIN, 'sell', 0.5, close3, prev3, { suspended: { [MAIN]: true } });
order(day3, '卖出 300001 100%（跌停）', CHINEXT, 'sell', 1, close3, prev3);
console.log('');

const holdings = Object.entries(account.shares)
  .map(([symbol, shares]) => `${symbol} ${shares} 股`)
  .join('，');
console.log(`结束：现金 ${money(account.cash)}，持仓 ${holdings || '无'}，累计手续费 ${money(account.feesPaid)}`);
