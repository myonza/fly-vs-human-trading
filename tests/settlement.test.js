import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { LEVEL_DAYS, createLevelGame } from '../src/app-state.js';
import { runFlyLevel } from '../src/fly-level.js';
import { decideWinner, describeSettlement, formatSignedPct, formatUsd } from '../src/settlement.js';
import { US_RULES, applyPlayerOrder, createAccount, equity, maxDrawdown } from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const INITIAL = 100_000;
const indexFile = readJson('data/scenarios/index.json');
const entry = indexFile.scenarios.find((s) => s.market === 'US' && s.id === '2020-covid');
const data = readJson(`data/${entry.data}`);
const model = readJson(`data/${entry.model}`);
const { dates, pool } = data;
const startIndex = dates.indexOf(entry.levels[0].start);
const endIndex = dates.indexOf(entry.levels[0].end);

/** 脚本玩家的计划：下标为关卡内第几天（从 0 开始），null 表示今日不操作。每一笔都是合法操作。 */
function scriptedPlan() {
  const plan = Array.from({ length: LEVEL_DAYS }, () => null);
  plan[0] = { symbol: pool[0], side: 'buy', fraction: 0.25 };
  plan[3] = { symbol: pool[1], side: 'buy', fraction: 0.5 };
  plan[6] = { symbol: pool[0], side: 'sell', fraction: 0.5 };
  plan[9] = { symbol: pool[1], side: 'sell', fraction: 1 };
  plan[12] = { symbol: pool[2], side: 'buy', fraction: 1 };
  plan[20] = { symbol: pool[2], side: 'sell', fraction: 0.25 };
  plan[30] = { symbol: pool[0], side: 'buy', fraction: 0.5 };
  return plan;
}

/** 按计划走完整关，返回终点的游戏对象。 */
function playPlan(plan, sourceData = data) {
  const game = createLevelGame({ entry, data: sourceData, model, levelIndex: 0, initialCash: INITIAL });
  for (let day = 0; day < LEVEL_DAYS; day++) {
    const order = plan[day];
    if (order) {
      assert.equal(game.chooseOrder(order).ok, true, `第 ${day} 天的操作应合法`);
    } else {
      assert.equal(game.chooseHold().ok, true);
    }
    assert.equal(game.lockAndAdvance().ok, true);
  }
  return game;
}

/** 直接用交易引擎重放玩家的计划，不经过 app-state，作为独立的对照。 */
function replayPlayerWithEngine(plan) {
  const pricesAt = (t) => Object.fromEntries(pool.map((symbol) => [symbol, data.series[symbol][t].adjclose]));
  let account = createAccount(INITIAL);
  const curve = [];
  for (let day = 0; day < LEVEL_DAYS; day++) {
    const t = startIndex + day;
    const order = plan[day];
    if (order) {
      const result = applyPlayerOrder(account, order, pricesAt(t), US_RULES, { isLastDay: false });
      assert.equal(result.ok, true);
      account = result.account;
    }
    curve.push(equity(account, pricesAt(t)));
  }
  curve.push(equity(account, pricesAt(endIndex)));
  return {
    final: curve[curve.length - 1],
    drawdown: maxDrawdown(curve),
    fees: account.feesPaid,
    trades: account.history.length,
  };
}

test('结算数字与引擎输出一致：玩家的终值、收益、回撤、交易次数、手续费与直接重放交易引擎的结果相同', () => {
  const plan = scriptedPlan();
  const summary = playPlan(plan).getView().summary;
  const engine = replayPlayerWithEngine(plan);

  assert.ok(Math.abs(summary.playerFinal - engine.final) < 1e-6, `终值 ${summary.playerFinal} 与 ${engine.final}`);
  assert.ok(Math.abs(summary.playerReturn - (engine.final / INITIAL - 1)) < 1e-12);
  assert.ok(Math.abs(summary.playerMaxDrawdown - engine.drawdown) < 1e-12);
  assert.equal(summary.playerTradeCount, engine.trades);
  assert.equal(summary.playerTradeCount, plan.filter(Boolean).length, '每笔合法操作对应一笔成交');
  assert.ok(Math.abs(summary.playerFees - engine.fees) < 1e-9);
  assert.ok(summary.playerFees > 0, '计划中含买卖，手续费应大于 0');
});

test('结算数字与 runFlyLevel 的果蝇基准一致：最终资产、收益、最大回撤、手续费、交易笔数', () => {
  const summary = playPlan(scriptedPlan()).getView().summary;
  const baseline = runFlyLevel({
    symbols: pool,
    seriesByStock: pool.map((symbol) => data.series[symbol]),
    model,
    rules: US_RULES,
    startIndex,
    endIndex,
    initialCash: INITIAL,
    rebalanceEvery: 3,
    threshold: 0,
  });
  const baselineTrades = baseline.decisions.reduce((sum, d) => sum + d.trades.length, 0);

  assert.ok(Math.abs(summary.flyFinal - baseline.finalEquity) < 1e-6);
  assert.ok(Math.abs(summary.flyReturn - (baseline.finalEquity / INITIAL - 1)) < 1e-12);
  assert.ok(Math.abs(summary.flyMaxDrawdown - baseline.maxDrawdown) < 1e-12);
  assert.ok(Math.abs(summary.flyFees - baseline.feesPaid) < 1e-6);
  assert.equal(summary.flyTradeCount, baselineTrades);
});

test('胜负判定：总资产更高者胜，完全相等为平局', () => {
  assert.equal(decideWinner(110, 100), 'player');
  assert.equal(decideWinner(100, 110), 'fly');
  assert.equal(decideWinner(100, 100), 'tie');
  assert.equal(decideWinner(100.000001, 100), 'player', '微小差距也按大小判定');
  assert.throws(() => decideWinner(Number.NaN, 100), RangeError);
});

test('结算摘要的胜负与终点总资产一致，差额为玩家减果蝇', () => {
  const summary = playPlan(scriptedPlan()).getView().summary;
  assert.equal(summary.winner, decideWinner(summary.playerFinal, summary.flyFinal));
  assert.equal(summary.gap, summary.playerFinal - summary.flyFinal);
});

test('最大回撤边界：单调上涨为 0，单调下跌为跌幅，先涨后跌取最大跌幅，单点和空序列为 0', () => {
  assert.equal(maxDrawdown([100, 110, 120, 130]), 0);
  assert.ok(Math.abs(maxDrawdown([100, 80, 60]) - -0.4) < 1e-12);
  // 涨到 150 后跌到 120（-20%），再涨到 180 后跌到 90（-50%）。取 -50%。
  assert.ok(Math.abs(maxDrawdown([100, 150, 120, 180, 90]) - -0.5) < 1e-12);
  // 最大回撤在中间：150 跌到 120 为 -20%，之后没有更深的跌幅。
  assert.ok(Math.abs(maxDrawdown([100, 150, 120, 180, 170]) - -0.2) < 1e-12);
  assert.equal(maxDrawdown([100]), 0);
  assert.equal(maxDrawdown([]), 0);
  assert.throws(() => maxDrawdown([100, 0]), RangeError);
});

test('逐股贡献加总等于总资产变化加手续费，双方各自成立', () => {
  const summary = playPlan(scriptedPlan()).getView().summary;
  const sides = [
    [summary.playerFinal, summary.playerContributions, summary.playerFees],
    [summary.flyFinal, summary.flyContributions, summary.flyFees],
  ];
  for (const [final, contributions, fees] of sides) {
    const sum = contributions.reduce((acc, c) => acc + c.net, 0);
    assert.ok(Math.abs(sum - (final - INITIAL + fees)) < 1e-6, `贡献合计 ${sum} 与 ${final - INITIAL + fees} 不一致`);
  }
});

test('结算说明引用真实成交：主要股票的首次买入日期与成交记录一致，文字中出现该股票代码', () => {
  const summary = playPlan(scriptedPlan()).getView().summary;
  const text = describeSettlement(summary);
  const [playerLine, flyLine] = text.reasons;

  // 计划中每只股票的首次买入发生在关卡第几天：pool[0] 为第 0 天，pool[1] 为第 3 天，pool[2] 为第 12 天。
  const firstBuyDay = { [pool[0]]: 0, [pool[1]]: 3, [pool[2]]: 12 };
  const playerTop = summary.playerContributions[0];
  assert.ok(playerLine.includes(playerTop.symbol));
  assert.equal(playerTop.firstBuy.date, dates[startIndex + firstBuyDay[playerTop.symbol]]);
  assert.ok(playerLine.includes(`${playerTop.firstBuy.date} 首次买入`));

  const flyTop = summary.flyContributions[0];
  assert.ok(flyLine.includes(flyTop.symbol));
  assert.ok(flyLine.includes(`${flyTop.firstBuy.date} 首次买入`));
  assert.match(text.verdict, /^(玩家胜|果蝇脑胜)，总资产高出 \$/);
});

test('未交易的一方说明为全程没有成交，总资产保持初始资金', () => {
  const idle = Array.from({ length: LEVEL_DAYS }, () => null);
  const summary = playPlan(idle).getView().summary;
  const text = describeSettlement(summary);
  assert.equal(summary.playerContributions.length, 0);
  assert.ok(text.reasons[0].includes(`玩家全程没有成交，总资产保持 ${formatUsd(INITIAL)}`));
  assert.equal(summary.playerFinal, INITIAL);
});

test('结算毒舌与人类观察报告由真实数据驱动且可复现', () => {
  const base = playPlan(Array.from({ length: LEVEL_DAYS }, () => null)).getView().summary;
  const flyWin = describeSettlement({ ...base, winner: 'fly', gap: -5000, playerTradeCount: 30, playerFees: 1000, playerMaxDrawdown: -0.5 });
  assert.match(flyWin.headline, /果蝇脑胜/);
  assert.match(flyWin.taunt, /嗡嗡嗡/);
  assert.match(flyWin.observation, /交易了 30 次/);
  assert.equal(flyWin.report.length, 3);
  assert.deepEqual(flyWin, describeSettlement({ ...base, winner: 'fly', gap: -5000, playerTradeCount: 30, playerFees: 1000, playerMaxDrawdown: -0.5 }));

  const playerWin = describeSettlement({ ...base, winner: 'player', gap: 5000, playerTradeCount: 0, playerFees: 0, playerMaxDrawdown: 0 });
  assert.match(playerWin.headline, /躺赢/);
  assert.match(playerWin.taunt, /嗡嗡嗡/);
  assert.match(playerWin.observation, /躺赢/);
});

test('平局的说明文字写明双方总资产完全相同', () => {
  const text = describeSettlement({
    winner: 'tie',
    gap: 0,
    initialCash: INITIAL,
    feeRate: 0.001,
    playerFees: 0,
    flyFees: 0,
    playerContributions: [],
    flyContributions: [],
  });
  assert.equal(text.verdict, '平局：双方总资产完全相同。');
});

test('金额与百分比格式：负数显示负号，百分比带正负号', () => {
  assert.equal(formatUsd(-5), '-$5.00');
  assert.equal(formatUsd(100000), '$100,000.00');
  assert.equal(formatSignedPct(0.0123), '+1.23%');
  assert.equal(formatSignedPct(-0.5), '-50.00%');
  assert.equal(formatSignedPct(0), '0.00%');
});

test('规则页写明必须的诚实说明，且不把果蝇描述为真实果蝇大脑', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
  const required = [
    '虚拟资金',
    '全部交易使用虚拟资金',
    '不保证盈利，不构成投资建议',
    '接线图不等于完整生物智能',
    '当前版本是“果蝇脑”角色背后的简化神经网络',
    '行情输入、动作读出和手续费规则由本应用设定',
    '不是完整果蝇连接组',
    '选股民记忆深刻的历史时期',
    '幸存者偏差',
    '2008 年场景',
    '每边成交额的 0.1%',
    'Yahoo Finance',
    'fja05680/sp500',
    '不承诺果蝇脑稳定获胜',
  ];
  for (const phrase of required) {
    assert.ok(html.includes(phrase), `规则页缺少：${phrase}`);
  }

  const banned = ['果蝇脑电波', '真实果蝇大脑', '真实果蝇脑'];
  const sources = [html, readFileSync(path.join(ROOT, 'src/app.js'), 'utf-8'), readFileSync(path.join(ROOT, 'src/chart.js'), 'utf-8')];
  for (const text of sources) {
    for (const phrase of banned) {
      assert.ok(!text.includes(phrase), `不应出现：${phrase}`);
    }
  }
});
