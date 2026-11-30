/**
 * A 股价格口径演示（Task 10）。读取 data/scenarios/CN-*.json 的真实行情，用交易引擎演示：
 *   1. 整手买入：成交按不复权收盘价计算，1 手 = 100 股 × 不复权价。
 *   2. 一个除权日：不复权股数按复权因子调整，零头以现金结算，持仓估值的日收益等于后复权收益。
 *   3. 同一个除权日的涨跌停价：基准为前一交易日后复权价 ÷ 当日复权因子，不用前一交易日不复权收盘价。
 * 用法（项目根目录）：node scripts/cn-price-basis-demo.js
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CN_RULES, applyPlayerOrder, createAccount, equity, priceLimitBand, settleExDates } from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));
const SCENARIO_IDS = ['CN-2015-crash', 'CN-2020-covid', 'CN-2024-policy-rally'];
const INITIAL = 100_000;

const rowOf = (data, symbol, i) => data.series[symbol][i];

/**
 * 第 i 天的交易上下文：prevClose 为前一交易日不复权收盘价，prevAdjclose 为前一交易日后复权价，
 * adjclose 为当日后复权价。
 */
function dayAt(data, symbol, i) {
  return {
    date: data.dates[i],
    prevClose: { [symbol]: rowOf(data, symbol, i - 1).close },
    prevAdjclose: { [symbol]: rowOf(data, symbol, i - 1).adjclose },
    adjclose: { [symbol]: rowOf(data, symbol, i).adjclose },
    suspended: { [symbol]: rowOf(data, symbol, i).suspended },
  };
}

/** 赛季开始日的第一只可买股票，用于整手示例。 */
function lotDemo(data) {
  const i = data.dates.indexOf(data.season_start);
  for (const symbol of data.pool) {
    const row = rowOf(data, symbol, i);
    const result = applyPlayerOrder(
      createAccount(INITIAL),
      { symbol, side: 'buy', fraction: 0.25 },
      { [symbol]: row.close },
      CN_RULES,
      { day: dayAt(data, symbol, i) },
    );
    if (!result.ok) continue;
    const { trade } = result;
    console.log(`  ${data.id}  ${symbol}  ${data.season_start}  不复权收盘价 ${row.close} 元，后复权价 ${row.adjclose} 元`);
    console.log(
      `  1 手 = 100 股 × ${row.close} 元 = ${(100 * row.close).toFixed(2)} 元` +
        `（若误用后复权价将是 ${(100 * row.adjclose).toFixed(2)} 元，本版不用于成交）`,
    );
    console.log(
      `  买入 25% 现金 ${(INITIAL * 0.25).toFixed(0)} 元：成交 ${trade.shares} 股（${trade.shares / 100} 手），` +
        `成交额 ${trade.notional.toFixed(2)} 元，手续费 ${trade.fee.toFixed(2)} 元，成交价 ${trade.price} 元`,
    );
    return;
  }
  throw new Error(`${data.id} 赛季开始日没有可买股票`);
}

/** 赛季内复权因子跳变最接近 2 倍（送股 10 送 10 一类）的一次除权。买入日取除权前一交易日。 */
function findExDate(datasets) {
  let best = null;
  for (const { data } of datasets) {
    const start = data.dates.indexOf(data.season_start);
    for (const symbol of data.pool) {
      const rows = data.series[symbol];
      for (let i = start + 1; i < rows.length; i++) {
        const prev = rows[i - 1];
        const row = rows[i];
        if (prev.suspended || row.suspended) continue;
        const ratio = (row.adjclose / row.close) / (prev.adjclose / prev.close);
        if (ratio < 1.02) continue;
        const score = Math.abs(ratio - 2);
        if (best === null || score < best.score) best = { score, data, symbol, i, ratio };
      }
    }
  }
  return best;
}

function exDateDemo({ data, symbol, i, ratio }) {
  const buyDay = i - 1;
  const bought = applyPlayerOrder(
    createAccount(INITIAL),
    { symbol, side: 'buy', fraction: 1 },
    { [symbol]: rowOf(data, symbol, buyDay).close },
    CN_RULES,
    { day: dayAt(data, symbol, buyDay) },
  );
  const acc0 = bought.account;
  const exDay = dayAt(data, symbol, i);
  const closeToday = rowOf(data, symbol, i).close;
  const adjPrev = rowOf(data, symbol, buyDay).adjclose;
  const adjToday = rowOf(data, symbol, i).adjclose;

  const settled = settleExDates(acc0, { [symbol]: closeToday }, CN_RULES, { day: exDay });
  const [record] = settled.adjustments;
  const valueBefore = equity(acc0, exDay.adjclose);
  const valueAfter = equity(settled.account, exDay.adjclose);
  const holdingBefore = acc0.units[symbol] * adjPrev;
  const holdingToday = acc0.units[symbol] * adjToday;
  const stockValueAfter = settled.account.shares[symbol] * closeToday;

  console.log(`  ${data.id}  ${symbol}  除权日 ${exDay.date}：复权因子 ${record.factorBefore.toFixed(6)} → ${record.factorAfter.toFixed(6)}（约 ×${ratio.toFixed(3)}）`);
  console.log(`  不复权股数 ${record.sharesBefore} → ${record.sharesAfter}`);
  console.log(
    `  精确股数 ${record.exactShares.toFixed(6)}，取整规则：不复权股数向下取整，零头 ${record.fractionShares.toFixed(6)} 股` +
      `按不复权收盘价 ${record.tradePrice} 元以现金结算 ${record.cashInLieu.toFixed(2)} 元`,
  );
  console.log(
    `  持仓估值（后复权口径）：除权前一日 ${holdingBefore.toFixed(2)} 元，除权日 ${holdingToday.toFixed(2)} 元，` +
      `日收益 ${((holdingToday / holdingBefore - 1) * 100).toFixed(6)}%，后复权收益 ${((adjToday / adjPrev - 1) * 100).toFixed(6)}%`,
  );
  console.log(
    `  结算后股票市值 ${stockValueAfter.toFixed(2)} 元 + 零头现金 ${record.cashInLieu.toFixed(2)} 元 = ` +
      `${(stockValueAfter + record.cashInLieu).toFixed(2)} 元，与除权日持仓估值相差 ` +
      `${Math.abs(stockValueAfter + record.cashInLieu - holdingToday).toExponential(2)} 元`,
  );
  console.log(
    `  总资产（后复权估值）：结算前 ${valueBefore.toFixed(4)} 元，结算后 ${valueAfter.toFixed(4)} 元，` +
      `差 ${Math.abs(valueAfter - valueBefore).toExponential(2)} 元`,
  );
}

/**
 * 除权日涨跌停价。基准为前一交易日后复权价 ÷ 当日复权因子，并与按前一交易日不复权收盘价算出的价格对比。
 * 当日收盘与涨停价比较，并用交易引擎试买 100%，显示是否被 LIMIT_UP 拒绝。
 */
function limitDemo({ data, symbol, i }) {
  const day = dayAt(data, symbol, i);
  const prev = rowOf(data, symbol, i - 1);
  const today = rowOf(data, symbol, i);
  const band = priceLimitBand(CN_RULES, day, symbol, today.close);
  const naiveUp = Math.round(prev.close * (1 + band.pct) * 100) / 100;
  const naiveDown = Math.round(prev.close * (1 - band.pct) * 100) / 100;
  const factorToday = today.adjclose / today.close;

  console.log(`  ${data.id}  ${symbol}  除权日 ${day.date}（涨跌幅 ${(band.pct * 100).toFixed(0)}%）`);
  console.log(
    `  前一交易日：不复权收盘 ${prev.close} 元，后复权价 ${prev.adjclose} 元；` +
      `当日：不复权收盘 ${today.close} 元，后复权价 ${today.adjclose} 元`,
  );
  console.log(
    `  当日复权因子 ${factorToday.toFixed(6)}，基准 = 前一日后复权价 ÷ 当日复权因子 = ${band.basis.toFixed(4)} 元`,
  );
  console.log(
    `  涨停价 ${band.up.toFixed(2)} 元，跌停价 ${band.down.toFixed(2)} 元` +
      `（若按前一日不复权收盘价计算，涨停价为 ${naiveUp.toFixed(2)} 元，跌停价为 ${naiveDown.toFixed(2)} 元）`,
  );
  const bought = applyPlayerOrder(createAccount(INITIAL), { symbol, side: 'buy', fraction: 1 }, { [symbol]: today.close }, CN_RULES, {
    day,
  });
  console.log(
    `  当日收盘 ${today.close} 元，${today.close >= band.up ? '达到' : '未达到'}涨停价；` +
      `试买 100%：${bought.ok ? `成交 ${bought.trade.shares} 股` : `被拒绝（${bought.reason.code}）`}`,
  );
}

function main() {
  const datasets = SCENARIO_IDS.map((id) => ({ id, data: readJson(`data/scenarios/${id}.json`) }));

  console.log('1. 整手买入：成交按不复权收盘价计算（赛季开始日，每个场景的第一只可买股票）');
  for (const { data } of datasets) lotDemo(data);

  console.log('\n2. 除权日持股调整（赛季内的真实除权，复权因子跳变最接近 2 倍）');
  const event = findExDate(datasets);
  if (event === null) throw new Error('赛季内没有找到除权日');
  exDateDemo(event);

  console.log('\n3. 除权日涨跌停价（与第 2 部分为同一只股票、同一天）');
  limitDemo(event);
}

main();
