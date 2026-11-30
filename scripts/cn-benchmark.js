/**
 * A 股场景基准（Task 11）：三关果蝇收益与两组对照，全部使用 src/trading-engine.js 的 CN_RULES。
 *
 * 果蝇：src/fly-level.js 的 runFlyLevel。每 3 个交易日按模型选 3 只，等权。每个调仓日停牌的股票不参与选股（逐日，见 suspendedAt）。
 * 随机 3 只：与果蝇相同的调仓日与停牌规则。每个调仓日先用 suspendedAt 排除当日停牌的股票，再用固定种子（RANDOM_SEED）从其余股票中随机选 3 只，等权。
 * 买入持有：场景开始日确定集合 S，等权买入，之后不调仓。S 的规则见 selectBuyHoldSet。
 *
 * 买入持有集合 S（确定性，在场景开始日计算）：
 *   1. 候选：股票池中开始日不停牌、且开始日不涨停的股票。涨停时引擎拒绝买入（LIMIT_UP），这里用同一涨跌停价判断。
 *   2. 排序：按开始前 60 个交易日的平均成交额（amount，元，未复权）降序，同额按代码升序。
 *   3. 从前往后逐只加入。每加入一只后，检查所有已选股票是否仍满足：开始日不复权收盘价 × 100 ≤ 100000 ÷ |S|。
 *      不满足则不加入该只股票。
 *   4. S 中股票等权买入（目标权重 1 ÷ |S|），按 CN_RULES 成交：T+1、涨跌停、整手、佣金、印花税、除权调整。
 * 账户在场景开始日建仓，持有至场景终点，不调仓。
 * 三关收益为账户在每关区间内的收益：第一关以初始资金 100000 为基数（含建仓费用），其余各关以该关起点的账户市值为基数。
 *
 * 随机与买入持有的逐日循环（runPolicyLevel）复制自 runFlyLevel，因为 runFlyLevel 只接受模型。
 * 复制的循环用果蝇策略再跑一遍，与 runFlyLevel 的期末资产差作为 mirrorGapUsd 输出，必须接近 0。
 *
 * 用法：node scripts/cn-benchmark.js <场景 id，例如 2015-crash>
 * 输出：一行 JSON 到标准输出，字段见 main()。只读数据，不写文件，不训练模型。
 * 模块导出 selectBuyHoldSet 与 runBuyHold，供测试使用；直接运行脚本时才执行 main()。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeFeatures, decideTargets, scoreStocks } from '../src/fly-model.js';
import { runFlyLevel, suspendedAt } from '../src/fly-level.js';
import {
  CN_RULES,
  createAccount,
  maxDrawdown,
  priceLimitBand,
  rebalance,
  settleExDates,
  equity,
} from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INITIAL_CASH = 100_000; // 与 runFlyLevel 默认值和游戏一致
const REBALANCE_EVERY = 3;    // 与模型 metadata.rebalance_every 一致
const TOP_K = 3;
const THRESHOLD = 0;
const RANDOM_SEED = 42;       // 与 train_scenario_models.py 的随机选股种子一致
const LOOKBACK_DAYS = 60;     // 买入持有集合按开始前 60 个交易日的平均成交额排序
const BUY_HOLD_RULE =
  '开始前 60 日平均成交额降序；开始日不停牌、不涨停；从前往后贪心加入，每次检查 开始日收盘价×100 ≤ 100000÷|S|';

function readJson(absPath) {
  return JSON.parse(fs.readFileSync(absPath, 'utf8'));
}

/** 生成 (0, 1] 内的确定性伪随机数（mulberry32）。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return 1 - ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadScenario(id) {
  const index = readJson(path.join(ROOT, 'data', 'scenarios', 'index.json'));
  const entry = index.scenarios.find((s) => s.market === 'CN' && s.id === id);
  if (!entry) throw new Error(`index.json 中没有 CN 场景 ${id}`);
  const scenario = readJson(path.join(ROOT, 'data', entry.data));
  const model = readJson(path.join(ROOT, 'data', entry.model));
  const symbols = scenario.pool;
  const seriesByStock = symbols.map((symbol) => scenario.series[symbol]);
  for (const rows of seriesByStock) {
    if (rows.length !== scenario.dates.length) throw new Error(`${id}: 序列长度与 dates 不一致`);
  }
  const position = new Map(scenario.dates.map((day, i) => [day, i]));
  const levels = entry.levels.map((level) => {
    const startIndex = position.get(level.start);
    const endIndex = position.get(level.end);
    if (startIndex === undefined || endIndex === undefined) {
      throw new Error(`${id} 第 ${level.index} 关的日期不在 dates 中`);
    }
    return { index: level.index, start: level.start, end: level.end, startIndex, endIndex };
  });
  return { symbols, seriesByStock, model, levels };
}

/** 与 src/fly-level.js 的 dayContextAt 相同：CN 规则下前收盘价取不复权收盘价。 */
function tradePriceOf(row, basis) {
  return basis === 'trade_raw' ? row.close : row.adjclose;
}

function dayContext(symbols, seriesByStock, t, basis) {
  const prevClose = {};
  const prevAdjclose = {};
  const suspended = {};
  const adjclose = {};
  symbols.forEach((symbol, i) => {
    if (t > 0) {
      prevClose[symbol] = tradePriceOf(seriesByStock[i][t - 1], basis);
      prevAdjclose[symbol] = seriesByStock[i][t - 1].adjclose;
    }
    suspended[symbol] = seriesByStock[i][t].suspended === true;
    adjclose[symbol] = seriesByStock[i][t].adjclose;
  });
  return { date: seriesByStock[0][t].date, prevClose, prevAdjclose, suspended, adjclose };
}

/** 开始前 LOOKBACK_DAYS 个交易日的平均成交额（行的 amount 字段）。 */
function averageAmount(symbol, rows, startIndex) {
  let sum = 0;
  for (let t = startIndex - LOOKBACK_DAYS; t < startIndex; t++) {
    const amount = rows[t].amount;
    if (!Number.isFinite(amount) || amount < 0) {
      throw new RangeError(`${symbol} 第 ${t} 天的成交额无效: ${amount}`);
    }
    sum += amount;
  }
  return sum / LOOKBACK_DAYS;
}

function compareCodes(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 买入持有集合 S（规则见文件头）。startIndex 为场景开始日的下标，之前至少需要 LOOKBACK_DAYS 个交易日。
 * 一手成本 = 开始日不复权收盘价 × 100（元），与 100000 ÷ |S|（元）比较。
 *
 * @param {object} args
 * @param {string[]} args.symbols
 * @param {object[][]} args.seriesByStock 与 symbols 同序，每只股票的完整行
 * @param {object} args.rules 市场规则，应为 CN_RULES
 * @param {number} args.startIndex 场景开始日下标
 * @returns {{
 *   indexes: number[], symbols: string[], capPerStock: number | null, eligibleCount: number,
 *   untradableAtStart: { suspended: string[], limitUp: string[] },
 * }} indexes 与 symbols 按贪心加入的顺序排列。capPerStock 为 100000 ÷ |S|，S 为空时为 null。
 */
export function selectBuyHoldSet({ symbols, seriesByStock, rules, startIndex }) {
  if (!Number.isInteger(startIndex) || startIndex < LOOKBACK_DAYS) {
    throw new RangeError(`开始日下标 ${startIndex} 之前不足 ${LOOKBACK_DAYS} 个交易日`);
  }
  const basis = rules.priceBasis;
  const day = dayContext(symbols, seriesByStock, startIndex, basis);
  const prices = symbols.map((_, i) => tradePriceOf(seriesByStock[i][startIndex], basis));
  // lotCost = 开始日收盘价 × 100，即一手（100 股）的成本，单位元。取整到分消除浮点误差。
  const lotCost = prices.map((price) => Math.round(price * 100));
  const avgAmount = symbols.map((symbol, i) => averageAmount(symbol, seriesByStock[i], startIndex));

  const untradableAtStart = { suspended: [], limitUp: [] };
  const eligible = [];
  symbols.forEach((symbol, i) => {
    if (day.suspended[symbol]) {
      untradableAtStart.suspended.push(symbol);
      return;
    }
    const band = priceLimitBand(rules, day, symbol, prices[i]);
    if (band !== null && Math.round(prices[i] * 100) >= Math.round(band.up * 100)) {
      untradableAtStart.limitUp.push(symbol);
      return;
    }
    eligible.push(i);
  });
  eligible.sort((a, b) => avgAmount[b] - avgAmount[a] || compareCodes(symbols[a], symbols[b]));

  const indexes = [];
  for (const i of eligible) {
    const candidate = [...indexes, i];
    const cap = INITIAL_CASH / candidate.length;
    // 加入 i 后，所有已选股票（含 i）都必须满足 开始日收盘价×100 ≤ 100000 ÷ |S|；否则不加入 i。
    if (candidate.every((j) => lotCost[j] <= cap)) indexes.push(i);
  }
  return {
    indexes,
    symbols: indexes.map((i) => symbols[i]),
    capPerStock: indexes.length > 0 ? INITIAL_CASH / indexes.length : null,
    eligibleCount: eligible.length,
    untradableAtStart,
  };
}

/**
 * 与 runFlyLevel 相同的逐日循环，目标权重由 decide(t) 给出。
 * 每个交易日先结算除权，再在调仓日调仓，最后按后复权价估值。终点只估值，不交易。
 * 返回的 curve 为每个交易日（起点到终点）的总资产。
 */
function runPolicyLevel({ symbols, seriesByStock, rules, startIndex, endIndex, rebalanceEvery, decide }) {
  const basis = rules.priceBasis;
  let account = createAccount(INITIAL_CASH);
  const curve = [];
  const blocked = {};
  let trades = 0;
  for (let t = startIndex; t <= endIndex; t++) {
    const day = dayContext(symbols, seriesByStock, t, basis);
    const tradePrices = {};
    const valuation = {};
    symbols.forEach((symbol, i) => {
      tradePrices[symbol] = tradePriceOf(seriesByStock[i][t], basis);
      valuation[symbol] = seriesByStock[i][t].adjclose;
    });
    account = settleExDates(account, tradePrices, rules, { day, date: day.date }).account;
    if (t < endIndex && (t - startIndex) % rebalanceEvery === 0) {
      const weights = decide(t);
      const targets = Object.fromEntries(symbols.map((symbol, i) => [symbol, weights[i]]));
      const result = rebalance(account, targets, tradePrices, rules, { day });
      account = result.account;
      trades += result.trades.length;
      for (const item of result.blocked) blocked[item.code] = (blocked[item.code] ?? 0) + 1;
    }
    curve.push(equity(account, valuation));
  }
  const finalEquity = curve[curve.length - 1];
  return {
    finalEquity,
    maxDrawdown: maxDrawdown(curve),
    feesPaid: account.feesPaid,
    trades,
    blocked,
    holdings: Object.keys(account.shares).length,
    cashShare: account.cash / finalEquity,
    history: account.history,
    curve,
  };
}

/** 去掉 runPolicyLevel 中只供内部使用的字段（逐日曲线与成交明细）。 */
function publicSummary({ curve, history, ...rest }) {
  return rest;
}

/**
 * 买入持有：在第一关起点按 selectBuyHoldSet 建仓，持有至最后一关终点，不调仓。
 * levels 为 { startIndex, endIndex } 的数组，相邻关卡共用一个交易日。
 *
 * @returns {{
 *   summary: object,
 *   levels: Array<{ finalEquity: number, levelReturn: number, maxDrawdown: number }>,
 * }} levelReturn 为该关区间内的收益（小数）。第一关基数为初始资金，其余关以该关起点的市值为基数。
 */
export function runBuyHold({ symbols, seriesByStock, rules, levels }) {
  const first = levels[0].startIndex;
  const last = levels[levels.length - 1].endIndex;
  const set = selectBuyHoldSet({ symbols, seriesByStock, rules, startIndex: first });
  const weights = new Array(symbols.length).fill(0);
  for (const i of set.indexes) weights[i] = 1 / set.indexes.length;
  const run = runPolicyLevel({
    symbols,
    seriesByStock,
    rules,
    startIndex: first,
    endIndex: last,
    rebalanceEvery: last - first + 1, // 只在建仓日调仓
    decide: () => weights,
  });
  const at = (t) => run.curve[t - first];
  const perLevel = levels.map((level) => {
    const base = level.startIndex === first ? INITIAL_CASH : at(level.startIndex);
    return {
      finalEquity: at(level.endIndex),
      levelReturn: at(level.endIndex) / base - 1,
      maxDrawdown: maxDrawdown(run.curve.slice(level.startIndex - first, level.endIndex - first + 1)),
    };
  });
  return {
    summary: {
      rule: BUY_HOLD_RULE,
      lookbackDays: LOOKBACK_DAYS,
      eligibleCount: set.eligibleCount,
      untradableAtStart: set.untradableAtStart,
      size: set.indexes.length,
      selected: set.symbols,
      capPerStock: set.capPerStock,
      initialBuys: run.history.map(({ symbol, shares, price, notional, fee }) => ({ symbol, shares, price, notional, fee })),
      holdingsEnd: run.holdings,
      cashShareEnd: run.cashShare,
      finalEquity: run.finalEquity,
      feesPaid: run.feesPaid,
      trades: run.trades,
      blocked: run.blocked,
    },
    levels: perLevel,
  };
}

/**
 * 随机对照的目标权重函数。第 t 个交易日：每只股票各抽一个随机分数（与停牌与否无关），
 * 再用 suspendedAt 排除当日停牌的股票，从其余股票中取前 TOP_K 只。
 * 抽取序列不随停牌变化，停牌只改变入选结果。
 */
function randomPicker(symbols, seriesByStock) {
  const next = mulberry32(RANDOM_SEED);
  return (t) => {
    const draws = symbols.map(() => next());
    return decideTargets(draws, {
      topK: TOP_K,
      threshold: THRESHOLD,
      symbols,
      excluded: suspendedAt(seriesByStock, t),
    });
  };
}

/**
 * 随机 3 只对照（逐调仓日排除停牌股票，见 randomPicker）。
 * 与果蝇使用相同的调仓间隔（REBALANCE_EVERY）和关卡区间，返回完整结果（含成交明细与逐日曲线）。
 * 每次调用都从 RANDOM_SEED 重新开始抽取，同一关卡的结果可复现。
 */
export function runRandomLevel({ symbols, seriesByStock, rules, startIndex, endIndex }) {
  return runPolicyLevel({
    symbols,
    seriesByStock,
    rules,
    startIndex,
    endIndex,
    rebalanceEvery: REBALANCE_EVERY,
    decide: randomPicker(symbols, seriesByStock),
  });
}

function summarizeFly(result) {
  const trades = result.decisions.reduce((sum, d) => sum + d.trades.length, 0);
  const blocked = {};
  for (const decision of result.decisions) {
    for (const item of decision.blocked) blocked[item.code] = (blocked[item.code] ?? 0) + 1;
  }
  const finalEquity = result.finalEquity;
  return {
    finalEquity,
    maxDrawdown: result.maxDrawdown,
    feesPaid: result.feesPaid,
    trades,
    holdings: Object.keys(result.account.shares).length,
    cashShare: result.account.cash / finalEquity,
    blocked,
  };
}

/**
 * 输出字段：
 *   id, initialCash, rules
 *   buyHold    买入持有集合与账户：size（|S|）、selected（代码）、capPerStock、eligibleCount、
 *              untradableAtStart（开始日停牌与涨停）、holdingsEnd、cashShareEnd、initialBuys、blocked 等。
 *   levels[]   每关：fly、random（finalEquity 为该关终点资产，初始资金 100000）、buyhold（levelReturn 为该关区间收益）、
 *              mirrorGapUsd（复制循环与 runFlyLevel 的差）。
 *   mirrorMaxGapUsd
 */
function main() {
  const id = process.argv[2];
  if (!id) {
    process.stderr.write('用法: node scripts/cn-benchmark.js <场景 id>\n');
    process.exit(2);
  }
  const { symbols, seriesByStock, model, levels } = loadScenario(id);
  const buyHold = runBuyHold({ symbols, seriesByStock, rules: CN_RULES, levels });

  const out = {
    id,
    initialCash: INITIAL_CASH,
    rules: 'CN_RULES',
    buyHold: buyHold.summary,
    levels: [],
    mirrorMaxGapUsd: 0,
  };
  levels.forEach((level, k) => {
    const { startIndex, endIndex } = level;
    const flyPolicy = (t) =>
      decideTargets(scoreStocks(computeFeatures(seriesByStock, t), model), {
        topK: TOP_K,
        threshold: THRESHOLD,
        symbols,
        excluded: suspendedAt(seriesByStock, t),
      });

    const fly = runFlyLevel({
      symbols,
      seriesByStock,
      model,
      rules: CN_RULES,
      startIndex,
      endIndex,
      initialCash: INITIAL_CASH,
      rebalanceEvery: REBALANCE_EVERY,
      topK: TOP_K,
      threshold: THRESHOLD,
    });
    const mirror = runPolicyLevel({
      symbols, seriesByStock, rules: CN_RULES, startIndex, endIndex,
      rebalanceEvery: REBALANCE_EVERY, decide: flyPolicy,
    });
    const gap = Math.abs(mirror.finalEquity - fly.finalEquity);
    out.mirrorMaxGapUsd = Math.max(out.mirrorMaxGapUsd, gap);

    const random = publicSummary(runRandomLevel({
      symbols, seriesByStock, rules: CN_RULES, startIndex, endIndex,
    }));

    out.levels.push({
      index: level.index,
      start: level.start,
      end: level.end,
      fly: summarizeFly(fly),
      random,
      buyhold: buyHold.levels[k],
      mirrorGapUsd: gap,
    });
  });
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
