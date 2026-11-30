/**
 * 命令行演示：五关果蝇基准（美股规则，每边 0.1%），并与交接文档第 4 节对照。
 *
 * 差额只用于核对。交接文档数字按旧的半费约定算出，不作为验收依据。
 * 基准文件 tests/fixtures/level-baseline-per-side.json 由测试比对。
 *
 * 用法（项目根目录）：
 *   node scripts/fly-levels-demo.js
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runFlyLevel } from '../src/fly-level.js';
import { US_RULES } from '../src/trading-engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

const INITIAL = 100_000;
const market = readJson('data/market_data.json');
const model = readJson('data/fly_model.json');
const handoff = readJson('tests/fixtures/handoff-levels.json');
const baseline = readJson('tests/fixtures/level-baseline-per-side.json');
const seriesByStock = market.symbols.map((symbol) => market.series[symbol]);

// 终端中中文字符占两列，按显示宽度对齐。
const cellWidth = (text) => [...String(text)].reduce((w, ch) => w + (/[\u1100-\uFFFF]/.test(ch) ? 2 : 1), 0);
const padStart = (text, width) => ' '.repeat(Math.max(0, width - cellWidth(text))) + text;
const padEnd = (text, width) => String(text) + ' '.repeat(Math.max(0, width - cellWidth(text)));
const money = (value) => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signedMoney = (value) => `${value >= 0 ? '+' : ''}${money(value)}`;
const signedPercent = (value) => `${value >= 0 ? '+' : ''}${(value * 100).toFixed(2)}%`;

const columns = [
  { title: '关卡', width: 4, align: 'start' },
  { title: '起点', width: 10, align: 'start' },
  { title: '终点', width: 10, align: 'start' },
  { title: '最终资产', width: 12 },
  { title: '收益', width: 9 },
  { title: '最大回撤', width: 9 },
  { title: '手续费', width: 10 },
  { title: '笔数', width: 5 },
  { title: '交接文档', width: 12 },
  { title: '差额', width: 11 },
];
const formatRow = (cells) =>
  columns
    .map((column, i) => (column.align === 'start' ? padEnd(cells[i], column.width) : padStart(cells[i], column.width)))
    .join(' ');
const indexOfDate = (date) => {
  const index = market.dates.indexOf(date);
  if (index < 0) throw new Error(`关卡日期不在数据中: ${date}`);
  return index;
};

const feePercent = (US_RULES.feeRate * 100).toFixed(1);
console.log(`五关果蝇基准（美股规则）｜每边 ${feePercent}%，与交接文档第 4 节差异，原因是费用修正`);
console.log(
  `起始 ${money(INITIAL)} 美元，${market.symbols.length} 只美股，每 ${model.metadata.rebalance_every} 个交易日调仓，最多 3 只，等权。` +
    '费用 = 每边成交额 × 费率，买入和卖出各计一次。',
);
console.log('');
console.log(formatRow(columns.map((c) => c.title)));

let maxDeviationFromBaseline = 0;
for (const level of handoff.levels) {
  const result = runFlyLevel({
    symbols: market.symbols,
    seriesByStock,
    model,
    rules: US_RULES,
    startIndex: indexOfDate(level.start),
    endIndex: indexOfDate(level.end),
    initialCash: INITIAL,
    rebalanceEvery: model.metadata.rebalance_every,
    threshold: model.metadata.score_threshold,
  });
  const trades = result.decisions.reduce((sum, d) => sum + d.trades.length, 0);
  const expected = baseline.levels.find((b) => b.index === level.index);
  maxDeviationFromBaseline = Math.max(maxDeviationFromBaseline, Math.abs(result.finalEquity - expected.finalEquity));

  console.log(
    formatRow([
      level.index,
      level.start,
      level.end,
      money(result.finalEquity),
      signedPercent(result.finalEquity / INITIAL - 1),
      signedPercent(result.maxDrawdown),
      money(result.feesPaid),
      trades,
      money(level.finalEquity),
      signedMoney(result.finalEquity - level.finalEquity),
    ]),
  );
}

console.log('');
console.log(`与基准文件 tests/fixtures/level-baseline-per-side.json 的最大偏差: ${maxDeviationFromBaseline.toFixed(4)} 美元`);
console.log('差额 = 本表最终资产 − 交接文档最终资产。交接文档按半费约定算出，只用于说明差异，不作为验收依据。');
console.log('说明: 简化神经网络，不是完整果蝇连接组。');
