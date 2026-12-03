/**
 * 单关状态：玩家与果蝇在一个 40 交易日关卡内的操作与推进。不访问 DOM。
 *
 * 行情数据只保存在 createLevelGame 的闭包中，不挂在返回对象上。对外只有 getView，且 getView 只返回
 * 当前交易日及之前的数据，所以界面无法渲染未来收盘价（Property 8）。果蝇的动作在锁定时才计算，
 * 锁定前不存在果蝇当日动作的数据。
 *
 * 市场规则由场景的市场决定（rulesForMarket）：美股用 US_RULES，A 股用 CN_RULES。
 * 价格口径由 rules.priceBasis 决定：A 股的成交、整手、涨跌停、停牌用不复权收盘价（close）；
 * 估值、收益和果蝇的特征用后复权价（adjclose）。美股两者都是 adjclose。
 * 每个交易日进入时，玩家与果蝇的账户都做一次除权结算（settleExDates），与 src/fly-level.js 的 runFlyLevel 相同。
 *
 * 一个交易日的流程：
 *   1. 界面显示截至当日收盘的数据。
 *   2. 玩家确认本日操作（chooseOrder 或 chooseHold）。确认前可用 previewOrder 试算，不改变状态。
 *   3. 锁定并推进（lockAndAdvance）：按当日成交价执行玩家操作；果蝇在调仓日计算并调仓；然后进入下一交易日。
 *   4. 第 40 个交易日锁定并按当日收盘价估值后即结束结算（共 40 个净值点）；终点后不再交易。
 *
 * 果蝇口径：从关卡起点每 3 个交易日调仓，最多 3 只，等权，第 40 个交易日（结算日）只估值不调仓。
 * 每个调仓日，当日停牌的股票不参与选股，并以当日停牌标记传给引擎。
 */
import { FEATURE_NAMES, computeFeatures, decideTargets, forward, prepareInput, scoreStocks } from './fly-model.js';
import { computeIndicatorSeries } from './indicators.js';
import { RISK_IDS, STRATEGY_IDS, buildStrategyTargets } from './strategy.js';
import { suspendedAt } from './fly-level.js';
import { decideWinner } from './settlement.js';
import {
  CN_RULES,
  REJECT,
  US_RULES,
  applyPlayerOrder,
  createAccount,
  equity,
  feeOf,
  maxDrawdown,
  rebalance,
  settleExDates,
  tradeStatusOf,
} from './trading-engine.js';

export const LEVEL_DAYS = 40;
export const CHART_LOOKBACK_DAYS = 60;
export const REBALANCE_EVERY = 3;
export const TOP_K = 3;
export const SCORE_THRESHOLD = 0;
export const DEFAULT_INITIAL_CASH = 100_000;
/** 锁定时没有已确认的本日操作。 */
export const DECISION_REQUIRED = 'DECISION_REQUIRED';

const RULES_BY_MARKET = Object.freeze({ US: US_RULES, CN: CN_RULES });
const CURRENCY_BY_MARKET = Object.freeze({ US: 'USD', CN: 'CNY' });

const FEATURE_COUNT = 14;
const HIDDEN_1 = 32;
const HIDDEN_2 = 16;
const OUTPUT_COUNT = 3;
const RECENT_DAYS = 10;
const LOG_LIMIT = 12;
const PRICE_FIELDS = ['open', 'high', 'low', 'close', 'adjclose'];

/**
 * 市场代码对应的交易规则。未知市场抛错。
 *
 * @param {string} market 'US' 或 'CN'
 * @returns {object} US_RULES 或 CN_RULES
 */
export function rulesForMarket(market) {
  const rules = RULES_BY_MARKET[market];
  if (!rules) throw new RangeError(`未知市场: ${market}`);
  return rules;
}

/** 市场的默认货币代码（索引中的 currency 字段优先，见 session.js）。 */
export function currencyForMarket(market) {
  const currency = CURRENCY_BY_MARKET[market];
  if (!currency) throw new RangeError(`未知市场: ${market}`);
  return currency;
}

/**
 * 选择页显示的规则摘要，由规则对象生成，与引擎参数保持一致。
 *
 * @param {object} rules
 * @returns {string[]}
 */
export function summarizeRules(rules) {
  if (rules.priceBasis === 'adjclose') {
    return [`单边手续费 ${percentText(rules.feeRate)}`, '允许小数股', '无 T+1，无涨跌停'];
  }
  return [
    'T+1：当日买入的股份当日不能卖出',
    `涨跌停：主板 ${percentText(rules.priceLimit.main)}，创业板与科创板 ${percentText(rules.priceLimit.chinext)}`,
    `${rules.lotSize} 股整手`,
    `卖出收印花税；佣金万 ${(rules.commissionRate * 10000).toFixed(1)}、每笔最低 ${rules.commissionMin} 元（待核实）`,
    '停牌不能交易',
  ];
}

/**
 * 结算页的手续费说明。美股保持原文；A 股说明佣金与印花税，并标注待核实。
 *
 * @param {object} rules
 * @returns {string}
 */
export function feeNoteOf(rules) {
  if (rules.priceBasis === 'adjclose') {
    return `双方都按每边成交额的 ${(rules.feeRate * 100).toFixed(1)}% 收取。`;
  }
  return `佣金按成交额的万 ${(rules.commissionRate * 10000).toFixed(1)} 收取，每笔最低 ${rules.commissionMin} 元，买卖双边；卖出另收印花税（税率按日期取值）。佣金与印花税参数待核实。`;
}

/**
 * 校验模型文件的形状与数值。不通过时抛错，界面据此进入加载失败状态。
 *
 * @param {object} model fly_model.json 解析后的对象
 */
export function validateModel(model) {
  const { feature_mean: mean, feature_scale: scale, parameters: p } = model ?? {};
  requireVector(mean, FEATURE_COUNT, 'feature_mean');
  requireVector(scale, FEATURE_COUNT, 'feature_scale');
  if (scale.some((value) => value === 0)) {
    throw new Error('feature_scale 含 0，无法标准化');
  }
  requireMatrix(p?.W1, FEATURE_COUNT, HIDDEN_1, 'W1');
  requireVector(p.b1, HIDDEN_1, 'b1');
  requireMatrix(p.W2, HIDDEN_1, HIDDEN_2, 'W2');
  requireVector(p.b2, HIDDEN_2, 'b2');
  requireMatrix(p.W3, HIDDEN_2, OUTPUT_COUNT, 'W3');
  requireVector(p.b3, OUTPUT_COUNT, 'b3');
}

/**
 * 校验场景行情：日期升序，股票池无重复，每只股票的行与日期逐行对齐，价格有限且为正。
 * 不通过时抛错。不会修补数据。
 *
 * @param {{ dates: string[], pool: string[], series: Record<string, object[]> }} data
 */
export function validateScenarioData(data) {
  const { dates, pool, series } = data ?? {};
  if (!Array.isArray(dates) || dates.length < 2) {
    throw new Error('场景日期数据缺失或太短');
  }
  for (let i = 1; i < dates.length; i++) {
    if (!(dates[i] > dates[i - 1])) throw new Error(`场景日期未严格升序: ${dates[i - 1]} 之后是 ${dates[i]}`);
  }
  if (!Array.isArray(pool) || pool.length === 0 || new Set(pool).size !== pool.length) {
    throw new Error('股票池为空或含重复代码');
  }
  if (data.names !== undefined) {
    if (!data.names || typeof data.names !== 'object' || Array.isArray(data.names)) {
      throw new Error('股票名称映射格式不对');
    }
    for (const symbol of pool) {
      if (data.names[symbol] !== undefined && (typeof data.names[symbol] !== 'string' || !data.names[symbol].trim())) {
        throw new Error(`${symbol} 的公司名称无效`);
      }
    }
  }
  for (const symbol of pool) {
    const rows = series?.[symbol];
    if (!Array.isArray(rows) || rows.length !== dates.length) {
      throw new Error(`${symbol} 的行情条数与日期数不一致`);
    }
    rows.forEach((row, i) => {
      if (row?.date !== dates[i]) {
        throw new Error(`${symbol} 第 ${i} 行日期 ${row?.date} 与场景日期 ${dates[i]} 不一致`);
      }
      for (const field of PRICE_FIELDS) {
        if (!(Number.isFinite(row[field]) && row[field] > 0)) {
          throw new Error(`${symbol} ${row.date} 的 ${field} 无效: ${row[field]}`);
        }
      }
      if (!(Number.isFinite(row.volume) && row.volume >= 0)) {
        throw new Error(`${symbol} ${row.date} 的成交量无效: ${row.volume}`);
      }
    });
  }
}

/**
 * 把关卡的起止日期换成下标。起点必须有前一交易日（用于计算当日涨跌），区间必须正好 40 个交易日。
 *
 * @param {string[]} dates
 * @param {{ start: string, end: string }} level
 * @returns {{ startIndex: number, endIndex: number }}
 */
export function resolveLevel(dates, level) {
  const startIndex = dates.indexOf(level?.start);
  const endIndex = dates.indexOf(level?.end);
  if (startIndex < 1) {
    throw new Error(`关卡起点 ${level?.start} 不在场景数据中，或没有前一交易日`);
  }
  if (endIndex - startIndex !== LEVEL_DAYS) {
    throw new Error(`关卡 ${level.start} 至 ${level.end} 不是 ${LEVEL_DAYS} 个交易日`);
  }
  return { startIndex, endIndex };
}

/**
 * 创建一局关卡。
 *
 * @param {object} args
 * @param {object} args.entry scenarios/index.json 中的一项（含 title、market、levels）
 * @param {object} args.data 场景数据文件，如 data/scenarios/US-2020-covid.json
 * @param {object} args.model 场景模型文件，如 data/models/US-2020-covid.json
 * @param {number} [args.levelIndex=0] 关卡下标，从 0 开始
 * @param {object} [args.rules] 市场规则，默认由 entry.market 决定（rulesForMarket）
 * @param {number} [args.initialCash=100000]
 * @param {string} [args.currency] 货币代码，默认由 entry.market 决定。来自 index.json 的 currency 字段。
 * @returns {{
 *   getView: (options?: { selectedSymbol?: string | null }) => object,
 *   previewOrder: (order: { symbol: string, side: string, fraction: number }) => object,
 *   chooseOrder: (order: { symbol: string, side: string, fraction: number }) => object,
 *   chooseHold: () => object,
 *   lockAndAdvance: () => object,
 * }}
 */
export function createLevelGame({
  entry,
  data,
  model,
  levelIndex = 0,
  rules = rulesForMarket(entry?.market),
  initialCash = DEFAULT_INITIAL_CASH,
  currency = currencyForMarket(entry?.market),
}) {
  validateScenarioData(data);
  validateModel(model);
  const level = entry?.levels?.[levelIndex];
  if (!level) {
    throw new RangeError(`关卡下标无效: ${levelIndex}`);
  }
  if (data.market !== entry.market) {
    throw new Error(`场景数据的市场 ${data.market} 与索引中的 ${entry.market} 不一致`);
  }
  assertRulesMatchData(data.rules, rules);
  const { startIndex, endIndex } = resolveLevel(data.dates, level);
  /** 第 40 个交易日（终点结算日）的下标。endIndex 为下一关起点（startIndex + 40），实际共 40 个交易日：startIndex .. settleIndex。 */
  const settleIndex = endIndex - 1;

  const { dates, pool: symbols } = data;
  const names = data.names ?? {};
  const rowsBySymbol = symbols.map((symbol) => data.series[symbol]);
  const basis = rules.priceBasis;
  /** 成交价：trade_raw 取不复权收盘价，adjclose 取后复权价（美股）。 */
  const tradeOf = (row) => (basis === 'trade_raw' ? row.close : row.adjclose);

  let step = 0;
  let player = settledAt(createAccount(initialCash), startIndex);
  let fly = settledAt(createAccount(initialCash), startIndex);
  /** @type {null | { type: 'hold' } | { type: 'order', order: object, preview: object } | { type: 'strategy', strategy: string, risk: string, targets: object, preview: object }} */
  let decision = null;
  let strategyProfile = { id: 'trend', risk: 'balanced' };
  /** 最近一次锁定的结果：玩家动作与果蝇动作。锁定前为 null。 */
  let lastLock = null;
  /** 双方的全部成交，按时间顺序。每笔带 date、dayIndex、actor、price，供操作记录、图表标记和结算归因使用。 */
  const executed = [];
  const playerCurve = [];
  const flyCurve = [];

  const isFinished = () => step >= LEVEL_DAYS;
  const currentDayIndex = () => Math.min(startIndex + step, settleIndex);

  /** 第 t 天的引擎日上下文（见 trading-engine.js 文件头）。美股规则只读取 date 与 suspended。 */
  function dayContextAt(t) {
    const prevClose = {};
    const prevAdjclose = {};
    const suspended = {};
    const adjclose = {};
    symbols.forEach((symbol, i) => {
      const rows = rowsBySymbol[i];
      if (t > 0) {
        prevClose[symbol] = tradeOf(rows[t - 1]);
        prevAdjclose[symbol] = rows[t - 1].adjclose;
      }
      suspended[symbol] = rows[t].suspended === true;
      adjclose[symbol] = rows[t].adjclose;
    });
    return { date: dates[t], prevClose, prevAdjclose, suspended, adjclose };
  }

  /** 第 t 天的成交价（股票代码 → 价格）。 */
  function tradePricesAt(t) {
    return Object.fromEntries(symbols.map((symbol, i) => [symbol, tradeOf(rowsBySymbol[i][t])]));
  }

  /** 第 t 天的估值价：后复权价。 */
  function valuationPricesAt(t) {
    return Object.fromEntries(symbols.map((symbol, i) => [symbol, rowsBySymbol[i][t].adjclose]));
  }

  /** 账户进入第 t 天时的除权结算。美股规则下原样返回。结算前后估值与现金之和不变。 */
  function settledAt(account, t) {
    const context = dayContextAt(t);
    return settleExDates(account, tradePricesAt(t), rules, { day: context, date: context.date }).account;
  }

  /** 只包含第 0 到第 t 行，供果蝇计算特征。 */
  function rowsUpTo(t) {
    return rowsBySymbol.map((rows) => rows.slice(0, t + 1));
  }

  /** 后复权持股数（估值用）。美股下与不复权股数相同。 */
  function unitsOf(account, symbol) {
    return account.units?.[symbol] ?? account.shares[symbol] ?? 0;
  }

  function holdingsOf(account, valuation) {
    const total = equity(account, valuation);
    return symbols
      .filter((symbol) => (account.shares[symbol] ?? 0) > 0)
      .map((symbol) => {
        const shares = account.shares[symbol];
        const value = unitsOf(account, symbol) * valuation[symbol];
        return { symbol, shares, value, weight: value / total };
      })
      .sort((a, b) => b.value - a.value || byCode(a.symbol, b.symbol));
  }

  function recordEquity(valuation) {
    playerCurve.push(equity(player, valuation));
    flyCurve.push(equity(fly, valuation));
  }

  function rejectWith(code, message) {
    return { ok: false, reason: { code, message } };
  }

  /** 果蝇在第 t 天收盘的动作。非调仓日及终点结算日只返回持仓。 */
  function flyStep(t) {
    const date = dates[t];
    const valuation = valuationPricesAt(t);
    if (t >= settleIndex || (t - startIndex) % REBALANCE_EVERY !== 0) {
      return { date, rebalanced: false, picks: [], trades: [], holdings: holdingsOf(fly, valuation) };
    }
    const scores = scoreStocks(computeFeatures(rowsUpTo(t), t), model);
    const excluded = suspendedAt(rowsBySymbol, t);
    const weights = decideTargets(scores, { topK: TOP_K, threshold: SCORE_THRESHOLD, symbols, excluded });
    const targets = Object.fromEntries(symbols.map((symbol, i) => [symbol, weights[i]]));
    const result = rebalance(fly, targets, tradePricesAt(t), rules, { isLastDay: false, day: dayContextAt(t) });
    fly = result.account;
    const picks = symbols
      .map((symbol, i) => ({ symbol, score: scores[i], weight: weights[i] }))
      .filter((pick) => pick.weight > 0)
      .sort((a, b) => b.score - a.score || byCode(a.symbol, b.symbol));
    const trades = result.trades.map(({ symbol, side, price, notional, fee }) => ({ symbol, side, price, notional, fee }));
    return { date, rebalanced: true, picks, trades, holdings: holdingsOf(fly, valuation) };
  }

  /** 用于界面预览和确认。不修改状态。 */
  function previewOrder(order) {
    const t = currentDayIndex();
    const { symbol, side, fraction } = order ?? {};
    const result = applyPlayerOrder(player, { symbol, side, fraction }, tradePricesAt(t), rules, {
      isLastDay: isFinished(),
      day: dayContextAt(t),
    });
    if (!result.ok) return { ok: false, reason: result.reason };
    const { price, shares, notional, fee } = result.trade;
    return { ok: true, order: { symbol, side, fraction }, preview: { price, shares, notional, fee } };
  }

  function chooseOrder(order) {
    const result = previewOrder(order);
    if (!result.ok) return result;
    decision = { type: 'order', order: result.order, preview: result.preview };
    return { ok: true };
  }

  function chooseHold() {
    if (isFinished()) return rejectWith(REJECT.LEVEL_ENDED, '关卡已结束，请查看结算');
    decision = { type: 'hold' };
    return { ok: true };
  }

  function setStrategy(profile) {
    const id = profile?.id;
    const risk = profile?.risk ?? 'balanced';
    if (!STRATEGY_IDS.includes(id)) return rejectWith('INVALID_STRATEGY', `未知策略: ${id}`);
    if (!RISK_IDS.includes(risk)) return rejectWith('INVALID_RISK', `未知风险档位: ${risk}`);
    strategyProfile = { id, risk };
    if (decision?.type === 'strategy') decision = null;
    return { ok: true, strategy: { ...strategyProfile } };
  }

  function chooseStrategy() {
    if (isFinished()) return rejectWith(REJECT.LEVEL_ENDED, '关卡已结束，请查看结算');
    const t = currentDayIndex();
    const features = computeFeatures(rowsUpTo(t), t);
    const excluded = suspendedAt(rowsBySymbol, t);
    const weights = buildStrategyTargets({
      features,
      symbols,
      strategy: strategyProfile.id,
      risk: strategyProfile.risk,
      excluded,
    });
    const targets = Object.fromEntries(symbols.map((symbol, index) => [symbol, weights[index]]));
    const preview = rebalance(player, targets, tradePricesAt(t), rules, {
      isLastDay: false,
      day: dayContextAt(t),
    });
    const picks = symbols
      .map((symbol, index) => ({ symbol, weight: weights[index] }))
      .filter((pick) => pick.weight > 0)
      .sort((a, b) => b.weight - a.weight || byCode(a.symbol, b.symbol));
    decision = {
      type: 'strategy',
      strategy: strategyProfile.id,
      risk: strategyProfile.risk,
      targets,
      picks,
      preview: { trades: preview.trades, fee: preview.fee, blocked: preview.blocked },
    };
    return { ok: true, picks };
  }

  function lockAndAdvance() {
    if (isFinished()) return rejectWith(REJECT.LEVEL_ENDED, '关卡已结束，请查看结算');
    if (decision === null) return rejectWith(DECISION_REQUIRED, '请先确认本日操作：买入、卖出或今日不操作');

    const t = currentDayIndex();
    let playerAction = { type: 'hold' };
    if (decision.type === 'order') {
      const result = applyPlayerOrder(player, decision.order, tradePricesAt(t), rules, {
        isLastDay: false,
        day: dayContextAt(t),
      });
      if (!result.ok) return { ok: false, reason: result.reason };
      player = result.account;
      playerAction = { type: 'order', order: decision.order, trade: result.trade };
      executed.push({
        date: dates[t],
        dayIndex: t,
        actor: 'player',
        side: result.trade.side,
        symbol: result.trade.symbol,
        price: result.trade.price,
        fraction: decision.order.fraction,
        notional: result.trade.notional,
        fee: result.trade.fee,
      });
    } else if (decision.type === 'strategy') {
      const result = rebalance(player, decision.targets, tradePricesAt(t), rules, {
        isLastDay: false,
        day: dayContextAt(t),
      });
      player = result.account;
      playerAction = { type: 'strategy', strategy: decision.strategy, risk: decision.risk, trades: result.trades };
      for (const trade of result.trades) {
        executed.push({
          date: dates[t],
          dayIndex: t,
          actor: 'player',
          side: trade.side,
          symbol: trade.symbol,
          price: trade.price,
          notional: trade.notional,
          fee: trade.fee,
        });
      }
    }

    const flyAction = flyStep(t);
    for (const trade of flyAction.trades) {
      executed.push({
        date: dates[t],
        dayIndex: t,
        actor: 'fly',
        side: trade.side,
        symbol: trade.symbol,
        price: trade.price,
        notional: trade.notional,
        fee: trade.fee,
      });
    }

    lastLock = { date: dates[t], dayIndex: t, dayNumber: step + 1, player: playerAction, fly: flyAction };
    recordEquity(valuationPricesAt(t));
    decision = null;
    step += 1;
    if (!isFinished()) {
      const nextDay = startIndex + step;
      player = settledAt(player, nextDay);
      fly = settledAt(fly, nextDay);
    }
    return { ok: true };
  }

  function detailOf(symbol, t) {
    const index = symbols.indexOf(symbol);
    if (index < 0) return null;
    const rows = rowsBySymbol[index];
    const row = rows[t];
    return {
      symbol,
      name: names[symbol] ?? symbol,
      date: row.date,
      tradePrice: tradeOf(row),
      adjClose: row.adjclose,
      raw: { open: row.open, high: row.high, low: row.low, close: row.close },
      recent: (() => {
        const from = Math.max(0, t - RECENT_DAYS + 1);
        return rows.slice(from, t + 1).map((r, offset) => {
          const index = from + offset;
          const factor = basis === 'adjclose' ? r.adjclose / r.close : 1;
          return {
            date: r.date,
            open: r.open * factor,
            high: r.high * factor,
            low: r.low * factor,
            close: tradeOf(r),
            tradePrice: tradeOf(r),
            adjClose: r.adjclose,
            changePct: index > 0 ? r.adjclose / rows[index - 1].adjclose - 1 : null,
            volume: r.volume,
          };
        });
      })(),
    };
  }

  function decisionView() {
    if (decision === null) return null;
    if (decision.type === 'hold') return { type: 'hold' };
    if (decision.type === 'strategy') return { ...decision, preview: decision.preview };
    return { type: 'order', ...decision.order, ...decision.preview };
  }

  /**
   * 终点结算。数字全部来自引擎账户和净值曲线。
   * 每只股票的贡献 = 卖出金额 − 买入金额 + 除权现金零头 + 终点后复权持仓市值（不含手续费）。
   * 各股票贡献之和等于 总资产 − 初始资金 + 手续费。
   */
  function summarize() {
    const playerFinal = playerCurve[playerCurve.length - 1];
    const flyFinal = flyCurve[flyCurve.length - 1];
    const gap = playerFinal - flyFinal;
    return {
      market: entry.market,
      currency,
      priceBasis: basis,
      feeNote: feeNoteOf(rules),
      benchmark: entry.benchmark ?? null,
      equityCurve: {
        dates: dates.slice(startIndex, settleIndex + 1),
        player: [...playerCurve],
        fly: [...flyCurve],
        initialCash,
        currency,
      },
      playerFinal,
      flyFinal,
      gap,
      winner: decideWinner(playerFinal, flyFinal),
      playerReturn: playerFinal / initialCash - 1,
      flyReturn: flyFinal / initialCash - 1,
      playerMaxDrawdown: maxDrawdown(playerCurve),
      flyMaxDrawdown: maxDrawdown(flyCurve),
      playerTradeCount: player.history.length,
      flyTradeCount: fly.history.length,
      playerFees: player.feesPaid,
      flyFees: fly.feesPaid,
      feeRate: rules.feeRate,
      initialCash,
      playerContributions: contributionsOf('player', player),
      flyContributions: contributionsOf('fly', fly),
    };
  }

  /** 截至当前交易日（含）的双方净值序列，不包含未来日期。 */
  function equityCurveView(playerEquity, flyEquity) {
    const end = currentDayIndex();
    const viewDates = dates.slice(startIndex, end + 1);
    if (isFinished()) {
      return {
        dates: viewDates,
        player: [...playerCurve],
        fly: [...flyCurve],
        initialCash,
        currency,
      };
    }
    return {
      dates: viewDates,
      player: [...playerCurve, playerEquity],
      fly: [...flyCurve, flyEquity],
      initialCash,
      currency,
    };
  }

  /** 第 t 天的估值价所在的行，用于首次买入时的复权价。 */
  function valuationAt(symbol, t) {
    return rowsBySymbol[symbols.indexOf(symbol)][t].adjclose;
  }

  /** 按股票汇总一方的成交与终点持仓，按贡献绝对值从大到小排序。 */
  function contributionsOf(actor, account) {
    const endValuation = valuationPricesAt(settleIndex);
    const bySymbol = new Map();
    for (const trade of executed) {
      if (trade.actor !== actor) continue;
      if (!bySymbol.has(trade.symbol)) {
        bySymbol.set(trade.symbol, { symbol: trade.symbol, buys: 0, sells: 0, firstBuy: null });
      }
      const row = bySymbol.get(trade.symbol);
      if (trade.side === 'buy') {
        row.buys += trade.notional;
        row.firstBuy ??= {
          date: trade.date,
          price: trade.price,
          valuationPrice: valuationAt(trade.symbol, trade.dayIndex),
        };
      } else {
        row.sells += trade.notional;
      }
    }
    const cashInLieu = new Map();
    for (const adjustment of account.adjustments ?? []) {
      cashInLieu.set(adjustment.symbol, (cashInLieu.get(adjustment.symbol) ?? 0) + adjustment.cashInLieu);
    }
    return [...bySymbol.values()]
      .map((row) => {
        const endPrice = endValuation[row.symbol];
        const endValue = unitsOf(account, row.symbol) * endPrice;
        return {
          symbol: row.symbol,
          net: row.sells - row.buys + (cashInLieu.get(row.symbol) ?? 0) + endValue,
          buys: row.buys,
          sells: row.sells,
          endShares: account.shares[row.symbol] ?? 0,
          endPrice,
          endValue,
          firstBuy: row.firstBuy,
          changeSinceFirstBuy: row.firstBuy ? endPrice / row.firstBuy.valuationPrice - 1 : null,
        };
      })
      .sort((a, b) => Math.abs(b.net) - Math.abs(a.net) || byCode(a.symbol, b.symbol));
  }

  /** 所选股票最近 60 个交易日的 K 线与买卖点。只包含当前交易日及之前的数据。 */
  function chartView(symbol, t) {
    const index = symbol == null ? -1 : symbols.indexOf(symbol);
    if (index < 0) return null;
    const rows = rowsBySymbol[index];
    const fullPoints = [];
    for (let i = 0; i <= t; i++) {
      const row = rows[i];
      const factor = basis === 'adjclose' ? row.adjclose / row.close : 1;
      fullPoints.push({
        date: dates[i],
        open: row.open * factor,
        high: row.high * factor,
        low: row.low * factor,
        close: tradeOf(row),
        volume: row.volume,
      });
    }
    const chartStart = Math.max(0, t - CHART_LOOKBACK_DAYS + 1);
    const points = fullPoints.slice(chartStart);
    const fullIndicators = computeIndicatorSeries(fullPoints);
    const slice = (values) => values.slice(chartStart);
    const indicators = {
      ma5: slice(fullIndicators.ma5),
      ma20: slice(fullIndicators.ma20),
      volumeMa20: slice(fullIndicators.volumeMa20),
      rsi14: slice(fullIndicators.rsi14),
      macd: {
        dif: slice(fullIndicators.macd.dif),
        dea: slice(fullIndicators.macd.dea),
        hist: slice(fullIndicators.macd.hist),
      },
      bollinger: {
        upper: slice(fullIndicators.bollinger.upper),
        middle: slice(fullIndicators.bollinger.middle),
        lower: slice(fullIndicators.bollinger.lower),
      },
    };
    const markers = executed
      .filter((trade) => trade.symbol === symbol && trade.dayIndex <= t)
      .map(({ date, dayIndex, actor, side, price }) => ({ date, dayIndex, actor, side, price }));
    return { symbol, name: names[symbol] ?? symbol, priceLabel: basis === 'trade_raw' ? '不复权（成交价）' : '复权收盘价', lookbackDays: points.length, points, indicators, markers };
  }

  /**
   * 所选股票在最近一次锁定日的神经激活值。锁定前为 null。
   * 使用锁定日当天的特征做前向计算，与果蝇当日的决策输入相同，不包含当前未锁定的交易日。
   */
  function neuralView(symbol) {
    const index = symbol == null ? -1 : symbols.indexOf(symbol);
    if (lastLock === null || index < 0) return null;
    const d = lastLock.dayIndex;
    const features = computeFeatures(rowsUpTo(d), d);
    const rawFeatures = features[index];
    const inputs = prepareInput(rawFeatures, model);
    const out = forward(inputs, model);
    return {
      symbol,
      date: dates[d],
      inputs,
      rawFeatures,
      featureNames: FEATURE_NAMES,
      weights: {
        W1: model.parameters.W1,
        W2: model.parameters.W2,
        W3: model.parameters.W3,
      },
      a1: out.a1,
      a2: out.a2,
      probs: out.probs,
      score: out.score,
    };
  }

  /**
   * 一手（rules.lotSize 股）买入的费用估算，按当日成交价计算。美股没有整手，返回 null。
   * 用于界面提示"买入一手需要多少钱"。
   */
  function lotQuote(symbol, t) {
    const index = symbol == null ? -1 : symbols.indexOf(symbol);
    if (!rules.lotSize || index < 0) return null;
    const price = tradeOf(rowsBySymbol[index][t]);
    const shares = rules.lotSize;
    const notional = price * shares;
    const fee = feeOf(rules, 'buy', notional, dates[t]);
    return { shares, price, notional, fee, total: notional + fee };
  }

  /**
   * 当前界面所需的全部数据。只包含第 day 天及之前的行情。
   *
   * @param {{ selectedSymbol?: string | null }} [options]
   */
  function getView({ selectedSymbol = null } = {}) {
    const t = currentDayIndex();
    const valuation = valuationPricesAt(t);
    const playerEquity = equity(player, valuation);
    const flyEquity = equity(fly, valuation);
    const gap = playerEquity - flyEquity;
    const context = dayContextAt(t);
    const stocks = symbols.map((symbol, i) => {
      const rows = rowsBySymbol[i];
      const adjClose = rows[t].adjclose;
      const tradePrice = tradeOf(rows[t]);
      return {
        symbol,
        name: names[symbol] ?? symbol,
        tradePrice,
        adjClose,
        changePct: adjClose / rows[t - 1].adjclose - 1,
        status: tradeStatusOf(rules, context, symbol, tradePrice),
        playerShares: player.shares[symbol] ?? 0,
        playerWeight: (unitsOf(player, symbol) * adjClose) / playerEquity,
        flyShares: fly.shares[symbol] ?? 0,
        flyWeight: (unitsOf(fly, symbol) * adjClose) / flyEquity,
      };
    });

    return {
      scenarioTitle: entry.title,
      market: entry.market,
      currency,
      priceBasis: basis,
      lotSize: rules.lotSize ?? null,
      levelNumber: levelIndex + 1,
      levelCount: entry.levels.length,
      dayNumber: Math.min(step + 1, LEVEL_DAYS),
      dayTotal: LEVEL_DAYS,
      date: dates[t],
      finished: isFinished(),
      initialCash,
      scoreboard: {
        playerEquity,
        flyEquity,
        gap,
        leader: gap > 0 ? 'player' : gap < 0 ? 'fly' : 'tie',
      },
      stocks,
      selected: detailOf(selectedSymbol, t),
      chart: chartView(selectedSymbol, t),
      equityCurve: equityCurveView(playerEquity, flyEquity),
      neural: neuralView(selectedSymbol),
      lotCost: lotQuote(selectedSymbol, t),
      decision: decisionView(),
      strategy: { ...strategyProfile },
      canLock: !isFinished() && decision !== null,
      lastLock,
      log: executed
        .slice(-LOG_LIMIT)
        .map((item, order) => ({ item, order }))
        .sort((a, b) => b.item.dayIndex - a.item.dayIndex || a.order - b.order)
        .map(({ item }) => item),
      summary: isFinished() ? summarize() : null,
    };
  }

  return { getView, previewOrder, chooseOrder, chooseHold, setStrategy, chooseStrategy, lockAndAdvance };
}

/**
 * 场景数据的规则字段必须与引擎规则一致。不一致时抛错，避免用错误的规则计算。
 * 数据中没有的字段不检查（美股的 lot_size 为 null）。
 */
function assertRulesMatchData(dataRules, rules) {
  if (!dataRules) return;
  if (dataRules.fee_rate !== rules.feeRate) {
    throw new Error(`场景费率 ${dataRules.fee_rate} 与引擎费率 ${rules.feeRate} 不一致`);
  }
  if (typeof dataRules.t_plus_one === 'boolean' && dataRules.t_plus_one !== rules.tPlusOne) {
    throw new Error(`场景的 T+1 设置 ${dataRules.t_plus_one} 与引擎规则不一致`);
  }
  if (dataRules.lot_size != null && dataRules.lot_size !== rules.lotSize) {
    throw new Error(`场景的整手 ${dataRules.lot_size} 与引擎规则 ${rules.lotSize} 不一致`);
  }
  if (dataRules.priceBasis !== undefined && dataRules.priceBasis !== rules.priceBasis) {
    throw new Error(`场景的价格口径 ${dataRules.priceBasis} 与引擎规则 ${rules.priceBasis} 不一致`);
  }
}

function percentText(rate) {
  return `${Number((rate * 100).toFixed(2))}%`;
}

function byCode(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function requireVector(value, length, name) {
  if (!Array.isArray(value) || value.length !== length || !value.every(Number.isFinite)) {
    throw new Error(`${name} 应为长度 ${length} 的有限数数组`);
  }
}

function requireMatrix(value, rows, cols, name) {
  if (!Array.isArray(value) || value.length !== rows || value.some((row) => !Array.isArray(row) || row.length !== cols)) {
    throw new Error(`${name} 应为 ${rows}×${cols} 矩阵`);
  }
  if (!value.every((row) => row.every(Number.isFinite))) {
    throw new Error(`${name} 含非有限数`);
  }
}
