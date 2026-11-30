/**
 * 命令行演示：打印某一天果蝇的分数、选中的股票和权重。
 *
 * 用法（项目根目录）：
 *   node scripts/fly-demo.js [YYYY-MM-DD]
 * 默认日期为测试期第一天（2026-01-02）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeFeatures, decideTargets, forward, prepareInput } from '../src/fly-model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const TOP_K = 3;
const market = readJson('data/market_data.json');
const model = readJson('data/fly_model.json');
const symbols = market.symbols;

const defaultDate = model.metadata.tested_on.split('..')[0];
const requested = process.argv[2] ?? defaultDate;
const dayIndex = market.dates.indexOf(requested);
if (dayIndex < 0) {
  console.error(`日期 ${requested} 不在数据中。可用范围: ${market.dates[0]} 至 ${market.dates.at(-1)}`);
  process.exit(1);
}

const seriesByStock = symbols.map((symbol) => market.series[symbol]);
const features = computeFeatures(seriesByStock, dayIndex);
const details = features.map((row) => forward(prepareInput(row, model), model));
const scores = details.map((d) => d.score);
const weights = decideTargets(scores, { topK: TOP_K, threshold: model.metadata.score_threshold, symbols });

const pad = (text, width) => String(text).padEnd(width);
console.log(`果蝇决策  日期 ${market.dates[dayIndex]}  (数据第 ${dayIndex} 个交易日)`);
console.log(`模型 ${model.architecture}，训练期 ${model.metadata.trained_on}，门槛 ${model.metadata.score_threshold}，最多 ${TOP_K} 只，等权`);
console.log('');
console.log(`${pad('股票', 7)}${pad('分数', 10)}${pad('P(卖)', 9)}${pad('P(持)', 9)}${pad('P(买)', 9)}${pad('权重', 8)}`);
symbols.forEach((symbol, i) => {
  const [pSell, pHold, pBuy] = details[i].probs;
  console.log(
    `${pad(symbol, 7)}${pad(scores[i].toFixed(4), 10)}${pad(pSell.toFixed(3), 9)}${pad(pHold.toFixed(3), 9)}${pad(pBuy.toFixed(3), 9)}${(weights[i] * 100).toFixed(2)}%`,
  );
});
console.log('');

const chosen = symbols.map((symbol, i) => ({ symbol, weight: weights[i] })).filter((x) => x.weight > 0);
if (chosen.length === 0) {
  console.log('无正分股票，果蝇空仓。');
} else {
  console.log(`选中: ${chosen.map((x) => `${x.symbol} ${(x.weight * 100).toFixed(2)}%`).join(', ')}`);
}
console.log('说明: 简化神经网络，不是完整果蝇连接组。');
