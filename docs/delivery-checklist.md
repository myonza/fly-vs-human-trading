# 交付清单（2026-11-30 更新）

比赛截止：2026-12-04 14:00 PT（北京时间 2026-12-05 06:00）。提交前请在 https://kiroween.devpost.com/rules 核对官方规则。

## 1. 交付状态

| 项目 | 状态 | 说明 |
|---|---|---|
| README.md | 已完成 | 本地运行、两个市场、数据来源与使用条款、已知限制、模型与复现、目录结构、Kiro 使用说明、许可证。 |
| LICENSE | 已完成 | MIT，版权人 Beat the Fly contributors，2026。 |
| .kiro/specs | 已有 | requirements、design、tasks、handoff（handoff 未修改）。`tasks.meta.json` 为编排器状态文件。 |
| .kiro/steering | 已完成 | product.md、tech.md、structure.md，摘录自规格，与规格无冲突。 |
| .kiro/hooks、.kiro/settings | 空 | 交接文档建议的测试 hook 尚未添加（可选）。 |
| 空目录启动 | 通过 | 见第 3 节。29/29 项检查通过。 |
| 无头截图（Edge） | 通过 | 375 × 812 与 1280 × 800 各 3 张，见第 3 节。 |
| 美股手动测试 | 部分通过 | 场景列表与关卡状态已确认。游戏页、结算页与错误状态未验证。见 `docs/manual-test-us.md`。 |
| A 股手动测试 | 未验证 | 仅首页卡片经截图确认。其余见 `docs/manual-test-cn.md`。 |
| 真机测试 | 未做 | 本次只做无头检查。 |
| npm test | 通过 | 165 项，0 失败（规则页修改后重跑确认）。 |
| Python：test_us_scenarios.py | 通过 | 10/10。 |
| Python：test_cn_scenarios.py | 通过 | 31 项，0 失败。 |
| Python：test_train_cn_models.py | 通过 | 11 项，0 失败。 |
| Python：test_train_scenarios.py | 通过 | 9/9。修复市场过滤后通过，见第 5 节第 1 项。 |
| 训练脚本的市场过滤 | 已修复 | 两处各改 1 处，只处理美股条目。未重新训练。 |
| data/ 中的过期说明文字 | 待替换 | 见第 5 节第 2 项。 |
| 试玩（3–5 人） | 未开始 | 由用户组织。见第 2 节模板。 |
| 演示视频（≤3 分钟） | 未开始 | 由用户录制。见第 4 节大纲。 |
| 公共 GitHub 仓库 | 未创建 | 项目目录尚无 `.git`。创建与推送需用户确认。 |
| .gitignore | 未创建 | 建议排除 `.venv/`、`__pycache__/`、`npm-test-output.txt`、`task12-backup/`，需用户确认后再加。 |
| 比赛规则核对 | 未做 | 提交前在官方页面核对。 |

本次修改的项目文件：

- `README.md`、`LICENSE`、`.kiro/steering/`（三个文件）、`docs/delivery-checklist.md`、`docs/manual-test-cn.md`（新增）。
- `docs/manual-test-us.md`（更新未验证项与自动化结果）。
- `docs/screenshots/`（新增 6 张截图与 `measurements.json`）。
- `index.html`：规则页中美股股票池的一句话（改为"开始日当天或之前最近一期成分记录"，并写明三个场景的快照日期）。规则页测试通过。
- `scripts/train_scenario_models.py`：`main()` 只处理美股条目。
- `scripts/test_train_scenarios.py`：`entries()` 只返回美股条目。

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

2. **data/ 中待替换的过期说明（未修改，等待确认）**
   - `data/scenarios/index.json` 中 3 个美股场景的 `pool_rule.universe` 为 `"S&P 500 members on season_start"`。实际取值是开始日当天或之前最近一期快照（2008-08-28、2020-01-28、2023-10-02）。建议改为：`"S&P 500 members at the latest snapshot on or before season_start（2008-08-28 / 2020-01-28 / 2023-10-02）"`。
   - `data/scenarios/index.json` 中 3 个 A 股场景的 `note`，以及 `data/scenarios/CN-2015-crash.json`、`CN-2020-covid.json`、`CN-2024-policy-rally.json` 中完全相同的 `note`，都含有这一句：`"涨跌停按代码前缀判断板块，基准为前一交易日不复权收盘价；交易所在除权日以除权除息参考价为基准，本版未实现，待核实。"` 它与引擎实现和 2026-11-29 的决定不符。建议改为：`"涨跌停按代码前缀判断板块。普通交易日基准为前一交易日不复权收盘价；除权日基准为前一交易日后复权价 ÷ 当日复权因子（用户于 2026-11-29 确认），与交易所除权除息参考价可能有差异，待核实。"`
   - 请选择：批准替换上述文字（需要直接编辑这些 `data/scenarios/` 文件，不涉及 `models/`）；或保持现状，以规则页为准（README 已写明）。

3. **`task12-backup/` 是否删除**：目录保留在项目根目录，未删除。提交前需决定是否删除，或加入 `.gitignore`。

4. **`%TEMP%` 中的文件是否删除**
   - 检索 `bench`、`baseline`、`level`、`fly`、`golden`、`fixture`、`handoff` 等名称，没有找到旧基准文件。
   - 找到的是本次创建的文件：`bty-data-fingerprint-before.txt`、`bty-test-us.txt`、`bty-test-train-us.txt`、`bty-test-train-us-after-fix.txt`，以及 `beat-the-fly-smoke-20261130-104726` 与 `beat-the-fly-edge-profile-20261130` 两个目录。都是本次运行产生的，未删除，可以清理。
   - 请确认是否全部删除。

5. **公共 GitHub 仓库与推送**：尚未创建仓库，也未初始化 Git。创建与推送前需确认仓库名称与可见性，并决定 `.gitignore` 的内容。

6. **data/ 公开再分发**：`data/` 含由 Yahoo、新浪、中证指数与 fja05680/sp500 整理出的数据。README 已写明使用条款。公开再分发前，请确认这些来源允许。
