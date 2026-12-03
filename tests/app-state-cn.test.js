/**
 * A 股地狱版的单关状态（经 app-state 路径）：玩家订单在停牌、涨停、跌停、T+1、整手下的拒绝，
 * 不复权成交与后复权估值，除权日结算，果蝇的停牌排除，以及市场规则切换。
 * 数据为真实的 data/scenarios/CN-2015-crash.json 第 1 关；需要特定情形的用例在副本上修改行情。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CHART_LOOKBACK_DAYS, LEVEL_DAYS, createLevelGame, feeNoteOf, rulesForMarket, summarizeRules } from '../src/app-state.js';
import { runFlyLevel } from '../src/fly-level.js';
import { CN_RULES, REJECT, US_RULES, feeOf } from '../src/trading-engine.js';
import { readProjectJson } from './helpers/local-fetch.js';

const index = readProjectJson('data/scenarios/index.json');
const cnEntry = index.scenarios.find((s) => s.market === 'CN' && s.id === '2015-crash');
const usEntry = index.scenarios.find((s) => s.market === 'US' && s.id === '2020-covid');
const cnData = readProjectJson(`data/${cnEntry.data}`);
const cnModel = readProjectJson(`data/${cnEntry.model}`);
const usData = readProjectJson(`data/${usEntry.data}`);
const usModel = readProjectJson(`data/${usEntry.model}`);
const { dates, pool } = cnData;
const START = dates.indexOf(cnEntry.levels[0].start);
const END = dates.indexOf(cnEntry.levels[0].end);
const INITIAL = 100_000;
const MAIN_BOARD = /^(600|601|603|605|000|001|002|003)/;

function cnGame(data = cnData) {
  return createLevelGame({ entry: cnEntry, data, model: cnModel, levelIndex: 0, currency: 'CNY' });
}

/** 连续锁定 n 天，每天确认"今日不操作"。 */
function holdDays(game, n) {
  for (let i = 0; i < n; i++) {
    assert.equal(game.chooseHold().ok, true);
    assert.equal(game.lockAndAdvance().ok, true);
  }
}

/** 第 t 天与第 t−1 天的复权因子相同（没有除权），便于在副本上构造涨跌停。 */
function factorStable(rows, t) {
  const now = rows[t].adjclose / rows[t].close;
  const before = rows[t - 1].adjclose / rows[t - 1].close;
  return Math.abs(now / before - 1) < 1e-4;
}

/** 起点及次日都可正常交易的主板股票：不停牌、无除权、当日涨跌幅小于 5%、收盘价不超过 25 元（一手不超过 2500 元）。 */
function normalSymbol() {
  return pool.find((s) => {
    const rows = cnData.series[s];
    return (
      MAIN_BOARD.test(s) &&
      !rows[START].suspended &&
      !rows[START + 1].suspended &&
      factorStable(rows, START) &&
      factorStable(rows, START + 1) &&
      Math.abs(rows[START].close / rows[START - 1].close - 1) < 0.05 &&
      rows[START].close <= 25
    );
  });
}

/** 一个确定性的伪随机数生成器（mulberry32），用于随机操作测试，结果可复现。 */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('规则切换：市场决定交易规则；同一笔买入在两个市场的手续费不同，A 股佣金不少于 5 元', () => {
  assert.equal(rulesForMarket('CN'), CN_RULES);
  assert.equal(rulesForMarket('US'), US_RULES);
  assert.throws(() => rulesForMarket('HK'), RangeError);

  const date = '2015-06-01';
  assert.ok(Math.abs(feeOf(CN_RULES, 'buy', 50_000, date) - 12.5) < 1e-9, 'A 股：50000 元 × 万 2.5 = 12.5 元');
  assert.equal(feeOf(CN_RULES, 'buy', 10_000, date), 5, 'A 股：佣金低于 5 元时收 5 元');
  assert.ok(Math.abs(feeOf(US_RULES, 'buy', 50_000, date) - 50) < 1e-9, '美股：50000 美元 × 0.1% = 50 美元');

  const usGame = createLevelGame({ entry: usEntry, data: usData, model: usModel, levelIndex: 0 });
  const usBuy = usGame.previewOrder({ symbol: usData.pool[0], side: 'buy', fraction: 0.25 });
  assert.equal(usBuy.ok, true);
  assert.ok(Math.abs(usBuy.preview.fee - 0.001 * usBuy.preview.notional) < 1e-9, '美股关卡的手续费为成交额的 0.1%');

  assert.ok(summarizeRules(CN_RULES).some((line) => line.includes('T+1')));
  assert.ok(summarizeRules(CN_RULES).some((line) => line.includes('100 股整手')));
  assert.ok(feeNoteOf(CN_RULES).includes('印花税'));
  assert.equal(feeNoteOf(US_RULES), '双方都按每边成交额的 0.1% 收取。', '美股结算文字保持不变');
});

test('规则与数据不一致时拒绝创建关卡：CN 数据配美股规则、市场不匹配、整手不一致', () => {
  assert.throws(() => createLevelGame({ entry: cnEntry, data: cnData, model: cnModel, levelIndex: 0, rules: US_RULES }), /费率/);
  assert.throws(() => createLevelGame({ entry: usEntry, data: cnData, model: cnModel, levelIndex: 0 }), /市场/);
  const badLot = structuredClone(cnData);
  badLot.rules.lot_size = 200;
  assert.throws(() => cnGame(badLot), /整手/);
});

test('A 股买入：成交价为不复权收盘价，按 100 股整手成交，佣金为万 2.5 且不少于 5 元；估值按后复权价', () => {
  const symbol = normalSymbol();
  const row = cnData.series[symbol][START];
  const game = cnGame();
  const preview = game.previewOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(preview.ok, true, preview.reason?.message);
  const { shares, notional, fee, price } = preview.preview;
  assert.equal(price, row.close, '成交价为不复权收盘价');
  assert.ok(shares > 0 && shares % 100 === 0, `买入数量应为整手，实际 ${shares}`);
  assert.ok(Math.abs(notional - shares * row.close) < 1e-6);
  assert.ok(Math.abs(fee - Math.max(notional * 0.00025, 5)) < 1e-9, '佣金为万 2.5，最低 5 元');
  assert.ok(notional + fee <= INITIAL * 0.25 + 1e-6, '支出不超过可用现金的 25%');

  assert.equal(game.chooseOrder({ symbol, side: 'buy', fraction: 0.25 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);
  const view = game.getView({ selectedSymbol: symbol });
  const playerLog = view.log.find((entry) => entry.actor === 'player');
  assert.equal(playerLog.price, row.close, '操作记录中的玩家成交价为不复权收盘价');
  assert.equal(view.stocks.find((s) => s.symbol === symbol).playerShares, shares);

  // 估值：现金加持仓的后复权市值。买入时后复权持股数 = 股数 × 成交价 ÷ 估值价（当日后复权价 ÷ 不复权价，即 row.adjclose ÷ row.close）。
  const nextAdj = cnData.series[symbol][START + 1].adjclose;
  const expected = INITIAL - notional - fee + shares * (row.close / row.adjclose) * nextAdj;
  assert.ok(Math.abs(view.scoreboard.playerEquity - expected) < 1e-6, `玩家资产 ${view.scoreboard.playerEquity} 与 ${expected} 不一致`);
});

test('A 股整手：25% 资金买不起一手时被拒绝（LOT_SIZE），100% 资金可以买入整数手', () => {
  const symbol = pool.find((s) => {
    const rows = cnData.series[s];
    return MAIN_BOARD.test(s) && !rows[START].suspended && rows[START].close * 100 > INITIAL * 0.25 && factorStable(rows, START) && Math.abs(rows[START].close / rows[START - 1].close - 1) < 0.05;
  });
  assert.ok(symbol, '数据中应有一手超过 25000 元的主板股票');

  const game = cnGame();
  const small = game.chooseOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(small.ok, false);
  assert.equal(small.reason.code, REJECT.LOT_SIZE);
  assert.equal(game.getView().decision, null, '被拒绝的操作不作为本日操作');

  const all = game.previewOrder({ symbol, side: 'buy', fraction: 1 });
  assert.equal(all.ok, true, all.reason?.message);
  assert.equal(all.preview.shares % 100, 0);
  assert.ok(all.preview.shares >= 100);
});

test('A 股停牌：停牌日买入被拒绝（SUSPENDED）；已持仓的股票停牌时卖出被拒绝，界面标注停牌', () => {
  const symbol = normalSymbol();
  const haltedBuy = structuredClone(cnData);
  haltedBuy.series[symbol][START].suspended = true;
  const rejected = cnGame(haltedBuy).previewOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason.code, REJECT.SUSPENDED);

  const haltedNext = structuredClone(cnData);
  haltedNext.series[symbol][START + 1].suspended = true;
  const game = cnGame(haltedNext);
  assert.equal(game.chooseOrder({ symbol, side: 'buy', fraction: 0.25 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);
  const sell = game.previewOrder({ symbol, side: 'sell', fraction: 1 });
  assert.equal(sell.ok, false);
  assert.equal(sell.reason.code, REJECT.SUSPENDED);
  const status = game.getView().stocks.find((s) => s.symbol === symbol).status;
  assert.deepEqual(status, { suspended: true, limitUp: false, limitDown: false });
});

test('A 股涨停：收盘价为涨停价时买入被拒绝（LIMIT_UP），界面标注涨停', () => {
  const symbol = normalSymbol();
  const limited = structuredClone(cnData);
  const rows = limited.series[symbol];
  const factor = rows[START].adjclose / rows[START].close;
  const up = Math.round(rows[START - 1].close * 1.1 * 100) / 100;
  rows[START].close = up;
  rows[START].adjclose = up * factor;

  const game = cnGame(limited);
  const buy = game.previewOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(buy.ok, false);
  assert.equal(buy.reason.code, REJECT.LIMIT_UP);
  assert.equal(game.getView().stocks.find((s) => s.symbol === symbol).status.limitUp, true);
});

test('A 股涨停日卖出不受涨停限制，但买入被拒绝；次日（T+1 已满足）可以全部卖出', () => {
  const symbol = normalSymbol();
  const limited = structuredClone(cnData);
  const rows = limited.series[symbol];
  const factor = rows[START + 1].adjclose / rows[START + 1].close;
  const up = Math.round(rows[START].close * 1.1 * 100) / 100;
  rows[START + 1].close = up;
  rows[START + 1].adjclose = up * factor;

  const game = cnGame(limited);
  const bought = game.previewOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(bought.ok, true);
  const boughtShares = bought.preview.shares;
  assert.equal(game.chooseOrder({ symbol, side: 'buy', fraction: 0.25 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);

  const buyLimited = game.previewOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(buyLimited.reason.code, REJECT.LIMIT_UP);
  const sold = game.previewOrder({ symbol, side: 'sell', fraction: 1 });
  assert.equal(sold.ok, true, sold.reason?.message);
  assert.equal(sold.preview.shares, boughtShares, '买入次日可以卖出全部持仓');
});

test('A 股跌停：收盘价为跌停价时卖出被拒绝（LIMIT_DOWN），买入不受限制', () => {
  const symbol = normalSymbol();
  const limited = structuredClone(cnData);
  const rows = limited.series[symbol];
  const factor = rows[START + 1].adjclose / rows[START + 1].close;
  const down = Math.round(rows[START].close * 0.9 * 100) / 100;
  rows[START + 1].close = down;
  rows[START + 1].adjclose = down * factor;

  const game = cnGame(limited);
  assert.equal(game.chooseOrder({ symbol, side: 'buy', fraction: 0.25 }).ok, true);
  assert.equal(game.lockAndAdvance().ok, true);

  const sell = game.previewOrder({ symbol, side: 'sell', fraction: 1 });
  assert.equal(sell.ok, false);
  assert.equal(sell.reason.code, REJECT.LIMIT_DOWN);
  assert.equal(game.getView().stocks.find((s) => s.symbol === symbol).status.limitDown, true);

  const buy = game.previewOrder({ symbol, side: 'buy', fraction: 0.25 });
  assert.equal(buy.ok, true, '跌停时仍可买入');
});

test('A 股果蝇：调仓日停牌的股票不被选中（经 app-state 路径）', () => {
  const SECOND_REBALANCE = START + 3;
  const firstOnly = cnGame();
  holdDays(firstOnly, 1);
  const firstPicks = firstOnly.getView().lastLock.fly.picks;
  const probe = cnGame();
  holdDays(probe, 4);
  const secondPicks = probe.getView().lastLock.fly.picks;
  assert.equal(probe.getView().lastLock.date, dates[SECOND_REBALANCE]);
  const firstSymbols = new Set(firstPicks.map((p) => p.symbol));
  const target = secondPicks.find((p) => !firstSymbols.has(p.symbol))?.symbol;
  assert.ok(target, '构造前提：第二次调仓应选中一只开始日未持有的股票');

  const halted = structuredClone(cnData);
  halted.series[target][SECOND_REBALANCE].suspended = true;
  const game = cnGame(halted);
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

test('A 股果蝇结果与 runFlyLevel（CN_RULES）一致（含除权日结算），且不受玩家操作影响', () => {
  const baseline = runFlyLevel({
    symbols: pool,
    seriesByStock: pool.map((symbol) => cnData.series[symbol]),
    model: cnModel,
    rules: CN_RULES,
    startIndex: START,
    endIndex: END - 1,
    initialCash: INITIAL,
    rebalanceEvery: 3,
    topK: 3,
    threshold: 0,
  });
  const baselineTrades = baseline.decisions.reduce((sum, d) => sum + d.trades.length, 0);

  const idle = cnGame();
  holdDays(idle, LEVEL_DAYS);
  const idleSummary = idle.getView().summary;
  assert.ok(Math.abs(idleSummary.flyFinal - baseline.finalEquity) < 0.01, `果蝇 ${idleSummary.flyFinal} 与基准 ${baseline.finalEquity} 不一致`);
  assert.ok(Math.abs(idleSummary.flyFees - baseline.feesPaid) < 0.01);
  assert.ok(Math.abs(idleSummary.flyMaxDrawdown - baseline.maxDrawdown) < 1e-9);
  assert.equal(idleSummary.flyTradeCount, baselineTrades);
  assert.equal(idleSummary.playerFinal, INITIAL, '玩家全程不操作时资产不变');

  const nextRandom = rng(11);
  const active = cnGame();
  for (let day = 0; day < LEVEL_DAYS; day++) {
    const symbol = pool[Math.floor(nextRandom() * pool.length)];
    const side = nextRandom() < 0.5 ? 'buy' : 'sell';
    const fraction = [0.25, 0.5, 1][Math.floor(nextRandom() * 3)];
    if (!active.chooseOrder({ symbol, side, fraction }).ok) assert.equal(active.chooseHold().ok, true);
    assert.equal(active.lockAndAdvance().ok, true);
  }
  const activeSummary = active.getView().summary;
  assert.ok(Math.abs(activeSummary.flyFinal - idleSummary.flyFinal) < 0.01, '玩家操作不应影响果蝇');
  assert.ok(activeSummary.playerTradeCount > 0, '随机操作应有成交');
});

test('A 股随机操作：每一步玩家持仓为整数股、权重和不超过 1；终局逐股贡献加总等于总资产减初始资金加手续费（含除权零头）', () => {
  const next = rng(20261126);
  const game = cnGame();
  for (let day = 0; day < LEVEL_DAYS; day++) {
    const symbol = pool[Math.floor(next() * pool.length)];
    const side = next() < 0.5 ? 'buy' : 'sell';
    const fraction = [0.25, 0.5, 1][Math.floor(next() * 3)];
    if (!game.chooseOrder({ symbol, side, fraction }).ok) assert.equal(game.chooseHold().ok, true);
    assert.equal(game.lockAndAdvance().ok, true);

    const view = game.getView();
    assert.ok(Number.isFinite(view.scoreboard.playerEquity) && view.scoreboard.playerEquity > 0);
    let weightSum = 0;
    for (const stock of view.stocks) {
      assert.ok(Number.isInteger(stock.playerShares) && stock.playerShares >= 0, `${stock.symbol} 持仓应为整数股`);
      weightSum += stock.playerWeight;
    }
    assert.ok(weightSum <= 1 + 1e-9, `权重和 ${weightSum} 超过 1`);
  }

  const summary = game.getView().summary;
  for (const [final, contributions, fees] of [
    [summary.playerFinal, summary.playerContributions, summary.playerFees],
    [summary.flyFinal, summary.flyContributions, summary.flyFees],
  ]) {
    const sum = contributions.reduce((acc, c) => acc + c.net, 0);
    assert.ok(Math.abs(sum - (final - INITIAL + fees)) < 1e-6, `贡献合计 ${sum} 与 ${final - INITIAL + fees} 不一致`);
  }
});

test('A 股未来不泄露：锁定前界面数据不含未来日期，图表只到当前交易日', () => {
  const game = cnGame();
  holdDays(game, 10);
  const today = START + 10;
  const view = game.getView({ selectedSymbol: pool[0] });
  const json = JSON.stringify(view);
  for (const future of dates.slice(today + 1)) {
    assert.ok(!json.includes(`"${future}"`), `界面数据不应包含未来日期 ${future}`);
  }
  assert.equal(view.chart.points.length, CHART_LOOKBACK_DAYS, '起点到当日（含）显示最近 60 个交易日');
  assert.equal(view.chart.points[0].date, dates[today - CHART_LOOKBACK_DAYS + 1]);
  assert.equal(view.chart.points.at(-1).date, dates[today]);
  assert.equal(view.chart.priceLabel, '不复权（成交价）', 'A 股图表为不复权价');
  const row = cnData.series[pool[0]][today];
  assert.equal(view.chart.points.at(-1).open, row.open);
  assert.equal(view.chart.points.at(-1).high, row.high);
  assert.equal(view.chart.points.at(-1).low, row.low);
  assert.equal(view.chart.points.at(-1).close, row.close);
});
