/**
 * 行情数据读取与校验（美股入门版）。
 *
 * 读取通过注入的 fetchFn 完成：浏览器中是 window.fetch，测试与无头脚本中是本地文件读取。
 * 任何加载或校验失败都抛出带中文说明的 Error。调用方据此显示错误与重试按钮，不使用替代数字。
 */
import { resolveLevel, validateModel, validateScenarioData } from './app-state.js';

export const DATA_ROOT = './data/';
export const INDEX_PATH = 'scenarios/index.json';

const REQUIRED_SCENARIO_FIELDS = Object.freeze([
  'id',
  'market',
  'title',
  'regime',
  'season_start',
  'season_end',
  'data',
  'model',
]);

/**
 * 返回一个读取 JSON 的函数。HTTP 非 2xx、网络错误和 JSON 解析错误都会抛出带文件路径的 Error。
 *
 * @param {(url: string) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>} fetchFn
 * @param {string} [root=DATA_ROOT] 数据根路径，拼在相对路径之前
 * @returns {(relPath: string) => Promise<any>}
 */
export function createJsonReader(fetchFn, root = DATA_ROOT) {
  return async function readJson(relPath) {
    let response;
    try {
      response = await fetchFn(root + relPath);
    } catch (cause) {
      throw new Error(`${relPath} 请求失败（${cause?.message ?? '网络错误'}）`);
    }
    if (!response?.ok) {
      throw new Error(`${relPath} 返回 HTTP ${response?.status ?? '未知'}`);
    }
    try {
      return await response.json();
    } catch {
      throw new Error(`${relPath} 不是有效的 JSON`);
    }
  };
}

/**
 * 读取并校验场景索引。
 *
 * @param {(relPath: string) => Promise<any>} readJson
 * @returns {Promise<object>} scenarios/index.json 的内容
 */
export async function loadCatalog(readJson) {
  const index = await readJson(INDEX_PATH);
  validateCatalog(index);
  return index;
}

/**
 * 校验索引的结构：场景列表非空，必填字段为非空字符串，同一市场内场景 id 不重复（不同市场可用相同 id），每个场景至少一关。
 * 每个场景所属的市场必须在 markets 中有名称、难度和货币（市场名称与难度只来自索引）。
 * 不通过时抛错。benchmark 字段缺失不算错误，界面会显示"暂缺"。
 *
 * @param {object} index
 */
export function validateCatalog(index) {
  if (!index || typeof index !== 'object' || !Array.isArray(index.scenarios) || index.scenarios.length === 0) {
    throw new Error('场景索引为空或格式不对');
  }
  const seen = new Set();
  for (const scenario of index.scenarios) {
    for (const field of REQUIRED_SCENARIO_FIELDS) {
      if (typeof scenario?.[field] !== 'string' || scenario[field] === '') {
        throw new Error(`场景索引缺少字段 ${field}（场景 ${scenario?.id ?? '未知'}）`);
      }
    }
    const key = `${scenario.market}/${scenario.id}`;
    if (seen.has(key)) {
      throw new Error(`场景 id 重复：${key}`);
    }
    seen.add(key);
    const market = index.markets?.[scenario.market];
    if (!market || typeof market.label !== 'string' || typeof market.difficulty !== 'string' || typeof market.currency !== 'string') {
      throw new Error(`市场 ${scenario.market} 缺少名称、难度或货币（场景 ${scenario.id}）`);
    }
    if (!Array.isArray(scenario.levels) || scenario.levels.length === 0) {
      throw new Error(`场景 ${scenario.id} 没有关卡`);
    }
  }
}

/**
 * 读取一个场景的行情与模型，并校验：行情对齐、模型形状、每关恰好 40 个交易日。
 * 任何一项不通过都抛错，不会进入游戏。
 *
 * @param {object} entry 索引中的场景项
 * @param {(relPath: string) => Promise<any>} readJson
 * @returns {Promise<{ data: object, model: object }>}
 */
export async function loadScenarioBundle(entry, readJson) {
  const [data, model] = await Promise.all([readJson(entry.data), readJson(entry.model)]);
  try {
    validateScenarioData(data);
    validateModel(model);
    for (const level of entry.levels) {
      resolveLevel(data.dates, level);
    }
  } catch (cause) {
    throw new Error(`场景 ${entry.id} 的数据校验失败：${cause.message}`);
  }
  return { data, model };
}
