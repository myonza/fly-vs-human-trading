/**
 * 重新填写画像：入口按钮的显示、预填上次答案、取消不改动已保存画像、
 * 提交后只影响之后进入的关卡（当前一局保持原策略）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startApp } from '../src/app.js';
import { createDomStub, eventFor } from './helpers/dom-stub.js';
import { createLocalFetch } from './helpers/local-fetch.js';

const STORAGE_KEY = 'beat-the-fly:profile';

/** 与 index.html 中问卷一致的全部答案：偏好激进、趋势追击、其余字段任选合法值。 */
const FULL_ANSWERS = {
  risk: 'aggressive',
  style: 'trend',
  frequency: 'high',
  signal: 'momentum',
  stop: 'hold',
  target: 'double',
  speed: 'fast',
  volatility: 'fun',
  fee: 'ignore',
  pain: 'missing',
};

/** 把问卷答案转成 FormData 替身，只实现 get 接口（与 profileFromFormData 使用的接口一致）。 */
function fakeFormData(answers) {
  return class {
    constructor() {
      this.values = answers;
    }

    get(name) {
      return this.values[name] ?? null;
    }
  };
}

/**
 * 启动页面并控制 localStorage。stored 为 null 表示没有画像。
 * 返回的 store 对象记录所有写入，用于断言“取消时不写入”。
 */
async function boot(stored) {
  const stub = createDomStub();
  const store = { value: stored, writes: [] };
  let timer = null;
  stub.doc.defaultView = {
    localStorage: {
      getItem: (key) => (key === STORAGE_KEY ? store.value : null),
      setItem: (key, value) => {
        store.writes.push(value);
        store.value = value;
      },
    },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(callback) {
      timer = callback;
      return 1;
    },
    clearTimeout() {
      timer = null;
    },
  };
  const { fetchFn } = createLocalFetch();
  const app = startApp({ doc: stub.doc, fetchFn });
  await app.ready;
  return { $: stub.byId, session: app.session, store, runTimer: () => { const cb = timer; timer = null; cb?.(); } };
}

test('没有画像时不显示重新填写按钮，已有画像时显示', async () => {
  const fresh = await boot(null);
  assert.equal(fresh.$('reset-profile').hidden, true);

  const saved = await boot(JSON.stringify({ strategy: 'trend', risk: 'balanced' }));
  assert.equal(saved.$('reset-profile').hidden, false);
});

test('重新填写按钮带有中英文翻译键', async () => {
  const { readFileSync } = await import('node:fs');
  const { translate } = await import('../src/i18n.js');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf-8');
  assert.match(html, /id="reset-profile"[^>]*data-i18n="profile\.reset"/);
  assert.equal(translate('zh', 'profile.reset'), '重新填写画像');
  assert.equal(translate('en', 'profile.reset'), 'Retake survey');
});

test('点击重新填写：打开问卷且不写入存储', async () => {
  // 预填选中单选框依赖真实 DOM 的 querySelector，DOM 替身不支持，因此预填在浏览器中手动验证。
  const ui = await boot(JSON.stringify({ strategy: 'trend', risk: 'aggressive', answers: FULL_ANSWERS }));
  ui.$('reset-profile').handlers.click();
  assert.equal(ui.$('profile-modal').hidden, false);
  assert.equal(ui.store.writes.length, 0, '打开问卷本身不写入存储');
});

test('取消重新填写：不写入存储，原画像保持不变', async () => {
  const original = JSON.stringify({ strategy: 'trend', risk: 'balanced', answers: { ...FULL_ANSWERS, risk: 'steady' } });
  const ui = await boot(original);
  ui.$('reset-profile').handlers.click();
  ui.$('profile-cancel').handlers.click();
  assert.equal(ui.$('profile-modal').hidden, true);
  assert.equal(ui.store.writes.length, 0);
  assert.equal(ui.store.value, original);
});

test('重新填写提交后：存储更新为新画像与答案，当前一局保持原策略', async () => {
  const original = JSON.stringify({ strategy: 'trend', risk: 'balanced', answers: { ...FULL_ANSWERS, style: 'trend' } });
  const ui = await boot(original);
  ui.$('market-list').handlers.click(eventFor({ market: 'US' }));
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  ui.runTimer();
  const before = ui.session.game.getView().strategy;
  assert.equal(before.id, 'trend');

  ui.$('reset-profile').handlers.click();
  const realFormData = globalThis.FormData;
  globalThis.FormData = fakeFormData({ ...FULL_ANSWERS, style: 'reversal', signal: 'oversold', pain: 'high' });
  try {
    ui.$('profile-form').handlers.submit({ preventDefault() {}, target: {} });
  } finally {
    globalThis.FormData = realFormData;
  }

  const saved = JSON.parse(ui.store.value);
  assert.ok(saved.answers, '提交后保存答案');
  assert.equal(saved.answers.style, 'reversal');
  assert.equal(saved.strategy, 'reversal');
  assert.equal(ui.session.game.getView().strategy.id, 'trend', '当前一局的策略不因重新填写而改变');
});

test('关卡内打开问卷：暂停自动托管，取消后恢复托管', async () => {
  const ui = await boot(JSON.stringify({ strategy: 'trend', risk: 'balanced', answers: FULL_ANSWERS }));
  ui.$('market-list').handlers.click(eventFor({ market: 'US' }));
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(ui.$('auto-toggle').textContent, '停止自动托管');

  ui.$('reset-profile').handlers.click();
  assert.equal(ui.$('auto-toggle').textContent, '一键自动跑本关', '问卷打开时托管暂停');
  assert.equal(ui.$('decision-timer').hidden, true, '问卷打开时倒计时停止');

  ui.$('profile-cancel').handlers.click();
  assert.equal(ui.$('auto-toggle').textContent, '停止自动托管', '取消后恢复托管');
  assert.equal(ui.$('profile-modal').hidden, true);
});

test('关卡内打开问卷后，倒计时从剩余时间继续，不重置为完整时长', async () => {
  // 用可控的 Date.now 模拟时间流逝，验证剩余时间不被重置。
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const ui = await boot(JSON.stringify({ strategy: 'trend', risk: 'balanced', answers: FULL_ANSWERS }));
    ui.$('market-list').handlers.click(eventFor({ market: 'US' }));
    await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
    ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
    ui.$('auto-toggle').handlers.click();
    ui.$('auto-toggle').handlers.click();
    assert.equal(ui.$('timer-seconds').textContent, '60', '进入后倒计时为完整 60 秒');

    now += 20_000;
    ui.$('reset-profile').handlers.click();
    now += 60_000;
    ui.$('profile-cancel').handlers.click();
    assert.equal(ui.$('timer-seconds').textContent, '40', '问卷中停留的 60 秒不计入，剩余 40 秒从暂停处继续');
  } finally {
    Date.now = realNow;
  }
});

test('旧版存储（没有 answers 字段）仍能读取画像并开启自动托管', async () => {
  const ui = await boot(JSON.stringify({ strategy: 'reversal', risk: 'steady' }));
  ui.$('market-list').handlers.click(eventFor({ market: 'US' }));
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2020-covid' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(ui.$('auto-toggle').textContent, '停止自动托管', '旧版画像仍会自动托管');
  assert.equal(ui.$('reset-profile').hidden, false);
});

test('旧版画像重填问卷时显示提示，首次填写与含答案重填时不显示', async () => {
  const fresh = await boot(null);
  fresh.$('market-list').handlers.click(eventFor({ market: 'US' }));
  await fresh.$('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  fresh.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(fresh.$('profile-modal').hidden, false);
  assert.equal(fresh.$('profile-legacy-hint').hidden, true, '首次填写不显示旧版提示');

  const legacy = await boot(JSON.stringify({ strategy: 'reversal', risk: 'steady' }));
  legacy.$('reset-profile').handlers.click();
  assert.equal(legacy.$('profile-legacy-hint').hidden, false, '缺少逐题答案时提示重新选择');

  const full = await boot(JSON.stringify({ strategy: 'trend', risk: 'balanced', answers: FULL_ANSWERS }));
  full.$('reset-profile').handlers.click();
  assert.equal(full.$('profile-legacy-hint').hidden, true, '已有逐题答案时不显示旧版提示');
});

test('首次进入关卡可选择纯手动模式或展开性格问卷，并可中途切回纯手动', async () => {
  const ui = await boot(null);
  ui.$('market-list').handlers.click(eventFor({ market: 'US' }));
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));

  assert.equal(ui.$('profile-modal').hidden, false);
  assert.equal(ui.$('mode-choice-panel').hidden, false, '首次显示模式二选一');
  assert.equal(ui.$('survey-fields').hidden, true, '未点问卷前先不铺开 10 道题');

  ui.$('choose-manual-mode').handlers.click();
  assert.equal(ui.$('profile-modal').hidden, true);
  assert.equal(ui.$('game').hidden, false);
  assert.equal(ui.$('auto-toggle').textContent, '一键自动跑本关', '纯手动模式不自动托管');
  assert.equal(ui.$('trade-pane-manual').hidden, false, '纯手动模式默认打开手动下单面板');
  assert.equal(JSON.parse(ui.store.value).mode, 'manual');
  assert.equal(ui.$('reset-profile').hidden, true);

  ui.$('back-to-levels').handlers.click();
  assert.match(ui.$('level-mode-text').textContent, /纯手动操盘/);
  ui.$('level-mode-switch').handlers.click();
  assert.equal(ui.$('mode-choice-panel').hidden, false);
  ui.$('choose-auto-mode').handlers.click();
  assert.equal(ui.$('mode-choice-panel').hidden, true);
  assert.equal(ui.$('survey-fields').hidden, false, '点击填写问卷后展开 10 道题');

  const realFormData = globalThis.FormData;
  globalThis.FormData = fakeFormData(FULL_ANSWERS);
  try {
    ui.$('profile-form').handlers.submit({ preventDefault() {}, target: {} });
  } finally {
    globalThis.FormData = realFormData;
  }
  assert.equal(JSON.parse(ui.store.value).mode, 'auto');
  assert.equal(ui.$('reset-profile').hidden, false);

  ui.$('reset-profile').handlers.click();
  assert.equal(ui.$('switch-manual-in-modal').hidden, false);
  ui.$('switch-manual-in-modal').handlers.click();
  assert.equal(ui.$('profile-modal').hidden, true);
  assert.equal(JSON.parse(ui.store.value).mode, 'manual');
});

test('关卡自动托管中打开弹窗切回纯手动模式，不会在关闭弹窗后自动恢复托管', async () => {
  const ui = await boot(JSON.stringify({ strategy: 'trend', risk: 'balanced', answers: FULL_ANSWERS }));
  ui.$('market-list').handlers.click(eventFor({ market: 'US' }));
  await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: '2008-crisis' }));
  ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
  assert.equal(ui.$('auto-toggle').textContent, '停止自动托管');

  ui.$('reset-profile').handlers.click();
  assert.equal(ui.$('switch-manual-in-modal').hidden, false);
  ui.$('switch-manual-in-modal').handlers.click();
  assert.equal(ui.$('profile-modal').hidden, true);
  assert.equal(ui.$('auto-toggle').textContent, '一键自动跑本关', '切回纯手动后不应恢复自动托管');
  assert.equal(ui.$('trade-pane-manual').hidden, false, '应自动切到手动下单页签');
});
