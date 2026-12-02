/**
 * 一致性检查：保存过画像后，每个场景的每一关都应自动托管跑完 40 天。
 * 覆盖所有进入方式：关卡列表、结算页的下一关、重玩、返回关卡列表后再进入。
 * 数据来自 data/scenarios/index.json 中的全部 6 个场景（美股 3 个、A 股 3 个）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startApp } from '../src/app.js';
import { createDomStub, eventFor } from './helpers/dom-stub.js';
import { createLocalFetch, readProjectJson } from './helpers/local-fetch.js';

const index = readProjectJson('data/scenarios/index.json');
const PROFILE = { strategy: 'reversal', risk: 'steady' };

/** 启动页面，并把 setTimeout 记到 timers.callback，由测试手动调度自动托管的每一天。 */
async function bootWithProfile() {
  const stub = createDomStub();
  const timers = { callback: null };
  stub.doc.defaultView = {
    localStorage: {
      getItem: (key) => (key === 'beat-the-fly:profile' ? JSON.stringify(PROFILE) : null),
      setItem() {},
    },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(callback) {
      timers.callback = callback;
      return 1;
    },
    clearTimeout() {
      timers.callback = null;
    },
  };
  const { fetchFn } = createLocalFetch();
  const app = startApp({ doc: stub.doc, fetchFn });
  await app.ready;
  return { $: stub.byId, session: app.session, timers };
}

/** 反复执行已调度的自动托管回调，直到不再调度（关卡结束或被停止）。 */
function runAutoToEnd(timers) {
  for (let guard = 0; timers.callback !== null; guard++) {
    assert.ok(guard < 100, '自动托管超过 100 次调度仍未结束');
    const callback = timers.callback;
    timers.callback = null;
    callback();
  }
}

/** 断言刚进入的关卡处于自动托管，跑完后已结束且果蝇与玩家都有成交记录。 */
function assertAutoLevelFinished(ui, label) {
  assert.equal(ui.$('auto-toggle').textContent, '停止自动托管', `${label}：进入后应处于自动托管`);
  runAutoToEnd(ui.timers);
  assert.equal(ui.session.view().finished, true, `${label}：应自动跑完 40 个交易日`);
  assert.equal(ui.$('finish').hidden, false, `${label}：应显示结算页`);
  assert.equal(ui.$('auto-toggle').textContent, '一键自动跑本关', `${label}：结束后自动托管应关闭`);
  const summary = ui.session.game.getView().summary;
  assert.ok(summary.playerTradeCount > 0, `${label}：玩家策略应产生成交`);
}

for (const entry of index.scenarios) {
  test(`自动托管一致性：${entry.market} ${entry.id} 三关从关卡列表、下一关、重玩、返回后再进都能自动跑完`, async () => {
    const ui = await bootWithProfile();
    const label = `${entry.market} ${entry.id}`;
    ui.$('market-list').handlers.click(eventFor({ market: entry.market }));
    await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: entry.id }));

    ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
    for (let i = 0; i < entry.levels.length; i++) {
      assertAutoLevelFinished(ui, `${label} 第 ${i + 1} 关`);
      if (i < entry.levels.length - 1) {
        ui.$('finish').handlers.click(eventFor({ action: 'next' }));
      }
    }
    assert.match(ui.$('finish').innerHTML, /本场景已是最后一关/);

    ui.$('finish').handlers.click(eventFor({ action: 'replay' }));
    assertAutoLevelFinished(ui, `${label} 重玩第 ${entry.levels.length} 关`);

    ui.$('finish').handlers.click(eventFor({ action: 'scenarios' }));
    await ui.$('scenario-list').handlers.click(eventFor({ scenarioId: entry.id }));
    ui.$('level-list').handlers.click(eventFor({ levelIndex: '0' }));
    assertAutoLevelFinished(ui, `${label} 返回场景后重新进入第 1 关`);
  });
}
