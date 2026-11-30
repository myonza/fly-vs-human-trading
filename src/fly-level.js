/**
 * 果蝇在一个关卡内的交易。使用与玩家相同的引擎、价格与费用规则，不读取玩家操作。
 *
 * 特征用完整历史计算，再取关卡内的交易日（见 handoff.md 5.3）。
 * 调仓日：从关卡起点开始，每 rebalanceEvery 个交易日一次，最后一天（终点）只估值，不交易。
 * 停牌规则：每个调仓日 suspended 为 true 的股票不参与选股（见 suspendedAt）。
 *   停牌股票仍计算分数，但目标权重为 0。非调仓日不调仓，因此停牌只在调仓日生效。
 *   引擎仍会拒绝停牌日的成交（SUSPENDED），作为兜底。
 */
import { computeFeatures, decideTargets, scoreStocks } from './fly-model.js';
import { createAccount, equity, maxDrawdown, rebalance, settleExDates } from './trading-engine.js';

/**
 * @param {object} args
 * @param {string[]} args.symbols 股票代码，顺序与 seriesByStock 一致
 * @param {Array<Array<{ date: string, close: number, adjclose: number, volume: number, suspended?: boolean }>>} args.seriesByStock
 *   每只股票的完整历史（升序、日期对齐）。成交价按 rules.priceBasis 取 close（A 股）或 adjclose（美股）；估值一律用 adjclose。
 * @param {object} args.model fly_model.json 解析后的对象
 * @param {object} args.rules 市场规则，见 trading-engine.js 的 US_RULES 与 CN_RULES
 * @param {number} args.startIndex 关卡起点的交易日下标
 * @param {number} args.endIndex 关卡终点的交易日下标，必须大于 startIndex
 * @param {number} [args.initialCash=100000]
 * @param {number} [args.rebalanceEvery=3]
 * @param {number} [args.topK=3]
 * @param {number} [args.threshold=0] 分数须严格大于该值才能买入
 * @param {{ st?: Record<string, boolean>, board?: Record<string, string>, noPriceLimit?: Record<string, boolean> }} [args.flags]
 *   A 股规则的静态标记，对所有交易日生效。停牌标记取自每行的 suspended 字段，每个调仓日选股时只看当日的标记。
 * @returns {{
 *   finalEquity: number,
 *   equityCurve: number[],
 *   maxDrawdown: number,
 *   feesPaid: number,
 *   decisions: Array<{ dayIndex: number, date: string, scores: number[], weights: number[], trades: object[], fee: number, blocked: Array<{ symbol: string, side: string, code: string }> }>,
 *   account: object,
 * }}
 */
export function runFlyLevel({
  symbols,
  seriesByStock,
  model,
  rules,
  startIndex,
  endIndex,
  initialCash = 100_000,
  rebalanceEvery = 3,
  topK = 3,
  threshold = 0,
  flags = {},
}) {
  validateLevel({ symbols, seriesByStock, startIndex, endIndex, rebalanceEvery });

  const basis = rules.priceBasis;
  let account = createAccount(initialCash);
  const equityCurve = [];
  const decisions = [];

  for (let t = startIndex; t <= endIndex; t++) {
    const day = dayContextAt(symbols, seriesByStock, t, flags, basis);
    const tradePrices = tradePricesAt(symbols, seriesByStock, t, basis);
    const valuation = valuationAt(symbols, seriesByStock, t);
    // 每日结算除权（A 股）：不复权股数随复权因子调整，估值不受影响。美股规则下为空操作。
    account = settleExDates(account, tradePrices, rules, { day, date: day.date }).account;

    if (t < endIndex && (t - startIndex) % rebalanceEvery === 0) {
      const scores = scoreStocks(computeFeatures(seriesByStock, t), model);
      const excluded = suspendedAt(seriesByStock, t);
      const weights = decideTargets(scores, { topK, threshold, symbols, excluded });
      const targets = Object.fromEntries(symbols.map((symbol, i) => [symbol, weights[i]]));
      const result = rebalance(account, targets, tradePrices, rules, { day });
      account = result.account;
      decisions.push({
        dayIndex: t,
        date: seriesByStock[0][t].date,
        scores,
        weights,
        trades: result.trades,
        fee: result.fee,
        blocked: result.blocked,
      });
    }

    equityCurve.push(equity(account, valuation));
  }

  return {
    finalEquity: equityCurve[equityCurve.length - 1],
    equityCurve,
    maxDrawdown: maxDrawdown(equityCurve),
    feesPaid: account.feesPaid,
    decisions,
    adjustments: account.adjustments ?? [],
    account,
  };
}

/**
 * 第 t 个交易日停牌的股票，与 seriesByStock 同序。true 表示该股票在第 t 天不参与果蝇选股。
 * 只读取第 t 天的 suspended 标记。
 *
 * @param {Array<Array<{ suspended?: boolean }>>} seriesByStock
 * @param {number} t 交易日下标
 * @returns {boolean[]}
 */
export function suspendedAt(seriesByStock, t) {
  return seriesByStock.map((rows) => rows[t]?.suspended === true);
}

/**
 * 关卡开始日停牌的股票，等同于 suspendedAt(seriesByStock, startIndex)，保留以兼容旧调用方。
 * runFlyLevel 已不使用它：果蝇按每个调仓日的停牌标记选股。
 *
 * @param {Array<Array<{ suspended?: boolean }>>} seriesByStock
 * @param {number} startIndex 关卡起点的交易日下标
 * @returns {boolean[]}
 */
export function suspendedAtStart(seriesByStock, startIndex) {
  return suspendedAt(seriesByStock, startIndex);
}

function validateLevel({ symbols, seriesByStock, startIndex, endIndex, rebalanceEvery }) {
  if (!Array.isArray(symbols) || symbols.length === 0) {
    throw new TypeError('symbols 必须是非空数组');
  }
  if (!Array.isArray(seriesByStock) || seriesByStock.length !== symbols.length) {
    throw new RangeError('seriesByStock 与 symbols 数量不一致');
  }
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex) || startIndex < 0 || endIndex <= startIndex) {
    throw new RangeError(`关卡下标无效: ${startIndex}..${endIndex}`);
  }
  if (!Number.isInteger(rebalanceEvery) || rebalanceEvery < 1) {
    throw new RangeError(`调仓间隔必须为正整数: ${rebalanceEvery}`);
  }
  seriesByStock.forEach((rows, i) => {
    if (!Array.isArray(rows) || rows.length <= endIndex) {
      throw new RangeError(`股票 ${symbols[i]} 的数据不足到第 ${endIndex} 个交易日`);
    }
  });
}

/**
 * 第 t 天的交易上下文。prevClose 取第 t−1 天的成交价口径（A 股为不复权收盘价，美股为 adjclose）。
 * prevAdjclose 取第 t−1 天的后复权价，供除权日涨跌停基准使用。
 * adjclose 为当日后复权价，供引擎估值与除权识别。美股规则忽略 A 股相关字段。
 */
function dayContextAt(symbols, seriesByStock, t, flags, basis) {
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
  return {
    date: seriesByStock[0][t].date,
    prevClose,
    prevAdjclose,
    suspended,
    adjclose,
    st: flags.st,
    board: flags.board,
    noPriceLimit: flags.noPriceLimit,
  };
}

/** 成交价：trade_raw 取不复权收盘价 close，其他口径（美股）取 adjclose。 */
function tradePriceOf(row, basis) {
  return basis === 'trade_raw' ? row.close : row.adjclose;
}

function tradePricesAt(symbols, seriesByStock, t, basis) {
  const prices = {};
  symbols.forEach((symbol, i) => {
    prices[symbol] = tradePriceOf(seriesByStock[i][t], basis);
  });
  return prices;
}

function valuationAt(symbols, seriesByStock, t) {
  const prices = {};
  symbols.forEach((symbol, i) => {
    prices[symbol] = seriesByStock[i][t].adjclose;
  });
  return prices;
}
