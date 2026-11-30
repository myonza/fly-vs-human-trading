# Design Document: BEAT THE FLY（多市场、多场景版）

## Overview

对应 `requirements.md`。数据格式沿用 `handoff.md` 第 5 节，交易规则沿用第 3、6 节，并按本设计修订。

离线 Python 负责数据与模型，静态网页 JS 负责玩法与展示。前端不训练模型。第一版分美股入门版和 A 股地狱版，两者共用同一个交易引擎，规则参数由市场配置决定。

## Architecture

```mermaid
flowchart LR
  subgraph 离线_Python
    F[拉取美股与A股日线] --> S[场景切分与选股]
    S --> T[每个场景训练果蝇]
    T --> G[golden样本与基准]
  end
  S --> D[data/scenarios/*.json]
  T --> M[data/models/*.json]
  subgraph 静态网页_JS
    D --> E[trading-engine.js 市场规则]
    M --> N[fly-model.js 推理]
    E --> UI[app.js 界面]
    N --> UI
  end
  G -. 回归测试 .-> N
  G -. 回归测试 .-> E
```

### 目录结构

```text
scripts/
  fetch_us_daily.py          美股日线拉取（复用 Yahoo chart API）
  fetch_cn_daily.py          A股日线拉取（新浪源 stock_zh_a_hist_sina）
  spike_data_feasibility.py  Task 1 可行性验证
  build_scenarios.py         场景切分、选股、预热数据
  train_scenario_models.py   每个场景训练果蝇模型
  export_golden.py           导出 golden 样本
  validate_fly_trader.py     参考实现（保持不变）
data/
  market_data.json           现有 10 只美股（旧数据，回归测试用）
  fly_model.json             现有模型（回归测试用）
  validation_results.json    现有验证结果
  markets/us/*.json          美股日线（100 只热门股候选池）
  markets/cn/*.json          A股日线
  scenarios/index.json       场景列表
  scenarios/{market}-{id}.json
  models/{market}-{id}.json
  golden/*.json              golden 样本
  spike/feasibility.json     Task 1 输出
src/
  app.js                     界面与状态
  trading-engine.js          账户、成交、费用、市场规则、净值、回撤
  fly-model.js               特征、前向、scoreStocks、调仓决策
  chart.js                   K 线、买卖点、神经点阵
  styles.css
index.html
tests/
  trading-engine.test.js
  fly-model.test.js
  scenarios.test.js
  cn-rules.test.js
README.md
LICENSE
```

## Components and Interfaces

### fly-model.js

```js
export function computeFeatures(seriesByStock, dayIndex) // -> number[N][14]，只用 dayIndex 及之前的数据
export function forward(x, p) // -> { a1, a2, probs, score }
export function scoreStocks(features, params) // -> number[N]，供交易引擎调用
export function decideTargets(scores, { topK = 3, threshold = 0 }) // -> number[N] 等权权重，同分按代码排序
```

`scoreStocks` 是可替换的打分接口。将来替换为脉冲网络时，只需保持该签名。

### trading-engine.js

```js
export function createAccount(initialCash)
export function rebalance(account, targets, prices, rules, options) // -> { account, trades, fee }
export function applyPlayerOrder(account, order, prices, rules)     // -> { account, trade } 或拒绝原因
export function equity(account, prices)
export function maxDrawdown(equityCurve)
```

费用规则：

- 成交金额为目标金额与当前持仓金额差额的绝对值之和，买卖两侧各计一次。这与交接文档第 6.2 节的半费约定不同，以本设计为准。
- 手续费按市场规则计算。使用脚本中的固定点迭代：先按假设预算计算目标，再从预算中扣除手续费，迭代至收敛（脚本迭代 6 次）。
- 现金不能为负。权重和不能超过 1。

市场规则由 `rules` 参数传入，美股和 A 股共用同一引擎。

### app.js

- 启动时读取 `data/scenarios/index.json`，再按需读取场景数据和模型。
- 加载失败时显示错误和重试按钮。
- 状态：当前市场、场景、关卡、交易日、账户、果蝇账户、已锁定的操作。

### 执行流程

1. 玩家选择市场和场景，读取场景数据和模型。
2. 每关从 `level.start` 开始，共 41 个收盘价点。
3. 玩家选股，设置买卖比例，点击"锁定并推进"。
4. 系统在同一收盘价上执行玩家操作和果蝇操作。果蝇只在调仓日（每 3 个交易日）调仓。
5. 推进到下一交易日。终点不再开新仓，按最后收盘价结算。
6. 结算页显示胜负、收益、最大回撤、交易次数、手续费，以及规则和模型说明。

## Data Models

### 3.1 市场日线 `data/markets/{market}/{symbol}.json`

每只股票一个文件，便于增量拉取。

```text
symbol: string
market: "US" | "CN"
rows: [{ date, open, high, low, close, adjclose, volume, amount, suspended }]
```

- `amount` 为成交额。美股若无成交额，用 `close × volume` 近似，并在字段中标记 `amount_source`。
- `suspended` 为停牌标记。停牌日 `close` 用前一交易日价格填充。
- 日期为 ISO 格式 `YYYY-MM-DD`，按升序排列。
- A 股价格口径（用户于 2026-11-28 确认方案 a）：成交与整手使用不复权价（adjust=""），收益与估值使用后复权价（adjust="hfq"）。除权日持股数按复权因子调整，使市值连续。

### 3.2 场景索引 `data/scenarios/index.json`

```text
markets: { US: { label, difficulty, currency }, CN: { ... } }
scenarios: [{
  id, market, title, regime: "bear" | "bull" | "reversal",
  season_start, season_end,
  pool_rule: { lookback_days: 60, metric: "mean_amount", size: 100 },
  levels: [{ index, start, end }],   // 每关 40 个交易日，含端点
  model: "models/{market}-{id}.json",
  data: "scenarios/{market}-{id}.json",
  note
}]
```

### 3.3 场景数据 `data/scenarios/{market}-{id}.json`

```text
pool: string[100]                    // 按 metric 排序的股票池
dates: string[]                      // 覆盖 warmup 到 season_end
series: { [symbol]: [{ date, open, high, low, close, adjclose, volume, suspended }] }
rules: { fee_rate, t_plus_one, price_limit, lot_size, stamp_duty_sell, commission }
```

- `warmup`：每个场景向前保留 60 个交易日，供特征和选股使用。
- 股票池中上市时间晚于场景开始的股票不入选。

### 3.4 模型 `data/models/{market}-{id}.json`

沿用 `fly_model.json` 的结构：`architecture`、`feature_names`（14 个，见 3.5）、`feature_mean`、`feature_scale`、`parameters`（W1、b1、W2、b2、W3、b3）、`metadata`（训练期、测试期、epochs、rebalance_every、score_threshold、seed）。

### 3.5 特征（与脚本一致）

顺序不可改变：

1. `ret_1d`
2. `ret_5d`
3. `ret_20d`
4. `volatility_20d`：最近 19 个日收益的总体标准差（ddof=0）
5. `price_vs_ma5`
6. `price_vs_ma20`
7. `rsi_19d_simple`：最近 19 个日收益中，`1 − 1/(1 + 平均涨幅 / 平均跌幅)`，平均跌幅为 0 时输出 0.5。输出范围 0–1，不是标准 RSI。
8. `log_volume_ratio_20d`
9. `market_ret_1d`：股票池平均 1 日收益
10. `relative_ret_1d`
11. `relative_ret_20d`
12. `momentum_20d_rank`：`argsort(argsort(ret20)) / (N − 1)`
13. `momentum_5d_rank`
14. `volatility_20d_rank`

所有特征在标准化前裁剪到 `[-8, 8]`。

前向计算（先裁剪原始特征，再标准化，与 `make_features` 一致）：

```text
features = clip(raw_features, −8, 8)
x = (features − feature_mean) / feature_scale
a1 = tanh(x · W1 + b1)
a2 = tanh(a1 · W2 + b2)
probs = softmax(a2 · W3 + b3)     // 0 卖出，1 持有，2 买入
score = probs[2] − probs[0]
```

## Correctness Properties

### Property 1: 前视无关

任一场景的股票池、特征和模型输入只依赖场景开始日及之前的数据。改动未来价格后，这些结果不变。

**Validates: Requirements 3.4**

### Property 2: 训练隔离

每个场景模型的训练样本日期严格早于场景开始日。

**Validates: Requirements 2.4**

### Property 3: 果蝇可复现

相同输入和参数下，`scoreStocks` 与 `decideTargets` 的输出逐位一致（误差小于 1e-9）。同分按股票代码排序。

**Validates: Requirements 4.4, 4.5**

### Property 4: 账户不变量

任意操作后现金不小于 0，权重和不超过 1，手续费不小于 0，最终资产等于现金加持仓市值。

**Validates: Requirements 5.5, 5.6**

### Property 5: 引擎回归

旧 10 只美股数据和旧模型的五关果蝇基准资产，与 tests/fixtures/level-baseline-per-side.json 误差不超过 0.01 美元。该基准采用每边费用，与交接文档第 4 节相差约 720 至 1,076 美元。

**Validates: Requirements 5.2, 5.5**

### Property 6: 公平性

玩家和果蝇从相同初始资金、相同收盘价和相同手续费规则开始。果蝇不读取玩家操作。

**Validates: Requirements 1.3, 5.2**

### Property 7: 市场规则隔离

A 股规则（T+1、涨跌停、整手、印花税）只在 CN 市场生效。美股回归测试不受影响。

**Validates: Requirements 1.2**

### Property 8: 未来不泄露

界面在玩家锁定前，不显示未来收盘价或果蝇动作。

**Validates: Requirements 5.3, 5.4**
## Error Handling

- **数据加载失败**：显示错误和重试按钮，不显示伪造数字。
- **历史股票池不可得**：Task 1 闸门失败时停止，询问用户，不擅自改为事后选股。
- **东方财富接口限流**：A 股历史行情改用新浪源 `stock_zh_a_hist_sina`。拉取结果缓存为本地 JSON，拉取脚本支持断点续传。
- **停牌**：价格用前一日价格填充并标记，停牌股票不能成交。
- **上市前的股票**：不入选股票池。
- **参数不确定**（印花税税率、新股涨跌幅规则）：集中在 `rules` 配置中，并标注"待核实"。
- **浮点差异**：误差容忍 1e-9。同分按股票代码排序。
- **时间不足**：Task 8 为检查点。Task 9–12 未完成的部分放入说明页的"下一版"，需用户确认。

## Testing Strategy

| 测试 | 目的 | 文件 |
|---|---|---|
| 特征与前向 golden 比对（误差小于 1e-9） | 前端与 Python 一致 | `tests/fly-model.test.js` |
| 旧数据五关回归（误差不超过 0.01 美元） | 引擎与每边费用基准一致 | `tests/trading-engine.test.js` |
| 账户不变量（现金 ≥ 0，权重和 ≤ 1，费用 ≥ 0） | 账户正确 | `tests/trading-engine.test.js` |
| 玩家操作边界 | 交互正确 | `tests/trading-engine.test.js` |
| 选股不依赖未来数据（扰动测试） | 无前视偏差 | `scripts/build_scenarios.py` 内测试 |
| 训练数据早于场景开始 | 无前视偏差 | `scripts/train_scenario_models.py` 内测试 |
| A 股规则用例 | T+1、涨跌停、整手、印花税 | `tests/cn-rules.test.js` |

测试框架：前端使用 Node 内置的 `node --test`，不引入依赖。Python 测试使用标准 `assert`，不引入额外框架。

### 离线训练与验证

- 每个场景的训练期为场景开始之前。训练样本只来自该场景股票池。
- 标签沿用脚本：次日收益大于 0.3% 为买入，小于 −0.3% 为卖出，其余为持有。
- 沿用验证结果的参数：40 轮、3 日调仓、门槛 0，不逐场景调参。
- 随机种子固定，结果可复现。
- 2008 场景的训练历史不足 2 年。CF、MA、PM 在 2005–2008 年间陆续上市，因此该场景的训练按当日已上市股票构造样本，推理仍使用 100 只股票。排名口径不同，规则页需要说明（用户于 2026-11-27 确认，方案 a）。

## Out of Scope

- 不训练脉冲神经元版。`scoreStocks` 保留替换接口即可。
- 不做复制成绩、本地存档、排行榜、登录、云同步。
- 不做实时行情。
- 不接券商、交易所、支付，不使用 API Key。