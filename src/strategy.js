export const STRATEGY_IDS = Object.freeze(['trend', 'reversal', 'balanced', 'cash']);
export const RISK_IDS = Object.freeze(['steady', 'balanced', 'aggressive']);

export const STRATEGY_EXPOSURE = Object.freeze({
  steady: 0.4,
  balanced: 0.75,
  aggressive: 1,
});

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function relativeStrength(value) {
  return 0.5 + 0.5 * Math.tanh(value);
}

export function scoreStrategy(features, strategy) {
  if (!STRATEGY_IDS.includes(strategy)) throw new RangeError(`未知策略: ${strategy}`);
  return features.map((feature) => {
    switch (strategy) {
      case 'trend':
        return 0.45 * clamp01(feature[11]) + 0.3 * clamp01(feature[12]) + 0.25 * relativeStrength(feature[10]);
      case 'reversal':
        return 0.55 * (1 - clamp01(feature[6])) + 0.3 * Math.max(0, -feature[9]) + 0.15 * (1 - clamp01(feature[13]));
      case 'balanced':
        return 0.45 * (1 - clamp01(feature[3])) + 0.3 * relativeStrength(feature[10]) + 0.25 * (1 - clamp01(Math.abs(feature[5])) / 0.2);
      case 'cash':
        return -Infinity;
      default:
        return 0;
    }
  });
}

export function buildStrategyTargets({ features, symbols, strategy = 'trend', risk = 'balanced', excluded = {} }) {
  if (!RISK_IDS.includes(risk)) throw new RangeError(`未知风险档位: ${risk}`);
  const weights = new Array(symbols.length).fill(0);
  if (strategy === 'cash') return weights;
  const scores = scoreStrategy(features, strategy);
  const candidates = symbols
    .map((symbol, index) => ({ symbol, index, score: scores[index] }))
    .filter(({ symbol, score }) => excluded[symbol] !== true && Number.isFinite(score))
    .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  const exposure = STRATEGY_EXPOSURE[risk];
  const picks = candidates.slice(0, 3);
  const each = picks.length > 0 ? exposure / picks.length : 0;
  for (const pick of picks) weights[pick.index] = each;
  return weights;
}
