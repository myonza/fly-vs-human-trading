import { readFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT } from './local-fetch.js';

/**
 * 最小 DOM 替身：按 index.html 中的 id 与 data 属性建立元素，记录 hidden、disabled、innerHTML、
 * textContent 和事件处理函数。不做布局，不解析 innerHTML 生成的子元素。
 * 事件通过 handlers.click(event) 直接触发，event 用 eventFor(dataset) 构造。
 */

export const loadIndexHtml = () => readFileSync(path.join(ROOT, 'index.html'), 'utf-8');

function makeElement(dataset = {}, hidden = false) {
  return {
    hidden,
    textContent: '',
    innerHTML: '',
    value: '',
    disabled: false,
    className: '',
    dataset,
    attributes: {},
    handlers: {},
    classList: { add() {}, remove() {}, contains() { return false; } },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    addEventListener(type, handler) {
      this.handlers[type] = handler;
    },
    scrollIntoView() {},
  };
}

/**
 * @param {string} [html] index.html 的内容
 * @returns {{ doc: object, byId: (id: string) => object, sideButtons: object[], fractionButtons: object[] }}
 */
export function createDomStub(html = loadIndexHtml()) {
  const byId = new Map();
  for (const match of html.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
    const attrs = match[2];
    const id = attrs.match(/\sid="([^"]+)"/)?.[1];
    if (!id) continue;
    byId.set(id, makeElement({}, /\shidden(?=[\s/>]|$)/.test(attrs)));
  }
  const dataButtons = (name) =>
    [...html.matchAll(new RegExp(`data-${name}="([^"]+)"`, 'g'))].map((m) => makeElement({ [name]: m[1] }));
  const sideButtons = dataButtons('side');
  const fractionButtons = dataButtons('fraction');

  const doc = {
    getElementById: (id) => byId.get(id) ?? null,
    querySelectorAll: (selector) => {
      if (selector === '[data-side]') return sideButtons;
      if (selector === '[data-fraction]') return fractionButtons;
      return [];
    },
  };
  return { doc, byId: (id) => byId.get(id), sideButtons, fractionButtons };
}

/** 模拟点击事件：event.target.closest() 返回一个带 dataset 的按钮。 */
export function eventFor(dataset) {
  return { target: { closest: () => ({ dataset }) } };
}
