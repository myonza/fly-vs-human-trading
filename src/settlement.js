/**
 * 结算：胜负判定、金额与百分比格式、结算说明文字。纯函数，不访问 DOM，不读取行情。
 *
 * 所有数字来自 app-state.js 的 summary，即交易引擎的输出。这里只做判定和文字描述，不重新计算资产。
 */

const formatters = new Map();

/**
 * 货币金额。USD 用 en-US（"$100,000.00"），CNY 用 zh-CN（"¥100,000.00"）。负数带负号。
 *
 * @param {number} value
 * @param {string} [currency='USD']
 * @returns {string}
 */
export function formatMoney(value, currency = 'USD') {
  let formatter = formatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat(currency === 'USD' ? 'en-US' : 'zh-CN', { style: 'currency', currency });
    formatters.set(currency, formatter);
  }
  return formatter.format(value);
}

/**
 * 总资产更高者胜。完全相等为平局。
 *
 * @param {number} playerFinal 玩家终点总资产
 * @param {number} flyFinal 果蝇终点总资产
 * @returns {'player' | 'fly' | 'tie'}
 */
export function decideWinner(playerFinal, flyFinal) {
  if (!Number.isFinite(playerFinal) || !Number.isFinite(flyFinal)) {
    throw new RangeError(`总资产无效: ${playerFinal}, ${flyFinal}`);
  }
  if (playerFinal > flyFinal) return 'player';
  if (playerFinal < flyFinal) return 'fly';
  return 'tie';
}

/** 美元金额，负数显示为 -$1.00。 */
export function formatUsd(value) {
  return formatMoney(value, 'USD');
}

/** 带正负号的百分比，输入为小数（0.0123 显示为 +1.23%）。 */
export function formatSignedPct(value) {
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${Math.abs(value * 100).toFixed(2)}%`;
}

/**
 * 结算说明。所有句子都引用真实的成交记录和收盘价，不做夸张判断。
 *
 * @param {object} summary app-state.js 的 summary（终点结算）。currency、priceBasis、feeNote 缺省时按美股处理。
 * @returns {{ verdict: string, reasons: string[], feeLine: string, drawdownNote: string }}
 */
export function describeSettlement(summary) {
  const { winner, gap, initialCash, feeRate, playerFees, flyFees, playerContributions, flyContributions } = summary;
  const money = (value) => formatMoney(value, summary.currency ?? 'USD');
  const cn = summary.priceBasis === 'trade_raw';
  const verdict =
    winner === 'tie'
      ? '平局：双方总资产完全相同。'
      : `${winner === 'player' ? '玩家胜' : '果蝇胜'}，总资产高出 ${money(Math.abs(gap))}。`;
  const feeText = summary.feeNote ?? `双方都按每边成交额的 ${(feeRate * 100).toFixed(1)}% 收取。`;

  return {
    verdict,
    reasons: [
      describeSide('玩家', playerContributions, initialCash, { money, cn }),
      describeSide('果蝇', flyContributions, initialCash, { money, cn }),
    ],
    feeLine: `手续费：玩家 ${money(playerFees)}，果蝇 ${money(flyFees)}。${feeText}`,
    drawdownNote: '最大回撤：从关卡第 1 个交易日收盘起，按每个交易日收盘的总资产计算，相对此前最高值的最大跌幅。',
  };
}

/**
 * 一方的说明：取单只股票贡献的绝对值最大者，写出它的首次买入、终点收盘价与该股票的涨跌。
 * 贡献 = 卖出金额 − 买入金额 + 除权现金零头 + 终点持仓市值，不含手续费。
 * A 股的首次买入价为不复权成交价，终点价与涨跌为后复权口径，文字中分别标注。
 */
function describeSide(label, contributions, initialCash, { money, cn }) {
  if (contributions.length === 0) {
    return `${label}全程没有成交，总资产保持 ${money(initialCash)}。`;
  }
  const top = contributions[0];
  const facts = [];
  if (top.firstBuy) {
    // 价格取四位小数，与百分比的计算口径一致（复权价本身有小数），读者按显示价格复算时不会出现明显偏差。
    facts.push(`${top.firstBuy.date} 首次买入，成交价 ${top.firstBuy.price.toFixed(4)}${cn ? '（不复权）' : ''}`);
  }
  if (top.changeSinceFirstBuy !== null) {
    const change = top.changeSinceFirstBuy;
    const direction = change > 0 ? '上涨' : change < 0 ? '下跌' : '持平';
    const endLabel = cn ? '到终点后复权收盘价' : '到终点收盘价';
    facts.push(`${endLabel} ${top.endPrice.toFixed(4)}，该股票${direction} ${Math.abs(change * 100).toFixed(2)}%${cn ? '（后复权口径）' : ''}`);
  }
  const factText = facts.length > 0 ? `：${facts.join('；')}` : '';
  return `${label}的盈亏主要来自 ${top.symbol}${factText}。这只股票的买卖与持仓合计贡献 ${signedMoney(top.net, money)}（不含手续费）。`;
}

function signedMoney(value, money) {
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${money(Math.abs(value))}`;
}
