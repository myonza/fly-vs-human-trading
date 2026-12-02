import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startApp } from '../src/app.js';
import { flyMascotSvg } from '../src/fly-mascot.js';
import { localizeError, translate } from '../src/i18n.js';
import { createDomStub, eventFor } from './helpers/dom-stub.js';
import { createLocalFetch } from './helpers/local-fetch.js';

test('英文切换覆盖市场、场景、关卡与交易界面，并保留中文默认', async () => {
  const stub = createDomStub();
  const { fetchFn } = createLocalFetch();
  const app = startApp({ doc: stub.doc, fetchFn });
  await app.ready;

  assert.equal(app.getLocale(), 'zh');
  assert.match(stub.byId('market-list').innerHTML, /美股入门版/);
  assert.match(stub.byId('home-fly').innerHTML, /<svg class="fly-mascot/);

  app.setLocale('en');
  assert.equal(app.getLocale(), 'en');
  assert.equal(stub.doc.documentElement.dataset.locale, 'en');
  assert.equal(stub.byId('lang-en').attributes['aria-pressed'], 'true');
  assert.equal(stub.byId('lang-zh').attributes['aria-pressed'], 'false');
  assert.equal(stub.byId('stock-search').attributes.placeholder, 'Try AAPL / Apple');
  assert.match(stub.byId('market-list').innerHTML, /US Stocks · Rookie/);
  assert.match(stub.byId('market-list').innerHTML, /China A-Shares · Hell/);
  assert.match(stub.byId('market-list').innerHTML, /0\.1% fee per side/);

  stub.byId('market-list').handlers.click(eventFor({ market: 'US' }));
  assert.match(stub.byId('market-hint').textContent, /US Stocks · Rookie: 3 historical scenarios/);
  assert.match(stub.byId('scenario-list').innerHTML, /2008 Financial Crisis: Lehman Falls/);

  await stub.byId('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  stub.byId('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(stub.byId('level-label').textContent, 'Level 1 / 3');
  assert.equal(stub.byId('day-label').textContent, 'Day 1 / 40');
  assert.equal(stub.byId('stock-price-head').textContent, 'Adjusted close');
  assert.match(stub.byId('draft-preview').textContent, /^Preview Buy AAPL:/);
  assert.match(stub.byId('fly-stage').innerHTML, /fly-mascot--thinking/);
  assert.match(stub.byId('game-fly-avatar').innerHTML, /<svg class="fly-mascot/);

  stub.byId('confirm-order').handlers.click();
  stub.byId('lock-button').handlers.click();
  assert.doesNotMatch(stub.byId('fly-body').innerHTML, /\{symbol\}|\[symbol\]/);
  assert.match(stub.byId('fly-body').innerHTML, /NVDA score 0\.353/);

  app.setLocale('zh');
  assert.equal(app.getLocale(), 'zh');
  assert.equal(stub.doc.documentElement.dataset.locale, 'zh');
  assert.equal(stub.byId('level-label').textContent, '第 1 关 / 共 3 关');
  assert.equal(stub.byId('stock-price-head').textContent, '复权收盘');
});

test('果蝇角色包含翅膀、耳机、领带与可访问名称', () => {
  const svg = flyMascotSvg('winner', '果蝇交易员');
  assert.match(svg, /class="fly-mascot fly-mascot--winner"/);
  assert.match(svg, /aria-label="果蝇交易员"/);
  assert.match(svg, /fly-wing-left/);
  assert.match(svg, /fly-brain/);
  assert.match(svg, /fly-blush/);
  assert.match(svg, /fly-headset/);
  assert.match(svg, /fly-tie/);
});

test('英文错误提示覆盖常见交易拒绝原因', () => {
  assert.equal(translate('en', 'trade.buy'), 'Buy');
  assert.equal(
    localizeError('en', '601318 当日买入的股份当日不能卖出'),
    '601318 cannot be sold on the same day it was bought (T+1).',
  );
  assert.equal(
    localizeError('en', 'AAPL 没有持仓，无法卖出'),
    'AAPL has no position to sell.',
  );
});
