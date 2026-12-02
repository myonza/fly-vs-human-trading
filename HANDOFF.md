# BEAT THE FLY 交接文档

最后更新：2026-12-02

本文件给接手的人（或 Hermes）使用，记录当前代码状态、运行方式、关键设计决定和未完成的事项。产品规格以 `.kiro/specs/fly-vs-human-trading/` 为准，`.kiro/specs/fly-vs-human-trading/handoff.md` 是 2026-11-26 的最初需求交接，已经过时，仅作背景参考。

---

## 1. 项目是什么

中文为主、英文品牌名的静态网页游戏。玩家与一只简化神经网络“果蝇”在真实历史行情中比总资产。双方起始资金相同（美股 100,000 美元，A 股 100,000 元人民币），股票池、成交价、手续费规则相同。

- 美股入门版：无 T+1，无涨跌停，允许小数股，每边手续费 0.1%。
- A 股地狱版：T+1、涨跌停、100 股整手、卖出印花税、佣金、停牌。参数标注“待核实”。
- 每个市场 3 个场景，每个场景 3 关，每关 40 个交易日。
- 玩家可以手动选股买卖，也可以先做一份问卷，由问卷结果映射成策略，然后自动托管跑完每一关。

这是一个原型，不提供投资建议，不接真实资金、账号或 API Key。README 与规则页都写明：果蝇是简化神经网络，不是真实果蝇大脑。

---

## 2. 如何运行

环境：Node.js（当前开发机 v24）。前端无框架，无 npm 依赖。

```bash
# 在项目根目录
npm test                       # 运行全部 node 测试，目前 205 项，全部通过
python -m http.server 8080 --bind 127.0.0.1   # 本地预览，访问 http://127.0.0.1:8080/
npm run build:standalone       # 打包单文件离线版（需要 Python，调用 esbuild 通过 npx）
```

单文件版在存在 `D:\` 的 Windows 机器上默认输出到 `D:\onedrive-offload\beat-the-fly\beat-the-fly.html`（约 18 MB，内嵌 13 个 JSON），其它环境默认输出到系统临时目录，并可通过 `--output` 参数或 `BEAT_THE_FLY_STANDALONE_OUT` 环境变量覆盖。

Python 测试需要 numpy，且部分测试依赖 `data/markets/`，见第 6 节。

---

## 3. 代码结构

| 路径 | 职责 |
|---|---|
| `index.html` | 页面骨架，含规则页、出战方式选择与问卷弹窗（`#profile-modal`）和顶部栏。 |
| `src/main.js` | 浏览器入口，调用 `startApp`。 |
| `src/profile.js` | 模式与画像管理：读写 `localStorage`、问卷计分与模式持久化。 |
| `src/app.js` | 界面控制器。渲染、事件、倒计时开关、3 日节奏自动托管、筛选排序、音效触发。数字全部来自引擎，界面不做金融计算。 |
| `src/session.js` | 会话状态：市场、场景、关卡的切换，关卡开放与完成进度（只在内存中）。 |
| `src/app-state.js` | 一局的状态机：选策略、下单、锁定推进、结算视图。 |
| `src/trading-engine.js` | 账户、调仓、玩家订单、费用、净值、回撤、A 股规则。美股与 A 股共用。 |
| `src/strategy.js` | 玩家策略：4 种策略（趋势、反转、均衡、现金）与 3 档仓位（稳健 40%、均衡 75%、激进 100%）。 |
| `src/fly-model.js` | 果蝇模型的特征计算、前向推理与选股。只做推理。 |
| `src/fly-level.js` | 整关果蝇模拟，供测试与基准使用。 |
| `src/indicators.js` | MA、EMA、RSI、布林带、MACD。 |
| `src/chart.js` | K 线、成交量、RSI/MACD 面板、布林带、神经点阵 SVG。 |
| `src/neural-map.js` | 果蝇“思维链”神经网络示意图（14 输入、32+16 隐藏、3 输出）。 |
| `src/fly-mascot.js` | 果蝇角色 SVG（粉色脑为主体，表情随状态变化）。 |
| `src/audio.js` | Web Audio 音效与背景音乐（无音频文件，全部合成）。 |
| `src/settlement.js` | 结算文字：胜负、收益、费用、回撤、毒舌与人类观察报告。 |
| `src/i18n.js` | 中英文字典，含问卷、策略、倒计时等全部界面文字。 |
| `src/catalog.js` | 读取并校验 `data/scenarios/index.json`，按需加载场景与模型。 |
| `src/config.js` | `DECISION_SECONDS = 60`、警告秒数、刷新间隔。 |
| `src/standalone-entry.js` | 单文件版入口，数据从内嵌的 `__BEAT_THE_FLY_DATA__` 读取。 |
| `src/styles.css` | 样式。900px 与 600px 断点。 |
| `data/scenarios/` | 场景索引与 6 个场景的行情数据。前端只读。 |
| `data/models/` | 6 个场景的果蝇模型。 |
| `data/markets/` | 原始日线缓存（约 450 MB，不入库，见第 6 节）。 |
| `scripts/` | 数据拉取、场景构建、模型训练、单文件打包、Python 与 Node 演示脚本。 |
| `tests/` | `node --test` 测试。`helpers/dom-stub.js` 是 DOM 替身，`helpers/local-fetch.js` 读取本地 JSON。 |
| `docs/` | 手动测试记录（`manual-test-us.md`、`manual-test-cn.md`）、交付清单、截图。 |
| `.kiro/` | 规格与 steering。规格在 `specs/fly-vs-human-trading/`，长期约束在 `steering/`。 |

---

## 4. 关键设计决定

### 4.1 玩法模式

- **手动模式**：每天选买入或卖出、比例（25/50/100%）、标的，确认后锁定推进。“今日不操作并推进”也会推进一天。
- **自动托管**：进入关卡时，如果已经填写过问卷，则按问卷映射的策略自动跑完 40 天。玩家可以随时点“停止自动托管”切换为手动，也可以在托管中改策略、仓位后继续。
- 倒计时：每个交易日 60 秒。确认操作会重置倒计时。超时：有已确认操作则执行，否则按“今日不操作”推进。

### 4.2 问卷

- 10 题，弹窗形式（`index.html` 中 `#profile-form`，10 个 `fieldset`）。
- 答案经 `profileFromFormData` 加权计分，映射为 `{strategy, risk}`。计分规则在 `src/app.js` 中，同分时倾向均衡（仓位）与趋势（策略）。
- 存储：localStorage 键 `beat-the-fly:profile`，内容为 `{strategy, risk, answers}`。旧版本只有 `{strategy, risk}`，读取时仍然有效，只是无法预填。
- 首次进入关卡且没有画像时自动弹出问卷。
- 顶部栏的“重新填写画像”按钮仅在已有画像时显示。问卷打开时暂停自动托管和倒计时，取消后恢复。提交后新画像只影响之后进入的关卡（下一关、重玩、重新进入），当前一局保持原策略。这是用户选定的方案。

### 4.3 自动托管的实现要点

- `enterLevel` 在有画像时把 `ui.auto` 设为 true，并通过 `scheduleAutoDay` 延迟 `AUTO_START_DELAY_MS = 1200` 毫秒后开始第一天，让玩家看一眼盘面。
- 引擎的策略参数是 `{id, risk}`，不是 `{strategy, risk}`。这是曾经的一个静默失败，修复后有测试覆盖（`tests/app-auto-levels.test.js`）。
- `stopAuto` 会清除待执行的定时器。

### 4.4 果蝇模型与数据

- 每个场景一个模型，只用场景开始前的数据训练，关卡之间共用。
- 决策不使用随机数，同分按股票代码排序。`tests/` 中有可复现性测试。
- 未来数据不泄露：有测试“关卡结果不依赖终点之后的价格”。

### 4.5 美股与 A 股

- 美股估值用后复权价，成交用收盘价。
- A 股成交与涨跌停用不复权成交价，收益与估值用后复权价。除权日基准的处理见 `data/scenarios/index.json` 中的说明。
- A 股参数（佣金、印花税）在 `CN_RULES` 中，标注“待核实”，不要当作既定事实。

---

## 5. 当前状态（2026-12-01）

已完成：

- 美股 3 场景与 A 股 3 场景的数据、模型、规则与界面，共 6 个场景、18 关。
- 手动下单、今日不操作、锁定推进、60 秒决策倒计时（含超时处理）。
- K 线、MA5/MA20、成交量与量均线、RSI14，以及可选的 MACD 与布林带。
- 果蝇思维链示意图与角色动画。
- 中英文切换。A 股行情用红涨绿跌，英文保持绿涨红跌。
- 结算页：胜负、收益、费用、回撤、毒舌文案（果蝇只说“嗡嗡嗡”/“Bzzzz.”）、人类观察报告。
- 背景音乐与音效（Web Audio 合成，无音频文件）。静音开关与偏好保存。
- 问卷（10 题）、自动托管、重新填写画像（含暂停与恢复）。
- 单文件离线版，已用 `file://` 验证。
- 手机宽度（375px）下顶部栏、问卷弹窗与游戏页已做 CDP 检查。

测试：`npm test` 201 项全部通过，`scripts/test_*.py` 4 个测试脚本共 61 项全部通过（2026-12-01 验证）。

---

## 6. 已知问题与待办

已解决（2026-12-01）：

- **音效名 `confirm` 不存在（已修复）**：已在 `src/audio.js` 补全 `confirm` 分支，并在 `tests/audio.test.js` 增加 `app.js` 音效覆盖检查。
- **旧版画像重新填写提示（已优化）**：`openProfileModal` 在缺失 `answers` 时清空表单并显示 `#profile-legacy-hint` 说明提示（中英文），首次填写和含答案重填时不显示。
- **README 与交付清单未更新（已同步）**：已补充问卷、自动托管、重填说明与真实测试数量/截图列表。
- **Python 测试重跑（已完成）**：`.venv` 下运行全部 4 个脚本，61 项全过。
- **A 股参数核实（已核实并标注）**：已对照财政部/税务总局及深交所公告核实印花税节点（2008-09-19 起卖方 0.1%，2023-08-28 起卖方 0.05%）与创业板 20% 生效日（2020-08-24，2015 与 2020 场景在其前、当前统一按 20% 近似），已更新规则页与 `CN_RULES` 说明；佣金/ST/新股首 5 日/科创板 200 股起买仍保留“待核实/近似”标注。
- **单文件版路径写死（已解决）**：`scripts/build_standalone.py` 已支持 `--output` 参数与 `BEAT_THE_FLY_STANDALONE_OUT` 环境变量，并在非 `D:` 环境下回退到系统临时目录。
- **仓库根目录清理（已完成）**：已删除 `npm-test-output.txt`。

仍需注意或等待用户拍板的事项：

1. **场景样本小**：每个场景只有 3 关，结果不能用来判断果蝇是否稳定优于其他策略（规则页已写明）。
2. **进度只在内存中**：按 `.kiro/steering/product.md` 非目标约定，刷新页面后关卡完成状态会清空（问卷画像保存在 localStorage）。
3. **未做的功能（需要先问用户）**：排行榜、账号、真实行情、可在界面上删除画像的按钮（目前只能清空 localStorage 或用“重新填写”覆盖）。
4. **`%TEMP%` 临时文件清理（待确认）**：`%TEMP%` 中的 `bty-*.txt` 及此前各轮调试留下的 `beat-the-fly-*` 临时目录/脚本需用户确认后再删。

---

## 7. 工作约定

- 改动前先读对应文件，改动后跑 `npm test`，不要只报告“已完成”。
- 界面改动要在真实浏览器里看一次，包括 375px 宽度。DOM 替身不做布局，也不会执行 `querySelector` 的预填。
- 引擎与金融计算只放在 `trading-engine.js`、`app-state.js`、`fly-model.js` 等模块，`app.js` 只做展示。
- 数据文件（`data/scenarios/`、`data/models/`）由脚本生成，不要手改。需要修改时改对应的 `scripts/build_*.py` 或 `train_*.py` 并重新生成。
- 代码注释与界面文字使用中文，英文文案在 `src/i18n.js` 的英文表中维护。
- 不向界面添加投资建议类文案。规则页与结算页的免责声明保留。
- 文件中使用 CRLF 行尾（Windows 工作区），Git 会给出 LF/CRLF 警告，属正常现象。

---

## 8. 关键文件速查

- 入口：`index.html` → `src/main.js` → `src/app.js`
- 一局状态：`src/app-state.js`，引擎：`src/trading-engine.js`
- 问卷映射：`src/app.js` 中的 `profileFromFormData`
- 自动托管：`src/app.js` 中的 `enterLevel`、`scheduleAutoDay`、`runAutoDay`、`toggleAuto`、`stopAuto`
- 倒计时：`src/app.js` 中的 `ensureDecisionTimer`、`tickDecisionTimer`、`updateDecisionTimer`
- 测试入口：`tests/app-dom.test.js`（DOM 流程）、`tests/app-auto-levels.test.js`（18 关自动托管）、`tests/profile-reset.test.js`（问卷与重填）
