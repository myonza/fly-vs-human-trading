/**
 * 果蝇推理版：14-32-16-3 tanh MLP。只做前向计算，不训练模型，不使用随机数。
 *
 * 特征与 scripts/validate_fly_trader.py 的 make_features 逐位对应。
 * 模型参数来自 data/fly_model.json：feature_mean、feature_scale、parameters(W1,b1,W2,b2,W3,b3)。
 * 模型文件中第 7 个特征名为 rsi_14d，计算方式与这里的 rsi_19d_simple 相同，按索引对应。
 */

export const FEATURE_NAMES = Object.freeze([
  'ret_1d',
  'ret_5d',
  'ret_20d',
  'volatility_20d',
  'price_vs_ma5',
  'price_vs_ma20',
  'rsi_19d_simple',
  'log_volume_ratio_20d',
  'market_ret_1d',
  'relative_ret_1d',
  'relative_ret_20d',
  'momentum_20d_rank',
  'momentum_5d_rank',
  'volatility_20d_rank',
]);

export const FEATURE_CLIP = 8;

// 与参考实现一致：平均跌幅小于该值时 RSI 输出 0.5（需求中的"平均跌幅为 0"）。
const RSI_LOSS_FLOOR = 1e-12;

/**
 * @typedef {{ date?: string, adjclose: number, volume: number }} DailyRow
 * @typedef {{
 *   architecture?: string,
 *   feature_names?: string[],
 *   feature_mean: number[],
 *   feature_scale: number[],
 *   parameters: { W1: number[][], b1: number[], W2: number[][], b2: number[], W3: number[][], b3: number[] },
 * }} FlyModel
 */

/**
 * 计算第 dayIndex 天所有股票的 14 个特征，结果已裁剪到 [-8, 8]。
 * 只读取 dayIndex 及之前的数据。
 *
 * @param {DailyRow[][]} seriesByStock 每只股票一个按日期升序的行数组；所有股票在同一下标上对齐到同一交易日。
 *   输出行的顺序与该数组的顺序一致。
 * @param {number} dayIndex 交易日下标，从 0 开始。
 * @returns {number[][]} N × 14 特征矩阵，列顺序见 FEATURE_NAMES。
 */
export function computeFeatures(seriesByStock, dayIndex) {
  validateSeries(seriesByStock, dayIndex);
  const stats = seriesByStock.map((rows, stock) => stockStats(rows, dayIndex, stock));

  const ret1 = stats.map((s) => s.ret1);
  const ret5 = stats.map((s) => s.ret5);
  const ret20 = stats.map((s) => s.ret20);
  const volatility = stats.map((s) => s.volatility);
  const marketRet1 = average(ret1);
  const marketRet20 = average(ret20);
  const rankRet20 = ranks(ret20);
  const rankRet5 = ranks(ret5);
  const rankVolatility = ranks(volatility);

  return stats.map((s, i) =>
    [
      s.ret1,
      s.ret5,
      s.ret20,
      s.volatility,
      s.priceVsMa5,
      s.priceVsMa20,
      s.rsi,
      s.logVolumeRatio,
      marketRet1,
      s.ret1 - marketRet1,
      s.ret20 - marketRet20,
      rankRet20[i],
      rankRet5[i],
      rankVolatility[i],
    ].map(clipFeature),
  );
}

/**
 * 把原始特征裁剪到 [-8, 8]，再按模型的 feature_mean 和 feature_scale 标准化。
 *
 * @param {number[]} features 14 维原始特征（computeFeatures 的一行）
 * @param {FlyModel} model 模型对象
 * @returns {number[]} 标准化后的 14 维输入 x
 */
export function prepareInput(features, model) {
  if (features.length !== FEATURE_NAMES.length) {
    throw new RangeError(`特征维度应为 ${FEATURE_NAMES.length}，实际为 ${features.length}`);
  }
  const { feature_mean: mean, feature_scale: scale } = model;
  return features.map((value, i) => (clipFeature(value) - mean[i]) / scale[i]);
}

/**
 * 前向计算：a1 = tanh(x·W1 + b1)，a2 = tanh(a1·W2 + b2)，probs = softmax(a2·W3 + b3)，
 * score = P(买入) − P(卖出)。输出顺序：0 卖出、1 持有、2 买入。
 *
 * @param {number[]} x 标准化后的 14 维输入（由 prepareInput 得到）
 * @param {FlyModel} model 模型对象
 * @returns {{ a1: number[], a2: number[], probs: number[], score: number }}
 */
export function forward(x, model) {
  const { W1, b1, W2, b2, W3, b3 } = model.parameters;
  const a1 = affine(x, W1, b1).map(Math.tanh);
  const a2 = affine(a1, W2, b2).map(Math.tanh);
  const probs = softmax(affine(a2, W3, b3));
  return { a1, a2, probs, score: probs[2] - probs[0] };
}

/**
 * 对每只股票计算分数。输入为 computeFeatures 的输出。
 *
 * @param {number[][]} features N × 14 原始特征矩阵
 * @param {FlyModel} model 模型对象
 * @returns {number[]} 长度 N 的分数
 */
export function scoreStocks(features, model) {
  return features.map((row) => forward(prepareInput(row, model), model).score);
}

/**
 * 由分数决定目标权重：选分数严格大于阈值且最高的最多 topK 只，等权；无候选时全部为 0。
 * 同分按股票代码升序断开。调用方应传入 symbols。未传入时同分按下标升序断开。
 *
 * excluded 为可选的长度 N 布尔数组，true 表示该股票不参与选股（例如调仓日停牌，见 fly-level.js 的 suspendedAt）。
 * 未传入时不排除任何股票，结果与之前相同。被排除的股票仍需有有限分数。
 *
 * @param {number[]} scores 长度 N 的分数
 * @param {{ topK?: number, threshold?: number, symbols?: string[], excluded?: boolean[] }} [options]
 * @returns {number[]} 长度 N 的目标权重，和为 1 或全部为 0
 */
export function decideTargets(scores, { topK = 3, threshold = 0, symbols, excluded } = {}) {
  if (!Number.isInteger(topK) || topK < 1) {
    throw new RangeError(`topK 必须是正整数: ${topK}`);
  }
  if (!Number.isFinite(threshold)) {
    throw new RangeError(`threshold 必须是有限数: ${threshold}`);
  }
  scores.forEach((score, i) => {
    if (!Number.isFinite(score)) throw new RangeError(`第 ${i} 只股票的分数无效: ${score}`);
  });
  if (symbols !== undefined && symbols.length !== scores.length) {
    throw new RangeError(`symbols 长度 ${symbols.length} 与 scores 长度 ${scores.length} 不一致`);
  }
  if (excluded !== undefined) {
    if (!Array.isArray(excluded) || excluded.length !== scores.length) {
      throw new RangeError(`excluded 长度与 scores 长度 ${scores.length} 不一致`);
    }
    if (excluded.some((flag) => typeof flag !== 'boolean')) {
      throw new TypeError('excluded 的元素必须是布尔值');
    }
  }

  const candidates = [];
  for (let i = 0; i < scores.length; i++) {
    if (excluded?.[i] === true) continue;
    if (scores[i] > threshold) candidates.push(i);
  }
  candidates.sort((a, b) => scores[b] - scores[a] || compareByCode(a, b, symbols));

  const chosen = candidates.slice(0, topK);
  const targets = new Array(scores.length).fill(0);
  for (const i of chosen) targets[i] = 1 / chosen.length;
  return targets;
}

function validateSeries(seriesByStock, dayIndex) {
  if (!Array.isArray(seriesByStock) || seriesByStock.length === 0) {
    throw new TypeError('seriesByStock 必须是非空数组');
  }
  if (!Number.isInteger(dayIndex) || dayIndex < 0) {
    throw new RangeError(`dayIndex 必须是非负整数: ${dayIndex}`);
  }
  const refDate = seriesByStock[0]?.[dayIndex]?.date;
  seriesByStock.forEach((rows, stock) => {
    if (!Array.isArray(rows) || rows.length <= dayIndex) {
      throw new RangeError(`股票 ${stock} 的数据不足 ${dayIndex + 1} 天`);
    }
    if (rows[dayIndex].date !== refDate) {
      throw new RangeError(`股票 ${stock} 在第 ${dayIndex} 天的日期与第 0 只股票不一致`);
    }
  });
}

/** 单只股票在第 d 天的基础统计量，窗口定义与 make_features 一致。 */
function stockStats(rows, d, stock) {
  const price = (t) => {
    const value = rows[t].adjclose;
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`股票 ${stock} 第 ${t} 天的 adjclose 无效: ${value}`);
    }
    return value;
  };
  const volume = (t) => {
    const value = rows[t].volume;
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`股票 ${stock} 第 ${t} 天的 volume 无效: ${value}`);
    }
    return value;
  };
  // 第 0 天的日收益为 0，与参考实现的 returns[0] = 0 一致。
  const dailyReturn = (t) => (t === 0 ? 0 : price(t) / price(t - 1) - 1);

  const start5 = Math.max(0, d - 4);
  const start20 = Math.max(0, d - 19);

  // 波动率与 RSI 使用最近 19 个日收益，窗口为 [start20 + 1, d]。
  const windowReturns = [];
  for (let t = start20 + 1; t <= d; t++) windowReturns.push(dailyReturn(t));
  const meanReturn = average(windowReturns);
  const volatility = Math.sqrt(average(windowReturns.map((r) => (r - meanReturn) ** 2)));
  const avgGain = average(windowReturns.map((r) => Math.max(r, 0)));
  const avgLoss = average(windowReturns.map((r) => Math.max(-r, 0)));
  const rsi = avgLoss < RSI_LOSS_FLOOR ? 0.5 : 1 - 1 / (1 + avgGain / avgLoss);

  const today = price(d);
  const ma5 = average(indexRange(start5, d).map(price));
  const ma20 = average(indexRange(start20, d).map(price));
  const volumeMa20 = average(indexRange(start20, d).map(volume));

  return {
    ret1: dailyReturn(d),
    ret5: today / price(start5) - 1,
    ret20: today / price(Math.max(0, d - 20)) - 1,
    volatility,
    priceVsMa5: today / ma5 - 1,
    priceVsMa20: today / ma20 - 1,
    rsi,
    logVolumeRatio: Math.log(Math.max(volume(d), 1) / Math.max(volumeMa20, 1)),
  };
}

/** 等价于 argsort(argsort(values)) / (N - 1)，同值按下标升序断开。 */
function ranks(values) {
  const n = values.length;
  const order = values.map((_, i) => i).sort((a, b) => (values[a] - values[b]) || (a - b));
  const out = new Array(n);
  order.forEach((stock, position) => {
    out[stock] = position / Math.max(n - 1, 1);
  });
  return out;
}

function affine(x, weights, bias) {
  if (weights.length !== x.length) {
    throw new RangeError(`权重行数 ${weights.length} 与输入维度 ${x.length} 不一致`);
  }
  const out = new Array(bias.length);
  for (let j = 0; j < bias.length; j++) {
    let sum = 0;
    for (let i = 0; i < x.length; i++) sum += x[i] * weights[i][j];
    out[j] = sum + bias[j];
  }
  return out;
}

function softmax(logits) {
  const max = Math.max(...logits);
  const exps = logits.map((v) => Math.exp(v - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return exps.map((v) => v / total);
}

function compareByCode(a, b, symbols) {
  if (symbols === undefined) return a - b;
  const codeA = symbols[a];
  const codeB = symbols[b];
  if (codeA < codeB) return -1;
  if (codeA > codeB) return 1;
  return a - b;
}

function clipFeature(value) {
  return Math.min(FEATURE_CLIP, Math.max(-FEATURE_CLIP, value));
}

function average(values) {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function indexRange(from, to) {
  const out = [];
  for (let t = from; t <= to; t++) out.push(t);
  return out;
}
