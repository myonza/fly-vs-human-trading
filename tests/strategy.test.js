import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildStrategyTargets, scoreStrategy } from '../src/strategy.js';

const symbols = ['AAA', 'BBB', 'CCC', 'DDD'];

function feature(overrides = {}) {
  const base = [0, 0, 0, 0.05, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0.5, 0.5];
  for (const [index, value] of Object.entries(overrides)) base[Number(index)] = value;
  return base;
}

test('策略评分使用真实特征且趋势偏好高动量排名', () => {
  const features = [
    feature({ 11: 0.9, 12: 0.8, 10: 0.1 }),
    feature({ 11: 0.1, 12: 0.2, 10: -0.1 }),
  ];
  const scores = scoreStrategy(features, 'trend');
  assert.ok(scores[0] > scores[1]);
});

test('策略目标等权组合、受风险档位约束并排除停牌', () => {
  const features = symbols.map((_, index) => feature({ 11: 0.9 - index * 0.2, 12: 0.8, 10: 0.05 }));
  const weights = buildStrategyTargets({
    features,
    symbols,
    strategy: 'trend',
    risk: 'balanced',
    excluded: { AAA: true },
  });
  assert.deepEqual(weights, [0, 0.25, 0.25, 0.25]);
});

test('现金策略不生成目标仓位', () => {
  const features = symbols.map(() => feature());
  assert.deepEqual(buildStrategyTargets({ features, symbols, strategy: 'cash', risk: 'aggressive' }), [0, 0, 0, 0]);
});
