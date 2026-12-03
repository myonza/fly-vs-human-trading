/**
 * 页面控制器：把 session.js 的状态渲染到 index.html，并把点击转换为 session 与 app-state.js 的调用。
 * 资产、手续费和果蝇动作都来自交易引擎（经 app-state.js 的 getView），这里不做金融计算。
 *
 * 界面支持中文与英文。语言只影响展示，不改变会话、行情、模型或交易结果。
 */
import { DEFAULT_INITIAL_CASH, LEVEL_DAYS, REBALANCE_EVERY } from './app-state.js';
import { DECISION_SECONDS, DECISION_TIMER_TICK_MS, DECISION_WARNING_SECONDS } from './config.js';
import { DATA_ROOT, createJsonReader } from './catalog.js';
import { candlestickChartSvg, equityChartSvg } from './chart.js';
import { neuralMapSvg } from './neural-map.js';
import { createAudioEngine } from './audio.js';
import { LEVEL_STATUS, SCREEN, createSession } from './session.js';
import { describeSettlement, formatMoney, formatSignedPct as signedPct } from './settlement.js';
import { flyIconSvg, flyMascotSvg } from './fly-mascot.js';
import {
  PROFILE_QUESTIONS,
  answersFromFormData,
  persistManualMode,
  persistPlayerProfile,
  profileFromFormData,
  readPlayerAnswers,
  readPlayerMode,
  readPlayerProfile,
} from './profile.js';
import {
  benchmarkText,
  localeTag,
  localizeError,
  marketText,
  normalizeLocale,
  regimeText,
  scenarioRationale,
  scenarioText,
  translate,
  translateRule,
} from './i18n.js';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const DEFAULT_FRACTION = 0.25;
const LOCALE_STORAGE_KEY = 'beat-the-fly:locale';
const SOUND_STORAGE_KEY = 'beat-the-fly:sound';
/** 进入关卡后，自动托管开始第一天前的等待时间，让玩家先看到盘面。 */
const AUTO_START_DELAY_MS = 1200;

const priceFormatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sharesFormatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const wholeSharesFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/**
 * 挂载页面并开始加载场景索引。
 *
 * @param {object} [options]
 * @param {Document} [options.doc] 含 index.html 元素的文档（测试时传入替身）
 * @param {(url: string) => Promise<Response>} [options.fetchFn] 读取数据的函数
 * @returns {{ session: object, ready: Promise<unknown>, setLocale: (locale: string) => void, getLocale: () => string }} ready 在首次加载结束后完成
 */
export function startApp({ doc = globalThis.document, fetchFn = (url) => globalThis.fetch(url) } = {}) {
  const el = bindElements(doc);
  const session = createSession({ readJson: createJsonReader(fetchFn, DATA_ROOT) });
  const audio = createAudioEngine({ enabled: readSoundPreference(doc) });
  let locale = readLocale(doc);
  let ui = freshUi();
  /** 当前市场的货币代码，由 render 按会话状态更新。 */
  let currency = 'USD';
  let decisionTimerId = null;
  let decisionDeadline = 0;
  let decisionTimerKey = null;
  let autoTimerId = null;
  let pendingEntryAction = null;
  /** 本次会话中选择的出战模式（'manual' | 'auto' | null）与问卷画像。 */
  let playerMode = null;
  let playerProfile = null;
  /** 本局决策倒计时是否开启；关闭时可自由看盘思考。 */
  let timerEnabled = true;
  /** 自动托管启动时的交易日序号，用于和果蝇对齐每 3 个交易日调仓一次。 */
  let autoAnchorDay = 1;
  /** 打开问卷前是否处于自动托管，关闭时据此恢复。 */
  let profileModalPausedAuto = false;
  /** 打开问卷时决策倒计时的剩余毫秒，关闭后从这里继续计时；未在倒计时中为 null。 */
  let profileModalRemainingMs = null;

  applyStaticLocale();
  bindEvents();
  const ready = dispatch(() => session.start());
  return { session, ready, setLocale, getLocale: () => locale };

  function t(key, vars) {
    return translate(locale, key, vars);
  }

  function sideLabel(side) {
    return t(side === 'buy' ? 'trade.buy' : 'trade.sell');
  }

  function money(value) {
    return formatMoney(value, currency, localeTag(locale));
  }

  function signedMoney(value) {
    return `${value > 0 ? '+' : value < 0 ? '-' : ''}${money(Math.abs(value))}`;
  }

  function freshUi() {
    return {
      symbol: null,
      side: 'buy',
      fraction: DEFAULT_FRACTION,
      message: null,
      stockQuery: '',
      stockFilter: 'all',
      stockSort: 'default',
      tradeTab: 'manual',
      strategy: 'trend',
      risk: 'balanced',
      auto: false,
      indicators: { ma: true, volume: true, rsi: true, macd: false, bollinger: false },
    };
  }

  function resetOrderDraft() {
    ui.side = 'buy';
    ui.fraction = DEFAULT_FRACTION;
  }

  function messageText(message) {
    if (!message) return '';
    return message.key ? t(message.key, message.vars) : localizeError(locale, message.text);
  }

  /** 执行 session 操作后重绘。异步操作先显示加载状态，结束后再重绘。 */
  function dispatch(action) {
    const outcome = action();
    render();
    return Promise.resolve(outcome).then(() => render());
  }

  /** 打开出战方式 / 性格问卷弹窗。首次未选模式时先展示二选一；重填时直接展开问卷。 */
  function openProfileModal({ showModeChoice = false } = {}) {
    // 问卷打开时暂停自动托管和决策倒计时，避免玩家填写期间天数被推进。
    profileModalPausedAuto = ui.auto;
    profileModalRemainingMs = decisionTimerKey !== null ? Math.max(0, decisionDeadline - Date.now()) : null;
    if (ui.auto) stopAuto();
    stopDecisionTimer();
    const answers = readPlayerAnswers(doc);
    if (answers) {
      for (const name of PROFILE_QUESTIONS) {
        const radio = el.profileForm.querySelector?.(`input[name="${name}"][value="${answers[name]}"]`);
        if (radio) radio.checked = true;
      }
    } else {
      el.profileForm.reset?.();
    }
    const profile = activeProfile();
    if (el.modeChoicePanel) el.modeChoicePanel.hidden = !showModeChoice;
    if (el.surveyFields) el.surveyFields.hidden = showModeChoice;
    if (el.switchManualInModal) el.switchManualInModal.hidden = showModeChoice || !profile;
    if (el.profileLegacyHint) el.profileLegacyHint.hidden = Boolean(answers) || !profile;
    el.profileModal.hidden = false;
    if (showModeChoice) {
      el.chooseManualMode?.focus?.();
    } else {
      el.surveyFields?.querySelector?.('input')?.focus?.();
    }
    render();
  }

  /**
   * 关闭问卷。关卡内纯粹的重新填写（没有待进入的关卡）若打开前在托管，则恢复托管。
   * 提交后要进入关卡时由 enterLevel 设置状态，这里不恢复，避免旧关卡的定时器残留。
   */
  function closeProfileModal() {
    const inSameLevel = pendingEntryAction === null && session.view().screen === SCREEN.GAME
      && session.game && !session.game.getView().finished;
    const shouldResume = profileModalPausedAuto && inSameLevel;
    el.profileModal.hidden = true;
    pendingEntryAction = null;
    profileModalPausedAuto = false;
    // 进入新关卡时丢弃暂停的剩余时间，新关卡从完整倒计时开始。
    if (!inSameLevel) profileModalRemainingMs = null;
    if (shouldResume) {
      ui.auto = true;
      scheduleAutoDay();
    }
    render();
  }

  /** 问卷画像：选了纯手动模式时返回 null，否则返回本次会话或本地存储的自动托管画像。 */
  function activeProfile() {
    if (playerMode === 'manual') return null;
    return playerProfile ?? readPlayerProfile(doc);
  }

  function activeMode() {
    return playerMode ?? readPlayerMode(doc);
  }

  /**
   * 进入关卡、重玩或下一关：成功则重置本局界面状态，失败则在关卡列表显示原因。
   * 自动托管画像存在时默认开启自动托管（每 3 个交易日调仓），纯手动模式直接开始手动交易。
   */
  function enterLevel(action) {
    const outcome = action();
    if (outcome.ok) {
      ui = freshUi();
      const profile = activeProfile();
      if (profile) {
        ui.strategy = profile.strategy;
        ui.risk = profile.risk;
        ui.tradeTab = 'strategy';
        session.game.setStrategy({ id: profile.strategy, risk: profile.risk });
        ui.auto = true;
        autoAnchorDay = 1;
      }
      audio.unlock();
      audio.startMusic();
      audio.play('start');
      if (ui.auto) scheduleAutoDay();
    } else {
      ui.message = { kind: 'error', text: outcome.reason.message };
    }
    render();
  }

  function render() {
    const view = session.view();
    currency = view.currency ?? currency;
    updateLocaleControls();
    // 只有已填写过问卷时才显示重新填写；首次填写由关卡点击自动弹出。
    if (el.resetProfile) el.resetProfile.hidden = !activeProfile();

    if (view.screen === SCREEN.LOADING) {
      showPanel('status');
      showStatus(t('app.loading'), { retry: false, back: false });
    } else if (view.screen === SCREEN.ERROR) {
      showPanel('status');
      const detail = localizeError(locale, view.error.message);
      showStatus(`${detail} ${t('app.loadHint')}`, { retry: true, back: view.error.action === 'scenario' });
    } else if (view.screen === SCREEN.MARKETS) {
      showPanel('markets');
      renderMarkets(view);
    } else if (view.screen === SCREEN.SCENARIOS) {
      showPanel('scenarios');
      renderScenarios(view);
    } else if (view.screen === SCREEN.LEVELS) {
      showPanel('levels');
      renderLevels(view);
    } else {
      showPanel('game');
      renderGame(view);
    }
    renderBasis(view);
  }

  function showPanel(name) {
    if (name !== 'game') {
      stopDecisionTimer();
      stopAuto();
      audio.stopMusic();
    }
    el.status.hidden = name !== 'status';
    el.marketScreen.hidden = name !== 'markets';
    el.scenarioScreen.hidden = name !== 'scenarios';
    el.levelScreen.hidden = name !== 'levels';
    el.game.hidden = name !== 'game';
    el.flyCompanion.hidden = name !== 'game';
  }

  function showStatus(text, { retry, back }) {
    el.statusText.textContent = text;
    el.retry.hidden = !retry;
    el.statusBack.hidden = !back;
  }

  function updateTimerToggleControl() {
    if (!el.timerToggle) return;
    el.timerToggle.setAttribute('aria-pressed', String(timerEnabled));
    el.timerToggle.textContent = t(timerEnabled ? 'hud.timerOn' : 'hud.timerOff');
    if (el.hudTimerNote) el.hudTimerNote.textContent = t(timerEnabled ? 'hud.timerNoteOn' : 'hud.timerNoteOff');
  }

  function ensureDecisionTimer(gv, view) {
    updateTimerToggleControl();
    // 问卷打开期间或玩家关闭倒计时时保持暂停。
    const profileOpen = el.profileModal.hidden === false;
    if (gv.finished || profileOpen || !timerEnabled) {
      stopDecisionTimer();
      if (!gv.finished && !timerEnabled && el.gameHud) {
        el.gameHud.classList.add('paused');
        el.hudTimerSeconds.textContent = '∞';
        if (el.hudTimerProgress?.style) el.hudTimerProgress.style.width = '100%';
      }
      return;
    }
    el.gameHud?.classList.remove('paused');
    const key = `${view.market}:${view.scenario.id}:${gv.levelNumber}:${gv.date}`;
    if (decisionTimerKey === key && decisionTimerId !== null) {
      updateDecisionTimer();
      return;
    }

    stopDecisionTimer();
    decisionTimerKey = key;
    // 从问卷暂停中恢复时沿用剩余时间，否则从完整的倒计时开始。
    const resumeMs = profileModalRemainingMs;
    profileModalRemainingMs = null;
    decisionDeadline = Date.now() + (resumeMs ?? DECISION_SECONDS * 1000);
    el.decisionTimer.hidden = false;
    updateDecisionTimer();

    const startInterval = doc.defaultView?.setInterval;
    if (typeof startInterval === 'function') {
      decisionTimerId = startInterval.call(doc.defaultView, tickDecisionTimer, DECISION_TIMER_TICK_MS);
    }
  }

  function tickDecisionTimer() {
    const remaining = decisionDeadline - Date.now();
    if (remaining > 0) {
      updateDecisionTimer();
      return;
    }

    stopDecisionTimer();
    audio.play('warning');
    const gv = session.game?.getView();
    if (!gv || gv.finished) return;
    const hadDecision = gv.decision !== null;
    if (!hadDecision) session.game.chooseHold();
    const result = session.lockAndAdvance();
    if (result.ok) audio.play('day');
    ui.message = result.ok
      ? { kind: 'info', key: hadDecision ? 'trade.timeoutOrder' : 'trade.timeoutHold', vars: { date: gv.date } }
      : { kind: 'error', text: result.reason.message };
    render();
    if (result.ok && session.view().finished) playFinishSound();
  }

  function updateDecisionTimer() {
    const remainingMs = Math.max(0, decisionDeadline - Date.now());
    const remainingSeconds = Math.ceil(remainingMs / 1000);
    const ratio = Math.max(0, Math.min(1, remainingMs / (DECISION_SECONDS * 1000)));
    el.timerSeconds.textContent = String(remainingSeconds);
    if (el.timerProgress.style) el.timerProgress.style.width = `${(ratio * 100).toFixed(1)}%`;
    el.hudTimerSeconds.textContent = String(remainingSeconds);
    if (el.hudTimerProgress.style) el.hudTimerProgress.style.width = `${(ratio * 100).toFixed(1)}%`;
    if (remainingSeconds <= DECISION_WARNING_SECONDS) {
      el.decisionTimer.classList.add('warning');
      el.flyCompanion.classList.add('urgent');
      el.gameHud.classList.add('warning');
    } else {
      el.decisionTimer.classList.remove('warning');
      el.flyCompanion.classList.remove('urgent');
      el.gameHud.classList.remove('warning');
    }
  }

  function resetDecisionTimer() {
    if (decisionTimerKey === null) return;
    decisionDeadline = Date.now() + DECISION_SECONDS * 1000;
    updateDecisionTimer();
  }

  function stopDecisionTimer() {
    if (decisionTimerId !== null) {
      const clearInterval = doc.defaultView?.clearInterval;
      if (typeof clearInterval === 'function') clearInterval.call(doc.defaultView, decisionTimerId);
    }
    decisionTimerId = null;
    decisionTimerKey = null;
    if (el.decisionTimer) el.decisionTimer.hidden = true;
    el.flyCompanion?.classList.remove('urgent');
    el.gameHud?.classList.remove('warning');
  }

  function playFinishSound() {
    const winner = session.game?.getView().summary?.winner;
    if (winner === 'player') audio.play('victory');
    else if (winner === 'fly') audio.play('defeat');
    else if (winner === 'tie') audio.play('tie');
  }

  function renderMarkets(view) {
    el.homeFly.innerHTML = flyMascotSvg('idle', t('hero.opponentName'));
    el.marketList.innerHTML = view.markets.map((market) => marketCard(market, locale)).join('');
  }

  function renderScenarios(view) {
    const label = marketText(locale, view.market).label;
    el.marketHint.textContent = t('scenario.hint', {
      market: label,
      count: view.scenarios.length,
      days: LEVEL_DAYS,
      cash: money(DEFAULT_INITIAL_CASH),
    });
    el.scenarioList.innerHTML = view.scenarios.map((scenario, index) => scenarioCard(scenario, index, locale)).join('');
  }

  /** 规则页的场景依据：列出所有市场的场景。 */
  function renderBasis(view) {
    el.scenarioBasis.innerHTML = view.basis
      .map((b) => {
        const market = marketText(locale, b.market).label;
        const title = scenarioText(locale, b.market, b.id, b.title);
        const rationale = scenarioRationale(locale, b.market, b.id, b.rationale || t('scenario.basisMissing'));
        return `<li>${esc(market)} · ${esc(title)}：${esc(rationale)}</li>`;
      })
      .join('');
  }

  function renderLevels(view) {
    const s = view.scenario;
    el.levelScenarioTitle.textContent = scenarioText(locale, s.market, s.id, s.title);
    el.levelProgress.textContent = t('level.progress', {
      market: marketText(locale, s.market).label,
      done: s.completedCount,
      total: s.levelCount,
    });
    el.levelBasis.textContent = scenarioRationale(locale, s.market, s.id, s.rationale);
    el.levelBenchmark.textContent = benchmarkSentence(s, locale);
    if (el.levelModeBar) {
      const mode = activeMode();
      const profile = activeProfile();
      el.levelModeBar.hidden = !mode;
      if (mode) {
        el.levelModeText.textContent = profile
          ? t('level.modeAuto', {
              strategy: t(`strategy.${profile.strategy}`),
              risk: t(riskKey(profile.risk)),
            })
          : t('level.modeManual');
      }
    }
    el.levelList.innerHTML = view.levels.map((row) => levelCard(row, locale)).join('');
    el.levelMessage.textContent = messageText(ui.message);
    el.levelMessage.className = `message ${ui.message?.kind ?? ''}`.trim();
  }

  function renderGame(view) {
    const game = session.game;
    if (ui.symbol === null) {
      ui.symbol = game.getView().stocks[0].symbol;
    }
    const gv = game.getView({ selectedSymbol: ui.symbol });
    ensureDecisionTimer(gv, view);
    renderCompanion(gv);
    renderHud(gv);
    renderHeader(gv, view);
    renderScoreboard(gv);
    renderFinish(gv, view);
    renderChart(gv);
    renderEquityChart(gv);
    renderStocks(gv);
    renderDetail(gv);
    renderTradePanel(gv, game);
    renderFly(gv);
    renderNeural(gv);
    renderLog(gv);
  }

  function renderHud(gv) {
    el.gameHud.hidden = gv.finished;
    if (gv.finished) return;
    el.hudDate.textContent = gv.date;
    el.hudDay.textContent = t('game.dayProgress', { day: gv.dayNumber, total: gv.dayTotal });
  }

  function renderCompanion(gv) {
    let state = 'thinking';
    let statusKey = 'companion.thinking';
    if (gv.finished) {
      state = gv.summary?.winner === 'fly' ? 'winner' : gv.summary?.winner === 'player' ? 'sad' : 'thinking';
      statusKey = 'companion.finished';
    } else if (ui.auto) {
      state = 'thinking';
      statusKey = 'strategy.autoRunning';
      el.companionStatus.textContent = t(statusKey, { strategy: t(`strategy.${ui.strategy}`) });
      el.hudFlyStatus.textContent = el.companionStatus.textContent;
    } else if (gv.decision?.type === 'hold') {
      state = 'idle';
      statusKey = 'companion.hold';
    } else if (gv.decision?.type === 'order') {
      state = gv.decision.side === 'buy' ? 'buying' : 'selling';
      statusKey = gv.decision.side === 'buy' ? 'companion.buy' : 'companion.sell';
    }

    el.flyCompanion.className = `fly-companion ${state}`;
    el.companionMascot.innerHTML = flyMascotSvg(state, t('hero.opponentName'));
    el.companionSpeech.textContent = t('fly.buzz');
    const statusText = statusKey === 'strategy.autoRunning'
      ? t(statusKey, { strategy: t(`strategy.${ui.strategy}`) })
      : t(statusKey);
    el.companionStatus.textContent = statusText;
    el.hudFlyStatus.textContent = statusText;
  }

  function renderHeader(gv, view) {
    el.marketLabel.textContent = marketText(locale, view.market).label;
    el.levelLabel.textContent = t('game.levelLabel', { current: gv.levelNumber, total: gv.levelCount });
    el.scenarioTitle.textContent = scenarioText(locale, gv.market, view.scenario.id, gv.scenarioTitle);
    el.dayLabel.textContent = gv.finished
      ? t('game.finishedDay')
      : t('game.dayProgress', { day: gv.dayNumber, total: gv.dayTotal });
    const state = gv.finished
      ? gv.summary?.winner === 'fly' ? 'sad' : gv.summary?.winner === 'player' ? 'winner' : 'thinking'
      : gv.scoreboard.leader === 'fly' ? 'happy' : gv.scoreboard.leader === 'player' ? 'sad' : 'thinking';
    el.gameFlyAvatar.innerHTML = flyMascotSvg(state, t('hero.opponentName'));
  }

  function renderScoreboard(gv) {
    const { playerEquity, flyEquity, gap, leader } = gv.scoreboard;
    const playerReturn = playerEquity / gv.initialCash - 1;
    const flyReturn = flyEquity / gv.initialCash - 1;
    const gapPct = flyEquity === 0 ? 0 : gap / flyEquity;
    el.playerEquity.textContent = money(playerEquity);
    el.playerReturn.textContent = signedPct(playerReturn);
    el.flyEquity.textContent = money(flyEquity);
    el.flyReturn.textContent = signedPct(flyReturn);
    el.gap.textContent = signedMoney(gap);
    el.gapPct.textContent = signedPct(gapPct);
    el.hudPlayerPnl.textContent = signedPct(playerReturn);
    el.hudGap.textContent = `${signedMoney(gap)} (${signedPct(gapPct)})`;
    el.gap.className = gap >= 0 ? 'num up' : 'num down';
    el.playerReturn.className = `score-sub num ${moveClass(playerReturn)}`;
    el.flyReturn.className = `score-sub num ${moveClass(flyReturn)}`;
    el.gapPct.className = `score-sub num ${moveClass(gapPct)}`;
    el.hudPlayerPnl.className = `num ${moveClass(playerReturn)}`;
    el.hudGap.className = `num ${moveClass(gapPct)}`;
    el.leader.textContent = t(`game.leader.${leader}`);
    el.currentDate.textContent = gv.date;
  }

  /** 结算页：胜负、收益、最大回撤、交易次数、手续费，以及下一步按钮。 */
  function renderFinish(gv, view) {
    if (!gv.summary) {
      el.finish.hidden = true;
      el.finish.innerHTML = '';
      return;
    }
    const s = gv.summary;
    const text = describeSettlement(s, localeTag(locale));
    const nextButton = view.nextLevel.available
      ? `<button type="button" class="primary" data-action="next">${esc(t('finish.next', { number: view.nextLevel.number }))}</button>`
      : `<p class="hint">${esc(t('finish.last'))}</p>`;
    const flyState = s.winner === 'fly' ? 'winner' : s.winner === 'player' ? 'sad' : 'thinking';
    const humanState = s.winner === 'player' ? 'champion' : s.winner === 'fly' ? 'shocked' : 'tie';
    const versus = `
      <div class="finish-versus" aria-hidden="true">
        <div class="finish-human ${humanState}"><span>YOU</span></div>
        <span class="finish-vs">VS</span>
        <div class="finish-fly">${flyMascotSvg(flyState, t('hero.opponentName'))}</div>
      </div>`;
    el.finish.hidden = false;
    el.finish.className = `finish finish--${s.winner}`;
    el.finish.innerHTML = `
      <div class="finish-hero">
        ${versus}
        <div class="finish-copy">
          <p class="section-index">FINAL / LEVEL ${gv.levelNumber}</p>
          <p class="finish-kicker">${esc(t('finish.title'))}</p>
          <h2>${esc(text.headline)}</h2>
          <p class="verdict ${esc(s.winner)}">${esc(text.verdict)}</p>
        </div>
      </div>
      <div class="fly-taunt buzz">
        <span>${esc(t('finish.flyComment'))}</span>
        <p>“${esc(text.taunt)}”</p>
      </div>
      <section class="human-report" aria-labelledby="human-report-title">
        <h3 id="human-report-title">${esc(t('finish.humanReport'))}</h3>
        <p class="human-observation"><strong>${esc(t('finish.observation'))}：</strong>${esc(text.observation)}</p>
        <div class="report-grid">
          ${text.report.map((item) => `<div class="report-card"><span>${esc(t(`finish.report.${item.key}`))}</span><strong>${esc(item.value)}</strong></div>`).join('')}
        </div>
      </section>
      <section class="finish-equity">
        <div class="equity-strip-head">
          <h3>${esc(t('finish.equityCurve'))}</h3>
          <ul class="legend equity-legend">
            <li><span class="swatch equity-player"></span>${esc(t('chart.equityPlayer'))}</li>
            <li><span class="swatch equity-fly"></span>${esc(t('chart.equityFly'))}</li>
          </ul>
        </div>
        <div class="chart-scroll">${equityChartSvg(s.equityCurve, { locale: localeTag(locale), compact: false })}</div>
        ${view.scenario?.benchmarkReturn !== null && view.scenario?.benchmarkReturn !== undefined
          ? `<p class="hint">${esc(t('finish.benchmarkNote', { name: benchmarkText(locale, view.scenario.benchmarkSymbol, view.scenario.benchmarkName), value: signedPct(view.scenario.benchmarkReturn) }))}</p>`
          : ''}
      </section>
      <div class="table-scroll">
        <table class="settle">
          <thead>
            <tr>
              <th scope="col">${esc(t('finish.item'))}</th>
              <th scope="col" class="num">${esc(t('finish.player'))}</th>
              <th scope="col" class="num">${esc(t('finish.fly'))}</th>
            </tr>
          </thead>
          <tbody>
            <tr><th scope="row">${esc(t('finish.final'))}</th><td class="num">${money(s.playerFinal)}</td><td class="num">${money(s.flyFinal)}</td></tr>
            <tr><th scope="row">${esc(t('finish.return'))}</th><td class="num">${signedPct(s.playerReturn)}</td><td class="num">${signedPct(s.flyReturn)}</td></tr>
            <tr><th scope="row">${esc(t('finish.drawdown'))}</th><td class="num">${signedPct(s.playerMaxDrawdown)}</td><td class="num">${signedPct(s.flyMaxDrawdown)}</td></tr>
            <tr><th scope="row">${esc(t('finish.trades'))}</th><td class="num">${esc(t('finish.tradesUnit', { count: s.playerTradeCount }))}</td><td class="num">${esc(t('finish.tradesUnit', { count: s.flyTradeCount }))}</td></tr>
            <tr><th scope="row">${esc(t('finish.fees'))}</th><td class="num">${money(s.playerFees)}</td><td class="num">${money(s.flyFees)}</td></tr>
          </tbody>
        </table>
      </div>
      <h3>${esc(t('finish.why'))}</h3>
      <ul class="plain">${text.reasons.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>
      <p class="hint">${esc(text.feeLine)}</p>
      <p class="hint">${esc(text.drawdownNote)}</p>
      <p class="hint finish-disclaimer">${esc(t('finish.disclaimer'))}</p>
      <div class="finish-actions">
        <button type="button" data-action="replay">${esc(t('finish.replay'))}</button>
        ${nextButton}
        <button type="button" data-action="scenarios">${esc(t('finish.scenarios'))}</button>
      </div>`;
  }

  /** 所选股票的价格线与买卖点，只到当前交易日。A 股为不复权价，与成交价一致。 */
  function renderChart(gv) {
    const chart = gv.chart;
    el.indicatorButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(ui.indicators[button.dataset.indicator] === true));
    });
    if (!chart) {
      el.chartTitle.textContent = t('chart.title');
      el.chartBody.innerHTML = `<p class="hint">${esc(t('chart.selectStock'))}</p>`;
      return;
    }
    const cn = gv.priceBasis === 'trade_raw';
    const chartLabel = chart.name && chart.name !== chart.symbol ? `${chart.symbol} · ${chart.name}` : chart.symbol;
    el.chartTitle.textContent = cn
      ? t('chart.candleRaw', { symbol: chartLabel })
      : t('chart.candleAdjusted', { symbol: chartLabel });
    el.chartBody.innerHTML = `
      <div class="chart-scroll">${candlestickChartSvg(chart, { locale: localeTag(locale), indicators: ui.indicators })}</div>
      <ul class="legend chart-legend">
        <li><span class="mk player">▲</span>${esc(t('chart.playerBuy'))}</li>
        <li><span class="mk player">▼</span>${esc(t('chart.playerSell'))}</li>
        <li><span class="mk fly">▲</span>${esc(t('chart.flyBuy'))}</li>
        <li><span class="mk fly">▼</span>${esc(t('chart.flySell'))}</li>
        <li><span class="swatch volume"></span>${esc(t('chart.volume'))}</li>
      </ul>
      <p class="hint">${esc(t('chart.lookbackHint', { date: gv.date, days: chart.lookbackDays }))} ${cn ? esc(t('chart.rawNote')) : ''}</p>`;
  }

  function renderEquityChart(gv) {
    if (!el.equityChartBody) return;
    el.equityChartBody.innerHTML = `<div class="chart-scroll">${equityChartSvg(gv.equityCurve, { locale: localeTag(locale), compact: true })}</div>`;
  }

  /** 神经点阵只使用最近一次锁定日的激活值，锁定前不显示。 */
  function renderNeural(gv) {
    const neural = gv.neural;
    if (!neural) {
      el.neuralBody.classList.remove('neural-thinking');
      el.neuralBody.innerHTML = `<p class="hint">${esc(t('fly.neuralWaiting'))}</p>`;
      return;
    }
    el.neuralBody.classList.toggle('neural-thinking', Boolean(neural));
    el.neuralBody.innerHTML = `
      <p class="hint">${esc(t('fly.neuralAsOf', { date: neural.date, symbol: neural.symbol }))}</p>
      <div class="neural-summary">
        <span><b>14</b>${esc(t('neural.input'))}</span>
        <span><b>32</b>${esc(t('neural.hidden1'))}</span>
        <span><b>16</b>${esc(t('neural.hidden2'))}</span>
        <span><b>3</b>${esc(t('neural.output'))}</span>
      </div>
      <div class="chart-scroll neural-map-scroll">${neuralMapSvg(neural, localeTag(locale))}</div>
      <ul class="legend neural-legend">
        <li><span class="swatch pos"></span>${esc(t('neural.positive'))}</li>
        <li><span class="swatch neg"></span>${esc(t('neural.negative'))}</li>
        <li><span class="swatch output"></span>${esc(t('neural.output'))}</li>
      </ul>
      <p class="hint">${esc(t('neural.pathNote'))}</p>
      <p class="hint">${esc(t('fly.score', { score: neural.score.toFixed(3) }))}</p>
      <p class="hint">${esc(t('fly.disclaimer'))}</p>`;
  }

  /** 股票列表。A 股显示不复权收盘（成交价），当日涨跌为后复权口径。 */
  function renderStocks(gv) {
    const cn = gv.priceBasis === 'trade_raw';
    const format = gv.lotSize ? wholeSharesFormatter : sharesFormatter;
    el.stockPriceHead.textContent = cn ? t('stocks.raw') : t('stocks.adjusted');
    el.stockChangeHead.textContent = cn ? t('stocks.changeAdjusted') : t('stocks.change');
    el.stocksHint.textContent = cn ? t('stocks.hint.cn') : t('stocks.hint.us');
    if (el.stockSearch.value !== ui.stockQuery) el.stockSearch.value = ui.stockQuery;

    const playerCount = gv.stocks.filter((s) => s.playerShares > 0).length;
    const flyCount = gv.stocks.filter((s) => s.flyShares > 0).length;
    el.stockFilters?.querySelectorAll?.('button[data-stock-filter]')?.forEach((btn) => {
      const mode = btn.dataset.stockFilter;
      btn.setAttribute('aria-pressed', String(mode === ui.stockFilter));
      if (mode === 'all') btn.textContent = t('stocks.filterAll', { count: gv.stocks.length });
      else if (mode === 'player') btn.textContent = t('stocks.filterPlayer', { count: playerCount });
      else if (mode === 'fly') btn.textContent = t('stocks.filterFly', { count: flyCount });
    });
    el.stockSort?.querySelectorAll?.('button[data-stock-sort]')?.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.stockSort === ui.stockSort));
    });

    const query = ui.stockQuery.toLowerCase();
    let visibleStocks = gv.stocks.filter((stock) => {
      if (ui.stockFilter === 'player' && !(stock.playerShares > 0)) return false;
      if (ui.stockFilter === 'fly' && !(stock.flyShares > 0)) return false;
      if (!query) return true;
      return stock.symbol.toLowerCase().includes(query) || stock.name.toLowerCase().includes(query);
    });
    if (ui.stockSort === 'gain') {
      visibleStocks = [...visibleStocks].sort((a, b) => b.changePct - a.changePct);
    } else if (ui.stockSort === 'loss') {
      visibleStocks = [...visibleStocks].sort((a, b) => a.changePct - b.changePct);
    }
    el.stockRows.innerHTML = visibleStocks.length > 0
      ? visibleStocks
      .map((stock) => {
        const selected = stock.symbol === ui.symbol;
        return `
          <tr class="${selected ? 'selected' : ''}">
            <td><button type="button" class="symbol-btn" data-symbol="${esc(stock.symbol)}" aria-pressed="${selected}"><strong>${esc(stock.symbol)}</strong><span class="stock-name">${esc(stock.name)}</span></button>${statusTag(stock.status, locale)}</td>
            <td class="num">${priceFormatter.format(stock.tradePrice)}</td>
            <td class="num ${moveClass(stock.changePct)}">${moveText(stock.changePct)}</td>
            <td class="num">${holdingText(stock.playerShares, stock.playerWeight, format)}</td>
            <td class="num">${holdingText(stock.flyShares, stock.flyWeight, format)}</td>
          </tr>`;
      })
      .join('')
      : `<tr><td colspan="5">${esc(t('stocks.noResults'))}</td></tr>`;
  }

  function renderDetail(gv) {
    const d = gv.selected;
    if (!d) {
      el.detailBody.innerHTML = `<p class="hint">${esc(t('chart.selectStock'))}</p>`;
      return;
    }
    const cn = gv.priceBasis === 'trade_raw';
    const rows = cn
      ? [
          [t('detail.tradeRaw'), d.tradePrice],
          [t('detail.adjustedValue'), d.adjClose],
          [t('detail.openRaw'), d.raw.open],
          [t('detail.highRaw'), d.raw.high],
          [t('detail.lowRaw'), d.raw.low],
        ]
      : [
          [t('detail.adjustedTrade'), d.adjClose],
          [t('detail.open'), d.raw.open],
          [t('detail.high'), d.raw.high],
          [t('detail.low'), d.raw.low],
          [t('detail.close'), d.raw.close],
        ];
    const recentCaption = cn
      ? t('detail.recentRaw', { count: d.recent.length })
      : t('detail.recentAdjusted', { count: d.recent.length });
    el.detailBody.innerHTML = `
      <p class="detail-head"><span class="detail-identity"><strong>${esc(d.symbol)}</strong><span class="detail-name">${esc(d.name)}</span></span><span>${esc(t('detail.asOfClose', { date: d.date }))}</span></p>
      <dl class="kv">
        ${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd class="num">${priceFormatter.format(value)}</dd></div>`).join('')}
      </dl>
      <div class="table-scroll history-scroll">
        <table class="recent history-table">
          <caption>${esc(recentCaption)}</caption>
          <thead>
            <tr>
              <th scope="col">${esc(t('detail.dateShort'))}</th>
              <th scope="col" class="num">${esc(t('detail.openShort'))}</th>
              <th scope="col" class="num">${esc(t('detail.highShort'))}</th>
              <th scope="col" class="num">${esc(t('detail.lowShort'))}</th>
              <th scope="col" class="num">${esc(t('detail.closeShort'))}</th>
              <th scope="col" class="num">${esc(t('detail.changeShort'))}</th>
              <th scope="col" class="num">${esc(t('detail.volumeShort'))}</th>
            </tr>
          </thead>
          <tbody>${d.recent
            .map((row) => `<tr>
              <td>${esc(row.date)}</td>
              <td class="num">${priceFormatter.format(row.open)}</td>
              <td class="num">${priceFormatter.format(row.high)}</td>
              <td class="num">${priceFormatter.format(row.low)}</td>
              <td class="num">${priceFormatter.format(row.close)}</td>
              <td class="num ${row.changePct === null ? 'flat' : moveClass(row.changePct)}">${row.changePct === null ? '—' : moveText(row.changePct)}</td>
              <td class="num">${wholeSharesFormatter.format(row.volume)}</td>
            </tr>`)
            .join('')}</tbody>
        </table>
      </div>`;
  }

  function riskKey(risk) {
    return risk === 'steady' ? 'strategy.steady' : risk === 'aggressive' ? 'strategy.aggressive' : 'strategy.balancedRisk';
  }

  function renderFlyBrief(gv) {
    if (!el.flyBriefText) return;
    const last = gv.lastLock;
    if (!last) {
      el.flyBriefText.textContent = t('fly.briefWaiting');
      return;
    }
    const { fly } = last;
    if (!fly.rebalanced || (fly.picks.length > 0 && fly.trades.length === 0)) {
      el.flyBriefText.textContent = t('fly.briefHold', { date: last.date });
      return;
    }
    if (fly.picks.length === 0) {
      el.flyBriefText.textContent = t('fly.briefCash', { date: last.date });
      return;
    }
    const trades = fly.trades.map((tr) => `${sideLabel(tr.side)} ${tr.symbol}`).join(' · ');
    el.flyBriefText.textContent = t('fly.briefTrades', { date: last.date, trades });
  }

  function renderTradePanel(gv, game) {
    const cn = gv.priceBasis === 'trade_raw';
    renderFlyBrief(gv);
    if (el.tradePaneManual) el.tradePaneManual.hidden = ui.tradeTab !== 'manual';
    if (el.tradePaneStrategy) el.tradePaneStrategy.hidden = ui.tradeTab !== 'strategy';
    el.tradeTabs?.querySelectorAll?.('button[data-trade-tab]')?.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.tradeTab === ui.tradeTab));
    });

    const selectedStock = gv.stocks.find((stock) => stock.symbol === ui.symbol) ?? gv.stocks[0];
    el.selectedStock.textContent = selectedStock ? `${selectedStock.symbol} — ${selectedStock.name}` : '';
    el.sideButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.side === ui.side));
    });
    el.fractionButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(Number(button.dataset.fraction) === ui.fraction));
    });
    el.strategyButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.strategy === ui.strategy));
    });
    el.riskButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.risk === ui.risk));
    });
    el.autoToggle.setAttribute('aria-pressed', String(ui.auto));
    el.autoToggle.textContent = ui.auto ? t('strategy.autoStop') : t('strategy.autoStart');
    el.confirmStrategy.disabled = gv.finished;
    el.autoToggle.disabled = gv.finished;

    el.confirmOrder.disabled = gv.finished;
    el.confirmHold.disabled = gv.finished;
    if (el.hold3Days) el.hold3Days.disabled = gv.finished || ui.auto;
    el.lockButton.disabled = !gv.canLock;

    const format = gv.lotSize ? wholeSharesFormatter : sharesFormatter;
    el.draftPreview.classList.remove('reject');
    if (gv.finished) {
      el.draftPreview.textContent = t('trade.finished');
    } else {
      const draft = game.previewOrder({ symbol: ui.symbol, side: ui.side, fraction: ui.fraction });
      if (draft.ok) {
        const p = draft.preview;
        const priceLabel = cn ? t('trade.priceRaw') : t('trade.priceClose');
        el.draftPreview.textContent = t('trade.preview', {
          side: sideLabel(ui.side),
          symbol: ui.symbol,
          notional: money(p.notional),
          fee: money(p.fee),
          shares: format.format(p.shares),
          priceLabel,
          price: priceFormatter.format(p.price),
        });
      } else {
        el.draftPreview.textContent = localizeError(locale, draft.reason.message);
        el.draftPreview.classList.add('reject');
      }
    }

    const lot = gv.lotCost;
    el.lotHint.hidden = !lot;
    if (lot) {
      el.lotHint.textContent = t('trade.lotHint', {
        shares: lot.shares,
        symbol: ui.symbol,
        total: money(lot.total),
        notional: money(lot.notional),
        fee: money(lot.fee),
        price: priceFormatter.format(lot.price),
      });
    }

    const d = gv.decision;
    const strategyPreview = d?.type === 'strategy'
      ? t('strategy.preview', {
          strategy: t(`strategy.${d.strategy}`),
          risk: t(riskKey(d.risk)),
          picks: d.picks.map((pick) => `${pick.symbol} ${percent(pick.weight)}`).join(', ') || '—',
          fees: money(d.preview.fee ?? 0),
        })
      : '';
    el.strategyPreview.textContent = strategyPreview;
    if (el.strategyScopeStatus) {
      if (ui.auto) {
        el.strategyScopeStatus.textContent = t('strategy.scopeAuto', {
          strategy: t(`strategy.${ui.strategy}`),
          risk: t(riskKey(ui.risk)),
        });
        el.strategyScopeStatus.className = 'hint strategy-scope active';
      } else if (d?.type === 'strategy') {
        el.strategyScopeStatus.textContent = t('strategy.scopeToday');
        el.strategyScopeStatus.className = 'hint strategy-scope today';
      } else {
        el.strategyScopeStatus.textContent = t('strategy.scopeIdle');
        el.strategyScopeStatus.className = 'hint strategy-scope';
      }
    }
    if (d === null) {
      el.decisionText.textContent = gv.finished ? '' : t('trade.noDecision');
    } else if (d.type === 'hold') {
      el.decisionText.textContent = t('trade.decisionHold');
    } else if (d.type === 'strategy') {
      el.decisionText.textContent = strategyPreview;
    } else {
      el.decisionText.textContent = t('trade.decisionOrder', {
        side: sideLabel(d.side),
        symbol: d.symbol,
        fraction: percent(d.fraction),
        notional: money(d.notional),
        fee: money(d.fee),
      });
    }

    el.message.textContent = messageText(ui.message);
    el.message.className = `message ${ui.message?.kind ?? ''}`.trim();
  }

  /** 果蝇动作只在锁定后出现。gv.lastLock 为 null 时只显示提示。 */
  function renderFly(gv) {
    const last = gv.lastLock;
    const state = !last
      ? 'thinking'
      : !last.fly.rebalanced ? 'idle'
        : last.fly.picks.length === 0 ? 'sad'
          : last.fly.trades.some((trade) => trade.side === 'buy') ? 'buying' : 'selling';
    el.flyStage.innerHTML = flyMascotSvg(state, t('hero.opponentName'));

    if (!last) {
      el.flyBody.innerHTML = `<p class="hint">${esc(t('fly.waiting'))}</p>`;
      return;
    }
    const { fly } = last;
    const nameBySymbol = new Map(gv.stocks.map((stock) => [stock.symbol, stock.name]));
    let verdict;
    if (!fly.rebalanced) verdict = t('fly.hold');
    else if (fly.picks.length === 0) verdict = t('fly.cash');
    else if (fly.trades.length === 0) verdict = t('fly.noTrades');
    else verdict = t('fly.rebalance');

    const symBtn = (symbol) => `<button type="button" class="inline-symbol" data-symbol="${esc(symbol)}">${esc(symbol)}</button>`;
    const trades = fly.trades.length
      ? `<ul class="plain fly-trades">${fly.trades
          .map((trade) => `<li><span class="tag ${trade.side}">${sideLabel(trade.side)}</span> ${symBtn(trade.symbol)} <span class="fly-stock-name">${esc(nameBySymbol.get(trade.symbol) ?? trade.symbol)}</span> ${money(trade.notional)}</li>`)
          .join('')}</ul>`
      : '';
    const picks = fly.picks.length
      ? `<h3>${esc(t('fly.picks'))}</h3><ul class="plain">${fly.picks
          .map((pick) => `<li><button type="button" class="inline-symbol" data-symbol="${esc(pick.symbol)}">${esc(t('fly.pick', { symbol: pick.symbol, score: pick.score.toFixed(3), weight: percent(pick.weight) }))}</button> <span class="fly-stock-name">${esc(nameBySymbol.get(pick.symbol) ?? pick.symbol)}</span></li>`)
          .join('')}</ul>`
      : '';
    const holdings = fly.holdings.length
      ? fly.holdings.map((holding) => `<li>${symBtn(holding.symbol)} ${(holding.weight * 100).toFixed(1)}%</li>`).join('')
      : `<li>${esc(t('fly.emptyHoldings'))}</li>`;

    el.flyBody.innerHTML = `
      <p class="fly-date">${esc(t('fly.closeAction', { date: last.date }))}</p>
      <p class="fly-verdict">${esc(verdict)}</p>
      ${trades}
      ${picks}
      <h3>${esc(t('fly.holdings'))}</h3>
      <ul class="plain fly-holdings">${holdings}</ul>`;
  }

  function renderLog(gv) {
    if (gv.log.length === 0) {
      el.logList.innerHTML = `<li class="hint">${esc(t('log.empty'))}</li>`;
      return;
    }
    el.logList.innerHTML = gv.log
      .map((entry) => {
        const actor = t(entry.actor === 'player' ? 'actor.player' : 'actor.fly');
        const fraction = entry.fraction === undefined ? '' : ` ${percent(entry.fraction)}`;
        const line = t('log.entry', {
          actor,
          side: sideLabel(entry.side),
          symbol: entry.symbol,
          fraction,
          notional: money(entry.notional),
          fee: money(entry.fee),
        });
        return `<li><span class="log-date">${esc(entry.date)}</span> <button type="button" class="inline-symbol log-entry-btn" data-symbol="${esc(entry.symbol)}">${esc(line)}</button></li>`;
      })
      .join('');
  }

  function confirmStrategy() {
    const profile = { id: ui.strategy, risk: ui.risk };
    const profileResult = session.game.setStrategy(profile);
    if (!profileResult.ok) {
      ui.message = { kind: 'error', text: profileResult.reason.message };
      render();
      return;
    }
    const result = session.game.chooseStrategy();
    audio.play(result.ok ? 'confirm' : 'click');
    ui.message = result.ok
      ? { kind: 'info', key: 'strategy.confirmed' }
      : { kind: 'error', text: result.reason.message };
    if (result.ok) resetDecisionTimer();
    render();
  }

  function toggleAuto() {
    ui.auto = !ui.auto;
    if (ui.auto) {
      autoAnchorDay = session.game?.getView().dayNumber ?? 1;
      ui.tradeTab = 'strategy';
      audio.play('start');
      runAutoDay();
    } else {
      stopAuto();
      resetOrderDraft();
      render();
    }
  }

  /**
   * 进入关卡后先让玩家看一眼盘面，再开始托管第一天。定时器 ID 记入 autoTimerId，
   * 玩家在此之前点击“停止自动托管”即可取消，不会推进任何一天。
   */
  function scheduleAutoDay() {
    const setTimeoutFn = doc.defaultView?.setTimeout;
    if (typeof setTimeoutFn === 'function') {
      autoTimerId = setTimeoutFn.call(doc.defaultView, runAutoDay, AUTO_START_DELAY_MS);
    }
  }

  function stopAuto() {
    ui.auto = false;
    if (autoTimerId !== null) {
      const clearTimeout = doc.defaultView?.clearTimeout;
      if (typeof clearTimeout === 'function') clearTimeout.call(doc.defaultView, autoTimerId);
    }
    autoTimerId = null;
  }

  function runAutoDay() {
    if (!ui.auto || !session.game) return;
    const view = session.view();
    if (view.screen !== SCREEN.GAME) {
      stopAuto();
      return;
    }
    const gv = session.game.getView();
    if (gv.finished) {
      stopAuto();
      render();
      return;
    }
    // 对齐果蝇每 3 个交易日调仓一次的节奏，非调仓日保持持仓，避免每日无谓换手损耗。
    const isRebalanceDay = Math.max(0, gv.dayNumber - autoAnchorDay) % REBALANCE_EVERY === 0;
    let chosen;
    if (isRebalanceDay) {
      session.game.setStrategy({ id: ui.strategy, risk: ui.risk });
      chosen = session.game.chooseStrategy();
    } else {
      chosen = session.game.chooseHold();
    }
    if (!chosen.ok) {
      stopAuto();
      ui.message = { kind: 'error', text: chosen.reason.message };
      render();
      return;
    }
    const locked = session.lockAndAdvance();
    if (!locked.ok) {
      stopAuto();
      ui.message = { kind: 'error', text: locked.reason.message };
      render();
      return;
    }
    render();
    if (session.view().finished) {
      stopAuto();
      render();
      return;
    }
    const setTimeoutFn = doc.defaultView?.setTimeout;
    if (typeof setTimeoutFn === 'function') {
      autoTimerId = setTimeoutFn.call(doc.defaultView, runAutoDay, 700);
    }
  }

  function confirmOrder() {
    if (ui.auto) stopAuto();
    const result = session.game.chooseOrder({ symbol: ui.symbol, side: ui.side, fraction: ui.fraction });
    audio.play(result.ok ? (ui.side === 'buy' ? 'buy' : 'sell') : 'click');
    ui.message = result.ok
      ? { kind: 'info', key: 'trade.confirmedOrder', vars: { side: sideLabel(ui.side), symbol: ui.symbol, fraction: percent(ui.fraction) } }
      : { kind: 'error', text: result.reason.message };
    if (result.ok) resetDecisionTimer();
    render();
  }

  function confirmHold() {
    if (ui.auto) stopAuto();
    const result = session.game.chooseHold();
    audio.play(result.ok ? 'hold' : 'click');
    if (!result.ok) {
      ui.message = { kind: 'error', text: result.reason.message };
      render();
      return;
    }
    lockAndAdvance({ holdMessage: true });
  }

  function holdMultiDays(count = 3) {
    if (!session.game || ui.auto) return;
    const gv = session.game.getView();
    if (gv.decision && gv.decision.type !== 'hold') {
      audio.play('click');
      ui.message = { kind: 'error', key: 'trade.hold3HasDecision' };
      render();
      return;
    }
    let advanced = 0;
    for (let i = 0; i < count; i++) {
      if (session.view().finished) break;
      const held = session.game.chooseHold();
      if (!held.ok) {
        ui.message = { kind: 'error', text: held.reason.message };
        break;
      }
      const locked = session.lockAndAdvance();
      if (!locked.ok) {
        ui.message = { kind: 'error', text: locked.reason.message };
        break;
      }
      advanced++;
    }
    if (advanced > 0) {
      audio.play('day');
      ui.message = { kind: 'info', key: 'trade.hold3Advanced', vars: { days: advanced } };
    }
    render();
    if (advanced > 0 && session.view().finished) {
      playFinishSound();
      el.finish.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }

  function lockAndAdvance({ holdMessage = false } = {}) {
    const lockedDate = session.game.getView().date;
    const result = session.lockAndAdvance();
    if (result.ok) audio.play('day');
    ui.message = result.ok
      ? { kind: 'info', key: holdMessage ? 'trade.holdAdvanced' : 'trade.locked', vars: { date: lockedDate } }
      : { kind: 'error', text: result.reason.message };
    render();
    if (result.ok && session.view().finished) {
      playFinishSound();
      el.finish.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }

  function clearMessageAndRender() {
    ui.message = null;
    render();
  }

  function setLocale(next) {
    const normalized = normalizeLocale(next);
    if (normalized === locale) return;
    locale = normalized;
    persistLocale(doc, locale);
    applyStaticLocale();
    render();
  }

  function applyStaticLocale() {
    if (doc.documentElement) {
      doc.documentElement.lang = localeTag(locale);
      if (doc.documentElement.dataset) doc.documentElement.dataset.locale = localeTag(locale) === 'zh-CN' ? 'zh' : 'en';
    }
    if (doc.title !== undefined) doc.title = t('app.title');
    el.brandFly.innerHTML = flyIconSvg(t('hero.opponentName'));

    const translated = doc.querySelectorAll?.('[data-i18n]') ?? [];
    translated.forEach((node) => {
      const key = node.getAttribute?.('data-i18n');
      if (key) node.textContent = t(key);
    });
    const translatedHtml = doc.querySelectorAll?.('[data-i18n-html]') ?? [];
    translatedHtml.forEach((node) => {
      const key = node.getAttribute?.('data-i18n');
      if (key) node.innerHTML = t(key);
    });
    const translatedAria = doc.querySelectorAll?.('[data-i18n-aria]') ?? [];
    translatedAria.forEach((node) => {
      const key = node.getAttribute?.('data-i18n-aria');
      if (key) node.setAttribute?.('aria-label', t(key));
    });
    const translatedPlaceholder = doc.querySelectorAll?.('[data-i18n-placeholder]') ?? [];
    translatedPlaceholder.forEach((node) => {
      const key = node.getAttribute?.('data-i18n-placeholder');
      if (key) node.setAttribute?.('placeholder', t(key));
    });
    updateLocaleControls();
    updateSoundControls();
  }

  function updateSoundControls() {
    const enabled = audio.isEnabled();
    const actionLabel = enabled ? t('sound.disable') : t('sound.enable');
    el.soundToggle.setAttribute('aria-pressed', String(enabled));
    el.soundToggle.setAttribute('aria-label', actionLabel);
    el.soundToggle.setAttribute('title', actionLabel);
    el.soundLabel.textContent = enabled ? t('sound.on') : t('sound.off');
  }

  function updateLocaleControls() {
    el.langZh.setAttribute('aria-pressed', String(locale === 'zh'));
    el.langEn.setAttribute('aria-pressed', String(locale === 'en'));
  }

  function bindEvents() {
    el.retry.addEventListener('click', () => dispatch(() => session.retry()));

    el.statusBack.addEventListener('click', () => {
      session.backToScenarios();
      ui = freshUi();
      render();
    });

    el.langZh.addEventListener('click', () => setLocale('zh'));
    el.langEn.addEventListener('click', () => setLocale('en'));
    el.soundToggle.addEventListener('click', () => {
      const next = !audio.isEnabled();
      audio.setEnabled(next);
      persistSoundPreference(doc, next);
      updateSoundControls();
      if (next) audio.play('click');
    });

    el.profileForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      const profile = profileFromFormData(data);
      const answers = answersFromFormData(data);
      // 新画像只影响之后进入的关卡（下一关、重玩或重新进入）。当前正在进行的一局保持原策略。
      playerMode = 'auto';
      playerProfile = profile;
      persistPlayerProfile(doc, profile, answers);
      const action = pendingEntryAction;
      closeProfileModal();
      if (action) enterLevel(action);
    });

    el.chooseManualMode?.addEventListener('click', () => {
      audio.play('click');
      playerMode = 'manual';
      playerProfile = null;
      persistManualMode(doc);
      const action = pendingEntryAction;
      closeProfileModal();
      if (action) enterLevel(action);
    });

    el.chooseAutoMode?.addEventListener('click', () => {
      audio.play('click');
      if (el.modeChoicePanel) el.modeChoicePanel.hidden = true;
      if (el.surveyFields) el.surveyFields.hidden = false;
      el.surveyFields?.querySelector?.('input')?.focus?.();
    });

    el.switchManualInModal?.addEventListener('click', () => {
      audio.play('click');
      playerMode = 'manual';
      playerProfile = null;
      profileModalPausedAuto = false;
      ui.tradeTab = 'manual';
      resetOrderDraft();
      persistManualMode(doc);
      closeProfileModal();
    });

    el.profileCancel.addEventListener('click', () => closeProfileModal());
    el.resetProfile?.addEventListener('click', () => {
      pendingEntryAction = null;
      openProfileModal({ showModeChoice: false });
    });
    el.levelModeSwitch?.addEventListener('click', () => {
      pendingEntryAction = null;
      openProfileModal({ showModeChoice: true });
    });
    el.openSurvey?.addEventListener('click', () => {
      pendingEntryAction = null;
      openProfileModal({ showModeChoice: false });
    });
    el.timerToggle?.addEventListener('click', () => {
      audio.play('click');
      timerEnabled = !timerEnabled;
      render();
    });

    const unlockAudioOnGesture = () => {
      audio.unlock();
      if (session.view().screen === SCREEN.GAME) audio.startMusic();
    };
    doc.defaultView?.document?.addEventListener('pointerdown', unlockAudioOnGesture, { once: true });
    doc.defaultView?.document?.addEventListener('keydown', unlockAudioOnGesture, { once: true });

    el.marketList.addEventListener('click', (event) => {
      const market = datasetOf(event, 'button[data-market]', 'market');
      if (market === undefined) return;
      audio.play('click');
      ui = freshUi();
      session.selectMarket(market);
      render();
    });

    el.scenarioList.addEventListener('click', (event) => {
      const scenarioId = datasetOf(event, 'button[data-scenario-id]', 'scenarioId');
      if (scenarioId === undefined) return undefined;
      audio.play('click');
      ui = freshUi();
      return dispatch(() => session.openScenario(scenarioId));
    });

    el.backToMarkets.addEventListener('click', () => {
      session.backToMarkets();
      ui = freshUi();
      render();
    });

    el.backToScenarios.addEventListener('click', () => {
      session.backToScenarios();
      ui = freshUi();
      render();
    });

    el.levelList.addEventListener('click', (event) => {
      const index = datasetOf(event, 'button[data-level-index]', 'levelIndex');
      if (index === undefined) return;
      if (!activeMode()) {
        pendingEntryAction = () => session.enterLevel(Number(index));
        openProfileModal({ showModeChoice: true });
        return;
      }
      enterLevel(() => session.enterLevel(Number(index)));
    });

    el.backToLevels.addEventListener('click', () => {
      session.backToLevels();
      ui = freshUi();
      render();
    });

    el.finish.addEventListener('click', (event) => {
      const action = datasetOf(event, 'button[data-action]', 'action');
      if (action === 'replay') enterLevel(() => session.replayLevel());
      else if (action === 'next') enterLevel(() => session.nextLevel());
      else if (action === 'scenarios') {
        session.backToScenarios();
        ui = freshUi();
        render();
      }
    });

    el.indicatorControls.addEventListener('click', (event) => {
      const indicator = datasetOf(event, 'button[data-indicator]', 'indicator');
      if (!(indicator in ui.indicators)) return;
      audio.play('click');
      ui.indicators[indicator] = !ui.indicators[indicator];
      render();
    });

    el.stockSearch.addEventListener('input', () => {
      ui.stockQuery = el.stockSearch.value.trim();
      render();
    });

    const selectSymbolFrom = (event) => {
      const symbol = datasetOf(event, 'button[data-symbol]', 'symbol');
      if (symbol === undefined) return;
      ui.symbol = symbol;
      const picked = session.game?.getView().stocks.find((s) => s.symbol === symbol);
      if (picked && !(picked.playerShares > 0) && ui.side === 'sell') resetOrderDraft();
      clearMessageAndRender();
    };
    el.stockRows.addEventListener('click', selectSymbolFrom);
    el.flyBody.addEventListener('click', selectSymbolFrom);
    el.logList.addEventListener('click', selectSymbolFrom);

    el.stockFilters?.addEventListener('click', (event) => {
      const filter = datasetOf(event, 'button[data-stock-filter]', 'stockFilter');
      if (filter === undefined) return;
      audio.play('click');
      ui.stockFilter = filter;
      render();
    });

    el.stockSort?.addEventListener('click', (event) => {
      const sort = datasetOf(event, 'button[data-stock-sort]', 'stockSort');
      if (sort === undefined) return;
      audio.play('click');
      ui.stockSort = sort;
      render();
    });

    el.tradeTabs?.addEventListener('click', (event) => {
      const tab = datasetOf(event, 'button[data-trade-tab]', 'tradeTab');
      if (tab === undefined) return;
      audio.play('click');
      if (tab === 'manual' && ui.tradeTab !== 'manual') resetOrderDraft();
      ui.tradeTab = tab;
      render();
    });

    el.strategyButtons.forEach((button) => {
      button.addEventListener('click', () => {
        ui.strategy = button.dataset.strategy;
        clearMessageAndRender();
      });
    });

    el.riskButtons.forEach((button) => {
      button.addEventListener('click', () => {
        ui.risk = button.dataset.risk;
        clearMessageAndRender();
      });
    });

    el.confirmStrategy.addEventListener('click', confirmStrategy);
    el.autoToggle.addEventListener('click', toggleAuto);

    el.sideButtons.forEach((button) => {
      button.addEventListener('click', () => {
        ui.side = button.dataset.side;
        clearMessageAndRender();
      });
    });

    el.fractionButtons.forEach((button) => {
      button.addEventListener('click', () => {
        ui.fraction = Number(button.dataset.fraction);
        clearMessageAndRender();
      });
    });

    el.confirmOrder.addEventListener('click', confirmOrder);
    el.confirmHold.addEventListener('click', confirmHold);
    el.hold3Days?.addEventListener('click', () => holdMultiDays(3));
    el.lockButton.addEventListener('click', lockAndAdvance);
  }
}

function bindElements(doc) {
  const byId = (id) => {
    const node = doc.getElementById(id);
    if (!node) throw new Error(`页面缺少元素 #${id}`);
    return node;
  };
  return {
    brandFly: byId('brand-fly'),
    homeFly: byId('home-fly'),
    gameFlyAvatar: byId('game-fly-avatar'),
    flyStage: byId('fly-stage'),
    flyCompanion: byId('fly-companion'),
    companionMascot: byId('companion-mascot'),
    companionSpeech: byId('companion-speech'),
    companionStatus: byId('companion-status'),
    soundToggle: byId('sound-toggle'),
    soundLabel: byId('sound-label'),
    profileModal: byId('profile-modal'),
    profileForm: byId('profile-form'),
    modeChoicePanel: doc.getElementById('mode-choice-panel'),
    surveyFields: doc.getElementById('survey-fields'),
    chooseManualMode: doc.getElementById('choose-manual-mode'),
    chooseAutoMode: doc.getElementById('choose-auto-mode'),
    switchManualInModal: doc.getElementById('switch-manual-in-modal'),
    profileLegacyHint: byId('profile-legacy-hint'),
    profileCancel: byId('profile-cancel'),
    resetProfile: byId('reset-profile'),
    langZh: byId('lang-zh'),
    langEn: byId('lang-en'),
    status: byId('status'),
    statusText: byId('status-text'),
    retry: byId('retry-button'),
    statusBack: byId('status-back'),
    marketScreen: byId('market-screen'),
    marketList: byId('market-list'),
    scenarioScreen: byId('scenario-screen'),
    marketHint: byId('market-hint'),
    backToMarkets: byId('back-to-markets'),
    scenarioList: byId('scenario-list'),
    scenarioBasis: byId('scenario-basis'),
    levelScreen: byId('level-screen'),
    backToScenarios: byId('back-to-scenarios'),
    levelProgress: byId('level-progress'),
    levelScenarioTitle: byId('level-scenario-title'),
    levelBasis: byId('level-basis'),
    levelBenchmark: byId('level-benchmark'),
    levelModeBar: doc.getElementById('level-mode-bar'),
    levelModeText: doc.getElementById('level-mode-text'),
    levelModeSwitch: doc.getElementById('level-mode-switch'),
    levelList: byId('level-list'),
    levelMessage: byId('level-message'),
    game: byId('game'),
    marketLabel: byId('market-label'),
    levelLabel: byId('level-label'),
    scenarioTitle: byId('scenario-title'),
    backToLevels: byId('back-to-levels'),
    dayLabel: byId('day-label'),
    playerEquity: byId('player-equity'),
    playerReturn: byId('player-return'),
    flyEquity: byId('fly-equity'),
    flyReturn: byId('fly-return'),
    gap: byId('gap'),
    gapPct: byId('gap-pct'),
    leader: byId('leader'),
    currentDate: byId('current-date'),
    finish: byId('finish'),
    chartTitle: byId('chart-title'),
    chartBody: byId('chart-body'),
    equityChartBody: doc.getElementById('equity-chart-body'),
    indicatorControls: byId('indicator-controls'),
    indicatorButtons: doc.querySelectorAll('[data-indicator]'),
    strategyButtons: doc.querySelectorAll('[data-strategy]'),
    riskButtons: doc.querySelectorAll('[data-risk]'),
    confirmStrategy: byId('confirm-strategy'),
    autoToggle: byId('auto-toggle'),
    strategyPreview: byId('strategy-preview'),
    strategyScopeStatus: doc.getElementById('strategy-scope-status'),
    stocksHint: byId('stocks-hint'),
    stockSearch: byId('stock-search'),
    stockFilters: doc.getElementById('stock-filters'),
    stockSort: doc.getElementById('stock-sort'),
    stockPriceHead: byId('stock-price-head'),
    stockChangeHead: byId('stock-change-head'),
    stockRows: byId('stock-rows'),
    sideButtons: doc.querySelectorAll('[data-side]'),
    fractionButtons: doc.querySelectorAll('[data-fraction]'),
    draftPreview: byId('draft-preview'),
    tradeTabs: doc.getElementById('trade-tabs'),
    tradePaneManual: doc.getElementById('trade-pane-manual'),
    tradePaneStrategy: doc.getElementById('trade-pane-strategy'),
    flyBriefText: doc.getElementById('fly-brief-text'),
    openSurvey: doc.getElementById('open-survey'),
    confirmOrder: byId('confirm-order'),
    confirmHold: byId('confirm-hold'),
    hold3Days: doc.getElementById('hold-3-days'),
    decisionText: byId('decision-text'),
    lotHint: byId('lot-hint'),
    lockButton: byId('lock-button'),
    message: byId('message'),
    detailBody: byId('detail-body'),
    flyBody: byId('fly-body'),
    neuralBody: byId('neural-body'),
    logList: byId('log-list'),
    decisionTimer: byId('decision-timer'),
    timerSeconds: byId('timer-seconds'),
    timerProgress: byId('timer-progress'),
    gameHud: byId('game-hud'),
    hudDate: byId('hud-date'),
    hudDay: byId('hud-day'),
    hudTimerSeconds: byId('hud-timer-seconds'),
    hudTimerProgress: byId('hud-timer-progress'),
    timerToggle: doc.getElementById('timer-toggle'),
    hudTimerNote: doc.getElementById('hud-timer-note'),
    hudFlyStatus: byId('hud-fly-status'),
    hudPlayerPnl: byId('hud-player-pnl'),
    hudGap: byId('hud-gap'),
    selectedStock: byId('selected-stock'),
  };
}

/** 事件委托：取出被点击按钮的 data 属性。点击的不是该按钮时返回 undefined。 */
function datasetOf(event, selector, key) {
  const button = event.target.closest(selector);
  return button ? button.dataset[key] : undefined;
}

function marketCard(m, locale) {
  const info = marketText(locale, m.id);
  const rules = m.rules.map((rule) => `<span class="card-meta">· ${esc(translateRule(locale, rule))}</span>`).join('');
  return `
    <li>
      <button type="button" class="card-btn market-card market-${esc(m.id.toLowerCase())}" data-market="${esc(m.id)}">
        <span class="market-watermark" aria-hidden="true">${esc(m.id)}</span>
        <span class="card-top"><span class="tag">${esc(info.difficulty)}</span><span>${esc(translate(locale, 'market.scenarioCount', { count: m.scenarioCount }))}</span></span>
        <strong class="card-title">${esc(info.label)}</strong>
        <span class="card-description">${esc(translate(locale, m.difficulty === 'entry' ? 'market.entryDescription' : 'market.hellDescription'))}</span>
        <span class="market-rules">${rules}</span>
        <span class="market-footer"><span>${esc(translate(locale, 'market.virtualCash', { currency: info.currency, amount: formatMoney(DEFAULT_INITIAL_CASH, m.currency, localeTag(locale)) }))}</span><span class="card-cta">${esc(translate(locale, 'market.enter'))} →</span></span>
      </button>
    </li>`;
}

function scenarioCard(s, index, locale) {
  const title = scenarioText(locale, s.market, s.id, s.title);
  const benchmark = benchmarkText(locale, s.benchmarkSymbol, s.benchmarkName);
  const change = s.benchmarkReturn === null
    ? translate(locale, 'scenario.benchmarkMissing', { name: benchmark })
    : translate(locale, 'scenario.benchmarkChange', { name: benchmark, value: signedPct(s.benchmarkReturn) });
  return `
    <li>
      <button type="button" class="card-btn scenario-card regime-${esc(s.regime)}" data-scenario-id="${esc(s.id)}">
        <span class="scenario-number" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span>
        <span class="card-top"><span class="tag">${esc(regimeText(locale, s.regime))}</span><span>${esc(translate(locale, 'scenario.completed', { done: s.completedCount, total: s.levelCount }))}</span></span>
        <strong class="card-title">${esc(title)}</strong>
        <span class="card-meta">${esc(translate(locale, 'scenario.range', { range: s.seasonText }))}</span>
        <span class="card-meta benchmark-change ${moveClass(s.benchmarkReturn ?? 0)}">${esc(change)}</span>
        <span class="scenario-footer"><span>${esc(translate(locale, 'scenario.levelCount', { count: s.levelCount, days: LEVEL_DAYS }))}</span><span class="card-cta">→</span></span>
      </button>
    </li>`;
}

function levelCard(row, locale) {
  const locked = row.status === LEVEL_STATUS.LOCKED;
  return `
    <li>
      <button type="button" class="card-btn level-card level-${esc(row.status)}" data-level-index="${row.index}"${locked ? ' disabled' : ''}>
        <span class="level-node" aria-hidden="true">${String(row.number).padStart(2, '0')}</span>
        <span class="card-top"><strong class="card-title">${esc(translate(locale, 'level.number', { number: row.number }))}</strong><span class="card-status ${esc(row.status)}">${esc(translate(locale, `level.status.${row.status}`))}</span></span>
        <span class="card-meta num">${esc(translate(locale, 'level.days', { start: row.start, end: row.end, days: row.days }))}</span>
        ${locked ? `<span class="card-meta">${esc(translate(locale, 'level.lockedRequirement', { number: row.number - 1 }))}</span>` : `<span class="card-cta">→</span>`}
      </button>
    </li>`;
}

function benchmarkSentence(s, locale) {
  const name = benchmarkText(locale, s.benchmarkSymbol, s.benchmarkName);
  if (s.benchmarkReturn === null) return translate(locale, 'level.benchmarkMissing', { name });
  return translate(locale, 'level.benchmark', { name, symbol: s.benchmarkSymbol, range: s.seasonText, value: signedPct(s.benchmarkReturn) });
}

function statusTag(status, locale) {
  if (status.suspended) return `<small class="status-tag suspended">${translate(locale, 'stocks.suspended')}</small>`;
  if (status.limitUp) return `<small class="status-tag up">${translate(locale, 'stocks.limitUp')}</small>`;
  if (status.limitDown) return `<small class="status-tag down">${translate(locale, 'stocks.limitDown')}</small>`;
  return '';
}

function moveText(change) {
  const arrow = change > 0 ? '▲' : change < 0 ? '▼' : '–';
  return `${arrow} ${signedPct(change)}`;
}

function moveClass(change) {
  return change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
}

function holdingText(shares, weight, format) {
  if (!(shares > 0)) return '—';
  return `${format.format(shares)}<small>${(weight * 100).toFixed(1)}%</small>`;
}

function percent(fraction) {
  return `${Math.round(fraction * 100)}%`;
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function readLocale(doc) {
  try {
    const storage = doc?.defaultView?.localStorage ?? globalThis.localStorage;
    return normalizeLocale(storage?.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return 'zh';
  }
}

function persistLocale(doc, value) {
  try {
    const storage = doc?.defaultView?.localStorage ?? globalThis.localStorage;
    storage?.setItem(LOCALE_STORAGE_KEY, value);
  } catch {
    // 隐私模式或测试替身可能不允许 localStorage；语言切换仍然有效。
  }
}

function readSoundPreference(doc) {
  try {
    const storage = doc?.defaultView?.localStorage ?? globalThis.localStorage;
    return storage?.getItem(SOUND_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

function persistSoundPreference(doc, value) {
  try {
    const storage = doc?.defaultView?.localStorage ?? globalThis.localStorage;
    storage?.setItem(SOUND_STORAGE_KEY, value ? 'on' : 'off');
  } catch {
    // 声音开关仍然在本次会话中生效。
  }
}
