/**
 * 会话状态：市场选择、场景选择、关卡进度、进入关卡、结算后的导航。不访问 DOM，不做金融计算。
 *
 * 流程：首页选市场（美股入门版或 A 股地狱版）→ 该市场的场景列表 → 关卡列表 → 游戏。
 * 市场名称、难度、货币和场景信息全部来自 data/scenarios/index.json。
 *
 * 进度只保存在内存中。刷新页面即创建新会话，回到市场选择（本版不做复制成绩和本地存档）。
 * 关卡顺序：第 1 关默认开放；第 n 关需先完成第 n−1 关。每个市场、每个场景独立计算。
 * 进度键为 ${市场}:${场景 id}#${关卡下标}，例如 US:2020-covid#0 与 CN:2020-covid#0 互不影响。
 * 关卡中途离开不算完成，进度不保存。
 */
import { LEVEL_DAYS, createLevelGame, rulesForMarket, summarizeRules } from './app-state.js';
import { loadCatalog, loadScenarioBundle } from './catalog.js';

export const SCREEN = Object.freeze({
  LOADING: 'loading',
  ERROR: 'error',
  MARKETS: 'markets',
  SCENARIOS: 'scenarios',
  LEVELS: 'levels',
  GAME: 'game',
});

export const LEVEL_STATUS = Object.freeze({
  COMPLETED: 'completed',
  OPEN: 'open',
  LOCKED: 'locked',
});

export const SESSION_REJECT = Object.freeze({
  NO_ACTIVE_MARKET: 'NO_ACTIVE_MARKET',
  UNKNOWN_MARKET: 'UNKNOWN_MARKET',
  NO_ACTIVE_SCENARIO: 'NO_ACTIVE_SCENARIO',
  UNKNOWN_SCENARIO: 'UNKNOWN_SCENARIO',
  UNKNOWN_LEVEL: 'UNKNOWN_LEVEL',
  LEVEL_LOCKED: 'LEVEL_LOCKED',
  NO_ACTIVE_LEVEL: 'NO_ACTIVE_LEVEL',
  LEVEL_NOT_FINISHED: 'LEVEL_NOT_FINISHED',
  NO_NEXT_LEVEL: 'NO_NEXT_LEVEL',
  NOTHING_TO_RETRY: 'NOTHING_TO_RETRY',
  LOAD_FAILED: 'LOAD_FAILED',
  SUPERSEDED: 'SUPERSEDED',
});

const REGIME_LABELS = Object.freeze({ bear: '熊市', bull: '牛市', reversal: '反转' });
const DIFFICULTY_LABELS = Object.freeze({ entry: '入门', hell: '地狱' });
/** 索引中场景没有给出基准名称时使用（美股场景的基准为标普 500）。 */
const DEFAULT_BENCHMARK_NAME = '标普 500';

/**
 * 进度键：市场、场景 id 与关卡下标。同一场景 id 在不同市场中是不同的场景。
 *
 * @param {string} market
 * @param {string} scenarioId
 * @param {number} index 关卡下标，从 0 开始
 * @returns {string} 例如 'US:2020-covid#0'
 */
export function progressKey(market, scenarioId, index) {
  return `${market}:${scenarioId}#${index}`;
}

/** 场景数据缓存的键，同样包含市场。 */
export function bundleKey(market, scenarioId) {
  return `${market}:${scenarioId}`;
}

const ok = () => ({ ok: true });
const reject = (code, message) => ({ ok: false, reason: { code, message } });
const failureText = (cause) => `加载失败：${cause?.message ?? String(cause)}`;

/**
 * @param {object} deps
 * @param {(relPath: string) => Promise<any>} deps.readJson 见 catalog.js 的 createJsonReader
 */
export function createSession({ readJson }) {
  if (typeof readJson !== 'function') {
    throw new TypeError('createSession 需要 readJson 函数');
  }

  let screen = SCREEN.LOADING;
  /** @type {null | { action: 'catalog' } | { action: 'scenario', scenarioId: string } } */
  let error = null;
  let errorMessage = null;
  let catalog = null;
  /** 当前选中的市场（'US' 或 'CN'），在市场选择页为 null。 */
  let market = null;
  let scenario = null;
  let levelIndex = 0;
  let game = null;
  let token = 0;
  const bundles = new Map();
  const completed = new Set();

  const marketIds = () => (catalog ? Object.keys(catalog.markets).filter((id) => scenariosOf(id).length > 0) : []);
  const scenariosOf = (marketId) => (catalog ? catalog.scenarios.filter((s) => s.market === marketId) : []);
  const findScenario = (id) => scenariosOf(market).find((s) => s.id === id) ?? null;
  const isCompleted = (entry, index) => completed.has(progressKey(entry.market, entry.id, index));
  const completedCountOf = (entry) => entry.levels.filter((_, i) => isCompleted(entry, i)).length;
  const isOpen = (entry, index) => index === 0 || isCompleted(entry, index - 1) || isCompleted(entry, index);
  const gameFinished = () => game !== null && game.getView().finished;
  const currencyOf = (marketId) => catalog?.markets?.[marketId]?.currency;

  function levelRows(entry) {
    const dates = bundles.get(bundleKey(entry.market, entry.id))?.data?.dates;
    return entry.levels.map((level, i) => {
      let status = LEVEL_STATUS.LOCKED;
      if (isCompleted(entry, i)) status = LEVEL_STATUS.COMPLETED;
      else if (isOpen(entry, i)) status = LEVEL_STATUS.OPEN;
      const endIndex = dates ? dates.indexOf(level.end) : -1;
      const end = endIndex > 0 ? dates[endIndex - 1] : level.end;
      return { index: i, number: i + 1, start: level.start, end, days: LEVEL_DAYS, status };
    });
  }

  function marketInfo(marketId) {
    const info = catalog.markets[marketId];
    return {
      id: marketId,
      label: info.label,
      difficulty: info.difficulty,
      difficultyLabel: DIFFICULTY_LABELS[info.difficulty] ?? info.difficulty,
      currency: info.currency,
      scenarioCount: scenariosOf(marketId).length,
      rules: summarizeRules(rulesForMarket(marketId)),
    };
  }

  function scenarioInfo(entry) {
    const value = entry.benchmark?.return_pct;
    return {
      id: entry.id,
      market: entry.market,
      title: entry.title,
      regime: entry.regime,
      regimeLabel: REGIME_LABELS[entry.regime] ?? entry.regime,
      seasonText: `${entry.season_start} 至 ${entry.season_end}`,
      benchmarkName: entry.benchmark?.name ?? DEFAULT_BENCHMARK_NAME,
      benchmarkSymbol: entry.benchmark?.symbol ?? null,
      /** 基准指数在场景区间的涨跌（小数，0.0123 表示 +1.23%）。索引缺失时为 null，界面显示"暂缺"。 */
      benchmarkReturn: Number.isFinite(value) ? value / 100 : null,
      rationale: entry.rationale ?? '',
      levelCount: entry.levels.length,
      completedCount: completedCountOf(entry),
    };
  }

  /** 启动：读取场景索引。成功后进入市场选择；失败则进入错误状态，可以重试。 */
  async function start() {
    screen = SCREEN.LOADING;
    error = null;
    errorMessage = null;
    try {
      catalog = await loadCatalog(readJson);
    } catch (cause) {
      catalog = null;
      error = { action: 'catalog' };
      errorMessage = failureText(cause);
      screen = SCREEN.ERROR;
      return reject(SESSION_REJECT.LOAD_FAILED, errorMessage);
    }
    screen = SCREEN.MARKETS;
    return ok();
  }

  /**
   * 选择市场，进入该市场的场景列表。切换市场会放弃进行中的场景加载。
   *
   * @param {string} marketId 'US' 或 'CN'
   */
  function selectMarket(marketId) {
    if (!catalog) return reject(SESSION_REJECT.NOTHING_TO_RETRY, '场景索引尚未加载');
    if (!marketIds().includes(marketId)) return reject(SESSION_REJECT.UNKNOWN_MARKET, `找不到市场：${marketId}`);
    token++;
    market = marketId;
    scenario = null;
    levelIndex = 0;
    game = null;
    error = null;
    errorMessage = null;
    screen = SCREEN.SCENARIOS;
    return ok();
  }

  /**
   * 打开当前市场的场景：读取该场景的行情与模型。成功后进入关卡列表；失败则进入错误状态，不进入关卡。
   *
   * @param {string} scenarioId
   */
  async function openScenario(scenarioId) {
    if (!market) return reject(SESSION_REJECT.NO_ACTIVE_MARKET, '请先选择市场');
    const entry = findScenario(scenarioId);
    if (!entry) return reject(SESSION_REJECT.UNKNOWN_SCENARIO, `找不到场景：${scenarioId}`);

    const attempt = ++token;
    scenario = entry;
    levelIndex = 0;
    game = null;
    error = null;
    errorMessage = null;
    const key = bundleKey(entry.market, entry.id);
    if (bundles.has(key)) {
      screen = SCREEN.LEVELS;
      return ok();
    }

    screen = SCREEN.LOADING;
    try {
      const bundle = await loadScenarioBundle(entry, readJson);
      bundles.set(key, bundle);
    } catch (cause) {
      if (attempt !== token) return reject(SESSION_REJECT.SUPERSEDED, '已切换到其他场景');
      error = { action: 'scenario', scenarioId: entry.id };
      errorMessage = failureText(cause);
      screen = SCREEN.ERROR;
      return reject(SESSION_REJECT.LOAD_FAILED, errorMessage);
    }
    if (attempt !== token) return reject(SESSION_REJECT.SUPERSEDED, '已切换到其他场景');
    screen = SCREEN.LEVELS;
    return ok();
  }

  /** 重试上一次失败的加载（索引或场景文件）。 */
  function retry() {
    if (error?.action === 'catalog') return start();
    if (error?.action === 'scenario') return openScenario(error.scenarioId);
    return reject(SESSION_REJECT.NOTHING_TO_RETRY, '当前没有需要重试的加载');
  }

  /**
   * 进入关卡。第 n 关只有在第 n−1 关完成后才开放；已开放的关卡可以重玩。
   * 进入时新建一局，账户为初始资金，日期为关卡第 1 天。
   *
   * @param {number} index 从 0 开始
   */
  function enterLevel(index) {
    if (!scenario || !bundles.has(bundleKey(scenario.market, scenario.id))) {
      return reject(SESSION_REJECT.NO_ACTIVE_SCENARIO, '请先选择场景');
    }
    if (!Number.isInteger(index) || index < 0 || index >= scenario.levels.length) {
      return reject(SESSION_REJECT.UNKNOWN_LEVEL, `没有第 ${index + 1} 关`);
    }
    if (!isOpen(scenario, index)) {
      return reject(SESSION_REJECT.LEVEL_LOCKED, `第 ${index + 1} 关尚未开放，需先完成第 ${index} 关`);
    }
    const { data, model } = bundles.get(bundleKey(scenario.market, scenario.id));
    game = createLevelGame({
      entry: scenario,
      data,
      model,
      levelIndex: index,
      currency: currencyOf(scenario.market),
    });
    levelIndex = index;
    screen = SCREEN.GAME;
    error = null;
    errorMessage = null;
    return ok();
  }

  /** 结算后重玩本关：回到第 1 天，账户为初始资金。本关的完成状态保留。 */
  function replayLevel() {
    if (!gameFinished()) {
      return reject(SESSION_REJECT.LEVEL_NOT_FINISHED, '本关结束后才能重玩');
    }
    return enterLevel(levelIndex);
  }

  /** 结算后进入下一关。 */
  function nextLevel() {
    if (!gameFinished()) {
      return reject(SESSION_REJECT.LEVEL_NOT_FINISHED, '本关结束后才能进入下一关');
    }
    if (levelIndex + 1 >= scenario.levels.length) {
      return reject(SESSION_REJECT.NO_NEXT_LEVEL, '本场景已是最后一关');
    }
    return enterLevel(levelIndex + 1);
  }

  /**
   * 锁定并推进一天。到达终点时把本关记为已完成。
   * 返回值与 app-state.js 的 lockAndAdvance 相同。
   */
  function lockAndAdvance() {
    if (game === null) {
      return reject(SESSION_REJECT.NO_ACTIVE_LEVEL, '当前没有进行中的关卡');
    }
    const result = game.lockAndAdvance();
    if (result.ok && game.getView().finished) {
      completed.add(progressKey(scenario.market, scenario.id, levelIndex));
    }
    return result;
  }

  /** 离开当前局回到关卡列表。本局未完成，进度不保存。 */
  function backToLevels() {
    if (!scenario || !bundles.has(bundleKey(scenario.market, scenario.id))) {
      return reject(SESSION_REJECT.NO_ACTIVE_SCENARIO, '请先选择场景');
    }
    game = null;
    error = null;
    errorMessage = null;
    screen = SCREEN.LEVELS;
    return ok();
  }

  /** 回到当前市场的场景选择。进行中的加载会被放弃。 */
  function backToScenarios() {
    if (!catalog) {
      return reject(SESSION_REJECT.NOTHING_TO_RETRY, '场景索引尚未加载');
    }
    if (!market) {
      return reject(SESSION_REJECT.NO_ACTIVE_MARKET, '请先选择市场');
    }
    token++;
    scenario = null;
    levelIndex = 0;
    game = null;
    error = null;
    errorMessage = null;
    screen = SCREEN.SCENARIOS;
    return ok();
  }

  /** 回到市场选择。进行中的加载会被放弃。 */
  function backToMarkets() {
    if (!catalog) {
      return reject(SESSION_REJECT.NOTHING_TO_RETRY, '场景索引尚未加载');
    }
    token++;
    market = null;
    scenario = null;
    levelIndex = 0;
    game = null;
    error = null;
    errorMessage = null;
    screen = SCREEN.MARKETS;
    return ok();
  }

  /**
   * 界面需要的全部会话数据。错误状态下不包含任何关卡或行情数字。
   * 行情数字（资产、收益等）只能来自 session.game.getView()。
   */
  function view() {
    const showLevels = screen === SCREEN.LEVELS || screen === SCREEN.GAME;
    const finished = gameFinished();
    const hasNext = finished && levelIndex + 1 < (scenario?.levels.length ?? 0);
    const selected = market && catalog ? catalog.markets[market] : null;
    return {
      screen,
      error: error ? { action: error.action, message: errorMessage } : null,
      markets: catalog ? marketIds().map(marketInfo) : [],
      market,
      marketLabel: selected?.label ?? null,
      currency: selected?.currency ?? null,
      scenarios: catalog && market ? scenariosOf(market).map(scenarioInfo) : [],
      /** 所有市场的场景依据（规则页使用）。 */
      basis: catalog
        ? catalog.scenarios.map((s) => ({
            market: s.market,
            id: s.id,
            marketLabel: catalog.markets[s.market].label,
            title: s.title,
            rationale: s.rationale ?? '',
          }))
        : [],
      scenario: scenario ? scenarioInfo(scenario) : null,
      levels: scenario && showLevels ? levelRows(scenario) : [],
      levelIndex,
      finished,
      nextLevel: { available: hasNext, number: hasNext ? levelIndex + 2 : null },
    };
  }

  return {
    /** 当前进行中的一局（app-state 的 createLevelGame 返回值），没有时为 null。 */
    get game() {
      return game;
    },
    start,
    retry,
    selectMarket,
    openScenario,
    enterLevel,
    replayLevel,
    nextLevel,
    lockAndAdvance,
    backToLevels,
    backToScenarios,
    backToMarkets,
    view,
  };
}
