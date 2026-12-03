/**
 * 页面级检查：在 DOM 替身中运行 src/app.js 的控制器（与浏览器相同的代码和 session），走完市场选择、场景选择、
 * 加载失败与重试、一局结算、下一关、重玩。替身不做布局，手机宽度与视觉检查见 docs/manual-test-us.md。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LEVEL_DAYS, createLevelGame } from '../src/app-state.js';
import { DECISION_SECONDS } from '../src/config.js';
import { startApp } from '../src/app.js';
import { formatSignedPct, formatUsd } from '../src/settlement.js';
import { createDomStub, eventFor } from './helpers/dom-stub.js';
import { createLocalFetch, readProjectJson } from './helpers/local-fetch.js';

const index = readProjectJson('data/scenarios/index.json');
const entry = index.scenarios.find((s) => s.market === 'US' && s.id === '2020-covid');
const data = readProjectJson(`data/${entry.data}`);
const model = readProjectJson(`data/${entry.model}`);
const { dates, pool } = data;
const dateStrings = (text) => text.match(/\d{4}-\d{2}-\d{2}/g) ?? [];

/** 启动页面，停在市场选择页。 */
async function boot(failures) {
  const stub = createDomStub();
  const { fetchFn } = createLocalFetch({ failures });
  const app = startApp({ doc: stub.doc, fetchFn });
  await app.ready;
  return { $: stub.byId, stub, session: app.session };
}

/**
 * 已保存问卷画像的用户进入关卡后默认自动托管。手动路径的测试在进入关卡后点击“停止自动托管”，
 * 再验证手动下单与今日不操作。
 */
function stopAutoAfterEntry(ui) {
  if (ui.$('auto-toggle').textContent === '停止自动托管') ui.$('auto-toggle').handlers.click();
}

/** 在市场选择页点击一个市场。 */
function pickMarket(ui, market) {
  ui.$('market-list').handlers.click(eventFor({ market }));
}

/** 在交易面板确认一笔操作（买/卖后锁定；今日不操作直接推进），然后锁定。 */
function lockDay(ui, order) {
  if (order) {
    ui.stub.sideButtons.find((b) => b.dataset.side === order.side).handlers.click();
    ui.stub.fractionButtons.find((b) => b.dataset.fraction === String(order.fraction)).handlers.click();
    ui.$('confirm-order').handlers.click();
    ui.$('lock-button').handlers.click();
  } else {
    ui.$('confirm-hold').handlers.click();
  }
}

function assertNoFutureDates(ui) {
  const today = ui.$('current-date').textContent;
  for (const id of ['chart-body', 'neural-body', 'stock-rows', 'fly-body']) {
    for (const date of dateStrings(ui.$(id).innerHTML)) {
      assert.ok(date <= today, `${id} 不应出现未来日期 ${date}（当前 ${today}）`);
    }
  }
}

test('首页先选市场：列出美股入门版与 A 股地狱版（名称与难度来自索引）；选择美股后列出 3 个场景，显示标普涨跌；未选择场景前不显示游戏', async () => {
  const ui = await boot();
  assert.equal(ui.$('status').hidden, true);
  assert.equal(ui.$('market-screen').hidden, false);
  assert.equal(ui.$('scenario-screen').hidden, true);
  assert.equal(ui.$('game').hidden, true);
  const markets = ui.$('market-list').innerHTML;
  assert.ok(markets.includes('美股入门版') && markets.includes('A 股地狱版'));
  assert.ok(markets.includes('入门') && markets.includes('地狱'));
  assert.ok(markets.includes('无 T+1，无涨跌停'), '美股卡片列出规则摘要');
  assert.ok(markets.includes('T+1'), 'A 股卡片列出 T+1');

  pickMarket(ui, 'US');
  assert.equal(ui.$('market-screen').hidden, true);
  assert.equal(ui.$('scenario-screen').hidden, false);
  assert.match(ui.$('market-hint').textContent, /美股入门版：3 个历史场景/);

  const list = ui.$('scenario-list').innerHTML;
  for (const s of index.scenarios.filter((x) => x.market === 'US')) {
    assert.ok(list.includes(s.title), `场景卡片应包含原文标题：${s.title}`);
  }
  assert.ok(list.includes('-39.48%'));
  assert.ok(list.includes('-0.76%'));
  assert.ok(list.includes('+21.68%'));
  assert.ok(list.includes('标普 500 区间涨跌'));
  assert.ok(list.includes('已完成 0/3 关'));
  assert.ok(ui.$('scenario-basis').innerHTML.includes('2008-09-01 为劳动节休市'), '规则页应列出各场景依据');
});

test('索引加载失败：显示错误与重试按钮，不显示市场或场景；重试成功后进入市场选择', async () => {
  const ui = await boot(new Map([['./data/scenarios/index.json', 'http']]));
  assert.equal(ui.$('status').hidden, false);
  assert.match(ui.$('status-text').textContent, /加载失败：scenarios\/index\.json 返回 HTTP 500/);
  assert.equal(ui.$('retry-button').hidden, false);
  assert.equal(ui.$('status-back').hidden, true);
  assert.equal(ui.$('market-list').innerHTML, '', '索引失败时不显示任何市场');
  assert.equal(ui.$('scenario-list').innerHTML, '', '索引失败时不显示任何场景');
  assert.equal(ui.$('market-screen').hidden, true);

  await ui.$('retry-button').handlers.click();
  assert.equal(ui.$('status').hidden, true);
  assert.equal(ui.$('market-screen').hidden, false);
  assert.ok(ui.$('market-list').innerHTML.includes('美股入门版'));
});

test('场景文件加载失败：显示错误与重试和返回按钮，不显示关卡或数字；重试成功后打开关卡列表', async () => {
  const ui = await boot(new Map([['./data/scenarios/US-2020-covid.json', 'network']]));
  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));

  assert.equal(ui.$('status').hidden, false);
  assert.match(ui.$('status-text').textContent, /加载失败：scenarios\/US-2020-covid\.json 请求失败/);
  assert.equal(ui.$('retry-button').hidden, false);
  assert.equal(ui.$('status-back').hidden, false);
  assert.equal(ui.$('level-screen').hidden, true);
  assert.equal(ui.$('game').hidden, true);
  assert.equal(ui.$('level-list').innerHTML, '', '错误状态下不显示关卡');
  assert.doesNotMatch(ui.$('status-text').textContent, /\$\d/, '错误文字中不应出现金额');

  await ui.$('retry-button').handlers.click();
  assert.equal(ui.$('status').hidden, true);
  assert.equal(ui.$('level-screen').hidden, false);
  assert.match(ui.$('level-list').innerHTML, /第 1 关/);
});

test('场景文件加载失败后可以返回场景选择', async () => {
  const ui = await boot(new Map([['./data/scenarios/US-2023-ai.json', 'http']]));
  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2023-ai' }));
  assert.equal(ui.$('status').hidden, false);

  ui.$('status-back').handlers.click();
  assert.equal(ui.$('status').hidden, true);
  assert.equal(ui.$('scenario-screen').hidden, false);
});

test('关卡顺序：第 2 关未开放，点击无效并显示原因；游戏界面不显示', async () => {
  const ui = await boot();
  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));
  assert.match(ui.$('level-list').innerHTML, /data-level-index="1" disabled/);

  ui.$('level-list').handlers.click(eventFor({ levelIndex: '1' }));
  assert.equal(ui.$('game').hidden, true);
  assert.equal(ui.$('level-screen').hidden, false);
  assert.match(ui.$('level-message').textContent, /第 2 关尚未开放/);
});

test('返回市场选择按钮：从场景列表回到市场选择', async () => {
  const ui = await boot();
  pickMarket(ui, 'US');
  ui.$('back-to-markets').handlers.click();
  assert.equal(ui.$('market-screen').hidden, false);
  assert.equal(ui.$('scenario-screen').hidden, true);
});

test('走完三关：结算数字与引擎一致，下一关可用，最后一关无下一关，重玩回到第 1 天', async () => {
  const ui = await boot();
  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(ui.$('game').hidden, false);
  assert.equal(ui.$('fly-companion').hidden, false);
  assert.match(ui.$('fly-companion').className, /thinking/);
  assert.equal(ui.$('companion-status').textContent, '托管：趋势追击', '已保存画像的首关默认自动托管');
  stopAutoAfterEntry(ui);
  assert.equal(ui.$('companion-status').textContent, '正在扫描 100 只股票');
  assert.match(ui.$('level-label').textContent, /第 1 关 \/ 共 3 关/);
  assert.ok(ui.$('stock-rows').innerHTML.includes(data.names[pool[0]]), '股票列表显示公司名称');
  assert.ok(ui.$('selected-stock').textContent.includes(`${pool[0]} — ${data.names[pool[0]]}`), '交易区显示当前标的');
  assert.equal(ui.$('game-hud').hidden, false);
  assert.equal(ui.$('hud-date').textContent, '2020-02-19');
  ui.$('stock-search').value = 'AAPL';
  ui.$('stock-search').handlers.input({});
  assert.match(ui.$('stock-rows').innerHTML, /data-symbol="AAPL"/);
  assert.doesNotMatch(ui.$('stock-rows').innerHTML, /data-symbol="MSFT"/);
  ui.$('stock-search').value = '';
  ui.$('stock-search').handlers.input({});
  assert.match(ui.$('chart-body').innerHTML, /candlestick-chart/, '图表渲染为 K 线');
  assert.match(ui.$('chart-body').innerHTML, /data-indicator-line="ma5"/, '默认显示 MA5');
  assert.match(ui.$('chart-body').innerHTML, /data-panel="rsi"/, '默认显示 RSI');
  assert.equal(ui.stub.indicatorButtons.find((button) => button.dataset.indicator === 'macd').attributes['aria-pressed'], 'false');
  ui.$('indicator-controls').handlers.click(eventFor({ indicator: 'macd' }));
  assert.match(ui.$('chart-body').innerHTML, /data-panel="macd"/, '可打开 MACD');
  assert.equal(ui.stub.indicatorButtons.find((button) => button.dataset.indicator === 'macd').attributes['aria-pressed'], 'true');
  assert.match(ui.$('detail-body').innerHTML, /history-table/, '选中股票显示最近行情表');
  assert.equal(ui.$('finish').hidden, true);

  // 第 1 关：第 1 天买入 pool[0] 的 25%，之后每天今日不操作。与界面默认值一致。
  const engine = createLevelGame({ entry, data, model, levelIndex: 0 });
  engine.chooseOrder({ symbol: pool[0], side: 'buy', fraction: 0.25 });
  engine.lockAndAdvance();
  for (let day = 1; day < LEVEL_DAYS; day++) {
    engine.chooseHold();
    engine.lockAndAdvance();
  }
  const expected = engine.getView().summary;

  lockDay(ui, { side: 'buy', fraction: 0.25 });
  for (let day = 1; day < LEVEL_DAYS; day++) {
    lockDay(ui, null);
    if (day === 9) {
      assertNoFutureDates(ui);
      assert.equal((ui.$('neural-body').innerHTML.match(/data-node=/g) ?? []).length, 65, '锁定后显示 14 个输入、32 + 16 个隐藏节点和 3 个输出');
      assert.match(ui.$('neural-body').innerHTML, /neural-map/);
    }
  }

  const finish = ui.$('finish');
  assert.equal(finish.hidden, false);
  assert.ok(finish.innerHTML.includes('关卡结束'));
  assert.match(finish.innerHTML, /fly-taunt/, '结算页包含果蝇赛后感言');
  assert.match(finish.innerHTML, /human-report/, '结算页包含人类观察报告');
  assert.ok(finish.innerHTML.includes(formatUsd(expected.playerFinal)), '玩家终值应与引擎一致');
  assert.ok(finish.innerHTML.includes(formatUsd(expected.flyFinal)), '果蝇终值应与引擎一致');
  assert.ok(finish.innerHTML.includes(formatSignedPct(expected.playerReturn)));
  assert.ok(finish.innerHTML.includes(formatUsd(expected.flyFees)));
  assert.ok(finish.innerHTML.includes(`${expected.playerTradeCount} 笔`));
  assert.match(finish.innerHTML, /data-action="replay"/);
  assert.match(finish.innerHTML, /data-action="scenarios"/);
  assert.match(finish.innerHTML, /下一关：第 2 关/);

  // 下一关
  finish.handlers.click(eventFor({ action: 'next' }));
  assert.match(ui.$('level-label').textContent, /第 2 关 \/ 共 3 关/);
  assert.match(ui.$('day-label').textContent, /第 1 天 \/ 共 40 天/);
  assert.match(ui.$('player-equity').textContent, /^\$100,000\.00$/);
  assert.equal(ui.$('player-return').textContent, '0.00%');
  assert.equal(ui.$('fly-return').textContent, '0.00%');
  assert.equal(ui.$('gap-pct').textContent, '0.00%');
  assert.match(ui.$('fly-equity').textContent, /^\$100,000\.00$/);

  for (let day = 0; day < LEVEL_DAYS; day++) lockDay(ui, null);
  assert.match(ui.$('finish').innerHTML, /下一关：第 3 关/);

  // 第 3 关：没有下一关，重玩回到第 1 天
  ui.$('finish').handlers.click(eventFor({ action: 'next' }));
  for (let day = 0; day < LEVEL_DAYS; day++) lockDay(ui, null);
  assert.doesNotMatch(ui.$('finish').innerHTML, /data-action="next"/);
  assert.match(ui.$('finish').innerHTML, /本场景已是最后一关/);

  ui.$('finish').handlers.click(eventFor({ action: 'replay' }));
  assert.match(ui.$('level-label').textContent, /第 3 关 \/ 共 3 关/);
  assert.match(ui.$('day-label').textContent, /第 1 天 \/ 共 40 天/);
  assert.match(ui.$('player-equity').textContent, /^\$100,000\.00$/);
  assert.equal(ui.$('finish').hidden, true);
});

test('结算页的返回场景选择按钮：回到当前市场的场景列表，场景卡片显示已完成的进度', async () => {
  const ui = await boot();
  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  for (let day = 0; day < LEVEL_DAYS; day++) lockDay(ui, null);

  ui.$('finish').handlers.click(eventFor({ action: 'scenarios' }));
  assert.equal(ui.$('game').hidden, true);
  assert.equal(ui.$('scenario-screen').hidden, false);
  assert.match(ui.$('scenario-list').innerHTML, /已完成 1\/3 关/);
});

test('A 股地狱版：界面显示不复权成交价、后复权涨跌标注、一手金额提示，货币为人民币', async () => {
  const ui = await boot();
  pickMarket(ui, 'CN');
  assert.match(ui.$('market-hint').textContent, /A 股地狱版：3 个历史场景/);
  assert.ok(ui.$('scenario-list').innerHTML.includes('沪深300 区间涨跌'), 'A 股场景的基准为沪深300');

  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2015-crash' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(ui.$('game').hidden, false);
  assert.equal(ui.$('market-label').textContent, 'A 股地狱版');
  assert.match(ui.$('player-equity').textContent, /^¥100,000\.00$/);
  assert.ok(ui.$('stock-rows').innerHTML.includes('中国平安'), 'A 股列表显示公司名称');
  assert.ok(ui.$('selected-stock').textContent.includes('601318 — 中国平安'), 'A 股交易区显示当前标的');
  assert.equal(ui.$('stock-price-head').textContent, '不复权（成交价）');
  assert.match(ui.$('stock-change-head').textContent, /后复权/);
  assert.match(ui.$('stocks-hint').textContent, /不复权（成交价）/);
  assert.match(ui.$('chart-title').textContent, /K 线（不复权成交价）/);
  assert.equal(ui.$('lot-hint').hidden, false);
  assert.match(ui.$('lot-hint').textContent, /100 股为一手/);
  assert.match(ui.$('lot-hint').textContent, /一手需要 ¥/);
});

test('策略确认与自动托管：默认趋势策略可自动推进多日', async () => {
  const stub = createDomStub();
  let autoCallback = null;
  stub.doc.defaultView = {
    localStorage: { getItem: (key) => key === 'beat-the-fly:profile' ? JSON.stringify({ strategy: 'trend', risk: 'balanced' }) : null, setItem() {} },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(callback) {
      autoCallback = callback;
      return 1;
    },
    clearTimeout() {},
  };
  const { fetchFn } = createLocalFetch();
  const app = startApp({ doc: stub.doc, fetchFn });
  await app.ready;
  const $ = stub.byId;
  $('market-list').handlers.click(eventFor({ market: 'US' }));
  await $('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  $('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  stopAutoAfterEntry({ $ });

  $('confirm-strategy').handlers.click();
  assert.equal($('lock-button').disabled, false);
  assert.match($('strategy-preview').textContent, /趋势追击/);
  $('lock-button').handlers.click();
  assert.equal($('day-label').textContent, '第 2 天 / 共 40 天');

  $('auto-toggle').handlers.click();
  assert.equal($('day-label').textContent, '第 3 天 / 共 40 天');
  autoCallback();
  assert.equal($('day-label').textContent, '第 4 天 / 共 40 天');
  $('auto-toggle').handlers.click();
  assert.equal($('auto-toggle').textContent, '一键自动跑本关');
});

test('决策倒计时超时后自动持有或执行已确认交易，并推进到次日', async () => {
  const stub = createDomStub();
  let intervalCallback = null;
  stub.doc.defaultView = {
    localStorage: { getItem: (key) => key === 'beat-the-fly:profile' ? JSON.stringify({ strategy: 'trend', risk: 'balanced' }) : null, setItem() {} },
    setInterval(callback) {
      intervalCallback = callback;
      return 1;
    },
    clearInterval() {},
  };
  const { fetchFn } = createLocalFetch();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const app = startApp({ doc: stub.doc, fetchFn });
    await app.ready;
    const $ = stub.byId;
    $('market-list').handlers.click(eventFor({ market: 'US' }));
    await $('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
    $('level-list').handlers.click(eventFor({ levelIndex: '0' }));
    stopAutoAfterEntry({ $ });

    assert.equal($('decision-timer').hidden, false);
    assert.equal($('timer-seconds').textContent, String(DECISION_SECONDS));
    now += DECISION_SECONDS * 1000 + 1;
    intervalCallback();
    assert.equal($('day-label').textContent, '第 2 天 / 共 40 天');
    assert.match($('message').textContent, /时间到：今日未确认操作/);

    now += 10_000;
    intervalCallback();
    assert.equal($('timer-seconds').textContent, '50');
    assert.equal($('hud-timer-seconds').textContent, '50');
    $('confirm-order').handlers.click();
    assert.equal($('timer-seconds').textContent, String(DECISION_SECONDS), '确认交易后倒计时重置');
    assert.equal($('hud-timer-seconds').textContent, String(DECISION_SECONDS), '置顶倒计时同步重置');
    assert.match($('fly-companion').className, /buying/);
    assert.equal($('companion-status').textContent, '准备买入');
    now += DECISION_SECONDS * 1000 + 1;
    intervalCallback();
    assert.equal($('day-label').textContent, '第 3 天 / 共 40 天');
    assert.match($('message').textContent, /时间到：已按你确认的交易执行/);
    const aapl = app.session.game.getView().stocks.find((stock) => stock.symbol === 'AAPL');
    assert.ok(aapl.playerShares > 5000);
  } finally {
    Date.now = realNow;
  }
});

test('观望 3 天、关闭倒计时、股票池筛选排序及结算曲线展示正常工作', async () => {
  const ui = await boot();
  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  stopAutoAfterEntry(ui);

  // 关闭倒计时
  assert.equal(ui.$('timer-toggle').attributes['aria-pressed'], 'true');
  ui.$('timer-toggle').handlers.click();
  assert.equal(ui.$('timer-toggle').attributes['aria-pressed'], 'false');
  assert.equal(ui.$('hud-timer-seconds').textContent, '∞');
  assert.equal(ui.$('decision-timer').hidden, true);

  // 买入 1 只股票后再按“我的持仓”筛选，应只留该股票
  ui.$('confirm-order').handlers.click();
  ui.$('lock-button').handlers.click();
  assert.match(ui.$('equity-chart-body').innerHTML, /equity-chart/);

  ui.$('stock-filters').handlers.click(eventFor({ stockFilter: 'player' }));
  const playerRows = ui.$('stock-rows').innerHTML.match(/data-symbol="/g) ?? [];
  assert.equal(playerRows.length, 1);

  ui.$('stock-filters').handlers.click(eventFor({ stockFilter: 'all' }));
  ui.$('stock-sort').handlers.click(eventFor({ stockSort: 'gain' }));
  assert.equal((ui.$('stock-rows').innerHTML.match(/data-symbol="/g) ?? []).length, 100);

  // 观望 3 天
  const dayBefore = ui.session.game.getView().dayNumber;
  ui.$('hold-3-days').handlers.click();
  assert.equal(ui.session.game.getView().dayNumber, dayBefore + 3);
  assert.match(ui.$('message').textContent, /已连续观望 3 天/);

  // 已确认买单后点击「观望 3 天」，不能静默丢单
  ui.$('confirm-order').handlers.click();
  const dayWithOrder = ui.session.game.getView().dayNumber;
  ui.$('hold-3-days').handlers.click();
  assert.equal(ui.session.game.getView().dayNumber, dayWithOrder, '有已确认操作时观望 3 天不应直接丢单推进');
  assert.equal(ui.session.game.getView().decision.type, 'order');
  assert.match(ui.$('message').textContent, /已有已确认的操作/);
  ui.$('lock-button').handlers.click();

  // 跑到终点检查结算页净值曲线与观察评语
  while (!ui.session.view().finished) {
    ui.$('hold-3-days').handlers.click();
  }
  assert.equal(ui.$('finish').hidden, false);
  assert.match(ui.$('finish').innerHTML, /equity-chart/);
  assert.match(ui.$('finish').innerHTML, /human-observation/);
  assert.match(ui.$('finish').innerHTML, /标普 500/);
});

test('试玩反馈回归：声音状态统一、下单重置、托管范围条与 2020/2023 去剧透', async () => {
  const ui = await boot();
  assert.match(ui.$('sound-label').textContent, /声音：开.*静音/);
  assert.match(ui.$('sound-toggle').attributes['aria-label'], /声音已开启/);
  ui.$('sound-toggle').handlers.click();
  assert.match(ui.$('sound-label').textContent, /声音：关.*开启/);
  assert.match(ui.$('sound-toggle').attributes['aria-label'], /声音已关闭/);

  pickMarket(ui, 'US');
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));
  assert.doesNotMatch(ui.$('level-basis').textContent, /3 月 23 日|2237\.40/);
  assert.match(ui.$('level-list').innerHTML, /2020-02-19 至 2020-04-15/, '第 1 关卡片显示真实第 40 个交易日（不含下一关起点 04-16）');

  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  stopAutoAfterEntry(ui);

  // 选卖出 50% 后，切换到策略托管再切回手动下单，应重置为买入 25%
  ui.stub.sideButtons.find((b) => b.dataset.side === 'sell').handlers.click();
  ui.stub.fractionButtons.find((b) => b.dataset.fraction === '0.5').handlers.click();
  ui.$('trade-tabs').handlers.click(eventFor({ tradeTab: 'strategy' }));
  assert.match(ui.$('strategy-scope-status').textContent, /确认今日策略.*仅管今天/);
  ui.$('confirm-strategy').handlers.click();
  assert.match(ui.$('strategy-scope-status').textContent, /仅今天生效/);
  ui.$('trade-tabs').handlers.click(eventFor({ tradeTab: 'manual' }));
  assert.equal(ui.stub.sideButtons.find((b) => b.dataset.side === 'buy').attributes['aria-pressed'], 'true');
  assert.equal(ui.stub.fractionButtons.find((b) => b.dataset.fraction === '0.25').attributes['aria-pressed'], 'true');

  // 超时提示文案随限时开关更新
  assert.match(ui.$('hud-timer-note').textContent, /超时自动推进/);
  ui.$('timer-toggle').handlers.click();
  assert.match(ui.$('hud-timer-note').textContent, /已关闭限时/);
});
