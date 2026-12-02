/**
 * 规则页（index.html 的折叠区域）必须按市场说明规则。这里检查 A 股部分的必备条目，以及过期说明已删除。
 * 美股部分的必备句子由 tests/settlement.test.js 检查。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(ROOT, 'index.html'), 'utf-8');

test('规则页 A 股部分包含交易规则：T+1、涨跌停各板块幅度、除权日基准、100 股整手、卖出印花税、佣金与待核实标注', () => {
  const required = [
    'T+1',
    '主板 10%',
    '创业板与科创板 20%',
    'ST 5%',
    '前一交易日后复权价 ÷ 当日复权因子',
    '100 股',
    '卖出时收取',
    '0.05%',
    '万 2.5，每笔最低 5 元',
    '待核实',
    '停牌不能交易',
  ];
  for (const phrase of required) {
    assert.ok(html.includes(phrase), `规则页缺少：${phrase}`);
  }
});

test('规则页 A 股部分说明价格口径、除权与派息、候选池与前视偏差、剔除的股票、对照规则和诚实声明', () => {
  const required = [
    '不复权价（成交价）',
    '后复权价',
    '复权因子',
    '派息计入持股数',
    '沪深300、中证500、创业板指、科创50 当前成分的并集',
    '前视偏差',
    '689009',
    '买入持有对照',
    '果蝇与随机对照的停牌规则',
    '不承诺盈利',
    '不构成投资建议',
    '虚拟资金',
    '不是完整果蝇连接组',
  ];
  for (const phrase of required) {
    assert.ok(html.includes(phrase), `规则页缺少：${phrase}`);
  }
});

test('规则页不再包含过期说明：只有美股、A 股尚未加入、结算依据的旧口径', () => {
  for (const phrase of ['本版只有美股入门版', 'A 股地狱版尚未加入', '标普 500 指数的涨跌确认阶段']) {
    assert.ok(!html.includes(phrase), `规则页不应包含过期说明：${phrase}`);
  }
});

test('规则页按市场分节：美股与 A 股规则各自成节', () => {
  assert.ok(html.includes('<h2 data-i18n="rules.us">美股入门版规则</h2>'));
  assert.ok(html.includes('<h2 data-i18n="rules.cn">A 股地狱版规则</h2>'));
  assert.ok(html.indexOf('<h2 data-i18n="rules.us">美股入门版规则</h2>') < html.indexOf('<h2 data-i18n="rules.cn">A 股地狱版规则</h2>'));
});
