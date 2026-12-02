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
    style: {},
    dataset,
    attributes: {},
    handlers: {},
    classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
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
    const el = makeElement({}, /\shidden(?=[\s/>]|$)/.test(attrs));
    const placeholderKey = attrs.match(/\sdata-i18n-placeholder="([^"]+)"/)?.[1];
    if (placeholderKey) el.attributes['data-i18n-placeholder'] = placeholderKey;
    el.getAttribute = (name) => el.attributes[name] ?? null;
    byId.set(id, el);
  }
  const placeholderEls = [...byId.values()].filter((el) => el.attributes['data-i18n-placeholder']);
  const dataButtons = (name) =>
    [...html.matchAll(new RegExp(`data-${name}="([^"]+)"`, 'g'))].map((m) => makeElement({ [name]: m[1] }));
  const sideButtons = dataButtons('side');
  const fractionButtons = dataButtons('fraction');
  const indicatorButtons = dataButtons('indicator');
  const strategyButtons = dataButtons('strategy');
  const riskButtons = dataButtons('risk');

  const doc = {
    documentElement: { lang: 'zh-CN', dataset: {} },
    defaultView: {
      localStorage: {
        getItem: (key) => key === 'beat-the-fly:profile' ? JSON.stringify({ strategy: 'trend', risk: 'balanced' }) : null,
        setItem() {},
      },
      // 定时器只记录不执行：测试通过 stopAutoAfterEntry 或手动调用回调来推进时间。
      setTimeout() { return 1; },
      clearTimeout() {},
    },
    getElementById: (id) => byId.get(id) ?? null,
    querySelectorAll: (selector) => {
      if (selector === '[data-side]') return sideButtons;
      if (selector === '[data-fraction]') return fractionButtons;
      if (selector === '[data-indicator]') return indicatorButtons;
      if (selector === '[data-strategy]') return strategyButtons;
      if (selector === '[data-risk]') return riskButtons;
      if (selector === '[data-i18n-placeholder]') return placeholderEls;
      return [];
    },
  };
  return { doc, byId: (id) => byId.get(id), sideButtons, fractionButtons, indicatorButtons, strategyButtons, riskButtons };
}

/** 模拟点击事件：event.target.closest() 返回一个带 dataset 的按钮。 */
export function eventFor(dataset) {
  return { target: { closest: () => ({ dataset }) } };
}
