/**
 * 无头 Demo：从首页进入一个美股场景，玩完第 1 关到结算，确认第 2 关未开放前不能跳关，再进入第 2 关。
 * 与网页使用同一个会话模块（src/session.js）和状态模块，数据从 data/ 读取，不访问网络。
 *
 * 玩家策略只看当日界面数据：第 1、6、11… 天买入当日涨幅最大的股票 25%；第 6、13、20… 天卖出持仓市值最大的一只 50%。
 * 任何一步失败时退出码为 1。
 *
 * 用法（项目根目录）：node scripts/demo-us-flow.js [场景 id，默认 2020-covid]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LEVEL_DAYS } from '../src/app-state.js';
import { createJsonReader } from '../src/catalog.js';
import { LEVEL_STATUS, SESSION_REJECT, createSession } from '../src/session.js';
import { describeSettlement, formatSignedPct, formatUsd } from '../src/settlement.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATUS_TEXT = { [LEVEL_STATUS.COMPLETED]: '已完成', [LEVEL_STATUS.OPEN]: '未完成', [LEVEL_STATUS.LOCKED]: '未开放' };

/** 与浏览器 fetch 接口兼容的本地文件读取。 */
async function fileFetch(url) {
  let text;
  try {
    text = readFileSync(path.join(ROOT, url), 'utf-8');
  } catch {
    return { ok: false, status: 404, json: async () => ({}) };
  }
  return { ok: true, status: 200, json: async () => JSON.parse(text) };
}

function must(result, label) {
  if (!result.ok) {
    console.error(`失败：${label}：${result.reason.code} ${result.reason.message}`);
    process.exit(1);
  }
  return result;
}

function expectReject(result, code, label) {
  if (result.ok || result.reason.code !== code) {
    console.error(`失败：${label}：应被拒绝（${code}），实际 ${result.ok ? '成功' : result.reason.code}`);
    process.exit(1);
  }
  console.log(`  ${label}：已拒绝（${result.reason.message}）`);
}

/** 只用当日界面数据做决定，然后锁定一天。 */
function playOneDay(session) {
  const view = session.game.getView();
  const day = view.dayNumber;
  let order = null;
  if (day % 5 === 1) {
    const best = [...view.stocks].sort((a, b) => b.changePct - a.changePct)[0];
    order = { symbol: best.symbol, side: 'buy', fraction: 0.25 };
  } else if (day % 7 === 6) {
    const held = view.stocks.filter((s) => s.playerShares > 0).sort((a, b) => b.playerWeight - a.playerWeight);
    if (held.length > 0) order = { symbol: held[0].symbol, side: 'sell', fraction: 0.5 };
  }
  if (order === null || !session.game.chooseOrder(order).ok) {
    must(session.game.chooseHold(), '确认今日不操作');
  }
  must(session.lockAndAdvance(), `锁定第 ${day} 天`);
}

function playToEnd(session) {
  while (!session.game.getView().finished) playOneDay(session);
}

const pct = (value) => `${(value * 100).toFixed(2)}%`;
const money = (value) => formatUsd(value).padStart(16);

function printLevels(session, title) {
  console.log(title);
  for (const row of session.view().levels) {
    console.log(`  第 ${row.number} 关  ${row.start} 至 ${row.end}  ${STATUS_TEXT[row.status]}`);
  }
}

const scenarioId = process.argv[2] ?? '2020-covid';
const session = createSession({ readJson: createJsonReader(fileFetch) });
must(await session.start(), '读取场景索引');

const home = session.view();
console.log('首页 · 市场');
for (const m of home.markets) console.log(`  ${m.label}（${m.difficultyLabel}）`);
must(session.selectMarket('US'), '选择美股市场');
const market = session.view();
console.log(`${market.marketLabel}`);
for (const s of market.scenarios) {
  console.log(`  ${s.title}`);
  console.log(`    ${s.regimeLabel}，区间 ${s.seasonText}，${s.benchmarkName} 区间涨跌 ${formatSignedPct(s.benchmarkReturn)}，关卡 ${s.levelCount} 关`);
}

console.log('');
console.log(`进入场景：${scenarioId}`);
must(await session.openScenario(scenarioId), '打开场景');
console.log(`  场景标题：${session.view().scenario.title}`);
printLevels(session, '关卡列表（开始时）');

expectReject(session.enterLevel(2), SESSION_REJECT.LEVEL_LOCKED, '直接进入第 3 关');

console.log('');
must(session.enterLevel(0), '进入第 1 关');
console.log(`第 1 关开始：${session.game.getView().date}，${LEVEL_DAYS} 个交易日，起始 ${formatUsd(100_000)}。`);
playToEnd(session);

const settled = session.game.getView().summary;
const text = describeSettlement(settled);
console.log('');
console.log('第 1 关结算');
console.log('结算项          玩家                果蝇');
console.log(`最终总资产      ${money(settled.playerFinal)}  ${money(settled.flyFinal).padStart(16)}`);
console.log(`收益            ${pct(settled.playerReturn).padStart(16)}  ${pct(settled.flyReturn).padStart(16)}`);
console.log(`最大回撤        ${pct(settled.playerMaxDrawdown).padStart(16)}  ${pct(settled.flyMaxDrawdown).padStart(16)}`);
console.log(`交易次数        ${String(settled.playerTradeCount).padStart(16)}  ${String(settled.flyTradeCount).padStart(16)}`);
console.log(`累计手续费      ${money(settled.playerFees)}  ${money(settled.flyFees).padStart(16)}`);
console.log(text.verdict);
for (const line of text.reasons) console.log(`- ${line}`);

console.log('');
printLevels(session, '关卡列表（第 1 关结束后）');
console.log(`结算后的按钮：重玩本关（可用），下一关：${session.view().nextLevel.available ? `第 ${session.view().nextLevel.number} 关` : '无'}`);

console.log('');
must(session.nextLevel(), '进入下一关');
const second = session.game.getView();
console.log(`进入第 ${second.levelNumber} 关：${second.date} 起，第 ${second.dayNumber} 天，玩家 ${formatUsd(second.scoreboard.playerEquity)}，果蝇 ${formatUsd(second.scoreboard.flyEquity)}。`);
for (let i = 0; i < 5; i++) playOneDay(session);
const after = session.game.getView();
console.log(`第 ${second.levelNumber} 关已玩 5 天：当前 ${after.date}（第 ${after.dayNumber} 天），玩家 ${formatUsd(after.scoreboard.playerEquity)}，果蝇 ${formatUsd(after.scoreboard.flyEquity)}。`);

console.log('');
console.log('结果：通过。首页 → 场景 → 第 1 关结算 → 第 2 关。');
