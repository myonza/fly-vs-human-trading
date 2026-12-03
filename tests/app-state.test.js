import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DECISION_REQUIRED,
  LEVEL_DAYS,
  createLevelGame,
  validateModel,
  validateScenarioData,
} from '../src/app-state.js';
import { runFlyLevel } from '../src/fly-level.js';
import { REJECT, US_RULES } from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const indexFile = readJson('data/scenarios/index.json');
const entry = indexFile.scenarios.find((s) => s.market === 'US' && s.id === '2020-covid');
const data = readJson(`data/${entry.data}`);
const model = readJson(`data/${entry.model}`);
const { dates, pool } = data;
const level = entry.levels[0];
const startIndex = dates.indexOf(level.start);
const endIndex = dates.indexOf(level.end);
const SYMBOL = pool[0];

function newGame() {
  return createLevelGame({ entry, data, model, levelIndex: 0 });
}

/** 连续锁定 n 天，每天确认"今日不操作"。 */
function holdDays(game, n) {
  for (let i = 0; i < n; i++) {
    assert.equal(game.chooseHold().ok, true);
    assert.equal(game.lockAndAdvance().ok, true);
  }
}

test('数据与模型不通过校验时拒绝创建关卡：日期未对齐、价格无效、模型形状错误', () => {
  assert.doesNotThrow(() => validateScenarioData(data));
  assert.doesNotThrow(() => validateModel(model));

  const misaligned = structuredClone(data);
  misaligned.series[SYMBOL][5].date = '2000-01-01';
  assert.throws(() => validateScenarioData(misaligned), /不一致/);

  const badPrice = structuredClone(data);
  badPrice.series[SYMBOL][7].adjclose = 0;
  assert.throws(() => validateScenarioData(badPrice), /adjclose 无效/);

  const badModel = structuredClone(model);
  badModel.parameters.W1 = badModel.parameters.W1.slice(1);
  assert.throws(() => validateModel(badModel), /W1/);
  assert.throws(() => createLevelGame({ entry, data, model: badModel, levelIndex: 0 }), /W1/);
});

test('非法操作被拒绝：空仓卖出、现金不足、非法比例、非法方向，且拒绝后不产生待执行操作', () => {
  const game = newGame();

  const noPosition = game.chooseOrder({ symbol: SYMBOL, side: 'sell', fraction: 0.5 });
  assert.equal(noPosition.ok, false);
  assert.equal(noPosition.reason.code, REJECT.NO_POSITION);

  for (const fraction of [0, 0.3, 0.75, 2]) {
    const result = game.chooseOrder({ symbol: SYMBOL, side: 'buy', fraction });
    assert.equal(result.ok, false, `比例 ${fraction} 应被拒绝`);
    assert.equal(result.reason.code, REJECT.INVALID_FRACTION);
  }

  const badSide = game.chooseOrder({ symbol: SYMBOL, side: 'hold', fraction: 0.25 });
  assert.equal(badSide.reason.code, REJECT.INVALID_SIDE);

  const view = game.getView();
  assert.equal(view.decision, null, '被拒绝的操作不应成为本日操作');
  assert.equal(view.canLock, false);

  // 买入 100% 后现金为 0，下一次买入应因现金不足被拒绝。
  assert.equal(game.chooseOrder({ symbol: SYMBOL, side: 'buy', fraction: 1 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);
  const insufficient = game.chooseOrder({ symbol: SYMBOL, side: 'buy', fraction: 0.25 });
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.reason.code, REJECT.INSUFFICIENT_CASH);
});

test('预览不改变状态；未确认本日操作时锁定被拒绝', () => {
  const game = newGame();
  const before = JSON.stringify(game.getView({ selectedSymbol: SYMBOL }));

  const preview = game.previewOrder({ symbol: SYMBOL, side: 'buy', fraction: 0.5 });
  assert.equal(preview.ok, true);
  assert.ok(preview.preview.notional > 0 && preview.preview.fee > 0);
  assert.equal(JSON.stringify(game.getView({ selectedSymbol: SYMBOL })), before, '预览后界面数据应保持不变');

  const locked = game.lockAndAdvance();
  assert.equal(locked.ok, false);
  assert.equal(locked.reason.code, DECISION_REQUIRED);
  assert.equal(game.getView().date, dates[startIndex], '未锁定时不推进交易日');
});

test('锁定前不显示果蝇动作，锁定后显示；非调仓日显示持有', () => {
  const game = newGame();
  assert.equal(game.getView().lastLock, null);

  assert.equal(game.chooseHold().ok, true);
  assert.equal(game.getView().lastLock, null, '确认操作但未锁定时，果蝇动作不应出现');

  assert.equal(game.lockAndAdvance().ok, true);
  const afterFirstLock = game.getView().lastLock;
  assert.equal(afterFirstLock.date, dates[startIndex]);
  assert.equal(afterFirstLock.fly.rebalanced, true, '关卡起点是调仓日');
  assert.ok(afterFirstLock.fly.picks.length > 0, '起点应有正分股票');
  assert.equal(afterFirstLock.fly.holdings.length, afterFirstLock.fly.picks.length);
  const weightSum = afterFirstLock.fly.holdings.reduce((sum, h) => sum + h.weight, 0);
  assert.ok(Math.abs(weightSum - 1) < 1e-9, `调仓后权重和应为 1，实际 ${weightSum}`);

  // 下一交易日锁定前，界面仍显示上一调仓日的动作，不显示下一日的动作。
  assert.equal(game.getView().lastLock.date, dates[startIndex]);
  assert.equal(game.chooseHold().ok, true);
  assert.equal(game.lockAndAdvance().ok, true);
  const nonRebalance = game.getView().lastLock;
  assert.equal(nonRebalance.date, dates[startIndex + 1]);
  assert.equal(nonRebalance.fly.rebalanced, false);
  assert.deepEqual(nonRebalance.fly.trades, []);
});

test('第 40 天（结算日）仍可确认操作并锁定，锁定后即按第 40 日收盘价结算并结束（40 个净值点），之后所有操作被拒绝', () => {
  const game = newGame();
  holdDays(game, LEVEL_DAYS - 1);
  assert.equal(game.getView().canLock, false, '未确认时不可锁定');
  assert.equal(game.getView().dayNumber, LEVEL_DAYS);
  assert.equal(game.getView().date, dates[endIndex - 1]);
  assert.equal(game.chooseOrder({ symbol: SYMBOL, side: 'buy', fraction: 0.25 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);

  const view = game.getView();
  assert.equal(view.finished, true);
  assert.equal(view.date, dates[endIndex - 1], '按第 40 个交易日收盘价结算');
  assert.equal(view.equityCurve.dates.length, LEVEL_DAYS);
  assert.equal(view.summary.equityCurve.dates.length, LEVEL_DAYS);
  assert.equal(view.summary.equityCurve.dates.at(-1), dates[endIndex - 1]);
  assert.equal(view.canLock, false);
  assert.ok(view.summary, '终点应给出结算摘要');
  for (const side of ['buy', 'sell']) {
    const result = game.chooseOrder({ symbol: SYMBOL, side, fraction: 1 });
    assert.equal(result.reason.code, REJECT.LEVEL_ENDED, `终点的${side}应被拒绝`);
  }
  assert.equal(game.chooseHold().reason.code, REJECT.LEVEL_ENDED);
  assert.equal(game.lockAndAdvance().reason.code, REJECT.LEVEL_ENDED);
});

test('未来数据不渲染：界面数据只含当前交易日及之前的行情，不含未来日期', () => {
  const game = newGame();
  holdDays(game, 10);
  const today = startIndex + 10;
  const view = game.getView({ selectedSymbol: SYMBOL });
  const json = JSON.stringify(view);

  for (const future of dates.slice(today + 1)) {
    assert.ok(!json.includes(`"${future}"`), `界面数据不应包含未来日期 ${future}`);
  }
  assert.equal(view.date, dates[today]);
  for (const stock of view.stocks) {
    assert.equal(stock.adjClose, data.series[stock.symbol][today].adjclose, `${stock.symbol} 应为当日收盘`);
  }
  assert.equal(view.selected.recent.length, 10);
  assert.equal(view.selected.recent.at(-1).date, dates[today]);
  assert.equal(typeof view.selected.recent.at(-1).open, 'number');
  assert.equal(typeof view.selected.recent.at(-1).high, 'number');
  assert.equal(typeof view.selected.recent.at(-1).low, 'number');
  assert.equal(typeof view.selected.recent.at(-1).close, 'number');
  assert.equal(view.selected.date, dates[today]);
});

test('果蝇结果与 runFlyLevel 一致（误差小于 0.01 美元），且不受玩家操作影响', () => {
  const seriesByStock = pool.map((symbol) => data.series[symbol]);
  const baseline = runFlyLevel({
    symbols: pool,
    seriesByStock,
    model,
    rules: US_RULES,
    startIndex,
    endIndex: endIndex - 1,
    initialCash: 100_000,
    rebalanceEvery: 3,
    threshold: 0,
  });

  const idle = newGame();
  holdDays(idle, LEVEL_DAYS);
  const idleSummary = idle.getView().summary;
  assert.equal(idleSummary.equityCurve.dates.length, LEVEL_DAYS);
  assert.ok(Math.abs(idleSummary.flyFinal - baseline.finalEquity) < 0.01, `果蝇 ${idleSummary.flyFinal} 与基准 ${baseline.finalEquity} 不一致`);
  assert.ok(Math.abs(idleSummary.flyMaxDrawdown - baseline.maxDrawdown) < 1e-9);
  assert.ok(Math.abs(idleSummary.flyFees - baseline.feesPaid) < 0.01);
  assert.equal(idleSummary.playerFinal, 100_000, '玩家全程不操作时资产不变');

  // 玩家每日交易，果蝇结果不应变化。
  const active = newGame();
  for (let day = 0; day < LEVEL_DAYS; day++) {
    const symbol = pool[day % pool.length];
    const order = day % 2 === 0 ? { symbol, side: 'buy', fraction: 0.25 } : { symbol, side: 'sell', fraction: 0.5 };
    if (active.chooseOrder(order).ok === false) assert.equal(active.chooseHold().ok, true);
    assert.equal(active.lockAndAdvance().ok, true);
  }
  const activeSummary = active.getView().summary;
  assert.ok(Math.abs(activeSummary.flyFinal - idleSummary.flyFinal) < 0.01, '玩家操作不应影响果蝇');
  assert.ok(activeSummary.playerTradeCount > 0);
});

test('操作记录按日期倒序、同日内按执行顺序排列，与驾驶舱一致', () => {
  const game = newGame();
  holdDays(game, 4);
  const view = game.getView();
  const lock = view.lastLock;
  assert.equal(lock.fly.rebalanced, true);
  assert.ok(lock.fly.trades.length >= 2);
  const sameDayLog = view.log.filter((entry) => entry.date === lock.date && entry.actor === 'fly');
  assert.deepEqual(
    sameDayLog.map((e) => `${e.side}:${e.symbol}`),
    lock.fly.trades.map((t) => `${t.side}:${t.symbol}`),
    '同日操作记录应与果蝇驾驶舱成交顺序一致',
  );
  if (view.log.length > sameDayLog.length) {
    assert.ok(view.log[0].dayIndex >= view.log[view.log.length - 1].dayIndex, '操作记录应按交易日倒序');
  }
});

test('调仓日停牌的股票不被果蝇选中：开始日不停牌，第二次调仓日（起点后第 3 天）停牌，果蝇当日不买入它', () => {
  const SECOND_REBALANCE = startIndex + 3;

  // 对照：不停牌时，第二次调仓选中的股票中，有一只开始日未持有。
  const firstOnly = newGame();
  holdDays(firstOnly, 1);
  const firstPicks = firstOnly.getView().lastLock.fly.picks;
  const probe = newGame();
  holdDays(probe, 4);
  const secondPicks = probe.getView().lastLock.fly.picks;
  assert.equal(probe.getView().lastLock.date, dates[SECOND_REBALANCE]);
  const firstSymbols = new Set(firstPicks.map((p) => p.symbol));
  const target = secondPicks.find((p) => !firstSymbols.has(p.symbol))?.symbol;
  assert.ok(target, '构造前提：第二次调仓应选中一只开始日未持有的股票');

  // 只在第二次调仓日把该股票标记为停牌。
  const halted = structuredClone(data);
  halted.series[target][SECOND_REBALANCE].suspended = true;
  const game = createLevelGame({ entry, data: halted, model, levelIndex: 0 });
  holdDays(game, 1);
  assert.deepEqual(game.getView().lastLock.fly.picks, firstPicks, '开始日未停牌，开始日的选股与无停牌时相同');

  holdDays(game, 3);
  const lock = game.getView().lastLock;
  assert.equal(lock.date, dates[SECOND_REBALANCE]);
  assert.equal(lock.fly.rebalanced, true);
  assert.ok(!lock.fly.picks.some((p) => p.symbol === target), '停牌股票不应出现在果蝇选股中');
  assert.ok(!lock.fly.holdings.some((h) => h.symbol === target), '停牌股票不应出现在果蝇持仓中');
  assert.equal(lock.fly.trades.filter((t) => t.symbol === target).length, 0, '停牌股票当日不成交');
});
