/**
 * 玩家出战模式与开局性格画像：读写 localStorage、问卷计分与答案预填。
 * 不访问 DOM 布局，不依赖交易引擎。
 */

export const PROFILE_STORAGE_KEY = 'beat-the-fly:profile';

/** 问卷的 10 个题目名，与 index.html 中 #profile-form 的 radio name 一一对应。 */
export const PROFILE_QUESTIONS = Object.freeze([
  'risk', 'style', 'frequency', 'signal', 'stop', 'target', 'speed', 'volatility', 'fee', 'pain',
]);

function storageOf(doc) {
  return doc?.defaultView?.localStorage ?? globalThis.localStorage;
}

function readRawProfile(doc) {
  try {
    const raw = storageOf(doc)?.getItem(PROFILE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** 读取已保存的自动托管画像。若用户选了纯手动或未填写有效策略，则返回 null。 */
export function readPlayerProfile(doc) {
  const profile = readRawProfile(doc);
  if (!profile || profile.mode === 'manual') return null;
  if (!['trend', 'reversal', 'balanced', 'cash'].includes(profile.strategy)) return null;
  if (!['steady', 'balanced', 'aggressive'].includes(profile.risk)) return null;
  return { strategy: profile.strategy, risk: profile.risk };
}

/** 读取已保存的出战模式（'manual' | 'auto' | null）。旧版仅有 strategy/risk 时视为 'auto'。 */
export function readPlayerMode(doc) {
  const profile = readRawProfile(doc);
  if (!profile) return null;
  if (profile.mode === 'manual') return 'manual';
  return readPlayerProfile(doc) ? 'auto' : null;
}

/** 读取上次填写的 10 个答案，用于重新填写时预填。答案不完整时返回 null。 */
export function readPlayerAnswers(doc) {
  const answers = readRawProfile(doc)?.answers;
  if (!answers || typeof answers !== 'object') return null;
  if (!PROFILE_QUESTIONS.every((name) => typeof answers[name] === 'string')) return null;
  return answers;
}

export function persistPlayerProfile(doc, profile, answers) {
  try {
    storageOf(doc)?.setItem(PROFILE_STORAGE_KEY, JSON.stringify({ mode: 'auto', ...profile, answers }));
  } catch {
    // 问卷结果仍会在本次会话中生效。
  }
}

export function persistManualMode(doc) {
  try {
    const existing = readRawProfile(doc);
    const next = existing && typeof existing === 'object' ? { ...existing, mode: 'manual' } : { mode: 'manual' };
    storageOf(doc)?.setItem(PROFILE_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 模式选择仍会在本次会话中生效。
  }
}

/** 把 FormData 转成 { 题目名: 选项值 }，只保留问卷中的 10 题。 */
export function answersFromFormData(data) {
  return Object.fromEntries(PROFILE_QUESTIONS.map((name) => [name, String(data.get(name) ?? '')]));
}

export function profileFromFormData(data) {
  const riskScores = { steady: 0, balanced: 0, aggressive: 0 };
  const addRisk = (risk, points) => { if (risk in riskScores) riskScores[risk] += points; };
  addRisk(data.get('risk'), 2);
  addRisk({ high: 'aggressive', medium: 'balanced', low: 'steady' }[data.get('frequency')], 1);
  addRisk({ hard: 'steady', manual: 'balanced', hold: 'aggressive' }[data.get('stop')], 1);
  addRisk({ preserve: 'steady', beat: 'balanced', double: 'aggressive' }[data.get('target')], 1);
  addRisk({ fast: 'aggressive', medium: 'balanced', slow: 'steady' }[data.get('speed')], 1);
  addRisk({ fun: 'aggressive', neutral: 'balanced', panic: 'steady' }[data.get('volatility')], 1);
  addRisk({ minimize: 'steady', okay: 'balanced', ignore: 'aggressive' }[data.get('fee')], 1);
  addRisk({ missing: 'aggressive', high: 'balanced', volatility: 'steady', cash: 'steady' }[data.get('pain')], 1);
  const risk = Object.entries(riskScores).sort((a, b) => b[1] - a[1] || (a[0] === 'balanced' ? -1 : 1))[0][0];

  const strategyScores = { trend: 0, reversal: 0, balanced: 0, cash: 0 };
  const addStrategy = (strategy, points) => { if (strategy in strategyScores) strategyScores[strategy] += points; };
  addStrategy(data.get('style'), 2);
  addStrategy({ momentum: 'trend', oversold: 'reversal', value: 'balanced', relative: 'trend' }[data.get('signal')], 1);
  addStrategy({ missing: 'trend', high: 'reversal', volatility: 'balanced', cash: 'cash' }[data.get('pain')], 1);
  if (data.get('stop') === 'hold') addStrategy('trend', 1);
  if (data.get('stop') === 'hard') addStrategy('balanced', 1);
  const strategy = Object.entries(strategyScores).sort((a, b) => b[1] - a[1] || (a[0] === 'trend' ? -1 : 1))[0][0];
  return { strategy, risk };
}
