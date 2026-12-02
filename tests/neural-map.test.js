import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createLevelGame } from '../src/app-state.js';
import { neuralMapSvg } from '../src/neural-map.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf8'));
const index = readJson('data/scenarios/index.json');
const entry = index.scenarios.find((scenario) => scenario.market === 'US' && scenario.id === '2008-crisis');
const data = readJson(`data/${entry.data}`);
const model = readJson(`data/${entry.model}`);

function lockedNeural() {
  const game = createLevelGame({ entry, data, model, levelIndex: 0 });
  game.chooseHold();
  game.lockAndAdvance();
  return game.getView({ selectedSymbol: data.pool[0] }).neural;
}

test('神经信号图包含 14 输入、32 + 16 隐藏节点和 3 个决策输出', () => {
  const svg = neuralMapSvg(lockedNeural(), 'en');
  assert.equal((svg.match(/data-node="input"/g) ?? []).length, 14);
  assert.equal((svg.match(/data-node="hidden1"/g) ?? []).length, 32);
  assert.equal((svg.match(/data-node="hidden2"/g) ?? []).length, 16);
  assert.equal((svg.match(/data-node="output"/g) ?? []).length, 3);
  assert.equal((svg.match(/class="neural-edge /g) ?? []).length, 160);
  assert.match(svg, /Market inputs/);
  assert.match(svg, /Hidden · 32/);
  assert.match(svg, /Sell/);
  assert.match(svg, /Hold/);
  assert.match(svg, /Buy/);
  assert.match(svg, /Simplified neural network/);
});

test('神经信号图使用真实输入值与概率，并提供中文标签', () => {
  const neural = lockedNeural();
  const svg = neuralMapSvg(neural, 'zh-CN');
  assert.match(svg, /行情输入/);
  assert.match(svg, /隐藏层 · 32/);
  assert.match(svg, /交易决策/);
  assert.match(svg, new RegExp(`${(neural.probs[2] * 100).toFixed(1)}%`));
  assert.match(svg, /H1\[0\] = -?\d+\.\d{3}/);
});

test('神经信号图拒绝不完整数据', () => {
  assert.throws(() => neuralMapSvg(null), /神经信号图数据不完整/);
});
