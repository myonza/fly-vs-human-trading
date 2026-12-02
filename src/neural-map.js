import { localeTag, translate } from './i18n.js';

const WIDTH = 760;
const HEIGHT = 520;
const INPUT_X = 168;
const OUTPUT_X = 696;
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const FEATURE_KEYS = Object.freeze([
  'ret1', 'ret5', 'ret20', 'volatility', 'priceVsMa5', 'priceVsMa20', 'rsi',
  'logVolumeRatio', 'marketRet1', 'relativeRet1', 'relativeRet20',
  'momentum20Rank', 'momentum5Rank', 'volatilityRank',
]);

const PERCENT_FEATURES = new Set([
  'ret1', 'ret5', 'ret20', 'volatility', 'priceVsMa5', 'priceVsMa20',
  'marketRet1', 'relativeRet1', 'relativeRet20',
]);

function ellipsePoints(cx, cy, rx, ry, count, start = -Math.PI / 2) {
  return Array.from({ length: count }, (_, index) => {
    const angle = start + (index / count) * Math.PI * 2;
    return { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry };
  });
}

function hiddenOnePositions() {
  return [
    ...ellipsePoints(292, 206, 92, 76, 12),
    ...ellipsePoints(428, 206, 92, 76, 12, Math.PI / 2),
    ...ellipsePoints(360, 346, 42, 88, 8, 0),
  ];
}

function hiddenTwoPositions() {
  return ellipsePoints(548, 268, 48, 126, 16);
}

function inputPositions() {
  return Array.from({ length: 14 }, (_, index) => ({ x: INPUT_X, y: 42 + index * 33.5 }));
}

function strongestInputs(weights, hiddenIndex, count = 2) {
  return weights
    .map((row, inputIndex) => ({ inputIndex, weight: row[hiddenIndex] }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, count);
}

function strongestHidden(weights, hiddenIndex, count = 3) {
  return weights
    .map((row, hidden1Index) => ({ hidden1Index, weight: row[hiddenIndex] }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, count);
}

function edge(source, target, weight, className, delay) {
  const strength = Math.min(1, Math.abs(weight) / 2.5);
  const width = 0.55 + strength * 1.8;
  const opacity = 0.07 + strength * 0.32;
  return `<path class="neural-edge ${className}" d="M${fmt(source.x)} ${fmt(source.y)} C${fmt((source.x + target.x) / 2)} ${fmt(source.y)}, ${fmt((source.x + target.x) / 2)} ${fmt(target.y)}, ${fmt(target.x)} ${fmt(target.y)}" stroke-width="${fmt(width)}" opacity="${opacity.toFixed(3)}" style="animation-delay:${delay}ms"/>`;
}

function nodeClass(value) {
  return value >= 0 ? 'pos' : 'neg';
}

function inputTitle(locale, key, value) {
  return `${translate(locale, `feature.${key}`)}: ${formatFeature(key, value)}`;
}

function formatFeature(key, value) {
  if (PERCENT_FEATURES.has(key)) return `${(value * 100).toFixed(2)}%`;
  return value.toFixed(3);
}

function fmt(value) {
  return Number(value).toFixed(1);
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

/**
 * 将真实前向计算画成可读的神经信号图。
 * 输入为原始特征与标准化输入；隐藏层节点按果蝇轮廓排布；连线只显示每层权重最大的路径。
 */
export function neuralMapSvg(neural, locale = 'zh-CN') {
  if (!neural || !Array.isArray(neural.inputs) || !Array.isArray(neural.a1) || !Array.isArray(neural.a2) || !Array.isArray(neural.probs)) {
    throw new RangeError('神经信号图数据不完整');
  }
  const language = localeTag(locale);
  const inputs = inputPositions();
  const hidden1 = hiddenOnePositions();
  const hidden2 = hiddenTwoPositions();
  const outputs = [
    { x: OUTPUT_X, y: 168, key: 'sell', color: 'sell' },
    { x: OUTPUT_X, y: 268, key: 'hold', color: 'hold' },
    { x: OUTPUT_X, y: 368, key: 'buy', color: 'buy' },
  ];
  const { W1, W2, W3 } = neural.weights;
  const edges = [];

  hidden1.forEach((target, hiddenIndex) => {
    strongestInputs(W1, hiddenIndex, 2).forEach(({ inputIndex, weight }, pathIndex) => {
      edges.push(edge(inputs[inputIndex], target, weight, nodeClass(neural.inputs[inputIndex]), hiddenIndex * 7 + pathIndex * 35));
    });
  });
  hidden2.forEach((target, hiddenIndex) => {
    strongestHidden(W2, hiddenIndex, 3).forEach(({ hidden1Index, weight }, pathIndex) => {
      edges.push(edge(hidden1[hidden1Index], target, weight, nodeClass(neural.a1[hidden1Index]), 90 + hiddenIndex * 9 + pathIndex * 30));
    });
  });
  hidden2.forEach((source, hiddenIndex) => {
    outputs.forEach((target, outputIndex) => {
      edges.push(edge(source, target, W3[hiddenIndex][outputIndex], target.color, 180 + hiddenIndex * 8 + outputIndex * 45));
    });
  });

  const inputNodes = inputs.map((point, index) => {
    const key = FEATURE_KEYS[index];
    const raw = neural.rawFeatures?.[index] ?? 0;
    const activation = neural.inputs[index];
    const radius = 5.5 + Math.min(3.5, Math.abs(activation) * 1.2);
    return `<g class="neural-node input-node ${nodeClass(activation)}" data-node="input" data-layer="input">
      <title>${esc(inputTitle(language, key, raw))}</title>
      <text class="neural-input-label" x="12" y="${fmt(point.y - 2)}">${esc(translate(locale, `feature.${key}`))}</text>
      <text class="neural-input-value" x="150" y="${fmt(point.y - 2)}" text-anchor="end">${esc(formatFeature(key, raw))}</text>
      <circle cx="${fmt(point.x)}" cy="${fmt(point.y)}" r="${fmt(radius)}"/>
    </g>`;
  }).join('');

  const hidden1Nodes = hidden1.map((point, index) => {
    const value = neural.a1[index];
    const radius = 4.8 + Math.abs(value) * 4.8;
    return `<g class="neural-node hidden-node ${nodeClass(value)}" data-node="hidden1" data-layer="hidden1">
      <title>H1[${index}] = ${value.toFixed(3)}</title>
      <circle cx="${fmt(point.x)}" cy="${fmt(point.y)}" r="${fmt(radius)}"/>
    </g>`;
  }).join('');

  const hidden2Nodes = hidden2.map((point, index) => {
    const value = neural.a2[index];
    const radius = 5.5 + Math.abs(value) * 5.5;
    return `<g class="neural-node hidden-node ${nodeClass(value)}" data-node="hidden2" data-layer="hidden2">
      <title>H2[${index}] = ${value.toFixed(3)}</title>
      <circle cx="${fmt(point.x)}" cy="${fmt(point.y)}" r="${fmt(radius)}"/>
    </g>`;
  }).join('');

  const outputNodes = outputs.map((point, index) => {
    const probability = neural.probs[index];
    const radius = 15 + probability * 13;
    return `<g class="neural-node output-node ${point.color}" data-node="output" data-layer="output">
      <title>${esc(translate(locale, `neural.${point.key}`))}: ${(probability * 100).toFixed(1)}%</title>
      <circle cx="${fmt(point.x)}" cy="${fmt(point.y)}" r="${fmt(radius)}"/>
      <text class="neural-output-label" x="${fmt(point.x)}" y="${fmt(point.y + 4)}" text-anchor="middle">${esc(translate(locale, `neural.${point.key}`))}</text>
      <text class="neural-output-value" x="${fmt(point.x)}" y="${fmt(point.y + 34)}" text-anchor="middle">${(probability * 100).toFixed(1)}%</text>
    </g>`;
  }).join('');

  const description = translate(locale, 'neural.mapAria');
  return `<svg class="neural-map" viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-label="${esc(description)}" xmlns="http://www.w3.org/2000/svg">
    <desc>${esc(description)} ${esc(translate(locale, 'neural.pathNote'))}</desc>
    <g class="neural-layer-labels">
      <text x="12" y="18">${esc(translate(locale, 'neural.input'))}</text>
      <text x="360" y="18" text-anchor="middle">${esc(translate(locale, 'neural.hidden1'))}</text>
      <text x="548" y="18" text-anchor="middle">${esc(translate(locale, 'neural.hidden2'))}</text>
      <text x="${OUTPUT_X}" y="18" text-anchor="middle">${esc(translate(locale, 'neural.output'))}</text>
    </g>
    <g class="neural-fly-outline" aria-hidden="true">
      <ellipse cx="292" cy="206" rx="102" ry="86"/>
      <ellipse cx="428" cy="206" rx="102" ry="86"/>
      <ellipse cx="360" cy="346" rx="52" ry="98"/>
      <circle cx="360" cy="112" r="34"/>
    </g>
    <g class="neural-edges">${edges.join('')}</g>
    ${inputNodes}
    ${hidden1Nodes}
    ${hidden2Nodes}
    ${outputNodes}
  </svg>`;
}
