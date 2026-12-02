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
export function formatMoney(value, currency = 'USD', locale = 'zh-CN') {
  const language = locale === 'en' || locale === 'en-US' ? 'en-US' : currency === 'USD' ? 'en-US' : 'zh-CN';
  const key = `${currency}:${language}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(language, { style: 'currency', currency });
    formatters.set(key, formatter);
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
export function describeSettlement(summary, locale = 'zh-CN') {
  const english = locale === 'en' || locale === 'en-US';
  const { winner, gap, initialCash, feeRate, playerFees, flyFees, playerContributions, flyContributions } = summary;
  const money = (value) => formatMoney(value, summary.currency ?? 'USD', locale);
  const cn = summary.priceBasis === 'trade_raw';
  const verdict = winner === 'tie'
    ? english ? 'A tie: both sides finished with exactly the same equity.' : '平局：双方总资产完全相同。'
    : `${winner === 'player' ? english ? 'You win' : '玩家胜' : english ? 'The fly brain wins' : '果蝇脑胜'}，${english ? 'ahead by' : '总资产高出'} ${money(Math.abs(gap))}${english ? '.' : '。'}`;
  const feeText = english
    ? cn
      ? 'Commission applies on both sides with a minimum per trade; stamp duty applies on sells. These parameters are assumptions pending verification.'
      : `Both sides pay ${(feeRate * 100).toFixed(1)}% of notional on each trade.`
    : summary.feeNote ?? `双方都按每边成交额的 ${(feeRate * 100).toFixed(1)}% 收取。`;

  const flavor = settlementFlavor(summary, english);
  return {
    verdict,
    headline: flavor.headline,
    /** 果蝇本体只说“嗡嗡嗡”/“Bzzzz.”；人的行为点评放在 observation。 */
    taunt: english ? 'Bzzzz.' : '嗡嗡嗡',
    observation: flavor.taunt,
    report: flavor.report,
    reasons: [
      describeSide(english ? 'You' : '玩家', playerContributions, initialCash, { money, cn, english }),
      describeSide(english ? 'The fly brain' : '果蝇脑', flyContributions, initialCash, { money, cn, english }),
    ],
    feeLine: english
      ? `Fees: you ${money(playerFees)}, fly brain ${money(flyFees)}. ${feeText}`
      : `手续费：玩家 ${money(playerFees)}，果蝇脑 ${money(flyFees)}。${feeText}`,
    drawdownNote: english
      ? 'Max drawdown is measured from each day’s closing equity against the highest closing equity reached so far in the level.'
      : '最大回撤：从关卡第 1 个交易日收盘起，按每个交易日收盘的总资产计算，相对此前最高值的最大跌幅。',
  };
}

/**
 * 一方的说明：取单只股票贡献的绝对值最大者，写出它的首次买入、终点收盘价与该股票的涨跌。
 * 贡献 = 卖出金额 − 买入金额 + 除权现金零头 + 终点持仓市值，不含手续费。
 * A 股的首次买入价为不复权成交价，终点价与涨跌为后复权口径，文字中分别标注。
 */
function describeSide(label, contributions, initialCash, { money, cn, english }) {
  if (contributions.length === 0) {
    return english
      ? `${label} made no trades and finished with ${money(initialCash)}.`
      : `${label}全程没有成交，总资产保持 ${money(initialCash)}。`;
  }
  const top = contributions[0];
  const facts = [];
  if (top.firstBuy) {
    facts.push(english
      ? `first bought on ${top.firstBuy.date} at ${top.firstBuy.price.toFixed(4)}${cn ? ' (raw)' : ''}`
      : `${top.firstBuy.date} 首次买入，成交价 ${top.firstBuy.price.toFixed(4)}${cn ? '（不复权）' : ''}`);
  }
  if (top.changeSinceFirstBuy !== null) {
    const change = top.changeSinceFirstBuy;
    const direction = change > 0 ? english ? 'up' : '上涨' : change < 0 ? english ? 'down' : '下跌' : english ? 'flat' : '持平';
    const endLabel = cn ? english ? 'final adjusted close' : '到终点后复权收盘价' : english ? 'final close' : '到终点收盘价';
    facts.push(english
      ? `${endLabel} ${top.endPrice.toFixed(4)}, ${direction} ${Math.abs(change * 100).toFixed(2)}%${cn ? ' (adjusted)' : ''}`
      : `${endLabel} ${top.endPrice.toFixed(4)}，该股票${direction} ${Math.abs(change * 100).toFixed(2)}%${cn ? '（后复权口径）' : ''}`);
  }
  const factText = facts.length > 0 ? english ? `: ${facts.join('; ')}` : `：${facts.join('；')}` : '';
  return english
    ? `${label}’s P&L is driven mainly by ${top.symbol}${factText}. Net contribution: ${signedMoney(top.net, money)} before fees.`
    : `${label}的盈亏主要来自 ${top.symbol}${factText}。这只股票的买卖与持仓合计贡献 ${signedMoney(top.net, money)}（不含手续费）。`;
}

function settlementFlavor(summary, english) {
  const { winner, gap, initialCash, playerTradeCount, playerFees, playerMaxDrawdown } = summary;
  const margin = Math.abs(gap) / initialCash;
  let headline;
  let taunt;

  if (winner === 'tie') {
    headline = english ? 'A tie. Cross-species understanding achieved.' : '平局。跨物种理解达成。';
    taunt = english
      ? 'You matched a fruit-fly brain. It calls this a major breakthrough in interspecies communication.'
      : '你和果蝇脑打平。它说这是跨物种交流的重大突破。';
  } else if (winner === 'fly') {
    headline = english
      ? margin < 0.01 ? 'The fly brain wins. Humanity was this close.' : 'The fly brain wins. Humanity needs a moment.'
      : margin < 0.01 ? '果蝇脑险胜。人类只差一点点。' : '果蝇脑胜。人类需要一点安慰。';
    if (playerTradeCount === 0) {
      taunt = english
        ? 'You did not move a muscle. At least I flapped my wings.'
        : '你一动不动，我至少还挥了挥翅膀。';
    } else if (playerTradeCount >= 25) {
      taunt = english
        ? `You placed ${playerTradeCount} trades and finally made the fee structure crystal clear.`
        : `你交易了 ${playerTradeCount} 次，终于把手续费交明白了。`;
    } else if (playerFees >= initialCash * 0.005) {
      taunt = english
        ? 'Your trading enthusiasm was stable. Your account balance was not.'
        : '你的交易热情很稳定，账户余额很不稳定。';
    } else if (playerMaxDrawdown <= -0.3) {
      taunt = english
        ? 'That was not a stop-loss. That was assisted free fall.'
        : '你不是在做止损，你是在练习自由落体。';
    } else if (margin < 0.01) {
      taunt = english
        ? 'Only a tiny gap. Sadly, that tiny gap is called instinct.'
        : '只差一点点。可惜，差的那一点叫本能。';
    } else {
      const options = english
        ? ['You did not lose to a fly brain. You lost to your own hands.', 'One fruit-fly brain. Zero experience. One very patient human.', 'The market was easy. You made it a personality test.']
        : ['你不是输给了果蝇脑，是输给了自己的手。', '一颗果蝇脑，零经验，打败了一个有九年义务教育的人类。', '行情不难，你把它做成了人性测试。'];
      taunt = options[stableIndex(summary) % options.length];
    }
  } else {
    headline = english
      ? playerTradeCount === 0 ? 'Human wins by doing nothing. The fly brain demands a replay.' : 'Human wins. The miracle has been recorded.'
      : playerTradeCount === 0 ? '人类躺赢。果蝇脑拒绝接受。' : '人类胜。奇迹已被记录。';
    if (playerTradeCount === 0) {
      taunt = english
        ? 'You won by lying down. The fly brain says you cheated.'
        : '你靠躺赢赢了。果蝇脑要求查监控。';
    } else if (playerTradeCount >= 25) {
      taunt = english
        ? `You placed ${playerTradeCount} trades and somehow actually won one.`
        : `你交易了 ${playerTradeCount} 次，居然真让你赢了一次。`;
    } else if (margin < 0.01) {
      taunt = english
        ? 'Humanity takes one back. The fly brain calls it sample noise.'
        : '人类扳回一城。果蝇脑说这只是样本噪声。';
    } else {
      const options = english
        ? ['You beat a fruit-fly brain. The universe is temporarily back in order.', 'A stunning victory. Please do not start a memoir just yet.', 'The fly brain has requested a rematch and a lawyer.']
        : ['你击败了一颗果蝇脑。宇宙暂时恢复秩序。', '一场酣畅淋漓的胜利。先别急着写回忆录。', '果蝇脑要求重赛，并联系了律师。'];
      taunt = options[stableIndex(summary) % options.length];
    }
  }

  const tradeStyle = playerTradeCount === 0
    ? english ? 'Total stillness. Zen mode.' : '全程不动，心如止水'
    : playerTradeCount <= 5
      ? english ? 'Restrained. Almost human.' : '出手克制，像个人类'
      : playerTradeCount <= 20
        ? english ? 'Itchy fingers, mostly under control.' : '手有点痒，但还能忍'
        : english ? 'Trading impulse overflowed the screen.' : '交易冲动已溢出屏幕';
  const riskStyle = playerMaxDrawdown > -0.1
    ? english ? 'Calm as a candlestick.' : '心态稳得像 K 线'
    : playerMaxDrawdown > -0.25
      ? english ? 'Occasionally questioned reality.' : '偶尔怀疑人生'
      : playerMaxDrawdown > -0.4
        ? english ? 'Risk control: mostly vibes.' : '回撤控制主打随缘'
        : english ? 'Drawdown became a belief system.' : '把回撤做成了信仰';
  const feeStyle = playerFees === 0
    ? english ? 'Zero fees. Thrifty.' : '零手续费，省钱'
    : playerFees < initialCash * 0.001
      ? english ? 'Fees stayed reasonable.' : '手续费很克制'
      : playerFees < initialCash * 0.005
        ? english ? 'Your broker says thanks.' : '券商给你点了个赞'
        : english ? 'You cared deeply about market liquidity.' : '你为市场流动性操碎了心';

  return {
    headline,
    taunt,
    report: [
      { key: 'trades', value: tradeStyle },
      { key: 'risk', value: riskStyle },
      { key: 'fees', value: feeStyle },
    ],
  };
}

function stableIndex(summary) {
  const seed = `${summary.winner}|${summary.gap.toFixed(2)}|${summary.playerTradeCount}|${summary.playerFees.toFixed(2)}|${summary.playerMaxDrawdown.toFixed(4)}`;
  let hash = 2166136261;
  for (const char of seed) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function signedMoney(value, money) {
  return `${value > 0 ? '+' : value < 0 ? '-' : ''}${money(Math.abs(value))}`;
}
