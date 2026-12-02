import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { createAudioEngine } from '../src/audio.js';

test('没有 AudioContext 时音频引擎安全降级，不阻塞游戏', () => {
  const audio = createAudioEngine({ enabled: true });
  assert.equal(audio.isEnabled(), true);
  assert.doesNotThrow(() => {
    audio.unlock();
    audio.play('confirm');
    audio.play('buy');
    audio.startMusic();
    audio.stopMusic();
    audio.setEnabled(false);
  });
  assert.equal(audio.isEnabled(), false);
});

test('app.js 调用的所有音效名都在 audio.js 中有对应分支', () => {
  const appSource = readFileSync(new URL('../src/app.js', import.meta.url), 'utf-8');
  const audioSource = readFileSync(new URL('../src/audio.js', import.meta.url), 'utf-8');
  const played = [...appSource.matchAll(/audio\.play\([^)]*\)/g)]
    .flatMap((m) => [...m[0].matchAll(/'([a-z]+)'/g)].map((k) => k[1]));
  const handled = new Set([...audioSource.matchAll(/case '([a-z]+)':/g)].map((m) => m[1]));
  assert.ok(played.length > 0);
  for (const name of played) {
    assert.ok(handled.has(name), `audio.js 缺少音效分支: ${name}`);
  }
});
