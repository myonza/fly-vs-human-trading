/**
 * 无头验证（Task 12）：从首页选择 A 股地狱版，进入 2015 年股灾场景，走完第 1 关（40 个交易日）。
 *
 * 运行方式：src/app.js 与浏览器相同，这里用 tests/helpers/dom-stub.js 替身代替页面，所有操作都调用页面的事件处理函数，
 * 因此经过的是与网页相同的渲染与控制代码。数据从 data/ 读取，不访问网络。
 *
 * 玩家策略只看界面上的当日数据，固定为：
 *   第 1 天买入第一只可以买入的股票 25%；第 4 天买入第二只 50%；第 7 天卖出第一只 50%；第 10 天卖出第二只全部；
 *   第 13 天尝试买入一只停牌股票（若当日有），应被拒绝；其余日今日不操作。每天都先锁定后再推进。
 *
 * 检查：
 *   - 全程无异常，界面的每一步都能完成。
 *   - 结算数字有限、符合界面显示，手续费与交易笔数非负。
 *   - 果蝇的最终资产、手续费、交易笔数、最大回撤与 scripts/cn-benchmark.js 的第 1 关 fly 结果一致（最终资产误差小于 0.01 元）。
 *
 * 退出码：全部检查通过为 0，否则为 1。
 * 用法（项目根目录）：node scripts/headless-cn-level1.js
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LEVEL_DAYS } from '../src/app-state.js';
import { startApp } from '../src/app.js';
import { runFlyLevel } from '../src/fly-level.js';
import { CN_RULES } from '../src/trading-engine.js';
import { createDomStub, eventFor } from '../tests/helpers/dom-stub.js';
import { createLocalFetch } from '../tests/helpers/local-fetch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKET = 'CN';
const SCENARIO_ID = '2015-crash';
const LEVEL_INDEX = 0;
const TOLERANCE_YUAN = 0.01;

const problems = [];
const check = (condition, message) => {
  if (!condition) problems.push(message);
};

const stub = createDomStub();
const { fetchFn, calls } = createLocalFetch();
const app = startApp({ doc: stub.doc, fetchFn });
await app.ready;
const { session } = app;

// 1. 首页：市场选择
check(stub.byId('market-screen').hidden === false, '首页应显示市场选择');
check(stub.byId('market-list').innerHTML.includes('A 股地狱版'), '市场选择应包含 A 股地狱版');
stub.byId('market-list').handlers.click(eventFor({ market: MARKET }));
check(session.view().market === MARKET, '选择 A 股后会话的市场应为 CN');
check(stub.byId('scenario-screen').hidden === false, '选择 A 股后应显示场景列表');

// 2. 场景与关卡
await stub.byId('scenario-list').handlers.click(eventFor({ scenarioId: SCENARIO_ID }));
check(stub.byId('level-screen').hidden === false, '打开场景后应显示关卡列表');
stub.byId('level-list').handlers.click(eventFor({ levelIndex: String(LEVEL_INDEX) }));
check(stub.byId('game').hidden === false, '进入第 1 关后应显示游戏界面');
check(stub.byId('market-label').textContent === 'A 股地狱版', '游戏顶部的市场名称应为 A 股地狱版');
check(stub.byId('player-equity').textContent === '¥100,000.00', `初始资产应为 ¥100,000.00，实际 ${stub.byId('player-equity').textContent}`);

// 3. 玩家的 40 天操作（每一步都通过页面控件完成）
const clickStock = (symbol) => stub.byId('stock-rows').handlers.click(eventFor({ symbol }));
const clickSide = (side) => stub.sideButtons.find((b) => b.dataset.side === side).handlers.click();
const clickFraction = (fraction) => stub.fractionButtons.find((b) => b.dataset.fraction === String(fraction)).handlers.click();

const game = () => session.game;
const firstAllowed = (side, fraction, exclude = []) =>
  game()
    .getView()
    .stocks.find((s) => !exclude.includes(s.symbol) && game().previewOrder({ symbol: s.symbol, side, fraction }).ok)?.symbol ?? null;

const held = (symbol) => game().getView().stocks.find((s) => s.symbol === symbol)?.playerShares ?? 0;
const bought = [];
const log = [];
const rejections = [];

function planFor(day) {
  if (day === 0) {
    const symbol = firstAllowed('buy', 0.25);
    if (symbol) bought.push(symbol);
    return symbol ? { symbol, side: 'buy', fraction: 0.25 } : null;
  }
  if (day === 3) {
    const symbol = firstAllowed('buy', 0.5, bought);
    if (symbol) bought.push(symbol);
    return symbol ? { symbol, side: 'buy', fraction: 0.5 } : null;
  }
  if (day === 6 && bought[0] && held(bought[0]) > 0) return { symbol: bought[0], side: 'sell', fraction: 0.5 };
  if (day === 9 && bought[1] && held(bought[1]) > 0) return { symbol: bought[1], side: 'sell', fraction: 1 };
  if (day === 12) {
    const halted = game()
      .getView()
      .stocks.find((s) => s.status.suspended);
    if (halted) return { symbol: halted.symbol, side: 'buy', fraction: 0.25 };
  }
  return null;
}

for (let day = 0; day < LEVEL_DAYS; day++) {
  const view = game().getView();
  const order = planFor(day);
  if (order) {
    clickStock(order.symbol);
    clickSide(order.side);
    clickFraction(order.fraction);
    stub.byId('confirm-order').handlers.click();
    if (game().getView().decision?.type !== 'order') {
      rejections.push({ day: day + 1, date: view.date, text: stub.byId('message').textContent });
      stub.byId('confirm-hold').handlers.click();
    }
  } else {
    stub.byId('confirm-hold').handlers.click();
  }
  stub.byId('lock-button').handlers.click();
  const after = game().getView();
  if (after.lastLock) {
    const actions = [after.lastLock.player.type === 'order' ? `玩家${after.lastLock.player.order.side === 'buy' ? '买入' : '卖出'}` : null, after.lastLock.fly.rebalanced ? '果蝇调仓' : null].filter(Boolean);
    log.push(`${after.lastLock.date} ${actions.join('，') || '持有'}`);
  }
  check(!/NaN|undefined|Infinity/.test(stub.byId('player-equity').textContent + stub.byId('fly-equity').textContent), `第 ${day + 1} 天的资产显示异常`);
}

check(game().getView().finished === true, '40 次锁定后关卡应结束');
check(stub.byId('finish').hidden === false, '关卡结束后应显示结算页');
check(stub.byId('finish').innerHTML.includes('关卡结束'), '结算页应包含"关卡结束"');
check(stub.byId('finish').innerHTML.includes('手续费'), '结算页应包含手续费');

// 4. 结算数字与合理性检查
const summary = game().getView().summary;
const finite = [summary.playerFinal, summary.flyFinal, summary.playerFees, summary.flyFees, summary.playerMaxDrawdown, summary.flyMaxDrawdown];
check(finite.every(Number.isFinite), '结算数字必须全部有限');
check(summary.playerFinal > 0 && summary.flyFinal > 0, '总资产必须为正');
check(summary.playerFees >= 0 && summary.flyFees >= 0, '手续费不能为负');
check(Math.abs(summary.playerReturn) < 1 && Math.abs(summary.flyReturn) < 1, '本关收益应在 ±100% 之内');
check(summary.playerMaxDrawdown <= 0 && summary.flyMaxDrawdown <= 0, '最大回撤应不大于 0');
check(stub.byId('finish').innerHTML.includes('¥'), '结算页金额应使用人民币符号');

// 5. 与 runFlyLevel（第 40 个交易日收盘结算）的果蝇结果比较
const indexData = JSON.parse(readFileSync(path.join(ROOT, 'data', 'scenarios', 'index.json'), 'utf8'));
const cnEntry = indexData.scenarios.find((s) => s.market === 'CN' && s.id === SCENARIO_ID);
const cnScenario = JSON.parse(readFileSync(path.join(ROOT, 'data', cnEntry.data), 'utf8'));
const cnModel = JSON.parse(readFileSync(path.join(ROOT, 'data', cnEntry.model), 'utf8'));
const startIndex = cnScenario.dates.indexOf(cnEntry.levels[LEVEL_INDEX].start);
const endIndex = cnScenario.dates.indexOf(cnEntry.levels[LEVEL_INDEX].end);
const fly = runFlyLevel({
  symbols: cnScenario.pool,
  seriesByStock: cnScenario.pool.map((s) => cnScenario.series[s]),
  model: cnModel,
  rules: CN_RULES,
  startIndex,
  endIndex: endIndex - 1,
});
const flyTrades = fly.decisions.reduce((sum, d) => sum + d.trades.length, 0);
const diffFinal = summary.flyFinal - fly.finalEquity;
const diffFees = summary.flyFees - fly.feesPaid;
const diffDrawdown = summary.flyMaxDrawdown - fly.maxDrawdown;
const trades = summary.flyTradeCount;
check(Math.abs(diffFinal) < TOLERANCE_YUAN, `果蝇最终资产与 runFlyLevel 相差 ${diffFinal}，超过 ${TOLERANCE_YUAN} 元`);
check(Math.abs(diffFees) < TOLERANCE_YUAN, `果蝇手续费与 runFlyLevel 相差 ${diffFees}`);
check(Math.abs(diffDrawdown) < 1e-9, `果蝇最大回撤与 runFlyLevel 相差 ${diffDrawdown}`);
check(trades === flyTrades, `果蝇交易笔数 ${trades} 与 runFlyLevel 的 ${flyTrades} 不一致`);

// 6. 输出报告
const money = (value) => `¥${value.toFixed(2)}`;
const pct = (value) => `${(value * 100).toFixed(2)}%`;
const level = session.view().levels[LEVEL_INDEX];
console.log(`无头验证：${session.view().marketLabel} · ${SCENARIO_ID} · 第 1 关（${level.start} 至 ${level.end}，${LEVEL_DAYS} 个交易日）`);
console.log(`读取的文件（均在 data/ 内，无网络请求）：${calls.length} 个`);
console.log('');
console.log('玩家操作（按交易日）：');
for (const line of log) console.log(`  ${line}`);
console.log(`被拒绝的操作：${rejections.length === 0 ? '无' : rejections.map((r) => `第 ${r.day} 天 ${r.date}：${r.text}`).join('；')}`);
console.log('');
console.log('结算（第 1 关）：');
console.log(`  玩家 ${money(summary.playerFinal)}，收益 ${pct(summary.playerReturn)}，最大回撤 ${pct(summary.playerMaxDrawdown)}，交易 ${summary.playerTradeCount} 笔，手续费 ${money(summary.playerFees)}`);
console.log(`  果蝇 ${money(summary.flyFinal)}，收益 ${pct(summary.flyReturn)}，最大回撤 ${pct(summary.flyMaxDrawdown)}，交易 ${summary.flyTradeCount} 笔，手续费 ${money(summary.flyFees)}`);
console.log(`  胜负：${summary.winner}`);
console.log('');
console.log('与 runFlyLevel（第 40 日收盘结算）比较：');
console.log(`  最终资产：界面 ${summary.flyFinal.toFixed(6)}，基准 ${fly.finalEquity.toFixed(6)}，差 ${diffFinal.toExponential(2)} 元`);
console.log(`  手续费差 ${diffFees.toExponential(2)} 元；最大回撤差 ${diffDrawdown.toExponential(2)}；交易笔数 ${trades} / ${flyTrades}`);
console.log('');
if (problems.length > 0) {
  console.log('结果：失败');
  for (const problem of problems) console.log(`  - ${problem}`);
  process.exit(1);
}
console.log('结果：通过（无异常，结算数字合理，果蝇结果与 runFlyLevel 一致）');
