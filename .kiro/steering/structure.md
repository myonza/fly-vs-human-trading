# 目录与模块职责

规格来源：`.kiro/specs/fly-vs-human-trading/design.md`（2 目录结构、Components and Interfaces）。下表补充了实际存在、但 design.md 未列出的文件。

## 顶层

| 路径 | 职责 |
|---|---|
| `index.html` | 页面骨架与规则页（折叠区，美股与 A 股分节）。 |
| `src/` | 前端 JS 与样式。 |
| `data/` | 离线生成的行情、场景、模型与 golden 样本。前端只读取，不改写。 |
| `scripts/` | 离线 Python 与 Node 脚本：数据拉取、场景构建、训练、测试与 Demo。 |
| `tests/` | `node --test` 测试，含 `fixtures/`（基准与交接样例）与 `helpers/`。 |
| `docs/` | 手动测试记录、交付清单、截图（`docs/screenshots/`）。 |
| `.kiro/` | 规格（`specs/`）、长期约束（`steering/`）与自动化 hooks（`hooks/`）。 |
| `HANDOFF.md` | 多轮开发交接与已核实规则记录。 |

## 前端 `src/`

| 文件 | 职责 |
|---|---|
| `main.js` | 浏览器入口，调用 `startApp`。 |
| `app.js` | 界面渲染与事件绑定。不做金融计算，数字来自引擎。 |
| `profile.js` | 出战模式（纯手动 / 问卷托管）与 10 题性格问卷计分、存储读写。 |
| `audio.js` | Web Audio 合成配乐与操作音效引擎。 |
| `config.js` | 决策倒计时秒数、警告阈值与刷新间隔配置。 |
| `session.js` | 会话状态：市场、场景、关卡的切换。进度只保存在内存，刷新即清空。 |
| `catalog.js` | 读取并校验 `data/scenarios/index.json`；按市场与场景加载数据和模型。失败时抛出带中文说明的错误。 |
| `app-state.js` | 关卡状态、界面视图（`getView`）、模型与数据校验、市场规则选择（`rulesForMarket`）。 |
| `trading-engine.js` | 账户、调仓、玩家订单、费用、净值、最大回撤、A 股规则（T+1、涨跌停、整手、印花税、停牌、除权结算）。`US_RULES` 与 `CN_RULES` 共用这一引擎。 |
| `strategy.js` | 自动托管策略（趋势/反转/均衡/现金）与仓位档位目标计算。 |
| `fly-level.js` | 整关的果蝇模拟（`runFlyLevel`），供测试与基准使用。 |
| `fly-model.js` | 特征计算、前向推理、`scoreStocks`、`decideTargets`。只做推理。 |
| `fly-mascot.js` | 果蝇 SVG 角色与状态表情动画。 |
| `neural-map.js` | 14→32→16→3 神经信号图与真实权重连线。 |
| `indicators.js` | MA、EMA、RSI、MACD、布林带等纯函数技术指标。 |
| `i18n.js` | 中英文字典、场景翻译与错误提示本地化。 |
| `settlement.js` | 结算文字：胜负、收益、费用、回撤说明与人类观察评语。 |
| `chart.js` | K 线、收益率对比曲线、买卖点标注、神经点阵 SVG。 |
| `standalone-entry.js` | 单文件离线版入口（读取内嵌数据）。 |
| `styles.css` | 样式。手机宽度（约 375px）下改为单列与全宽按钮。 |

## 数据 `data/`

| 路径 | 职责 |
|---|---|
| `scenarios/index.json` | 市场与场景索引：标题、区间、关卡、基准、数据质量与说明。 |
| `scenarios/{US,CN}-{id}.json` | 场景行情：股票池、日期、价格序列、市场规则。 |
| `models/{US,CN}-{id}.json` | 场景果蝇模型，结构与 `fly_model.json` 相同。 |
| `markets/us/`、`markets/cn/` | 本地缓存的日线与抓取清单，供离线构建与训练。 |
| `golden/fly_golden.json` | Python 导出的 golden 样本，供 `fly-model.test.js` 比对。 |
| `fly_model.json`、`market_data.json` | 旧 10 只美股验证数据与模型，用于引擎回归测试。 |
| `stock_names.json` | 美股与 A 股公司名称缓存。 |
| `spike/feasibility.json` | Task 1 数据可行性验证的输出。 |

## 脚本 `scripts/`

| 类别 | 文件 |
|---|---|
| 数据拉取（需网络） | `fetch_us_daily.py`、`fetch_us_history.py`、`fetch_stock_names.py`、`fetch_cn_daily.py`、`fetch_market_data.py` |
| 数据可行性 | `spike_data_feasibility.py` |
| 场景构建与打包（离线） | `build_scenarios.py`（美股）、`build_cn_scenarios.py`（A 股）、`build_standalone.py`（单文件打包）、`us_common.py`、`cn_common.py` |
| 训练（离线） | `train_scenario_models.py`（美股）、`train_cn_models.py`（A 股） |
| 参考与 golden | `validate_fly_trader.py`（保持不变的参考实现）、`export_golden.py` |
| 测试 | `test_us_scenarios.py`、`test_cn_scenarios.py`、`test_train_scenarios.py`、`test_train_cn_models.py` |
| Demo 与基准（Node） | `fly-demo.js`、`fly-levels-demo.js`、`simulate-level.js`、`demo-us-flow.js`、`cn-benchmark.js`、`cn-rules-demo.js`、`cn-price-basis-demo.js`、`headless-cn-level1.js` |

## 模块依赖方向

`catalog.js` → `app-state.js` → `trading-engine.js`、`fly-model.js`；`app.js` 只依赖 `session.js`、`app-state.js` 与渲染相关模块。离线脚本与前端共用 `trading-engine.js` 和 `fly-model.js` 的规则，因此 Python 与 JS 的结果必须一致（见 `tech.md`）。
