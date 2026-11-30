import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createJsonReader } from '../src/catalog.js';
import { LEVEL_STATUS, SCREEN, SESSION_REJECT, createSession, progressKey } from '../src/session.js';
import { createLocalFetch, readProjectJson } from './helpers/local-fetch.js';

const index = readProjectJson('data/scenarios/index.json');
const US = index.scenarios.filter((s) => s.market === 'US');
const BEAR = '2008-crisis';
const REVERSAL = '2020-covid';
const BULL = '2023-ai';
const INITIAL = 100_000;

/** 启动会话，停在市场选择页（不选市场）。 */
async function startSession(failures) {
  const { fetchFn } = createLocalFetch({ failures });
  const session = createSession({ readJson: createJsonReader(fetchFn) });
  const started = await session.start();
  assert.equal(started.ok, true, started.reason?.message);
  return session;
}

/** 启动会话并选择美股市场，之后的场景测试都在美股内进行。 */
async function openSession(failures) {
  const session = await startSession(failures);
  assert.equal(session.selectMarket('US').ok, true);
  return session;
}

/** 当前局连续"今日不操作"并锁定，直到终点。 */
function holdToEnd(session) {
  while (!session.game.getView().finished) {
    assert.equal(session.game.chooseHold().ok, true);
    assert.equal(session.lockAndAdvance().ok, true);
  }
}

const statusesOf = (session) => session.view().levels.map((row) => row.status);

test('场景列表：3 个美股场景，标题与索引原文一致，显示区间、标普涨跌与关卡数', async () => {
  const session = await openSession();
  const view = session.view();
  assert.equal(view.screen, SCREEN.SCENARIOS);
  assert.equal(view.marketLabel, '美股入门版');
  assert.equal(view.scenarios.length, 3);
  assert.deepEqual(
    view.scenarios.map((s) => s.title),
    US.map((s) => s.title),
  );

  const bear = view.scenarios.find((s) => s.id === BEAR);
  assert.equal(bear.regimeLabel, '熊市');
  assert.equal(bear.seasonText, '2008-09-02 至 2009-02-24');
  assert.ok(Math.abs(bear.benchmarkReturn - -0.3948) < 1e-12, `标普涨跌应为 -39.48%，实际 ${bear.benchmarkReturn}`);
  assert.equal(bear.levelCount, 3);
  assert.equal(bear.completedCount, 0);
});

test('关卡顺序：只有第 1 关开放，未开放的关卡进入被拒绝', async () => {
  const session = await openSession();
  assert.equal((await session.openScenario(BEAR)).ok, true);
  assert.equal(session.view().screen, SCREEN.LEVELS);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED, LEVEL_STATUS.LOCKED]);

  const locked = session.enterLevel(1);
  assert.equal(locked.ok, false);
  assert.equal(locked.reason.code, SESSION_REJECT.LEVEL_LOCKED);
  assert.equal(session.game, null);
  assert.equal(session.enterLevel(7).reason.code, SESSION_REJECT.UNKNOWN_LEVEL);

  assert.equal(session.enterLevel(0).ok, true);
  assert.equal(session.view().screen, SCREEN.GAME);
  assert.equal(session.game.getView().levelNumber, 1);
});

test('完成一关后下一关开放；结束前不能重玩或进入下一关；下一关从第 1 天、100,000 美元开始', async () => {
  const session = await openSession();
  await session.openScenario(BEAR);
  session.enterLevel(0);

  assert.equal(session.nextLevel().reason.code, SESSION_REJECT.LEVEL_NOT_FINISHED);
  assert.equal(session.replayLevel().reason.code, SESSION_REJECT.LEVEL_NOT_FINISHED);
  session.game.chooseHold();
  session.lockAndAdvance();
  assert.equal(session.nextLevel().reason.code, SESSION_REJECT.LEVEL_NOT_FINISHED);

  holdToEnd(session);
  assert.equal(session.view().finished, true);
  assert.equal(session.view().nextLevel.available, true);
  assert.equal(session.view().nextLevel.number, 2);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.COMPLETED, LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED]);
  assert.equal(session.view().scenario.completedCount, 1);

  assert.equal(session.nextLevel().ok, true);
  const second = session.game.getView();
  assert.equal(second.levelNumber, 2);
  assert.equal(second.dayNumber, 1);
  assert.equal(second.date, US[0].levels[1].start);
  assert.equal(second.scoreboard.playerEquity, INITIAL);
  assert.equal(second.scoreboard.flyEquity, INITIAL);
});

test('重玩本关：回到第 1 天，账户为 100,000 美元，操作记录清空，完成状态保留', async () => {
  const session = await openSession();
  await session.openScenario(REVERSAL);
  session.enterLevel(0);
  const first = session.game.getView().stocks[0].symbol;
  assert.equal(session.game.chooseOrder({ symbol: first, side: 'buy', fraction: 1 }).ok, true);
  session.lockAndAdvance();
  holdToEnd(session);
  assert.equal(session.view().scenario.completedCount, 1);

  assert.equal(session.replayLevel().ok, true);
  const again = session.game.getView();
  assert.equal(again.dayNumber, 1);
  assert.equal(again.date, US.find((s) => s.id === REVERSAL).levels[0].start);
  assert.equal(again.scoreboard.playerEquity, INITIAL);
  assert.equal(again.scoreboard.flyEquity, INITIAL);
  assert.deepEqual(again.log, []);
  assert.equal(again.finished, false);
  assert.equal(session.view().scenario.completedCount, 1, '重玩不取消已完成');
});

test('连续完成三关后，最后一关没有下一关', async () => {
  const session = await openSession();
  await session.openScenario(REVERSAL);
  for (let level = 0; level < 3; level++) {
    assert.equal(session.enterLevel(level).ok, true);
    holdToEnd(session);
    if (level < 2) assert.equal(session.nextLevel().ok, true);
  }
  assert.equal(session.nextLevel().reason.code, SESSION_REJECT.NO_NEXT_LEVEL);
  assert.equal(session.view().nextLevel.available, false);
  assert.equal(session.view().scenario.completedCount, 3);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.COMPLETED, LEVEL_STATUS.COMPLETED, LEVEL_STATUS.COMPLETED]);
});

test('进度只在本次会话内有效：离开未完成的关卡不保存，已完成的关卡按场景分开记录', async () => {
  const session = await openSession();
  await session.openScenario(BEAR);
  session.enterLevel(0);
  session.game.chooseHold();
  session.lockAndAdvance();
  assert.equal(session.backToLevels().ok, true);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED, LEVEL_STATUS.LOCKED]);

  session.enterLevel(0);
  holdToEnd(session);
  assert.equal(session.backToScenarios().ok, true);
  const bearCard = session.view().scenarios.find((s) => s.id === BEAR);
  assert.equal(bearCard.completedCount, 1, '返回场景选择后保留已完成的进度');

  await session.openScenario(REVERSAL);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED, LEVEL_STATUS.LOCKED]);

  const reloaded = await openSession();
  await reloaded.openScenario(BEAR);
  assert.deepEqual(statusesOf(reloaded), [LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED, LEVEL_STATUS.LOCKED], '刷新后的新会话没有进度');
});

test('场景文件加载失败：进入错误状态，不进入关卡；重试成功后打开关卡列表', async () => {
  const session = await openSession(new Map([['./data/scenarios/US-2023-ai.json', 'network']]));
  const outcome = await session.openScenario(BULL);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason.code, SESSION_REJECT.LOAD_FAILED);

  const failed = session.view();
  assert.equal(failed.screen, SCREEN.ERROR);
  assert.equal(failed.error.action, 'scenario');
  assert.match(failed.error.message, /加载失败：scenarios\/US-2023-ai\.json 请求失败/);
  assert.deepEqual(failed.levels, [], '错误状态下不显示关卡');
  assert.equal(session.game, null);
  assert.equal(session.enterLevel(0).reason.code, SESSION_REJECT.NO_ACTIVE_SCENARIO);

  assert.equal((await session.retry()).ok, true);
  assert.equal(session.view().screen, SCREEN.LEVELS);
  assert.equal(session.view().levels.length, 3);
});

test('索引加载失败：进入错误状态且不显示场景；重试成功后显示 3 个场景', async () => {
  const { fetchFn } = createLocalFetch({ failures: new Map([['./data/scenarios/index.json', 'http']]) });
  const session = createSession({ readJson: createJsonReader(fetchFn) });
  const outcome = await session.start();
  assert.equal(outcome.ok, false);
  const failed = session.view();
  assert.equal(failed.screen, SCREEN.ERROR);
  assert.equal(failed.error.action, 'catalog');
  assert.match(failed.error.message, /HTTP 500/);
  assert.deepEqual(failed.scenarios, []);

  assert.equal((await session.retry()).ok, true);
  assert.equal(session.view().screen, SCREEN.MARKETS, '索引重试成功后回到市场选择');
  assert.equal(session.view().markets.length, 2);
});

test('场景数据校验失败（日期错位）时不进入关卡', async () => {
  const base = createLocalFetch();
  const tampered = async (url) => {
    if (url !== './data/scenarios/US-2008-crisis.json') return base.fetchFn(url);
    const data = readProjectJson('data/scenarios/US-2008-crisis.json');
    const symbol = data.pool[0];
    data.series[symbol][5].date = '2000-01-01';
    return { ok: true, status: 200, json: async () => data };
  };
  const session = createSession({ readJson: createJsonReader(tampered) });
  await session.start();
  session.selectMarket('US');
  const outcome = await session.openScenario(BEAR);
  assert.equal(outcome.reason.code, SESSION_REJECT.LOAD_FAILED);
  assert.match(session.view().error.message, /数据校验失败/);
  assert.equal(session.view().screen, SCREEN.ERROR);
  assert.equal(session.game, null);
});

test('市场选择：首页列出美股入门版与 A 股地狱版，名称、难度与货币来自索引；选市场前不显示场景，未知市场被拒绝', async () => {
  const session = await startSession();
  const view = session.view();
  assert.equal(view.screen, SCREEN.MARKETS);
  assert.deepEqual(
    view.markets.map((m) => m.id),
    ['US', 'CN'],
  );
  assert.deepEqual(
    view.markets.map((m) => m.label),
    ['美股入门版', 'A 股地狱版'],
  );
  assert.deepEqual(
    view.markets.map((m) => m.difficultyLabel),
    ['入门', '地狱'],
  );
  assert.deepEqual(
    view.markets.map((m) => m.currency),
    ['USD', 'CNY'],
  );
  assert.deepEqual(
    view.markets.map((m) => m.scenarioCount),
    [3, 3],
  );
  assert.equal(view.scenarios.length, 0, '选择市场前不显示场景');

  assert.equal(session.selectMarket('HK').reason.code, SESSION_REJECT.UNKNOWN_MARKET);
  assert.equal((await session.openScenario(BEAR)).reason.code, SESSION_REJECT.NO_ACTIVE_MARKET);
});

test('选择 A 股后显示 A 股的 3 个场景，基准为沪深300；返回市场选择后场景列表清空', async () => {
  const session = await startSession();
  assert.equal(session.selectMarket('CN').ok, true);
  const view = session.view();
  assert.equal(view.screen, SCREEN.SCENARIOS);
  assert.equal(view.marketLabel, 'A 股地狱版');
  assert.equal(view.scenarios.length, 3);
  assert.ok(view.scenarios.every((s) => s.market === 'CN'));
  assert.equal(view.scenarios[0].benchmarkName, '沪深300');
  assert.equal(view.scenarios[0].seasonText, '2015-06-01 至 2015-11-26');

  assert.equal(session.backToMarkets().ok, true);
  assert.equal(session.view().screen, SCREEN.MARKETS);
  assert.equal(session.view().market, null);
  assert.equal(session.view().scenarios.length, 0);
});

test('进度键包含市场：两个市场的同名场景 2020-covid 互不影响', async () => {
  assert.equal(progressKey('US', '2020-covid', 0), 'US:2020-covid#0');
  assert.equal(progressKey('CN', '2020-covid', 2), 'CN:2020-covid#2');

  const session = await startSession();
  session.selectMarket('US');
  await session.openScenario(REVERSAL);
  session.enterLevel(0);
  holdToEnd(session);
  assert.equal(session.backToScenarios().ok, true);
  assert.equal(session.view().scenarios.find((s) => s.id === REVERSAL).completedCount, 1);

  session.backToMarkets();
  session.selectMarket('CN');
  await session.openScenario(REVERSAL);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED, LEVEL_STATUS.LOCKED], 'A 股的第 2 关不因美股已完成而开放');
  assert.equal(session.view().scenario.completedCount, 0);

  session.enterLevel(0);
  holdToEnd(session);
  session.backToScenarios();
  assert.equal(session.view().scenarios.find((s) => s.id === REVERSAL).completedCount, 1);

  session.selectMarket('US');
  await session.openScenario(REVERSAL);
  assert.deepEqual(statusesOf(session), [LEVEL_STATUS.COMPLETED, LEVEL_STATUS.OPEN, LEVEL_STATUS.LOCKED], '美股进度不受 A 股影响');
});
