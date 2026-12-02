/**
 * 交易引擎：账户、调仓、玩家下单、净值与最大回撤。
 *
 * 所有函数都是纯函数：不修改传入的账户，而是返回新账户。
 * 市场规则由 rules 参数传入：美股用 US_RULES，A 股用 CN_RULES（地狱版）。两者共用同一套 rebalance 与 applyPlayerOrder。
 *
 * 价格口径由 rules.priceBasis 决定：
 *   'adjclose'   美股。成交、整手、估值都用 prices（即 adjclose）。
 *   'trade_raw'  A 股。成交、整手、最低佣金、涨跌停基准用 prices（即不复权收盘价 series.close）；
 *                估值与持仓市值用 day.adjclose（后复权价 series.adjclose）。未提供 day.adjclose 时估值与成交同价。
 *
 * A 股持股有两套计数：
 *   account.shares[s]  不复权整数股。成交、可卖数量、整手都以它计算。
 *   account.units[s]   后复权口径持股数。估值 = units × adjclose。买入增加 股数 × (成交价 ÷ 估值价)，卖出减少同样的量。
 *                      美股下 units 恒等于 shares。
 * 除权结算（settleExDates）：持仓的复权因子 factor = adjclose ÷ close 相对上次结算时的因子，变化超过
 *   EX_TOLERANCE_YUAN ÷ adjclose 时视为除权日（复权价精确到分，日间的小幅波动不触发）。结算时：
 *     精确股数 = units × 当日 factor
 *     不复权股数 = floor(精确股数)，只取整数，不按整手取整
 *     零头 = 精确股数 − 不复权股数，按当日不复权收盘价以现金结算，计入 cash，并记入 account.adjustments
 *     units 重置为 不复权股数 × (成交价 ÷ 估值价)
 *   结算前后持仓估值与现金之和不变，因此无交易时持仓估值的日收益等于后复权收益。
 *   局限：复权价精确到分，精确股数有约 股数 × 0.005 ÷ 复权价 的误差，不复权股数可能与交易所的结果相差 1 股。
 *   这一误差只改变股数与零头现金的划分，估值不受影响。
 * 费用约定：每边成交额 × 费率，买入额和卖出额各计一次。这是用户决定，覆盖交接文档 6.2 的"差额之和除以 2"。
 * scripts/validate_fly_trader.py 仍是旧的半费约定，它的结果与本引擎不可直接比较。
 *
 * A 股规则需要的当日信息通过 options.day 传入：
 *   day.date          'YYYY-MM-DD'。T+1 记账与印花税税率按它取值。
 *   day.prevClose     股票代码 → 前一交易日的不复权收盘价。普通交易日的涨跌停基准。
 *   day.prevAdjclose  股票代码 → 前一交易日的后复权收盘价。除权日的涨跌停基准与除权识别用。提供 day.adjclose 时必需。
 *   day.adjclose      股票代码 → 当日后复权收盘价，用于估值与除权识别。
 *   day.suspended     股票代码 → true 表示当日停牌（价格应已用前值填充）。
 *   day.st            股票代码 → true 表示 ST，涨跌幅 5%。
 *   day.board         股票代码 → 板块覆盖（'main' | 'chinext' | 'star'），默认按代码前缀判断。
 *   day.noPriceLimit  股票代码 → true 表示不设涨跌幅。待核实的接口，例如新股上市首 5 日，引擎本身不判断该规则。
 * A 股的 prices 与 prevClose 都是不复权价。未提供 day.adjclose 时估值与成交同价（视为无复权），涨跌停基准取 prevClose。
 * 涨跌停基准与涨跌停价的计算见 priceLimitBand。
 */

/**
 * @typedef {{ symbol: string, side: 'buy' | 'sell', shares: number, price: number, notional: number, fee: number, date: string | null }} Trade
 * @typedef {{
 *   date: string, symbol: string, factorBefore: number, factorAfter: number, sharesBefore: number,
 *   exactShares: number, sharesAfter: number, fractionShares: number, cashInLieu: number,
 *   tradePrice: number, valuationPrice: number,
 * }} Adjustment
 * @typedef {{
 *   cash: number, shares: Record<string, number>, units: Record<string, number>, factorRef: Record<string, number>,
 *   adjustments: Adjustment[], history: Trade[], feesPaid: number,
 * }} Account
 *   units、factorRef、adjustments 在首次成交后创建。缺少它们的账户按无复权处理（units 等于 shares）。
 */

/** 美股规则：单边手续费 0.1%，允许小数股，无 T+1，无涨跌停。 */
export const US_RULES = Object.freeze({
  market: 'US',
  priceBasis: 'adjclose',
  feeRate: 0.001,
  allowFractionalShares: true,
  tPlusOne: false,
  priceLimit: null,
});

/**
 * A 股规则（地狱版）。以下数值是假设，"待核实"的部分需在提交前对照交易所与券商公告核对。
 * 每笔费用 = feeRate × 成交额 + max(commissionRate × 成交额, commissionMin) + 印花税（卖出，税率见 stampDutyRate）。
 * 过户费忽略。
 */
export const CN_RULES = Object.freeze({
  market: 'CN',
  priceBasis: 'trade_raw',
  feeRate: 0,
  commissionRate: 0.00025, // 待核实：佣金万 2.5，买卖双边
  commissionMin: 5, // 待核实：每笔佣金最低 5 元
  stampDutyRate, // 待核实：印花税按日期取值，卖出收取
  allowFractionalShares: false,
  lotSize: 100, // 待核实：科创板买入为 200 股起，本版统一按 100 股整数倍
  tPlusOne: true,
  // 待核实：ST 在创业板、科创板的幅度。新股首 5 日不设涨跌幅未实现，仅提供 day.noPriceLimit 入口。
  priceLimit: Object.freeze({ main: 0.1, chinext: 0.2, star: 0.2, st: 0.05 }),
  pendingVerification: Object.freeze([
    '印花税历史节点（已对照财政部/税务总局公告核实）：2008-04-24 至 2008-09-18 双边 0.1%，2008-09-19 起卖方单边 0.1%，2023-08-28 起卖方单边 0.05%（公告 2023 年第 39 号）。2008-04-24 前 0.3% 未纳入，不影响 2015/2020/2024 场景。',
    '佣金：万 2.5，每笔最低 5 元，买卖双边（券商常见费率假设，待核实）。',
    '涨跌幅（创业板节点已核实）：主板 10%，创业板与科创板 20%，ST 5%。创业板 20% 实际自 2020-08-24 注册制实施起生效，此前为 10%（2015 与 2020 场景均在其前，本版统一按 20% 近似）；ST 在创业板与科创板的幅度待核实。',
    '新股首 5 日不设涨跌幅：未实现。调用方可用 day.noPriceLimit 标记个别股票。',
    '科创板买入 200 股起：未实现，当前统一按 100 股整数倍。',
    '过户费：忽略。',
    '停牌：由调用方按交易日传入 day.suspended（来源为新浪日线缺行）。',
    '涨跌停基准：普通交易日用前一交易日不复权收盘价（用户确认）。除权日用前一交易日后复权价 ÷ 当日复权因子（用户于 2026-11-29 确认方案 a，不使用未来数据）。交易所以除权除息参考价为基准，本版近似与之的差异待核实。',
  ]),
});

/** 玩家下单可选的比例。 */
export const ORDER_FRACTIONS = Object.freeze([0.25, 0.5, 1]);

/** 订单或调仓被拒绝（或某笔计划成交被跳过）时的原因代码。 */
export const REJECT = Object.freeze({
  INVALID_SIDE: 'INVALID_SIDE',
  INVALID_FRACTION: 'INVALID_FRACTION',
  INVALID_PRICE: 'INVALID_PRICE',
  INSUFFICIENT_CASH: 'INSUFFICIENT_CASH',
  NO_POSITION: 'NO_POSITION',
  LEVEL_ENDED: 'LEVEL_ENDED',
  SUSPENDED: 'SUSPENDED',
  LIMIT_UP: 'LIMIT_UP',
  LIMIT_DOWN: 'LIMIT_DOWN',
  T_PLUS_ONE: 'T_PLUS_ONE',
  LOT_SIZE: 'LOT_SIZE',
});

// 费用固定点迭代的收敛阈值（美元）和最大迭代次数。压缩系数不超过费率，正常情况下几步即收敛。
const FEE_TOLERANCE = 1e-9;
const MAX_FEE_ITERATIONS = 50;
// 调仓后现金低于 -1e-6 视为错误，高于它的浮点误差在之后被清零。
const CASH_TOLERANCE = 1e-6;
// 目标权重和允许的浮点误差。
const WEIGHT_TOLERANCE = 1e-9;
// 成交金额不超过该值（美元）视为空成交（避免浮点残差产生空成交）。
const DUST = 1e-9;
// 股数低于该值视为清零（避免卖出全部后留下浮点残差）。
const SHARE_EPS = 1e-9;
// 整手取整时加一个小量，避免 299.9999999 被向下取整成 200 股。
const LOT_EPS = 1e-9;
// 除权结算：精确股数向下取整时加的小量，避免 1299.9999999999998 被取成 1299。
const SHARE_FLOOR_EPS = 1e-9;
/**
 * 除权识别阈值（元）：复权因子相对上次结算的变化超过 EX_TOLERANCE_YUAN ÷ 复权价，才视为除权。
 * 复权价精确到分，两次取整造成的因子误差不超过 0.01 ÷ 复权价，0.02 留有一倍余量。
 */
export const EX_TOLERANCE_YUAN = 0.02;
const PRICE_BASES = new Set(['adjclose', 'trade_raw']);

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BOARDS = new Set(['main', 'chinext', 'star']);
const BOARD_BY_PREFIX = new Map([
  ['600', 'main'],
  ['601', 'main'],
  ['603', 'main'],
  ['605', 'main'],
  ['000', 'main'],
  ['001', 'main'],
  ['002', 'main'],
  ['003', 'main'],
  ['300', 'chinext'],
  ['301', 'chinext'],
  ['688', 'star'],
  ['689', 'star'],
]);
const STAMP_BOTH_SIDES = Object.freeze({ buy: 0.001, sell: 0.001 });
const STAMP_SELL_ONLY_0_1 = Object.freeze({ buy: 0, sell: 0.001 });
const STAMP_SELL_ONLY_0_05 = Object.freeze({ buy: 0, sell: 0.0005 });

/**
 * 证券交易印花税率（待核实）。返回买入与卖出两侧的税率。
 * 假设：2008-09-19 前双边 0.1%；2008-09-19 起仅卖方 0.1%；2023-08-28 起仅卖方 0.05%。
 *
 * @param {string} date 'YYYY-MM-DD'
 * @returns {{ buy: number, sell: number }}
 */
export function stampDutyRate(date) {
  assertDateString(date);
  if (date < '2008-09-19') return STAMP_BOTH_SIDES;
  if (date < '2023-08-28') return STAMP_SELL_ONLY_0_1;
  return STAMP_SELL_ONLY_0_05;
}

/**
 * 按代码前缀判断 A 股板块：主板、创业板或科创板。无法识别的代码抛错，不默认归入某个板块。
 *
 * @param {string} symbol 6 位数字代码
 * @returns {'main' | 'chinext' | 'star'}
 */
export function boardOf(symbol) {
  if (typeof symbol === 'string' && /^\d{6}$/.test(symbol)) {
    const board = BOARD_BY_PREFIX.get(symbol.slice(0, 3));
    if (board) return board;
  }
  throw new RangeError(`无法识别 A 股板块（需为主板、创业板或科创板的 6 位代码）: ${symbol}`);
}

/**
 * @param {number} initialCash 初始现金，必须为正数
 * @returns {Account} 空仓账户
 */
export function createAccount(initialCash) {
  if (!Number.isFinite(initialCash) || initialCash <= 0) {
    throw new RangeError(`初始资金必须为正数: ${initialCash}`);
  }
  return { cash: initialCash, shares: {}, history: [], feesPaid: 0 };
}

/**
 * 总资产 = 现金 + 持仓市值。持仓股票缺少有效价格时抛错，不以 0 估值。
 *
 * @param {Account} account
 * @param {Record<string, number>} prices 股票代码 → 收盘价
 * @returns {number}
 */
export function equity(account, prices) {
  return valueOf(account, (symbol) => requirePrice(prices, symbol));
}

/** 现金加持仓市值，priceOf(symbol) 给出该股票的估值价。 */
function valueOf(account, priceOf) {
  let total = account.cash;
  for (const symbol of Object.keys(account.shares)) {
    total += unitsOf(account, symbol) * priceOf(symbol);
  }
  return total;
}

/** 后复权持股数。没有 units 字段的旧账户按不复权股数计（无复权）。 */
function unitsOf(account, symbol) {
  if (account.units === undefined) return account.shares[symbol] ?? 0;
  if (account.units[symbol] !== undefined) return account.units[symbol];
  if ((account.shares[symbol] ?? 0) > 0) throw new RangeError(`${symbol} 缺少后复权持股数（units）`);
  return 0;
}

function unitsMap(account) {
  return account.units === undefined ? { ...account.shares } : { ...account.units };
}

/** 计算用的可变副本：不复权股数、后复权持股数、建仓因子。 */
function bookOf(account) {
  return { shares: { ...account.shares }, units: unitsMap(account), factorRef: { ...(account.factorRef ?? {}) } };
}

/**
 * 按目标权重调仓（果蝇使用）。美股与 A 股共用此函数。
 *
 * 1. 按预算 B 算出各股目标金额 = 权重 × B，与当前持仓金额之差即计划成交额。
 *    预算 B = 调仓前总资产 − 线性费用估计，用固定点迭代求解。
 * 2. 先卖后买。卖出所得计入现金，买入额不超过可用现金（含费用）。
 *    A 股下：停牌、跌停不能卖，涨停不能买；卖出受 T+1 限制；数量按整手向下取整；不足一手的部分不成交，留作现金。
 * 3. 手续费按实际成交额计算（见 feeOf），计入账户现金与 feesPaid。
 *
 * 美股规则下没有上述限制，结果与每边 0.1% 的固定点解一致。
 *
 * options.isLastDay 为 true（关卡终点）时不交易，原样返回账户。
 *
 * @param {Account} account
 * @param {Record<string, number>} targets 股票代码 → 目标权重，非负，和不超过 1。未列出的股票目标为 0。
 * @param {Record<string, number>} prices 股票代码 → 成交价（美股为 adjclose，A 股为不复权收盘价）。持仓与目标股票都必须有有效价格。
 * @param {object} rules 市场规则，见 US_RULES 与 CN_RULES
 * @param {{ isLastDay?: boolean, day?: object }} [options] day 见文件头注释，A 股规则必须提供
 * @returns {{ account: Account, trades: Trade[], fee: number, blocked: Array<{ symbol: string, side: 'buy' | 'sell', code: string }>, adjustments: Adjustment[] }}
 *   blocked 列出计划中未成交的买卖及原因代码。adjustments 为调仓前除权结算的记录。
 */
export function rebalance(account, targets, prices, rules, options = {}) {
  assertRules(rules);
  if (options.isLastDay) {
    return { account, trades: [], fee: 0, blocked: [], adjustments: [] };
  }

  const day = options.day ?? null;
  const weights = normalizeTargets(targets);
  const symbols = [...new Set([...Object.keys(account.shares), ...Object.keys(weights)])];
  const date = dayDate(rules, day, symbols);
  const settled = settleExDates(account, prices, rules, { day, date });
  const base = settled.account;
  const valuationOf = valuationFn(rules, prices, day);
  const equityNow = valueOf(base, valuationOf);
  const unitPrice = {};
  const valueNow = {};
  for (const symbol of symbols) {
    unitPrice[symbol] = requirePrice(prices, symbol);
    valueNow[symbol] = unitsOf(base, symbol) * valuationOf(symbol);
  }

  const budget = solveBudget(symbols, weights, valueNow, equityNow, rules, date);
  const plan = planRebalance(symbols, weights, valueNow, budget);

  const executed = new Map();
  const blocked = [];
  let cash = base.cash;

  // 先卖：卖出所得计入现金，之后才能用于买入。
  for (const symbol of symbols) {
    if (plan.delta[symbol] >= -DUST) continue;
    const price = unitPrice[symbol];
    const block = tradeBlock(rules, day, symbol, price, 'sell');
    if (block) {
      blocked.push({ symbol, side: 'sell', code: block });
      continue;
    }
    const held = base.shares[symbol] ?? 0;
    const sellable = sellableShares(rules, base, date, symbol);
    const liquidate = (weights[symbol] ?? 0) === 0;
    const wanted = liquidate ? Infinity : -plan.delta[symbol] / price;
    const quantity = sellQuantity(rules, held, sellable, wanted);
    if (quantity <= 0) {
      blocked.push({ symbol, side: 'sell', code: sellable <= 0 ? REJECT.T_PLUS_ONE : REJECT.LOT_SIZE });
      continue;
    }
    const notional = quantity * price;
    const fee = feeOf(rules, 'sell', notional, date);
    cash += notional - fee;
    executed.set(symbol, { symbol, side: 'sell', shares: quantity, price, notional, fee, date });
  }

  // 后买：买入额不超过卖出之后的可用现金。
  for (const symbol of symbols) {
    if (plan.delta[symbol] <= DUST) continue;
    const price = unitPrice[symbol];
    const block = tradeBlock(rules, day, symbol, price, 'buy');
    if (block) {
      blocked.push({ symbol, side: 'buy', code: block });
      continue;
    }
    const affordable = Math.min(plan.delta[symbol], maxBuyNotional(rules, date, cash));
    const quantity = lotFloor(rules, affordable / price);
    if (quantity <= 0) {
      if (affordable > DUST) blocked.push({ symbol, side: 'buy', code: REJECT.LOT_SIZE });
      continue;
    }
    const notional = quantity * price;
    if (notional <= DUST) continue;
    const fee = feeOf(rules, 'buy', notional, date);
    cash -= notional + fee;
    executed.set(symbol, { symbol, side: 'buy', shares: quantity, price, notional, fee, date });
  }

  if (cash < -CASH_TOLERANCE) {
    throw new Error(`调仓后现金为负: ${cash}`);
  }

  const trades = symbols.filter((symbol) => executed.has(symbol)).map((symbol) => executed.get(symbol));
  const book = bookOf(base);
  let fee = 0;
  for (const trade of trades) {
    applyTrade(book, trade, valuationOf(trade.symbol));
    fee += trade.fee;
  }

  return {
    account: {
      cash: Math.max(cash, 0),
      shares: book.shares,
      units: book.units,
      factorRef: book.factorRef,
      adjustments: base.adjustments ?? [],
      history: [...(base.history ?? []), ...trades],
      feesPaid: (base.feesPaid ?? 0) + fee,
    },
    trades,
    fee,
    blocked,
    adjustments: settled.adjustments,
  };
}

/**
 * 玩家下单。买入或卖出按可用现金或当前持仓的 25%、50%、100% 操作，按当日收盘价成交。
 *
 * 买入：支出 = 现金 × 比例。成交金额与费用之和不超过支出。美股下成交金额 = 支出 ÷ (1 + 费率)。
 *   A 股下成交金额按整手向下取整，不足一手的部分留作现金。
 * 卖出：数量 = 持仓 × 比例。A 股下不超过可卖数量（T+1）并按整手向下取整。现金增加 = 成交金额 − 手续费。
 *
 * 无法执行的订单返回 { ok: false, reason }，账户保持不变。
 *
 * @param {Account} account
 * @param {{ symbol: string, side: 'buy' | 'sell', fraction: number }} order fraction 只能是 0.25、0.5 或 1
 * @param {Record<string, number>} prices 股票代码 → 成交价（美股为 adjclose，A 股为不复权收盘价）
 * @param {object} rules 市场规则，见 US_RULES 与 CN_RULES
 * @param {{ isLastDay?: boolean, day?: object }} [options] isLastDay 为 true 时拒绝所有订单。day 见文件头注释。
 * @returns {{ ok: true, account: Account, trade: Trade } | { ok: false, account: Account, reason: { code: string, message: string } }}
 */
export function applyPlayerOrder(account, order, prices, rules, options = {}) {
  assertRules(rules);
  const { symbol, side, fraction } = order ?? {};

  if (options.isLastDay) {
    return reject(account, REJECT.LEVEL_ENDED, '关卡终点不再交易，请查看结算');
  }
  if (side !== 'buy' && side !== 'sell') {
    return reject(account, REJECT.INVALID_SIDE, `操作只能是买入或卖出: ${side}`);
  }
  if (!ORDER_FRACTIONS.includes(fraction)) {
    return reject(account, REJECT.INVALID_FRACTION, `比例只能是 25%、50% 或 100%: ${fraction}`);
  }
  const price = priceOf(prices, symbol);
  if (!isValidPrice(price)) {
    return reject(account, REJECT.INVALID_PRICE, `${symbol} 的价格缺失或无效: ${price}`);
  }
  const day = options.day ?? null;
  const date = dayDate(rules, day, [symbol]);
  const base = settleExDates(account, prices, rules, { day, date, symbols: [symbol] }).account;
  const valuation = valuationFn(rules, prices, day)(symbol);

  if (side === 'buy') {
    if (!(base.cash > 0)) {
      return reject(account, REJECT.INSUFFICIENT_CASH, '现金不足，无法买入');
    }
    const block = tradeBlock(rules, day, symbol, price, 'buy');
    if (block) return reject(account, block, blockMessage(block, symbol));

    const spend = base.cash * fraction;
    const quantity = lotFloor(rules, maxBuyNotional(rules, date, spend) / price);
    if (!(quantity > 0)) {
      return reject(account, REJECT.LOT_SIZE, `${symbol} 可买金额不足 1 手（${rules.lotSize} 股）`);
    }
    const notional = quantity * price;
    const fee = feeOf(rules, 'buy', notional, date);
    const leftover = spend - notional - fee;
    // 有剩余（不足一手或佣金下限造成的差额）时只扣实际成本。无剩余时扣整笔支出，避免浮点残差。
    const cash = base.cash - (leftover > DUST ? notional + fee : spend);
    const trade = { symbol, side, shares: quantity, price, notional, fee, date };
    const book = bookOf(base);
    applyTrade(book, trade, valuation);
    return accept(
      {
        ...base,
        cash,
        shares: book.shares,
        units: book.units,
        factorRef: book.factorRef,
        adjustments: base.adjustments ?? [],
        history: [...(base.history ?? []), trade],
        feesPaid: (base.feesPaid ?? 0) + fee,
      },
      trade,
    );
  }

  const held = base.shares[symbol] ?? 0;
  if (!(held > 0)) {
    return reject(account, REJECT.NO_POSITION, `${symbol} 没有持仓，无法卖出`);
  }
  const block = tradeBlock(rules, day, symbol, price, 'sell');
  if (block) return reject(account, block, blockMessage(block, symbol));
  const sellable = sellableShares(rules, base, date, symbol);
  if (!(sellable > 0)) {
    return reject(account, REJECT.T_PLUS_ONE, `${symbol} 当日买入的股份当日不能卖出`);
  }
  const wanted = fraction === 1 ? held : held * fraction;
  const quantity = sellQuantity(rules, held, sellable, wanted);
  if (!(quantity > 0)) {
    return reject(account, REJECT.LOT_SIZE, `${symbol} 卖出数量不足 1 手（${rules.lotSize} 股）`);
  }
  const notional = quantity * price;
  const fee = feeOf(rules, 'sell', notional, date);
  const trade = { symbol, side, shares: quantity, price, notional, fee, date };
  const book = bookOf(base);
  applyTrade(book, trade, valuation);
  return accept(
    {
      ...base,
      cash: base.cash + notional - fee,
      shares: book.shares,
      units: book.units,
      factorRef: book.factorRef,
      adjustments: base.adjustments ?? [],
      history: [...(base.history ?? []), trade],
      feesPaid: (base.feesPaid ?? 0) + fee,
    },
    trade,
  );
}

/**
 * 把一笔成交计入持仓（修改 book，book 由 bookOf 创建）。
 * 不复权股数增减 trade.shares；后复权持股数增减 trade.shares × (成交价 ÷ 估值价)。
 * 新建仓位时记录当前复权因子，作为除权识别的基准。清仓时删除该股票的全部记录。
 *
 * @param {{ shares: Record<string, number>, units: Record<string, number>, factorRef: Record<string, number> }} book
 * @param {Trade} trade
 * @param {number} valuationPrice 当日估值价
 */
function applyTrade(book, trade, valuationPrice) {
  const { symbol } = trade;
  const sign = trade.side === 'buy' ? 1 : -1;
  const nextShares = (book.shares[symbol] ?? 0) + sign * trade.shares;
  if (nextShares > SHARE_EPS) {
    const nextUnits = (book.units[symbol] ?? 0) + sign * trade.shares * (trade.price / valuationPrice);
    book.shares[symbol] = nextShares;
    book.units[symbol] = Math.max(nextUnits, 0);
    book.factorRef[symbol] ??= valuationPrice / trade.price;
  } else {
    delete book.shares[symbol];
    delete book.units[symbol];
    delete book.factorRef[symbol];
  }
}

/**
 * 可卖数量。整手向下取整；若卖出量覆盖全部持仓，且全部持仓可卖，则允许卖出不足一手的零股（清仓）。
 * wanted 为 Infinity 表示清仓。
 */
function sellQuantity(rules, held, sellable, wanted) {
  const cap = Math.min(wanted, sellable);
  if (sellable >= held - SHARE_EPS && cap >= held - SHARE_EPS) return sellable;
  return lotFloor(rules, cap);
}

/** 估值价函数。trade_raw 且提供 day.adjclose 时用后复权价，否则与成交价相同（无复权）。 */
function valuationFn(rules, prices, day) {
  const useAdjclose = rules.priceBasis === 'trade_raw' && day?.adjclose != null;
  return (symbol) => (useAdjclose ? requirePrice(day.adjclose, symbol) : requirePrice(prices, symbol));
}

/**
 * 除权结算（见文件头）。对 options.symbols（缺省为全部持仓）检查复权因子是否发生除权，有则换算为不复权整数股。
 * 美股规则（priceBasis adjclose）不做除权结算，原样返回。
 *
 * 复权因子 = 后复权价 ÷ 不复权收盘价。只有相对上次结算时的因子变化超过 EX_TOLERANCE_YUAN ÷ 后复权价才结算。
 * 结算后 factorRef 记为当日因子。未提供 day.adjclose 时因子视为 1；若仓位已按其他因子记账，抛错，不静默估值。
 *
 * @param {Account} account
 * @param {Record<string, number>} prices 不复权收盘价（成交价）
 * @param {object} rules 市场规则
 * @param {{ day?: object, date?: string, symbols?: string[] }} [options]
 * @returns {{ account: Account, adjustments: Adjustment[] }} adjustments 为本次新增的记录，account.adjustments 为全部记录
 */
export function settleExDates(account, prices, rules, options = {}) {
  assertRules(rules);
  if (rules.priceBasis === 'adjclose') return { account, adjustments: [] };

  const day = options.day ?? null;
  const hasAdjclose = day?.adjclose != null;
  const date = options.date ?? dayDate(rules, day, Object.keys(account.shares));
  const symbols = options.symbols ?? Object.keys(account.shares);
  const next = {
    ...account,
    shares: { ...account.shares },
    units: unitsMap(account),
    factorRef: { ...(account.factorRef ?? {}) },
    adjustments: [...(account.adjustments ?? [])],
  };
  const fresh = [];

  for (const symbol of symbols) {
    if (!(next.shares[symbol] > 0)) continue;
    const tradePrice = requirePrice(prices, symbol);
    const ref = next.factorRef[symbol];
    if (!hasAdjclose) {
      if (ref !== undefined && Math.abs(ref - 1) > 1e-12) {
        throw new RangeError(`${symbol} 已按后复权价记账，本次 day 缺少 adjclose`);
      }
      next.factorRef[symbol] = 1;
      continue;
    }
    const valuationPrice = requirePrice(day.adjclose, symbol);
    const factor = valuationPrice / tradePrice;
    if (ref === undefined) {
      next.factorRef[symbol] = factor;
      continue;
    }
    if (Math.abs(factor / ref - 1) <= EX_TOLERANCE_YUAN / valuationPrice) continue;

    const sharesBefore = next.shares[symbol];
    const exactShares = next.units[symbol] * factor;
    const sharesAfter = Math.floor(exactShares + SHARE_FLOOR_EPS);
    const fractionShares = Math.max(0, exactShares - sharesAfter);
    const cashInLieu = fractionShares * tradePrice;
    next.cash += cashInLieu;
    const record = {
      date,
      symbol,
      factorBefore: ref,
      factorAfter: factor,
      sharesBefore,
      exactShares,
      sharesAfter,
      fractionShares,
      cashInLieu,
      tradePrice,
      valuationPrice,
    };
    fresh.push(record);
    next.adjustments.push(record);
    if (sharesAfter > 0) {
      next.shares[symbol] = sharesAfter;
      next.units[symbol] = sharesAfter * (tradePrice / valuationPrice);
      next.factorRef[symbol] = factor;
    } else {
      delete next.shares[symbol];
      delete next.units[symbol];
      delete next.factorRef[symbol];
    }
  }
  return { account: next, adjustments: fresh };
}

/**
 * 最大回撤：净值相对历史最高点的最大跌幅。返回值不大于 0，例如 -0.135 表示回撤 13.5%。
 * 空序列返回 0。
 *
 * @param {number[]} equityCurve 按时间顺序排列的总资产
 * @returns {number}
 */
export function maxDrawdown(equityCurve) {
  let peak = -Infinity;
  let worst = 0;
  for (const value of equityCurve) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`净值无效: ${value}`);
    }
    peak = Math.max(peak, value);
    worst = Math.min(worst, value / peak - 1);
  }
  return worst;
}

/**
 * 给定预算，计算各标的计划成交额（目标金额 − 当前金额）以及买入、卖出两侧的计划成交额合计。
 */
function planRebalance(symbols, weights, current, budget) {
  const delta = {};
  let buyNotional = 0;
  let sellNotional = 0;
  for (const symbol of symbols) {
    const change = (weights[symbol] ?? 0) * budget - current[symbol];
    delta[symbol] = change;
    if (change > 0) buyNotional += change;
    else sellNotional -= change;
  }
  return { delta, buyNotional, sellNotional };
}

/**
 * 固定点迭代求预算 B：B = 调仓前总资产 − (买入费率 × 买入额 + 卖出费率 × 卖出额)。
 * 线性费用估计不含佣金下限，佣金下限与整手造成的差额在执行阶段由现金约束处理。
 */
function solveBudget(symbols, weights, current, equityNow, rules, date) {
  const buyRate = linearRate(rules, 'buy', date);
  const sellRate = linearRate(rules, 'sell', date);
  let budget = equityNow;
  for (let i = 0; i < MAX_FEE_ITERATIONS; i++) {
    const { buyNotional, sellNotional } = planRebalance(symbols, weights, current, budget);
    const next = equityNow - (buyRate * buyNotional + sellRate * sellNotional);
    const change = Math.abs(next - budget);
    budget = next;
    if (change < FEE_TOLERANCE) return budget;
  }
  throw new Error(`手续费迭代未在 ${MAX_FEE_ITERATIONS} 次内收敛`);
}

function normalizeTargets(targets) {
  const weights = {};
  let sum = 0;
  for (const [symbol, weight] of Object.entries(targets ?? {})) {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`${symbol} 的目标权重无效: ${weight}`);
    }
    if (weight > 0) {
      weights[symbol] = weight;
      sum += weight;
    }
  }
  if (sum > 1 + WEIGHT_TOLERANCE) {
    throw new RangeError(`目标权重和为 ${sum}，超过 1`);
  }
  return weights;
}

/**
 * 单笔成交的费用。佣金有下限时取较大者，印花税只在卖出时按日期税率收取。
 * 美股规则下只有 feeRate，结果与 feeRate × 成交额 一致。
 */
export function feeOf(rules, side, notional, date) {
  return rules.feeRate * notional + commissionOf(rules, notional) + stampRate(rules, side, date) * notional;
}

function commissionOf(rules, notional) {
  const proportional = (rules.commissionRate ?? 0) * notional;
  return rules.commissionMin ? Math.max(proportional, rules.commissionMin) : proportional;
}

function stampRate(rules, side, date) {
  if (typeof rules.stampDutyRate !== 'function') return 0;
  return rules.stampDutyRate(date)[side];
}

/** 线性费用估计用的比例费率（不含佣金下限）。 */
function linearRate(rules, side, date) {
  return rules.feeRate + (rules.commissionRate ?? 0) + stampRate(rules, side, date);
}

/**
 * 买入时，成交金额 n 满足 n + 费用(n) ≤ cash 的最大值。
 * 费用(n) = feeRate·n + max(commissionRate·n, commissionMin) + 买入印花税·n。
 * 佣金达到下限前，n = cash ÷ (1 + 比例费率之和)；否则 n = (cash − commissionMin) ÷ (1 + 其余比例费率)。
 */
function maxBuyNotional(rules, date, cash) {
  if (!(cash > 0)) return 0;
  const proportional = rules.feeRate + stampRate(rules, 'buy', date);
  const commissionRate = rules.commissionRate ?? 0;
  const commissionMin = rules.commissionMin ?? 0;
  const viaRate = cash / (1 + proportional + commissionRate);
  if (commissionMin === 0 || commissionRate * viaRate >= commissionMin) return viaRate;
  return Math.max(0, (cash - commissionMin) / (1 + proportional));
}

/** 当日可卖股数。A 股 T+1 下，当日买入的股数不计入。 */
function sellableShares(rules, account, date, symbol) {
  const held = account.shares[symbol] ?? 0;
  if (!rules.tPlusOne) return held;
  let boughtToday = 0;
  for (const trade of account.history) {
    if (trade.side === 'buy' && trade.symbol === symbol && trade.date === date) {
      boughtToday += trade.shares;
    }
  }
  return Math.max(0, held - boughtToday);
}

/** 按整手向下取整。允许小数股的规则直接返回原值。 */
function lotFloor(rules, quantity) {
  if (rules.allowFractionalShares) return quantity;
  return Math.floor(quantity / rules.lotSize + LOT_EPS) * rules.lotSize;
}

/** 是否需要 options.day（日期、前收盘价等）。美股规则不需要。 */
function requiresDay(rules) {
  return rules.tPlusOne === true || rules.priceLimit != null || typeof rules.stampDutyRate === 'function';
}

/**
 * 校验 day 并返回日期。需要 day 的规则缺少日期、前收盘价，或提供了后复权价却缺少前一日后复权价时抛错，不静默跳过规则。
 * 美股规则不需要 day，返回 day.date 或 null。
 */
function dayDate(rules, day, symbols) {
  if (!requiresDay(rules)) return day?.date ?? null;
  if (!day || typeof day.date !== 'string' || !DATE_PATTERN.test(day.date)) {
    throw new RangeError('该市场规则需要 options.day.date（YYYY-MM-DD）');
  }
  if (rules.priceLimit != null) {
    for (const symbol of symbols) {
      if (priceLimitOf(rules, day, symbol) === null) continue;
      const prevClose = day.prevClose?.[symbol];
      if (!isValidPrice(prevClose)) {
        throw new RangeError(`${symbol} 缺少有效的前收盘价 day.prevClose，无法判断涨跌停: ${prevClose}`);
      }
      if (day.adjclose != null) {
        const prevAdjclose = day.prevAdjclose?.[symbol];
        if (!isValidPrice(prevAdjclose)) {
          throw new RangeError(`${symbol} 缺少有效的前一交易日后复权价 day.prevAdjclose，无法判断除权日涨跌停: ${prevAdjclose}`);
        }
      }
    }
  }
  return day.date;
}

/** 涨跌幅比例。null 表示该股票不设涨跌幅。 */
function priceLimitOf(rules, day, symbol) {
  if (rules.priceLimit == null) return null;
  if (day.noPriceLimit?.[symbol] === true) return null;
  if (day.st?.[symbol] === true) return rules.priceLimit.st;
  const board = day.board?.[symbol] ?? boardOf(symbol);
  if (!BOARDS.has(board)) {
    throw new RangeError(`${symbol} 的板块无效: ${board}`);
  }
  return rules.priceLimit[board];
}

/**
 * 当日涨跌停价（元，四舍五入到分）。不设涨跌幅的股票返回 null。
 *
 * 涨跌停基准 basis：
 *   普通交易日：前一交易日不复权收盘价 prevClose。
 *   除权日：前一交易日后复权价 ÷ 当日复权因子 = prevAdjclose × price ÷ adjclose。
 *     复权因子 factor = adjclose ÷ price（price 为当日不复权收盘价）。当 factor 相对前一交易日的复权因子
 *     prevAdjclose ÷ prevClose 的变化超过 EX_TOLERANCE_YUAN ÷ adjclose 时视为除权日，与 settleExDates 的阈值一致。
 *     只用到前一交易日与当日的数据。
 *   未提供 day.adjclose 时视为无复权，basis 为 prevClose。
 * 涨停价 = basis × (1 + 涨跌幅)，跌停价 = basis × (1 − 涨跌幅)。
 *
 * @param {object} rules CN_RULES
 * @param {object} day 交易日上下文，见文件头注释
 * @param {string} symbol 股票代码
 * @param {number} price 当日不复权收盘价（A 股成交价）
 * @returns {{ basis: number, pct: number, up: number, down: number } | null}
 */
export function priceLimitBand(rules, day, symbol, price) {
  const pct = priceLimitOf(rules, day, symbol);
  if (pct === null) return null;
  const basis = limitBasisOf(day, symbol, price);
  return {
    basis,
    pct,
    up: Math.round(basis * (1 + pct) * 100) / 100,
    down: Math.round(basis * (1 - pct) * 100) / 100,
  };
}

/** 涨跌停基准（元），见 priceLimitBand。 */
function limitBasisOf(day, symbol, price) {
  const prevClose = requirePrice(day.prevClose, symbol);
  if (day.adjclose == null) return prevClose;
  const adjclose = requirePrice(day.adjclose, symbol);
  const prevAdjclose = requirePrice(day.prevAdjclose, symbol);
  const factor = adjclose / price;
  const prevFactor = prevAdjclose / prevClose;
  if (Math.abs(factor / prevFactor - 1) <= EX_TOLERANCE_YUAN / adjclose) return prevClose;
  return prevAdjclose / factor;
}

/**
 * 当日不能买或卖的原因。停牌两侧都不能成交。涨停不能买，跌停不能卖。
 * 价格与涨跌停价用整分比较（见 priceLimitBand），与交易所的涨跌停价取整一致。
 */
function tradeBlock(rules, day, symbol, price, side) {
  if (day?.suspended?.[symbol] === true) return REJECT.SUSPENDED;
  const band = priceLimitBand(rules, day, symbol, price);
  if (band === null) return null;
  const closeCents = Math.round(price * 100);
  if (side === 'buy' && closeCents >= Math.round(band.up * 100)) return REJECT.LIMIT_UP;
  if (side === 'sell' && closeCents <= Math.round(band.down * 100)) return REJECT.LIMIT_DOWN;
  return null;
}

/**
 * 当日交易状态，供界面显示：停牌、涨停、跌停。判断方式与 tradeBlock 相同（整分比较）。
 * 美股规则没有涨跌停，两项都为 false。
 *
 * @param {object} rules 市场规则
 * @param {object} day 交易日上下文，见文件头注释
 * @param {string} symbol 股票代码
 * @param {number} price 当日成交价（A 股为不复权收盘价）
 * @returns {{ suspended: boolean, limitUp: boolean, limitDown: boolean }}
 */
export function tradeStatusOf(rules, day, symbol, price) {
  const suspended = day?.suspended?.[symbol] === true;
  const band = priceLimitBand(rules, day, symbol, price);
  const closeCents = Math.round(price * 100);
  return {
    suspended,
    limitUp: band !== null && closeCents >= Math.round(band.up * 100),
    limitDown: band !== null && closeCents <= Math.round(band.down * 100),
  };
}

function blockMessage(code, symbol) {
  if (code === REJECT.SUSPENDED) return `${symbol} 停牌，不能交易`;
  if (code === REJECT.LIMIT_UP) return `${symbol} 涨停，不能买入`;
  return `${symbol} 跌停，不能卖出`;
}

function assertDateString(date) {
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) {
    throw new RangeError(`日期须为 YYYY-MM-DD: ${date}`);
  }
}

function assertRules(rules) {
  if (rules === null || typeof rules !== 'object') {
    throw new TypeError('rules 必须是市场规则对象');
  }
  if (!Number.isFinite(rules.feeRate) || rules.feeRate < 0 || rules.feeRate >= 1) {
    throw new RangeError(`手续费率无效: ${rules.feeRate}`);
  }
  if (rules.commissionRate !== undefined && !(Number.isFinite(rules.commissionRate) && rules.commissionRate >= 0 && rules.commissionRate < 1)) {
    throw new RangeError(`佣金费率无效: ${rules.commissionRate}`);
  }
  if (rules.commissionMin !== undefined && !(Number.isFinite(rules.commissionMin) && rules.commissionMin >= 0)) {
    throw new RangeError(`佣金下限无效: ${rules.commissionMin}`);
  }
  if (rules.stampDutyRate !== undefined && typeof rules.stampDutyRate !== 'function') {
    throw new TypeError('stampDutyRate 必须是按日期返回 { buy, sell } 的函数');
  }
  if (rules.tPlusOne !== undefined && typeof rules.tPlusOne !== 'boolean') {
    throw new TypeError('tPlusOne 必须是布尔值');
  }
  if (!PRICE_BASES.has(rules.priceBasis)) {
    throw new TypeError(`priceBasis 只能是 adjclose 或 trade_raw: ${rules.priceBasis}`);
  }
  if (rules.allowFractionalShares === true) {
    if (rules.lotSize != null) {
      throw new RangeError('允许小数股时不能设置 lotSize');
    }
  } else if (rules.allowFractionalShares === false) {
    if (!Number.isInteger(rules.lotSize) || rules.lotSize <= 0) {
      throw new RangeError(`不允许小数股时 lotSize 必须为正整数: ${rules.lotSize}`);
    }
  } else {
    throw new RangeError('allowFractionalShares 必须为 true 或 false');
  }
  if (rules.priceLimit != null) {
    assertPriceLimit(rules.priceLimit);
  }
}

function assertPriceLimit(limit) {
  if (typeof limit !== 'object') {
    throw new RangeError(`priceLimit 必须是按板块给出的对象: ${limit}`);
  }
  for (const key of ['main', 'chinext', 'star', 'st']) {
    const pct = limit[key];
    if (!(Number.isFinite(pct) && pct > 0 && pct < 1)) {
      throw new RangeError(`priceLimit.${key} 无效: ${pct}`);
    }
  }
}

function priceOf(prices, symbol) {
  return prices && Object.hasOwn(prices, symbol) ? prices[symbol] : undefined;
}

function isValidPrice(price) {
  return Number.isFinite(price) && price > 0;
}

function requirePrice(prices, symbol) {
  const price = priceOf(prices, symbol);
  if (!isValidPrice(price)) {
    throw new RangeError(`${symbol} 缺少有效价格: ${price}`);
  }
  return price;
}

function accept(account, trade) {
  return { ok: true, account, trade };
}

function reject(account, code, message) {
  return { ok: false, account, reason: { code, message } };
}
