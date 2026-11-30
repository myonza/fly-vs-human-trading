import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 读取项目内的 JSON 文件（测试的期望值来源）。 */
export const readProjectJson = (relPath) => JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'));

/**
 * 与 window.fetch 接口兼容的本地读取函数。URL 形如 './data/scenarios/index.json'，映射到项目目录。
 *
 * @param {object} [options]
 * @param {Map<string, 'http' | 'network'>} [options.failures] 每个 URL 只在第一次请求时失败，之后恢复正常。
 *   用于模拟加载失败和重试。
 * @returns {{ fetchFn: Function, calls: string[] }}
 */
export function createLocalFetch({ failures = new Map() } = {}) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const plan = failures.get(url);
    if (plan !== undefined) {
      failures.delete(url);
      if (plan === 'network') {
        throw new TypeError('Failed to fetch');
      }
      return { ok: false, status: 500, json: async () => ({}) };
    }
    const file = path.join(ROOT, url);
    if (!existsSync(file)) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const text = readFileSync(file, 'utf-8');
    return { ok: true, status: 200, json: async () => JSON.parse(text) };
  };
  return { fetchFn, calls };
}
