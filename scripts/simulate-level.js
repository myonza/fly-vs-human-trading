/**
 * 无头模拟一局：美股入门版 · 2020 年 3 月疫情暴跌场景第 1 关，从第 1 天锁定到第 40 天。
 * 与网页使用同一个状态模块（src/app-state.js），数据直接从 data/ 读取。
 *
 * 两种玩家：
 *   - 不操作：每天确认"今日不操作"后锁定。
 *   - 脚本玩家：只看当日界面数据（当日涨跌、当前持仓）做决定，不读取未来数据。
 *
 * 输出：脚本玩家的结算数字（终值、收益、回撤、交易次数、手续费）与结算说明，来自 app-state 的 summary。
 * 检查：两种玩家下，果蝇的最终资产、最大回撤、手续费都与 runFlyLevel 的基准一致（误差小于 0.01 美元）。
 * 果蝇不读取玩家操作，因此两种玩家下的果蝇结果应相同。不一致时退出码为 1。
 *
 * 用法（项目根目录）：node scripts/simulate-level.js
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LEVEL_DAYS, createLevelGame } from '../src/app-state.js';
import { runFlyLevel } from '../src/fly-level.js';
import { describeSettlement } from '../src/settlement.js';
import { US_RULES } from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const INITIAL = 100_000;
const TOLERANCE = 0.01;
const SCENARIO_ID = '2020-covid';
const LEVEL_INDEX = 0;

const indexFile = readJson('data/scenarios/index.json');
const entry = indexFile.scenarios.find((scenario) => scenario.id === SCENARIO_ID);
const data = readJson(`data/${entry.data}`);
const model = readJson(`data/${entry.model}`);
const level = entry.levels[LEVEL_INDEX];
const startIndex = data.dates.indexOf(level.start);
const endIndex = data.dates.indexOf(level.end);

const money = (value) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const pct = (value) => `${(value * 100).toFixed(2)}%`;
const must = (result) => {
  if (!result.ok) throw new Error(`操作被拒绝: ${result.reason.code} ${result.reason.message}`);
  return result;
};

/** 基准：不经过状态模块，直接用 runFlyLevel 计算果蝇。 */
const baseline = runFlyLevel({
  symbols: data.pool,
  seriesByStock: data.pool.map((symbol) => data.series[symbol]),
  model,
  rules: US_RULES,
  startIndex,
  endIndex: endIndex - 1,
  initialCash: INITIAL,
  rebalanceEvery: 3,
  threshold: 0,
});

/** 脚本玩家：第 0、5、10… 天买入当日涨幅最大的股票 25%；第 6、13、20… 天卖出持仓权重最大的一只 50%。 */
function chooseScriptedOrder(view, day) {
  if (day % 7 === 6) {
    const held = view.stocks.filter((stock) => stock.playerShares > 0).sort((a, b) => b.playerWeight - a.playerWeight);
    return held.length > 0 ? { symbol: held[0].symbol, side: 'sell', fraction: 0.5 } : null;
  }
  if (day % 5 === 0) {
    const best = [...view.stocks].sort((a, b) => b.changePct - a.changePct)[0];
    return { symbol: best.symbol, side: 'buy', fraction: 0.25 };
  }
  return null;
}

function playLevel(chooser) {
  const game = createLevelGame({ entry, data, model, levelIndex: LEVEL_INDEX, initialCash: INITIAL });
  for (let day = 0; day < LEVEL_DAYS; day++) {
    const order = chooser(game.getView(), day);
    const confirmed = order !== null && game.chooseOrder(order).ok;
    if (!confirmed) must(game.chooseHold());
    must(game.lockAndAdvance());
  }
  const view = game.getView();
  if (!view.finished) throw new Error('模拟结束时关卡未到终点');
  return view.summary;
}

const idle = playLevel(() => null);
const scripted = playLevel(chooseScriptedOrder);

console.log(`美股入门版 · ${entry.title} · 第 ${level.index} 关`);
console.log(`区间 ${level.start} 至 ${level.end}，${LEVEL_DAYS} 个交易日，起始 ${money(INITIAL)}，每边手续费 0.1%。`);
console.log('');
console.log('结算（脚本玩家）');
console.log('结算项          玩家                果蝇');
console.log(`最终总资产      ${money(scripted.playerFinal).padStart(18)}  ${money(scripted.flyFinal).padStart(18)}`);
console.log(`收益            ${pct(scripted.playerReturn).padStart(18)}  ${pct(scripted.flyReturn).padStart(18)}`);
console.log(`最大回撤        ${pct(scripted.playerMaxDrawdown).padStart(18)}  ${pct(scripted.flyMaxDrawdown).padStart(18)}`);
console.log(`交易次数        ${String(scripted.playerTradeCount).padStart(18)}  ${String(scripted.flyTradeCount).padStart(18)}`);
console.log(`累计手续费      ${money(scripted.playerFees).padStart(18)}  ${money(scripted.flyFees).padStart(18)}`);
const text = describeSettlement(scripted);
console.log('');
console.log(text.verdict);
for (const line of text.reasons) console.log(`- ${line}`);
console.log(`- ${text.feeLine}`);
console.log('');
console.log('不操作与脚本玩家的果蝇结果，以及 runFlyLevel 基准：');
console.log('玩家类型     玩家最终资产        果蝇最终资产        果蝇与基准偏差   玩家交易笔数');
console.log(
  `不操作       ${money(idle.playerFinal).padStart(18)}  ${money(idle.flyFinal).padStart(18)}  ${Math.abs(idle.flyFinal - baseline.finalEquity).toFixed(6).padStart(12)} 美元  ${idle.playerTradeCount}`,
);
console.log(
  `脚本玩家     ${money(scripted.playerFinal).padStart(18)}  ${money(scripted.flyFinal).padStart(18)}  ${Math.abs(scripted.flyFinal - baseline.finalEquity).toFixed(6).padStart(12)} 美元  ${scripted.playerTradeCount}`,
);
console.log('');
console.log(`runFlyLevel 果蝇基准：${money(baseline.finalEquity)}，最大回撤 ${pct(baseline.maxDrawdown)}，手续费 ${money(baseline.feesPaid)}`);

const checks = [
  { label: '不操作：果蝇最终资产（美元）', actual: idle.flyFinal, expected: baseline.finalEquity, tolerance: TOLERANCE },
  { label: '脚本玩家：果蝇最终资产（美元）', actual: scripted.flyFinal, expected: baseline.finalEquity, tolerance: TOLERANCE },
  { label: '不操作：果蝇手续费（美元）', actual: idle.flyFees, expected: baseline.feesPaid, tolerance: TOLERANCE },
  { label: '脚本玩家：果蝇手续费（美元）', actual: scripted.flyFees, expected: baseline.feesPaid, tolerance: TOLERANCE },
  { label: '不操作：果蝇最大回撤', actual: idle.flyMaxDrawdown, expected: baseline.maxDrawdown, tolerance: 1e-9 },
  { label: '脚本玩家：果蝇最大回撤', actual: scripted.flyMaxDrawdown, expected: baseline.maxDrawdown, tolerance: 1e-9 },
];
let failed = false;
console.log('');
for (const { label, actual, expected, tolerance } of checks) {
  const diff = Math.abs(actual - expected);
  const ok = diff < tolerance;
  failed ||= !ok;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}：偏差 ${diff.toExponential(2)}（阈值 ${tolerance}）`);
}
if (failed) {
  console.log('结果：未通过');
  process.exitCode = 1;
} else {
  console.log('结果：通过。果蝇结果与 runFlyLevel 一致，且不受玩家操作影响。');
}
