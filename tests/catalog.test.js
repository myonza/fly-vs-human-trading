import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createJsonReader, loadCatalog, validateCatalog } from '../src/catalog.js';
import { createLocalFetch, readProjectJson } from './helpers/local-fetch.js';

const index = readProjectJson('data/scenarios/index.json');
const clone = () => structuredClone(index);

test('场景索引校验：真实索引通过；空列表、缺字段、重复 id、没有关卡的场景被拒绝', () => {
  assert.doesNotThrow(() => validateCatalog(index));

  assert.throws(() => validateCatalog({ scenarios: [] }), /为空或格式不对/);

  const missingTitle = clone();
  delete missingTitle.scenarios[0].title;
  assert.throws(() => validateCatalog(missingTitle), /缺少字段 title/);

  const duplicate = clone();
  duplicate.scenarios[1].id = duplicate.scenarios[0].id;
  duplicate.scenarios[1].market = duplicate.scenarios[0].market;
  assert.throws(() => validateCatalog(duplicate), /场景 id 重复/);

  const sameIdOtherMarket = clone();
  sameIdOtherMarket.scenarios[1].id = sameIdOtherMarket.scenarios[0].id;
  sameIdOtherMarket.scenarios[1].market = 'CN';
  assert.doesNotThrow(() => validateCatalog(sameIdOtherMarket));

  const noLevels = clone();
  noLevels.scenarios[2].levels = [];
  assert.throws(() => validateCatalog(noLevels), /没有关卡/);
});

test('读取失败的说明包含文件路径与原因：HTTP 错误、网络错误、非 JSON 响应', async () => {
  const httpFail = createJsonReader(async () => ({ ok: false, status: 404, json: async () => ({}) }));
  await assert.rejects(httpFail('scenarios/index.json'), /scenarios\/index\.json 返回 HTTP 404/);

  const networkFail = createJsonReader(async () => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(networkFail('scenarios/index.json'), /scenarios\/index\.json 请求失败（Failed to fetch）/);

  const notJson = createJsonReader(async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError('bad json');
    },
  }));
  await assert.rejects(notJson('scenarios/index.json'), /不是有效的 JSON/);
});

test('loadCatalog 从本地数据读取真实索引', async () => {
  const { fetchFn, calls } = createLocalFetch();
  const loaded = await loadCatalog(createJsonReader(fetchFn));
  assert.deepEqual(calls, ['./data/scenarios/index.json']);
  assert.equal(loaded.scenarios.length, index.scenarios.length);
});

test('唯一性按市场 + id：同一市场内重复的 id 被拒绝，不同市场的相同 id 允许；市场信息缺失时拒绝', () => {
  const crossMarket = clone();
  const us = crossMarket.scenarios.find((s) => s.market === 'US' && s.id === '2020-covid');
  const cn = crossMarket.scenarios.find((s) => s.market === 'CN' && s.id === '2020-covid');
  assert.ok(us && cn, '真实索引中两个市场都有 2020-covid');
  assert.doesNotThrow(() => validateCatalog(crossMarket));

  const sameMarket = clone();
  sameMarket.scenarios.find((s) => s.market === 'CN' && s.id === '2024-policy-rally').id = '2015-crash';
  assert.throws(() => validateCatalog(sameMarket), /场景 id 重复：CN\/2015-crash/);

  const noMarketLabel = clone();
  delete noMarketLabel.markets.CN.label;
  assert.throws(() => validateCatalog(noMarketLabel), /市场 CN 缺少名称、难度或货币/);
});

test('真实索引的市场名称、难度与货币来自 markets 字段', () => {
  assert.deepEqual(
    Object.entries(index.markets).map(([id, m]) => [id, m.label, m.difficulty, m.currency]),
    [
      ['US', '美股入门版', 'entry', 'USD'],
      ['CN', 'A 股地狱版', 'hell', 'CNY'],
    ],
  );
});
