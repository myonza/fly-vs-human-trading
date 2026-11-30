# BEAT THE FLY｜果蝇与玩家炒股 PK

英文品牌名：**BEAT THE FLY**。中文名：**果蝇与玩家炒股 PK**。页面标题：今天，你能跑赢一只果蝇吗？

一句话玩法：你与一只简化神经网络"果蝇"在真实历史行情中各持 100,000 虚拟资金，在 40 个交易日后比较谁的总资产更高。

> **虚拟资金，不构成投资建议。** 本项目不连接真实账户，不保证盈利，也不承诺果蝇稳定获胜。

## 本地运行

无需构建，无需后端，无需数据库，无需 API Key。需要 Python 3 用于启动本地静态服务。

```text
python -m http.server 8080
```

在项目根目录执行上面的命令，然后打开 `http://localhost:8080/`。停止服务按 `Ctrl+C`。

页面通过 `fetch` 读取 `data/` 下的 JSON，因此必须经过 HTTP 访问。直接双击 `index.html` 通常读不到数据。

## 两个市场

| 市场 | 难度 | 交易规则 | 场景（每个场景 3 关，每关 40 个交易日） |
|---|---|---|---|
| 美股入门版 | 入门 | 无 T+1，无涨跌停，允许小数股，单边手续费 0.1% | 2008 年金融危机（熊）；2020 年 3 月疫情暴跌与反弹（反转）；2023–2024 年 AI 行情（牛） |
| A 股地狱版 | 地狱 | T+1、涨跌停、100 股整手、卖出印花税、佣金、停牌 | 2015 年股灾（熊）；2020 年疫情冲击后的反转；2024 年 9 月下旬政策行情（牛） |

玩家与果蝇使用同一股票池、同一成交价和同一手续费规则。果蝇每 3 个交易日调仓，最多持有 3 只，等权；没有正分股票时空仓。玩家锁定当日操作后，才显示果蝇当日动作。关卡终点不再开新仓，按最后收盘价比较总资产。

规则页（页面顶部的"规则与模型说明"）按市场分节，列出全部参数和已知限制。以规则页为准。

## 数据来源与使用条款

- **美股日线**：Yahoo Finance 公开 chart 接口，无需 API Key。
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
- 佣金（万 2.5，每笔最低 5 元，买卖双边）、卖出印花税税率（2023 年 8 月 28 日起为 0.05%）与新股涨跌幅规则均为假设，待核实。
- 上市日用数据源第一条行情近似。停牌日用前一交易日价格填充，成交量记为 0，买卖均被拒绝。过户费忽略。
- 未实现的规则：ST 规则（本版没有历史 ST 状态）、新股上市首 5 日不设涨跌幅、科创板 200 股起买。统一按 100 股整手处理。
- 果蝇与随机对照在调仓日先排除当日停牌的股票，再选股。买入持有对照仅用于离线基准，游戏中不显示。

**两个市场共同**

- 2008 美股场景的训练按当日已上市股票进行，每天的排名除以当日股票数减 1。推理时股票池固定为 100 只，排名除以 99。两者口径不同，规则页有说明。
- 果蝇是一个简化神经网络交易员：14 个输入特征，32 与 16 个隐藏神经元（tanh），3 个输出（卖出、持有、买入）。它不是完整果蝇连接组。行情输入、动作读出和手续费规则由本应用设定。神经点阵显示的是这个网络的数值激活，不是对果蝇脑活动的测量。
- 每个场景只有 3 关，样本很小。不能用这些结果判断果蝇是否稳定优于其他策略。

**数据文件中的过期说明**

`data/scenarios/index.json` 与三个 `data/scenarios/CN-*.json` 的 `note` 字段中，有一句描述 A 股除权日基准的文字已经过期，它与规则页和引擎实现不一致。若两者冲突，以规则页为准。修正这些文字需要用户确认，本次未修改 `data/`。

## 模型与复现

- 每个场景有一个果蝇模型，位于 `data/models/{US,CN}-{场景}.json`。模型只使用场景开始之前的数据训练，同一场景的所有关卡共用该模型。
- 训练只在本地离线进行，读取 `data/markets/` 的本地缓存。前端不训练模型，只做前向推理。
- 训练与部分测试需要 numpy。A 股和美股的数据拉取脚本需要网络。A 股拉取还需要 akshare。游玩本项目不需要这些。

测试命令（在项目根目录执行）：

```text
npm test                                  # 前端、交易引擎、果蝇模型与 golden 样本（165 项）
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
  session.js               市场、场景、关卡的会话状态（进度只在内存中）
  catalog.js               读取并校验场景索引与场景数据
  app-state.js             关卡状态、界面视图、数据与模型校验
  trading-engine.js        账户、成交、费用、净值、回撤；US_RULES 与 CN_RULES
  fly-model.js             果蝇特征、前向推理、scoreStocks、decideTargets
  fly-level.js             整关的果蝇模拟（测试与基准使用）
  settlement.js            结算文字
  chart.js                 价格走势、买卖点、神经点阵
  styles.css               样式（手机宽度下单列）
data/
  scenarios/index.json     市场与场景索引
  scenarios/{US,CN}-*.json 场景行情
  models/{US,CN}-*.json    场景果蝇模型
  markets/us/、markets/cn/ 本地日线缓存（离线构建与训练用）
  golden/fly_golden.json   golden 样本
  fly_model.json           旧 10 只美股模型（引擎回归用）
  market_data.json         旧 10 只美股行情（引擎回归用）
scripts/
  fetch_us_daily.py        美股日线拉取（Yahoo）
  fetch_us_history.py      训练所需的美股历史拉取（Yahoo）
  fetch_cn_daily.py        A 股日线拉取（新浪，经 AKShare）
  spike_data_feasibility.py  Task 1 数据可行性验证
  build_scenarios.py       美股场景切分、选股、预热数据
  build_cn_scenarios.py    A 股场景构建
  train_scenario_models.py 美股模型训练（见"当前已知问题"）
  train_cn_models.py       A 股模型训练
  export_golden.py         导出 golden 样本
  validate_fly_trader.py   参考实现（保持不变）
  test_*.py                Python 测试
  *.js                     Demo 与 A 股基准脚本（Node）
tests/                     node --test 测试（npm test）
docs/                      手动测试记录、交付清单、截图
.kiro/
  specs/fly-vs-human-trading/  requirements、design、tasks、handoff
  steering/                    product、tech、structure
LICENSE
README.md
```

## 关于 Kiro 的使用

本项目用 Kiro 按规格分阶段实现。规格在 `.kiro/specs/fly-vs-human-trading/`（需求、设计、任务清单）。长期约束写在 `.kiro/steering/`（产品、技术与目录）。每个任务完成后都运行测试。`.kiro/hooks/` 与 `.kiro/settings/` 目前为空。

## 许可证

MIT License，详见 [LICENSE](LICENSE)。版权人：Beat the Fly contributors，2026。
