# 交付清单（2026-12-03 更新）

比赛截止：2026-12-04 14:00 PT（北京时间 2026-12-05 06:00）。提交前请在 https://kiroween.devpost.com/rules 核对官方规则。

## 1. 交付状态

| 项目 | 状态 | 说明 |
|---|---|---|
| README.md | 已完成 | 本地运行、两个市场、单文件打包说明、数据来源与使用条款、已知限制、模型与复现、目录结构、Kiro 使用说明、许可证。 |
| LICENSE | 已完成 | MIT，版权人 Beat the Fly contributors，2026。 |
| .kiro/specs | 已有 | requirements、design、tasks、tasks.meta.json、handoff（tasks 1–13 已勾选完成，且 `.gitignore` 不排除任何 `.kiro/` 文件）。 |
| .kiro/steering | 已完成 | product.md、tech.md、structure.md（含 `src/` 最新模块映射）。 |
| .kiro/hooks | 已配置 | `test-on-src-save.json`（`PostFileSave`）与 `verify-post-task.json`（`PostTaskExecution`），自动触发 `npm test`。 |
| 空目录与单文件构建 | 通过 | 2026-11-30 空目录启动 29/29 通过；2026-12-02 `npm run build:standalone` 生成 18.0 MiB 单文件版并在 Edge `file://` 下直接打开 A 股实测通过。 |
| 无头浏览器全流程（Edge CDP） | 通过（新版） | 375 × 812 与 1280 × 900 视口覆盖中英文首页、双模式开局弹窗、US & CN 游戏交互、果蝇驾驶舱全宽图、`file://` 离线单文件、结算与视觉检查，0 脚本报错。见第 3 节。 |
| 美股手动测试 | 主要项已通过 | 浏览器主流程、指标、驾驶舱与结算已在 CDP 验证；断网重连、第 3 关终点与手机打通仍标示实情。见 `docs/manual-test-us.md`。 |
| A 股手动测试 | 主要项已通过 | CN 3 场景、RMB、整手、停牌/涨停显示、次日可卖与结算口径已通过 Edge CDP 与截图验证；零股/同日 T+1 浏览器点击等见 `docs/manual-test-cn.md`。 |
| 真机测试 | 未做 | 本轮仅完成无头 Edge 桌面与 375px 手机模拟，真机触控需用户实测。 |
| npm test | 通过 | **205 项，0 失败**（含双模式选择、问卷与重填、切回纯手动回归、3 日节奏自动托管 18 关、观望 3 天、限时开关、股票池筛选排序、果蝇角色、神经信号图、K 线、实时与结算收益率对比曲线、技术指标、结算人类观察报告、决策倒计时与音频测试）。 |
| Python：test_us_scenarios.py | 通过 | 10/10（2026-12-02 重跑通过）。 |
| Python：test_cn_scenarios.py | 通过 | 31 项，0 失败（2026-12-02 重跑通过）。 |
| Python：test_train_cn_models.py | 通过 | 11 项，0 失败（2026-12-02 重跑通过）。 |
| Python：test_train_scenarios.py | 通过 | 9/9（2026-12-02 重跑通过）。 |
| 训练脚本的市场过滤 | 已修复 | 两处各改 1 处，只处理美股条目。未重新训练。 |
| data/ 中的过期说明文字 | 已同步 | `data/scenarios/index.json` 与 `CN-*.json` 的说明已更新为当前口径。 |
| 试玩（3–5 人） | 未开始 | 由用户组织。见第 2 节模板。 |
| 演示视频（≤3 分钟） | 已完成 | 1 分 56 秒（116s）1080p MP4（-14.0 LUFS，全英文界面/配音/字幕，无版权音乐），已上传至 https://youtu.be/Xk7gpCHBjVM（2026-12-03 11:00 CST 公开）。 |
| 公共 GitHub 仓库与 Pages | 已上线 | 公开仓库 `https://github.com/myonza/fly-vs-human-trading`（MIT License，含完整 `/.kiro/`）；GitHub Pages `https://myonza.github.io/fly-vs-human-trading/` 已部署并经无头 Edge CDP 实测。 |
| .gitignore | 已创建 | 已排除 `.venv/`、`__pycache__/`、`npm-test-output.txt`、`task12-backup/`、`data/markets/` 等，未排除任何 `.kiro/` 文件。 |
| 比赛规则核对 | 已核对 | 已逐条核对 https://kiroween.devpost.com/rules 与 FAQ（公开仓库、MIT License、根目录 `/.kiro/`、在线 URL、≤3 分钟公开 YouTube 视频、英文材料与截止时间 2026-12-05 06:00 CST）。 |

2026-12-02 本轮收尾更新文件：

- `src/app.js`、`src/styles.css`、`src/i18n.js`、`index.html`：修复弹窗内切回纯手动模式误恢复托管、手动确认停止托管、`[data-i18n-placeholder]` 英文翻译、`.panel.fly` 选择器防止图例折行、`#fly-cockpit` 移出 `.grid` 避免被 `.side-column` sticky 遮挡，并同步更新 `rules.timer` 与 `trade.locked` 文案。
- `tests/helpers/dom-stub.js`、`tests/i18n-ui.test.js`、`tests/profile-reset.test.js`：补充 placeholder 与切回纯手动回归测试。
- `README.md`、`.kiro/steering/structure.md`、`docs/manual-test-us.md`、`docs/manual-test-cn.md`、`docs/delivery-checklist.md`：更新目录树与实测记录。
- `docs/screenshots/`：刷新桌面端与手机端重设计截图（新增 `mode-choice-desktop.png`、`mode-choice-mobile.png`、`cn-2015-game-desktop.png`、`redesign-1280x900-zh-fly.png` 等）。

## 2. 试玩记录模板（3–5 人）

本项目不做统计结论，只记录原始结果。"本局胜负"为每局的原始结果，不计算胜率，也不据此判断果蝇是否稳定优于其他策略。

记录方式：观察者只记录，不给出操作建议。玩家可以在自己的设备上玩，记录时写明设备宽度。

| 编号 | 日期 | 玩家代号 | 市场 / 场景 / 关卡 | 是否完成（是/否） | 用时（分钟） | 交易次数（买卖笔数） | 本局胜负（玩家 / 果蝇 / 平） | 是否理解输赢原因（是/否，简述） | 是否愿意再玩（是/否） | 最困惑的一步 | 备注（设备、宽度、其他） |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | | | | | | | | | | | |
| 2 | | | | | | | | | | | |
| 3 | | | | | | | | | | | |
| 4 | | | | | | | | | | | |
| 5 | | | | | | | | | | | |

## 3. 空目录与无头检查记录

- 空目录副本：`C:\Users\wangz\AppData\Local\Temp\beat-the-fly-smoke-20261130-104726`。内容为运行所需文件：`index.html`、`README.md`、`LICENSE`、`src/`、`data/scenarios/`、`data/models/`，共 27 个文件。另有两个检查脚本 `smoke-check.mjs` 与 `shots.mjs`。该目录未删除。
- 启动方式：在副本目录执行 `python -m http.server 8080`，与 README 一致。
- 空目录检查：29/29 项通过。首页、全部 `src/` 文件、索引、6 个场景的行情与模型均返回 200 并可解析。不存在的文件返回 404。
- Edge 无头：Microsoft Edge 159.0.4402.13，`--headless=new`。用户数据目录为 `C:\Users\wangz\AppData\Local\Temp\beat-the-fly-edge-profile-20261130`，未删除。截图结束后已关闭该实例的进程，HTTP 服务也已停止。
- 截图（`docs/screenshots/`）：
  - `375x812-home.png`、`375x812-us-scenarios.png`、`375x812-us-2008-crisis-levels.png`
  - `1280x800-home.png`、`1280x800-us-scenarios.png`、`1280x800-us-2008-crisis-levels.png`
  - `measurements.json`：页面宽度、卡片尺寸与控制台消息。
- 新版 UI 截图与 CDP 全流程验证（2026-12-02）：
  - `redesign-1280x900-zh-home.png`、`mode-choice-desktop.png`、`mode-choice-mobile.png`
  - `redesign-1280x900-zh-game.png`、`redesign-1280x900-en-game.png`、`cn-2015-game-desktop.png`
  - `redesign-1280x900-zh-fly.png`：全宽 `#fly-cockpit` 果蝇脑驾驶舱与 14–32–16–3 神经激活信号图（确认不被右侧栏遮挡）。
  - `redesign-1280x900-zh-settlement.png`、`redesign-settlement-fly-win.png`：含果蝇吐槽（“嗡嗡嗡”）、人类观察评语与 40 日收益率对比曲线。
  - `redesign-375x812-zh-home.png`、`redesign-375x812-zh-game.png`
  - Edge CDP 实测 `scrollWidth === innerWidth === 375`（无横向溢出），`runtime_errors` 为空；且通过 `file://` 直接打开离线单文件包 `beat-the-fly.html` 进入 A 股第 1 关通过。
- 外部访问：无。所有检查只访问本地服务，没有请求新浪、Yahoo 或东方财富接口，也没有运行训练脚本或抓取脚本。

## 4. 演示视频大纲（不超过 3 分钟）

录制由用户完成。下面的时间段是建议，可以按录制情况调整。

| 时间 | 画面 | 旁白要点 |
|---|---|---|
| 0:00–0:15 | 首页标题与顶部虚拟资金声明 | 项目是什么。虚拟资金，不构成投资建议。 |
| 0:15–0:35 | 市场选择，然后美股场景列表 | 两个市场的区别。3 个场景，每场景 3 关，每关 40 个交易日。 |
| 0:35–1:20 | 玩家操作：选股、25% / 50% / 100%、买入或卖出、锁定并推进 | 玩家锁定后才显示果蝇动作。未来 K 线不显示。 |
| 1:20–1:45 | 比分板、价格走势与买卖点、操作记录 | 双方资产如何变化。玩家与果蝇使用相同价格和手续费。 |
| 1:45–2:10 | 结算页：胜负、收益、最大回撤、交易次数、手续费 | 结算数字来自引擎。规则要点简述。 |
| 2:10–2:35 | 神经点阵与规则页的模型说明 | 点阵标注"简化神经网络活动"。这不是完整果蝇连接组。14–32–16–3 网络，行情输入与动作读出由应用设定。 |
| 2:35–2:55 | Kiro 使用：`.kiro/specs` 中的需求、设计与任务；一次 Kiro 生成代码；一次测试失败与修复的过程 | 展示规格如何驱动实现，以及测试如何发现问题。修复过程以实录为准。 |
| 2:55–3:00 | 结束画面：虚拟资金声明与数据来源 | 不承诺果蝇稳定获胜。样本很小，结果不能用于判断策略优劣。 |

注意事项：

- 不把果蝇说成真实果蝇大脑，也不说它理解股票。
- 若录制 A 股部分，需提及规则中标注"待核实"的参数。
- 演示中出现的任何数字都应来自页面本身。

## 5. 需要用户确认的事项

1. **训练脚本与测试的市场过滤（已完成，用户已批准）**
   - 原因：`load_index_entries()` 返回全部市场的条目。A 股的 `2020-covid` 与美股同名，被误当作美股处理，导致 `test_train_scenarios.py` 6 项失败。`train_scenario_models.py` 的 `main()` 同样会遍历 A 股条目并写出 `US-{id}.json`。
   - 修改：两个文件各改 1 处，只保留 `market == "US"` 的条目。修改后 `test_train_scenarios.py` 9/9 通过。训练脚本未运行。
   - 已核对：`data/models/US-2020-covid.json` 的元数据仍为美股（市场 US，训练截止 2020-02-18），未被覆盖。`data/` 指纹在测试前后一致。

2. **data/ 中过期说明（已同步完成）**
   - `data/scenarios/index.json` 中 3 个美股场景的 `pool_rule.universe` 与 3 个 A 股场景/`CN-*.json` 的 `note` 已按 2026-11-29 口径更新完成，与规则页及引擎实现一致。

3. **`task12-backup/` 清理（已完成）**：根目录已无 `task12-backup/`，并已加入 `.gitignore`。

4. **`%TEMP%` 中的历史临时文件是否删除**
   - 前期排查在 `%TEMP%` 留存 `bty-data-fingerprint-before.txt`、`bty-test-us.txt`、`bty-test-train-us.txt`、`bty-test-train-us-after-fix.txt`，以及 `beat-the-fly-smoke-20261130-104726` 与 `beat-the-fly-edge-profile-20261130` 两个目录（均为调试产物，未擅自删除）。请确认是否需要清理。

5. **公共 GitHub 仓库与 Pages（已完成）**：已公开推送至 `https://github.com/myonza/fly-vs-human-trading` 并启用 GitHub Pages（`https://myonza.github.io/fly-vs-human-trading/`）；比赛截止（北京时间 2026-12-05 06:00）后请冻结该仓库与视频，不再修改。

6. **data/ 公开再分发**：`data/` 含由 Yahoo、新浪、中证指数与 fja05680/sp500 整理出的数据。README 已写明使用条款。公开再分发前，请确认这些来源允许。
