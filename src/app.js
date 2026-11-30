/**
 * 页面控制器：把 session.js 的状态渲染到 index.html，并把点击转换为 session 与 app-state.js 的调用。
 * 资产、手续费和果蝇动作都来自交易引擎（经 app-state.js 的 getView），这里不做金融计算。
 *
 * 市场不同，价格口径与货币不同：美股显示复权收盘（成交价），A 股显示不复权收盘（成交价），
 * 估值与收益一律标注为后复权口径。涨跌停与停牌同时用符号和文字标注，不只靠颜色。
 *
 * startApp 接受注入的 doc 与 fetchFn，便于在测试中用替身运行同一份代码。
 */
import { DEFAULT_INITIAL_CASH, LEVEL_DAYS } from './app-state.js';
import { DATA_ROOT, createJsonReader } from './catalog.js';
import { neuralDotsSvg, priceChartSvg } from './chart.js';
import { LEVEL_STATUS, SCREEN, createSession } from './session.js';
import { describeSettlement, formatMoney, formatSignedPct as signedPct } from './settlement.js';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const DEFAULT_FRACTION = 0.25;
const LOAD_HINT = '若一直失败，请确认通过本地静态服务打开本页，例如在项目目录运行 python -m http.server 8080，然后重试。';
const LEVEL_STATUS_TEXT = Object.freeze({
  [LEVEL_STATUS.COMPLETED]: '已完成',
  [LEVEL_STATUS.OPEN]: '未完成',
  [LEVEL_STATUS.LOCKED]: '未开放',
});
const DIFFICULTY_TEXT = Object.freeze({
  entry: '规则较简单，适合先熟悉玩法。',
  hell: '加入 T+1、涨跌停、100 股整手、卖出印花税与停牌等 A 股规则，难度更高。',
});
const CURRENCY_NAME = Object.freeze({ USD: '美元', CNY: '人民币' });
const STATUS_TEXT = Object.freeze({
  suspended: '■ 停牌，不能交易',
  limitUp: '▲ 涨停，不能买入',
  limitDown: '▼ 跌停，不能卖出',
});

const priceFormatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const sharesFormatter = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const wholeSharesFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/**
 * 挂载页面并开始加载场景索引。
 *
 * @param {object} [options]
 * @param {Document} [options.doc] 含 index.html 元素的文档（测试时传入替身）
 * @param {(url: string) => Promise<Response>} [options.fetchFn] 读取数据的函数
 * @returns {{ session: object, ready: Promise<unknown> }} ready 在首次加载结束后完成
 */
export function startApp({ doc = globalThis.document, fetchFn = (url) => globalThis.fetch(url) } = {}) {
  const el = bindElements(doc);
  const session = createSession({ readJson: createJsonReader(fetchFn, DATA_ROOT) });
  let ui = freshUi();
  /** 当前市场的货币代码，由 render 按会话状态更新。 */
  let currency = 'USD';

  bindEvents();
  const ready = dispatch(() => session.start());
  return { session, ready };

  function money(value) {
    return formatMoney(value, currency);
  }

  function signedMoney(value) {
    return `${value > 0 ? '+' : value < 0 ? '-' : ''}${money(Math.abs(value))}`;
  }

  function freshUi() {
    return { symbol: null, side: 'buy', fraction: DEFAULT_FRACTION, message: null };
  }

  /**
   * 执行 session 操作后重绘。异步操作先显示加载状态，结束后再重绘。
   * 返回的 Promise 在操作完成并重绘后结束，便于测试等待。
   */
  function dispatch(action) {
    const outcome = action();
    render();
    return Promise.resolve(outcome).then(() => render());
  }

  /** 进入关卡或重玩、下一关：成功则重置本局界面状态，失败则在关卡列表显示原因。 */
  function enterLevel(action) {
    const outcome = action();
    if (outcome.ok) {
      ui = freshUi();
    } else {
      ui.message = { kind: 'error', text: outcome.reason.message };
    }
    render();
  }

  function render() {
    const view = session.view();
    currency = view.currency ?? currency;
    if (view.screen === SCREEN.LOADING) {
      showPanel('status');
      showStatus('正在加载行情数据…', { retry: false, back: false });
    } else if (view.screen === SCREEN.ERROR) {
      showPanel('status');
      showStatus(`${view.error.message}。${LOAD_HINT}`, { retry: true, back: view.error.action === 'scenario' });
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
    el.status.hidden = name !== 'status';
    el.marketScreen.hidden = name !== 'markets';
    el.scenarioScreen.hidden = name !== 'scenarios';
    el.levelScreen.hidden = name !== 'levels';
    el.game.hidden = name !== 'game';
  }

  function showStatus(text, { retry, back }) {
    el.statusText.textContent = text;
    el.retry.hidden = !retry;
    el.statusBack.hidden = !back;
  }

  function renderMarkets(view) {
    el.marketList.innerHTML = view.markets.map(marketCard).join('');
  }

  function renderScenarios(view) {
    el.marketHint.textContent =
      `${view.marketLabel}：${view.scenarios.length} 个历史场景，每个场景按 ${LEVEL_DAYS} 个交易日分关。` +
      `每局从 ${money(DEFAULT_INITIAL_CASH)} 虚拟资金开始。`;
    el.scenarioList.innerHTML = view.scenarios.map(scenarioCard).join('');
  }

  /** 规则页的场景依据：列出所有市场的场景。 */
  function renderBasis(view) {
    el.scenarioBasis.innerHTML = view.basis
      .map((b) => `<li>${esc(b.marketLabel)} · ${esc(b.title)}：${esc(b.rationale || '索引中未提供依据说明。')}</li>`)
      .join('');
  }

  function renderLevels(view) {
    const s = view.scenario;
    el.levelScenarioTitle.textContent = s.title;
    el.levelProgress.textContent = `${view.marketLabel} · 已完成 ${s.completedCount}/${s.levelCount} 关`;
    el.levelBasis.textContent = s.rationale;
    el.levelBenchmark.textContent = benchmarkSentence(s);
    el.levelList.innerHTML = view.levels.map(levelCard).join('');
    el.levelMessage.textContent = ui.message?.text ?? '';
    el.levelMessage.className = `message ${ui.message?.kind ?? ''}`.trim();
  }

  function renderGame(view) {
    const game = session.game;
    if (ui.symbol === null) {
      ui.symbol = game.getView().stocks[0].symbol;
    }
    const gv = game.getView({ selectedSymbol: ui.symbol });
    renderHeader(gv, view);
    renderScoreboard(gv);
    renderFinish(gv, view);
    renderChart(gv);
    renderStocks(gv);
    renderDetail(gv);
    renderTradePanel(gv, game);
    renderFly(gv);
    renderNeural(gv);
    renderLog(gv);
  }

  function renderHeader(gv, view) {
    el.marketLabel.textContent = view.marketLabel;
    el.levelLabel.textContent = `第 ${gv.levelNumber} 关 / 共 ${gv.levelCount} 关`;
    el.scenarioTitle.textContent = gv.scenarioTitle;
    el.dayLabel.textContent = gv.finished ? '关卡终点，按收盘价结算' : `第 ${gv.dayNumber} 天 / 共 ${gv.dayTotal} 天`;
  }

  function renderScoreboard(gv) {
    const { playerEquity, flyEquity, gap, leader } = gv.scoreboard;
    el.playerEquity.textContent = money(playerEquity);
    el.flyEquity.textContent = money(flyEquity);
    el.gap.textContent = signedMoney(gap);
    el.leader.textContent = leader === 'player' ? '玩家领先' : leader === 'fly' ? '果蝇领先' : '持平';
    el.currentDate.textContent = gv.date;
  }

  /**
   * 结算页：胜负、收益、最大回撤、交易次数、手续费，以及下一步按钮。数字全部来自 summary（引擎输出）。
   * 按钮通过 data-action 交给 onFinishClick 处理。
   */
  function renderFinish(gv, view) {
    if (!gv.summary) {
      el.finish.hidden = true;
      el.finish.innerHTML = '';
      return;
    }
    const s = gv.summary;
    const text = describeSettlement(s);
    const nextButton = view.nextLevel.available
      ? `<button type="button" class="primary" data-action="next">下一关：第 ${view.nextLevel.number} 关</button>`
      : `<p class="hint">本场景已是最后一关。</p>`;
    el.finish.hidden = false;
    el.finish.innerHTML = `
    <h2>关卡结束</h2>
    <p class="verdict ${esc(s.winner)}">${esc(text.verdict)}</p>
    <div class="table-scroll">
      <table class="settle">
        <thead>
          <tr>
            <th scope="col">结算项</th>
            <th scope="col" class="num">玩家</th>
            <th scope="col" class="num">果蝇</th>
          </tr>
        </thead>
        <tbody>
          <tr><th scope="row">最终总资产</th><td class="num">${money(s.playerFinal)}</td><td class="num">${money(s.flyFinal)}</td></tr>
          <tr><th scope="row">收益</th><td class="num">${signedPct(s.playerReturn)}</td><td class="num">${signedPct(s.flyReturn)}</td></tr>
          <tr><th scope="row">最大回撤</th><td class="num">${signedPct(s.playerMaxDrawdown)}</td><td class="num">${signedPct(s.flyMaxDrawdown)}</td></tr>
          <tr><th scope="row">交易次数</th><td class="num">${s.playerTradeCount} 笔</td><td class="num">${s.flyTradeCount} 笔</td></tr>
          <tr><th scope="row">累计手续费</th><td class="num">${money(s.playerFees)}</td><td class="num">${money(s.flyFees)}</td></tr>
        </tbody>
      </table>
    </div>
    <h3>为什么是这个结果</h3>
    <ul class="plain">${text.reasons.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>
    <p class="hint">${esc(text.feeLine)}</p>
    <p class="hint">${esc(text.drawdownNote)}</p>
    <p class="hint">虚拟资金，结果不构成投资建议，也不保证盈利。</p>
    <div class="finish-actions">
      <button type="button" data-action="replay">重玩本关</button>
      ${nextButton}
      <button type="button" data-action="scenarios">返回场景选择</button>
    </div>`;
  }

  /** 所选股票的价格线与买卖点，只到当前交易日。A 股为不复权价，与成交价一致。 */
  function renderChart(gv) {
    const chart = gv.chart;
    if (!chart) {
      el.chartTitle.textContent = '价格走势';
      el.chartBody.innerHTML = '<p class="hint">请选择股票。</p>';
      return;
    }
    const cn = gv.priceBasis === 'trade_raw';
    el.chartTitle.textContent = cn ? `${chart.symbol} 不复权（成交价）` : `${chart.symbol} 复权收盘价（成交价）`;
    el.chartBody.innerHTML = `
    <div class="chart-scroll">${priceChartSvg(chart)}</div>
    <ul class="legend chart-legend">
      <li><span class="mk player">▲</span>玩家买入</li>
      <li><span class="mk player">▼</span>玩家卖出</li>
      <li><span class="mk fly">▲</span>果蝇买入</li>
      <li><span class="mk fly">▼</span>果蝇卖出</li>
    </ul>
    <p class="hint">图表只显示到当前交易日 ${esc(gv.date)}。玩家标记在线上方，果蝇标记在线下方。${
      cn ? '本图为不复权价，除权日会出现跳变，这是成交价的真实变化。' : ''
    }</p>`;
  }

  /**
   * 神经点阵只使用最近一次锁定日的激活值，锁定前不显示。它不包含当前未锁定的交易日。
   */
  function renderNeural(gv) {
    const neural = gv.neural;
    if (!neural) {
      el.neuralBody.innerHTML = '<p class="hint">锁定第一个交易日后，这里显示果蝇对所选股票的神经活动。</p>';
      return;
    }
    el.neuralBody.innerHTML = `
    <p class="hint">截至 ${esc(neural.date)} 收盘（最近一次锁定日），所选股票 ${esc(neural.symbol)}。</p>
    <div class="chart-scroll">${neuralDotsSvg(neural)}</div>
    <ul class="legend">
      <li><span class="swatch pos"></span>正激活</li>
      <li><span class="swatch neg"></span>负激活</li>
      <li>亮度 = 激活值的绝对值</li>
    </ul>
    <p class="hint">网络输出分数 ${neural.score.toFixed(3)}（买入概率减卖出概率）。</p>
    <p class="hint">这是一个简化神经网络的内部数值，不是对果蝇实际脑活动的测量。</p>`;
  }

  /**
   * 股票列表。A 股显示不复权收盘（成交价），当日涨跌为后复权口径；涨跌停与停牌在代码下方用文字标注。
   * 美股的价格与涨跌与原来相同（复权收盘即成交价，没有涨跌停与停牌标注）。
   */
  function renderStocks(gv) {
    const cn = gv.priceBasis === 'trade_raw';
    const format = gv.lotSize ? wholeSharesFormatter : sharesFormatter;
    el.stockPriceHead.textContent = cn ? '不复权（成交价）' : '复权收盘';
    el.stockChangeHead.textContent = cn ? '当日涨跌（后复权口径）' : '当日涨跌';
    el.stocksHint.textContent = cn
      ? '点击代码选中股票。价格为不复权（成交价），成交与整手都按这个价格计算；当日涨跌与估值按后复权价计算（后复权口径）。涨跌停与停牌标注在代码下方。'
      : '点击代码选中股票。价格为复权收盘，成交和估值都按这个价格计算。';
    el.stockRows.innerHTML = gv.stocks
      .map((stock) => {
        const selected = stock.symbol === ui.symbol;
        return `
      <tr class="${selected ? 'selected' : ''}">
        <td><button type="button" class="symbol-btn" data-symbol="${esc(stock.symbol)}" aria-pressed="${selected}">${esc(stock.symbol)}</button>${statusTag(stock.status)}</td>
        <td class="num">${priceFormatter.format(stock.tradePrice)}</td>
        <td class="num ${moveClass(stock.changePct)}">${moveText(stock.changePct)}</td>
        <td class="num">${holdingText(stock.playerShares, stock.playerWeight, format)}</td>
        <td class="num">${holdingText(stock.flyShares, stock.flyWeight, format)}</td>
      </tr>`;
      })
      .join('');
  }

  function renderDetail(gv) {
    const d = gv.selected;
    if (!d) {
      el.detailBody.innerHTML = '<p class="hint">请选择股票。</p>';
      return;
    }
    const cn = gv.priceBasis === 'trade_raw';
    const rows = cn
      ? [
          ['成交价（不复权）', d.tradePrice],
          ['后复权收盘（估值用）', d.adjClose],
          ['开盘（不复权）', d.raw.open],
          ['最高（不复权）', d.raw.high],
          ['最低（不复权）', d.raw.low],
        ]
      : [
          ['复权收盘（成交价）', d.adjClose],
          ['开盘（未复权）', d.raw.open],
          ['最高（未复权）', d.raw.high],
          ['最低（未复权）', d.raw.low],
          ['收盘（未复权）', d.raw.close],
        ];
    const recent = cn
      ? { caption: `最近 ${d.recent.length} 个交易日的不复权（成交价）`, value: (r) => r.tradePrice }
      : { caption: `最近 ${d.recent.length} 个交易日的复权收盘`, value: (r) => r.adjClose };
    el.detailBody.innerHTML = `
    <p class="detail-head"><strong>${esc(d.symbol)}</strong><span>截至 ${esc(d.date)} 收盘</span></p>
    <dl class="kv">
      ${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd class="num">${priceFormatter.format(value)}</dd></div>`).join('')}
    </dl>
    <div class="table-scroll">
      <table class="recent">
        <caption>${esc(recent.caption)}</caption>
        <tbody>${d.recent
          .map((r) => `<tr><td>${esc(r.date)}</td><td class="num">${priceFormatter.format(recent.value(r))}</td></tr>`)
          .join('')}</tbody>
      </table>
    </div>`;
  }

  function renderTradePanel(gv, game) {
    const cn = gv.priceBasis === 'trade_raw';
    el.orderSymbol.value = ui.symbol;
    el.sideButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.side === ui.side));
    });
    el.fractionButtons.forEach((button) => {
      button.setAttribute('aria-pressed', String(Number(button.dataset.fraction) === ui.fraction));
    });

    el.confirmOrder.disabled = gv.finished;
    el.confirmHold.disabled = gv.finished;
    el.lockButton.disabled = !gv.canLock;

    const format = gv.lotSize ? wholeSharesFormatter : sharesFormatter;
    el.draftPreview.classList.remove('reject');
    if (gv.finished) {
      el.draftPreview.textContent = '关卡已结束，不能再操作。';
    } else {
      const draft = game.previewOrder({ symbol: ui.symbol, side: ui.side, fraction: ui.fraction });
      if (draft.ok) {
        const p = draft.preview;
        const priceLabel = cn ? '成交价（不复权）' : '收盘价';
        el.draftPreview.textContent = `预计${sideLabel(ui.side)} ${ui.symbol}：成交 ${money(p.notional)}，手续费 ${money(p.fee)}，约 ${format.format(p.shares)} 股，${priceLabel} ${priceFormatter.format(p.price)}。`;
      } else {
        el.draftPreview.textContent = draft.reason.message;
        el.draftPreview.classList.add('reject');
      }
    }

    const lot = gv.lotCost;
    el.lotHint.hidden = !lot;
    if (lot) {
      el.lotHint.textContent =
        `整手：${lot.shares} 股为一手。买入 ${ui.symbol} 一手需要 ${money(lot.total)}` +
        `（成交 ${money(lot.notional)}，佣金 ${money(lot.fee)}，按成交价 ${priceFormatter.format(lot.price)} 元计算）。` +
        '金额不足一手时买入会被拒绝。';
    }

    const d = gv.decision;
    if (d === null) {
      el.decisionText.textContent = gv.finished ? '' : '尚未确认本日操作。';
    } else if (d.type === 'hold') {
      el.decisionText.textContent = '本日操作：今日不操作。';
    } else {
      el.decisionText.textContent = `本日操作：${sideLabel(d.side)} ${d.symbol} ${percent(d.fraction)}，成交 ${money(d.notional)}，手续费 ${money(d.fee)}。`;
    }

    el.message.textContent = ui.message?.text ?? '';
    el.message.className = `message ${ui.message?.kind ?? ''}`.trim();
  }

  /**
   * 果蝇动作只在锁定后出现。gv.lastLock 为 null 时只显示提示。
   * 显示的是最近一次锁定的那一天的动作，不包含当前未锁定的交易日。
   */
  function renderFly(gv) {
    const last = gv.lastLock;
    if (!last) {
      el.flyBody.innerHTML = '<p class="hint">锁定本日操作后，这里显示果蝇在当日收盘的动作。</p>';
      return;
    }
    const { fly } = last;
    let verdict;
    if (!fly.rebalanced) {
      verdict = '持有。非调仓日（每 3 个交易日调仓一次），持仓不变。';
    } else if (fly.picks.length === 0) {
      verdict = '调仓日：没有正分股票，果蝇调至空仓。';
    } else if (fly.trades.length === 0) {
      verdict = '持有。调仓日目标与当前持仓一致，无成交。';
    } else {
      verdict = '调仓日：按下列成交调至目标持仓。';
    }

    const trades = fly.trades.length
      ? `<ul class="plain">${fly.trades
          .map((t) => `<li><span class="tag ${t.side}">${sideLabel(t.side)}</span> ${esc(t.symbol)} ${money(t.notional)}</li>`)
          .join('')}</ul>`
      : '';
    const picks = fly.picks.length
      ? `<h3>本日选中（按分数）</h3><ul class="plain">${fly.picks
          .map((p) => `<li>${esc(p.symbol)} 分数 ${p.score.toFixed(3)}，目标权重 ${percent(p.weight)}</li>`)
          .join('')}</ul>`
      : '';
    const holdings = fly.holdings.length
      ? fly.holdings.map((h) => `<li>${esc(h.symbol)} ${(h.weight * 100).toFixed(1)}%</li>`).join('')
      : '<li>空仓，全部为现金</li>';

    el.flyBody.innerHTML = `
    <p class="fly-date">${esc(last.date)} 收盘动作</p>
    <p class="fly-verdict">${verdict}</p>
    ${trades}
    ${picks}
    <h3>持仓权重（占总资产）</h3>
    <ul class="plain">${holdings}</ul>`;
  }

  function renderLog(gv) {
    if (gv.log.length === 0) {
      el.logList.innerHTML = '<li class="hint">还没有成交。</li>';
      return;
    }
    el.logList.innerHTML = gv.log
      .map((entry) => {
        const actor = entry.actor === 'player' ? '玩家' : '果蝇';
        const fraction = entry.fraction === undefined ? '' : ` ${percent(entry.fraction)}`;
        return `<li><span class="log-date">${esc(entry.date)}</span> ${actor} ${sideLabel(entry.side)} ${esc(entry.symbol)}${fraction}，${money(entry.notional)}，手续费 ${money(entry.fee)}</li>`;
      })
      .join('');
  }

  function confirmOrder() {
    const result = session.game.chooseOrder({ symbol: ui.symbol, side: ui.side, fraction: ui.fraction });
    ui.message = result.ok
      ? { kind: 'info', text: `已确认：${sideLabel(ui.side)} ${ui.symbol} ${percent(ui.fraction)}，锁定后执行。` }
      : { kind: 'error', text: result.reason.message };
    render();
  }

  function confirmHold() {
    const result = session.game.chooseHold();
    ui.message = result.ok
      ? { kind: 'info', text: '已确认：今日不操作。' }
      : { kind: 'error', text: result.reason.message };
    render();
  }

  function lockAndAdvance() {
    const lockedDate = session.game.getView().date;
    const result = session.lockAndAdvance();
    ui.message = result.ok
      ? { kind: 'info', text: `已锁定 ${lockedDate} 的操作，果蝇动作见右侧。` }
      : { kind: 'error', text: result.reason.message };
    render();
    if (result.ok && session.view().finished) {
      el.finish.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }

  function clearMessageAndRender() {
    ui.message = null;
    render();
  }

  function bindEvents() {
    el.retry.addEventListener('click', () => dispatch(() => session.retry()));

    el.statusBack.addEventListener('click', () => {
      session.backToScenarios();
      ui = freshUi();
      render();
    });

    el.marketList.addEventListener('click', (event) => {
      const market = datasetOf(event, 'button[data-market]', 'market');
      if (market === undefined) return;
      ui = freshUi();
      session.selectMarket(market);
      render();
    });

    el.scenarioList.addEventListener('click', (event) => {
      const scenarioId = datasetOf(event, 'button[data-scenario-id]', 'scenarioId');
      if (scenarioId === undefined) return undefined;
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

    el.stockRows.addEventListener('click', (event) => {
      const symbol = datasetOf(event, 'button[data-symbol]', 'symbol');
      if (symbol === undefined) return;
      ui.symbol = symbol;
      clearMessageAndRender();
    });

    el.orderSymbol.addEventListener('change', () => {
      ui.symbol = el.orderSymbol.value;
      clearMessageAndRender();
    });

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
    levelList: byId('level-list'),
    levelMessage: byId('level-message'),
    game: byId('game'),
    marketLabel: byId('market-label'),
    levelLabel: byId('level-label'),
    scenarioTitle: byId('scenario-title'),
    backToLevels: byId('back-to-levels'),
    dayLabel: byId('day-label'),
    playerEquity: byId('player-equity'),
    flyEquity: byId('fly-equity'),
    gap: byId('gap'),
    leader: byId('leader'),
    currentDate: byId('current-date'),
    finish: byId('finish'),
    chartTitle: byId('chart-title'),
    chartBody: byId('chart-body'),
    stocksHint: byId('stocks-hint'),
    stockPriceHead: byId('stock-price-head'),
    stockChangeHead: byId('stock-change-head'),
    stockRows: byId('stock-rows'),
    orderSymbol: byId('order-symbol'),
    sideButtons: doc.querySelectorAll('[data-side]'),
    fractionButtons: doc.querySelectorAll('[data-fraction]'),
    draftPreview: byId('draft-preview'),
    confirmOrder: byId('confirm-order'),
    confirmHold: byId('confirm-hold'),
    decisionText: byId('decision-text'),
    lotHint: byId('lot-hint'),
    lockButton: byId('lock-button'),
    message: byId('message'),
    detailBody: byId('detail-body'),
    flyBody: byId('fly-body'),
    neuralBody: byId('neural-body'),
    logList: byId('log-list'),
  };
}

/** 事件委托：取出被点击按钮的 data 属性。点击的不是该按钮时返回 undefined。 */
function datasetOf(event, selector, key) {
  const button = event.target.closest(selector);
  return button ? button.dataset[key] : undefined;
}

function marketCard(m) {
  const rules = m.rules.map((rule) => `<span class="card-meta">· ${esc(rule)}</span>`).join('');
  return `
    <li>
      <button type="button" class="card-btn" data-market="${esc(m.id)}">
        <span class="card-top"><span class="tag">${esc(m.difficultyLabel)}</span><span>${m.scenarioCount} 个历史场景</span></span>
        <strong class="card-title">${esc(m.label)}</strong>
        <span class="card-meta">${esc(DIFFICULTY_TEXT[m.difficulty] ?? '')}</span>
        ${rules}
        <span class="card-meta">虚拟资金：${esc(CURRENCY_NAME[m.currency] ?? m.currency)}，每局 ${esc(formatMoney(DEFAULT_INITIAL_CASH, m.currency))}</span>
      </button>
    </li>`;
}

function scenarioCard(s) {
  const change =
    s.benchmarkReturn === null
      ? `${esc(s.benchmarkName)} 区间涨跌暂缺`
      : `${esc(s.benchmarkName)} 区间涨跌 <span class="num ${moveClass(s.benchmarkReturn)}">${signedPct(s.benchmarkReturn)}</span>`;
  return `
    <li>
      <button type="button" class="card-btn" data-scenario-id="${esc(s.id)}">
        <span class="card-top"><span class="tag">${esc(s.regimeLabel)}</span><span>已完成 ${s.completedCount}/${s.levelCount} 关</span></span>
        <strong class="card-title">${esc(s.title)}</strong>
        <span class="card-meta">区间 <span class="num">${esc(s.seasonText)}</span></span>
        <span class="card-meta">${change}</span>
        <span class="card-meta">关卡数 ${s.levelCount} 关</span>
      </button>
    </li>`;
}

function levelCard(row) {
  const locked = row.status === LEVEL_STATUS.LOCKED;
  return `
    <li>
      <button type="button" class="card-btn level-card" data-level-index="${row.index}"${locked ? ' disabled' : ''}>
        <span class="card-top"><strong class="card-title">第 ${row.number} 关</strong><span class="card-status ${esc(row.status)}">${LEVEL_STATUS_TEXT[row.status]}</span></span>
        <span class="card-meta num">${esc(row.start)} 至 ${esc(row.end)}，${row.days} 个交易日</span>
        ${locked ? `<span class="card-meta">需先完成第 ${row.number - 1} 关</span>` : ''}
      </button>
    </li>`;
}

function benchmarkSentence(s) {
  if (s.benchmarkReturn === null) return `${s.benchmarkName} 区间涨跌数据暂缺。`;
  return `${s.benchmarkName}（${s.benchmarkSymbol}）在 ${s.seasonText} 期间涨跌 ${signedPct(s.benchmarkReturn)}。`;
}

function statusTag(status) {
  if (status.suspended) return `<small class="status-tag suspended">${STATUS_TEXT.suspended}</small>`;
  if (status.limitUp) return `<small class="status-tag up">${STATUS_TEXT.limitUp}</small>`;
  if (status.limitDown) return `<small class="status-tag down">${STATUS_TEXT.limitDown}</small>`;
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

function sideLabel(side) {
  return side === 'buy' ? '买入' : '卖出';
}

function percent(fraction) {
  return `${Math.round(fraction * 100)}%`;
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
}
