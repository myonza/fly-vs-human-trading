# BEAT THE FLY｜果蝇与玩家炒股 PK

英文品牌名：**BEAT THE FLY**。中文名：**果蝇脑与玩家炒股 PK**。页面标题：今天，你能跑赢一只果蝇的脑吗？

一句话玩法：你与一颗“果蝇脑”对手在真实历史行情中各持 100,000 虚拟资金，在 40 个交易日后比较谁的总资产更高。该角色由简化神经网络驱动，不是完整真实果蝇大脑。

首次进入关卡时可二选一：**纯手动操盘（跳过问卷）** 直接看盘下单，或选择 **10 题性格调研 · 自动托管**，把你的偏好映射成默认策略与仓位并按与果蝇相同的每 3 个交易日节奏自动托管（也可在托管中途切换手动、策略或在关卡页随时切换模式）。已有画像后，顶部栏会显示 **重新填写画像** 按钮：打开弹窗时自动暂停托管与倒计时，取消则恢复，提交的新画像或切换的模式从下一局或重玩起生效；若保存于旧版本且不含逐题答案，界面会提示重新选择各题。

每个交易日默认有 60 秒决策倒计时，可在 HUD 顶栏一键切换限时或无限时慢思考；超时后会自动执行已确认操作，未确认则按“今日不操作”推进，也支持手动 **观望 3 天** 跳过震荡日。时间长度集中在 `src/config.js`。

游戏包含纯 Web Audio 生成的背景配乐与操作音效，顶栏可一键静音；声音选择保存在浏览器本地。果蝇的台词只有“嗡嗡嗡”，交易区内常驻它的扫描、等待锁定与买卖状态动画。

> **虚拟资金，不构成投资建议。** 本项目不连接真实账户，不保证盈利，也不承诺果蝇稳定获胜。

- **在线试玩（GitHub Pages）**：https://myonza.github.io/fly-vs-human-trading/
- **演示视频（YouTube，1:56）**：https://youtu.be/Xk7gpCHBjVM（2026-12-03 11:00 CST 公开）

## 本地运行

无需构建，无需后端，无需数据库，无需 API Key。需要 Python 3 用于启动本地静态服务。

```text
python -m http.server 8080
```

在项目根目录执行上面的命令，然后打开 `http://localhost:8080/`。停止服务按 `Ctrl+C`。

页面通过 `fetch` 读取 `data/` 下的 JSON，因此必须经过 HTTP 访问。直接双击 `index.html` 通常读不到数据。

顶部提供 **中文 / English** 切换，覆盖导航、规则、场景、交易、结算与错误提示。语言选择保存在浏览器本地，不影响关卡进度或交易结果。

### 单文件离线版

如果要把作品直接发给别人，可构建一个自包含 HTML：

```text
npm run build:standalone
```

在存在 `D:\` 的 Windows 机器上默认输出到 `D:\onedrive-offload\beat-the-fly\beat-the-fly.html`（其余环境输出到系统临时目录），也可通过 `--output` 参数或 `BEAT_THE_FLY_STANDALONE_OUT` 环境变量指定输出路径。该文件已内嵌全部样式、脚本、场景行情和模型，**双击即可运行**；接收方不需要 Python、Node.js、静态服务器、API Key 或网络连接。

## 两个市场

| 市场 | 难度 | 交易规则 | 场景（每个场景 3 关，每关 40 个交易日） |
|---|---|---|---|
| 美股入门版 | 入门 | 无 T+1，无涨跌停，允许小数股，单边手续费 0.1% | 2008 年金融危机（熊）；2020 年 3 月疫情暴跌与反弹（反转）；2023–2024 年 AI 行情（牛） |
| A 股地狱版 | 地狱 | T+1、涨跌停、100 股整手、卖出印花税、佣金、停牌 | 2015 年股灾（熊）；2020 年疫情冲击后的反转；2024 年 9 月下旬政策行情（牛） |

玩家与果蝇使用同一股票池、同一成交价和同一手续费规则。果蝇每 3 个交易日调仓，最多持有 3 只，等权；没有正分股票时空仓。玩家锁定当日操作后，才显示果蝇当日动作。关卡终点不再开新仓，按最后收盘价比较总资产。

规则页（页面顶部的"规则与模型说明"）按市场分节，列出全部参数和已知限制。以规则页为准。

## 数据来源与使用条款

- **美股日线**：Yahoo Finance 公开 chart 接口，无需 API Key。
- **美股公司名称**：Yahoo Finance 公开 symbol search 接口，首次获取后缓存在 `data/stock_names.json`。
- **历史 S&P 500 成分股**：GitHub 上 fja05680/sp500 的公开文件。
- **A 股日线**：新浪财经公开日线，经 AKShare 的 `stock_zh_a_hist_sina` 接口拉取，并缓存在本地。东方财富接口已限流，本项目不使用。
- **A 股指数成分**：沪深300、中证500、科创50 的成分来自中证指数公开名单（经 AKShare 的 `index_stock_cons_csindex`）。创业板指成分经 AKShare 的新浪接口获取（`index_stock_cons`）。沪深300 指数同时用作 A 股基准和交易日历。

**本仓库不含行情缓存。** `data/markets/`（美股与 A 股的原始日线缓存，约 450 MB）不随仓库提交，已在 `.gitignore` 中排除。应用运行只读取 `data/scenarios/` 与 `data/models/`，不需要这份缓存。`npm test` 与前端也不需要。场景构建、模型训练，以及部分 Python 测试（`scripts/test_us_scenarios.py`、`scripts/test_train_scenarios.py`、`scripts/test_train_cn_models.py`）需要它。

缓存可用以下脚本重新生成：美股用 `scripts/fetch_us_daily.py` 与 `scripts/fetch_us_history.py`（Yahoo，无需 API Key）；A 股用 `scripts/fetch_cn_daily.py`（新浪，经 AKShare，需安装 akshare）。这些脚本需要网络。上游数据可能有修订，重新抓取的结果不保证与当前场景和模型所用的缓存完全一致。

使用条款：

- 数据仅供学习和演示。不保证数据完整、准确或持续可用。数据可能有缺失、错误或事后修订。
- 使用前请查阅各数据源的条款。本项目不对上游数据的授权作出保证。
- 仓库中的 `data/` 含有由上述来源整理出的行情与成分数据。若公开再分发，请先确认各来源允许。

## 已知限制

**美股**

- 股票池只来自 Yahoo 有数据的 S&P 500 成分股，存在幸存者偏差。例如 2008 场景的 498 只成分股中，只有 305 只在 Yahoo 有开始前 60 个交易日的完整数据。退市、改名或 Yahoo 无数据的公司没有入选。
- 2008 场景中雷曼兄弟等破产公司不在股票池中。第 1 关的雷曼破产事件没有对应的池内股票。
- 股票池取场景开始日当天或之前最近一期的成分记录（2008 年为 2008-08-28，2020 年为 2020-01-28，2023 年为 2023-10-02）。

**A 股**

- 候选池为沪深300、中证500、创业板指、科创50 当前成分的并集，去重后 816 只。候选成分来自当前快照，存在前视偏差与幸存者偏差。
- 689009（九号公司）三个窗口的行情获取均失败，属于数据错误，已排除。
- 价格口径：成交、整手、涨跌停与停牌用不复权价。收益与估值用后复权价。股票列表与图表显示不复权成交价。
- 除权日涨跌停基准为前一交易日后复权价 ÷ 当日复权因子，只使用当日及之前的数据。它与交易所除权除息参考价可能有差异。
- 除权日持股数按复权因子调整，零头按不复权收盘价以现金结算。派息计入持股数，这是近似处理。复权价精确到分，股数可能与交易所结果相差 1 股。
- 卖出印花税税率（2008 年 9 月 19 日起卖方 0.1%，2023 年 8 月 28 日起减半为 0.05%）已对照财政部/税务总局公告核实；创业板 20% 涨跌幅实际自 2020 年 8 月 24 日注册制实施起生效（此前为 10%，2015 与 2020 两个场景在其前，本版统一按 20% 近似）。佣金（万 2.5，每笔最低 5 元，买卖双边）与未实现规则仍为假设，待核实。
- 上市日用数据源第一条行情近似。停牌日用前一交易日价格填充，成交量记为 0，买卖均被拒绝。过户费忽略。
- 未实现的规则：ST 规则（本版没有历史 ST 状态）、新股上市首 5 日不设涨跌幅、科创板 200 股起买。统一按 100 股整手处理。
- 果蝇与随机对照在调仓日先排除当日停牌的股票，再选股。买入持有对照仅用于离线基准，游戏中不显示。

**两个市场共同**

- 2008 美股场景的训练按当日已上市股票进行，每天的排名除以当日股票数减 1。推理时股票池固定为 100 只，排名除以 99。两者口径不同，规则页有说明。
- 果蝇是一个简化神经网络交易员：14 个输入特征，32 与 16 个隐藏神经元（tanh），3 个输出（卖出、持有、买入）。它不是完整果蝇连接组。行情输入、动作读出和手续费规则由本应用设定。神经点阵显示的是这个网络的数值激活，不是对果蝇脑活动的测量。
- 每个场景只有 3 关，样本很小。不能用这些结果判断果蝇是否稳定优于其他策略。

## 模型与复现

- 每个场景有一个果蝇模型，位于 `data/models/{US,CN}-{场景}.json`。模型只使用场景开始之前的数据训练，同一场景的所有关卡共用该模型。
- 训练只在本地离线进行，读取 `data/markets/` 的本地缓存。前端不训练模型，只做前向推理。
- 训练与部分测试需要 numpy。A 股和美股的数据拉取脚本需要网络。A 股拉取还需要 akshare。游玩本项目不需要这些。

测试命令（在项目根目录执行）：

```text
npm test                                  # 前端、交易引擎、果蝇模型与 golden 样本（205 项）
python scripts/test_us_scenarios.py       # 美股场景数据（10 项）
python scripts/test_cn_scenarios.py       # A 股场景数据（31 项）
python scripts/test_train_cn_models.py    # A 股模型复现与一致性（11 项）
python scripts/test_train_scenarios.py    # 美股模型复现与一致性（9 项）
```

训练命令：

```text
python scripts/train_cn_models.py         # A 股模型，离线读取本地缓存
python scripts/train_scenario_models.py   # 美股模型，离线读取本地缓存；会覆盖 data/models/US-*.json，运行前请确认
```

**注意**

- 美股训练脚本与其测试只处理美股条目。此前两者会误读 A 股条目，现已修正。本次修改后没有重新训练，`data/models/` 未改动。
- 数据拉取脚本：`scripts/fetch_us_daily.py`、`scripts/fetch_us_history.py`（Yahoo）、`scripts/fetch_cn_daily.py`（新浪，经 AKShare）。它们会请求外部接口，游玩和测试都不需要运行。

## 目录结构

以 `.kiro/specs/fly-vs-human-trading/design.md` 的结构为准，并补充实际存在的文件。

```text
index.html                 页面骨架与规则页
src/
  main.js                  浏览器入口
  app.js                   界面渲染与事件绑定（不做金融计算）
  profile.js               出战模式与性格问卷评分/持久化
  audio.js                 Web Audio 配乐与音效引擎
  config.js                决策倒计时等游戏参数
  session.js               市场、场景、关卡的会话状态（进度只在内存中）
  catalog.js               读取并校验场景索引与场景数据
  app-state.js             关卡状态、界面视图、数据与模型校验
  trading-engine.js        账户、成交、费用、净值、回撤；US_RULES 与 CN_RULES
  fly-model.js             果蝇特征、前向推理、scoreStocks、decideTargets
  fly-mascot.js            果蝇 SVG 角色与表情状态
  neural-map.js            14→32→16→3 神经信号图与真实权重路径
  indicators.js            MA、EMA、RSI、MACD、布林带等纯函数指标
  i18n.js                  中英文文案、场景翻译与错误提示本地化
  fly-level.js             整关的果蝇模拟（测试与基准使用）
  settlement.js            结算文字与人类观察评语
  chart.js                 K 线、收益率对比曲线、买卖点、神经点阵
  strategy.js              自动托管策略与仓位目标计算
  standalone-entry.js      单文件离线版入口（读取内嵌数据）
  styles.css               样式（手机宽度下单列）
data/
  scenarios/index.json     市场与场景索引
  scenarios/{US,CN}-*.json 场景行情
  models/{US,CN}-*.json    场景果蝇模型
  markets/us/、markets/cn/ 本地日线缓存（离线构建与训练用）
  golden/fly_golden.json   golden 样本
  fly_model.json           旧 10 只美股模型（引擎回归用）
  stock_names.json         美股与 A 股公司名称缓存
  market_data.json         旧 10 只美股行情（引擎回归用）
scripts/
  fetch_us_daily.py        美股日线拉取（Yahoo）
  fetch_us_history.py      训练所需的美股历史拉取（Yahoo）
  fetch_stock_names.py     补齐场景股票池的公司名称（Yahoo symbol search）
  fetch_cn_daily.py        A 股日线拉取（新浪，经 AKShare）
  spike_data_feasibility.py  Task 1 数据可行性验证
  build_scenarios.py       美股场景切分、选股、预热数据
  build_cn_scenarios.py    A 股场景构建
  build_standalone.py      打包自包含单文件 HTML
  train_scenario_models.py 美股模型训练（仅处理 US 条目）
  train_cn_models.py       A 股模型训练
  export_golden.py         导出 golden 样本
  validate_fly_trader.py   参考实现（保持不变）
  test_*.py                Python 测试
  *.js                     Demo 与 A 股基准脚本（Node）
tests/                     node --test 测试（npm test）
docs/                      手动测试记录、交付清单、截图
.kiro/
  specs/fly-vs-human-trading/  requirements、design、tasks、tasks.meta.json、handoff
  steering/                    product、tech、structure
  hooks/                       PostFileSave 与 PostTaskExecution 测试自动化 hook
HANDOFF.md                 开发交接与已核实规则记录
LICENSE
README.md
```

## 关于 Kiro 的使用

本项目使用 **Kiro** 从零构建（Spec-Driven Development + Steering + Agent Hooks + Property-Based Testing）：

- **Specs（`.kiro/specs/fly-vs-human-trading/`）**：以 `handoff.md` 为原始约束，拆解为 `requirements.md`（产品与市场规则）、`design.md`（Python 离线管线 + 零依赖前端架构与接口）和 `tasks.md`（13 个带依赖与检查点的任务），并保留 `tasks.meta.json` 执行记录。
- **Steering（`.kiro/steering/`）**：通过 `product.md`、`tech.md` 与 `structure.md` 固化跨任务约束——公平成交规则、诚实边界（不把简化网络说成真实果蝇大脑、不承诺稳赢、不接 API Key）以及 Python/JS 数值一致（`< 1e-9` 与 `< 0.01`）。
- **Agent Hooks（`.kiro/hooks/`）**：配置 `test-on-src-save.json`（保存 `src/*.js` / `tests/*.js` 时自动运行 `npm test`）与 `verify-post-task.json`（spec 任务完成后校验全量测试）。
- **Property-Based Testing（PBT）**：在 `tests/fly-model.test.js`（`Property 3` 可复现与代码排序破同）、`tests/trading-engine.test.js`（`Property 4` 账户不变量）与 `tests/cn-rules.test.js`（`Property 7` A 股 T+1、涨跌停、停牌、整手与现金约束）中用随机路径校验金融引擎不变量。

## 许可证

MIT License，详见 [LICENSE](LICENSE)。版权人：Beat the Fly contributors，2026。
