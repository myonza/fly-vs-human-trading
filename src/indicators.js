const EMA_PERIODS = Object.freeze({ fast: 12, slow: 26, signal: 9 });

function finiteOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

export function movingAverage(values, period) {
  if (!Number.isInteger(period) || period <= 0) throw new RangeError('均线周期必须是正整数');
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function exponentialMovingAverage(values, period) {
  if (!Number.isInteger(period) || period <= 0) throw new RangeError('EMA 周期必须是正整数');
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const alpha = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let previous = seed / period;
  out[period - 1] = previous;
  for (let i = period; i < values.length; i++) {
    previous = alpha * values[i] + (1 - alpha) * previous;
    out[i] = previous;
  }
  return out;
}

export function relativeStrengthIndex(closes, period = 14) {
  if (!Number.isInteger(period) || period <= 0) throw new RangeError('RSI 周期必须是正整数');
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;

  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }
  gain /= period;
  loss /= period;
  const rsiFrom = (avgGain, avgLoss) => avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
  out[period] = rsiFrom(gain, loss);

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = rsiFrom(gain, loss);
  }
  return out;
}

export function bollingerBands(closes, period = 20, multiplier = 2) {
  if (!Number.isInteger(period) || period <= 0) throw new RangeError('布林带周期必须是正整数');
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new RangeError('布林带倍数必须为正数');
  const middle = movingAverage(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    const window = closes.slice(i - period + 1, i + 1);
    const mean = middle[i];
    const variance = window.reduce((sum, value) => sum + (value - mean) ** 2, 0) / period;
    const deviation = Math.sqrt(variance) * multiplier;
    upper[i] = mean + deviation;
    lower[i] = mean - deviation;
  }
  return { middle, upper, lower };
}

export function macd(closes, fast = EMA_PERIODS.fast, slow = EMA_PERIODS.slow, signal = EMA_PERIODS.signal) {
  const emaFast = exponentialMovingAverage(closes, fast);
  const emaSlow = exponentialMovingAverage(closes, slow);
  const dif = closes.map((_, index) => emaFast[index] === null || emaSlow[index] === null ? null : emaFast[index] - emaSlow[index]);
  const firstValid = dif.findIndex((value) => value !== null);
  const dea = new Array(closes.length).fill(null);
  const hist = new Array(closes.length).fill(null);
  if (firstValid >= 0) {
    const compact = dif.slice(firstValid);
    const compactDea = exponentialMovingAverage(compact, signal);
    for (let i = 0; i < compact.length; i++) {
      const index = firstValid + i;
      dea[index] = compactDea[i];
      if (compactDea[i] !== null) hist[index] = 2 * (compact[i] - compactDea[i]);
    }
  }
  return { dif, dea, hist };
}

/** 计算完整历史序列的指标。输出数组与输入 points 等长，不足周期时为 null。 */
export function computeIndicatorSeries(points) {
  if (!Array.isArray(points) || points.length === 0) throw new RangeError('指标计算需要行情数据');
  const closes = points.map((point) => point.close);
  const volumes = points.map((point) => Number.isFinite(point.volume) ? point.volume : 0);
  const ma5 = movingAverage(closes, 5);
  const ma20 = movingAverage(closes, 20);
  const volumeMa20 = movingAverage(volumes, 20);
  const rsi14 = relativeStrengthIndex(closes, 14);
  const bollinger = bollingerBands(closes, 20, 2);
  const macdValue = macd(closes);
  return {
    ma5: ma5.map(finiteOrNull),
    ma20: ma20.map(finiteOrNull),
    volumeMa20: volumeMa20.map(finiteOrNull),
    rsi14: rsi14.map(finiteOrNull),
    macd: {
      dif: macdValue.dif.map(finiteOrNull),
      dea: macdValue.dea.map(finiteOrNull),
      hist: macdValue.hist.map(finiteOrNull),
    },
    bollinger: {
      upper: bollinger.upper.map(finiteOrNull),
      middle: bollinger.middle.map(finiteOrNull),
      lower: bollinger.lower.map(finiteOrNull),
    },
  };
}
