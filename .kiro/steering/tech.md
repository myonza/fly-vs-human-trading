# 技术栈、运行与测试

规格来源：`.kiro/specs/fly-vs-human-trading/design.md`（Architecture、Testing Strategy）。如有冲突以规格为准。

## 技术栈

- 前端：静态 HTML、CSS 与原生 ES Modules。无运行时依赖，日常开发无构建步骤。入口是根目录的 `index.html`，它加载 `src/main.js`。
- 数据：`data/` 下的 JSON，由前端用 `fetch` 读取。源码模式须通过 HTTP 访问；如需直接用 `file://` 离线打开，可运行 `npm run build:standalone` 生成单文件自包含 HTML。
- 离线数据与训练：Python 3 标准库，训练与部分测试需要 numpy。A 股抓取脚本需要 akshare 和网络。
- 前端测试：Node 内置 `node --test`，`npm test` 运行 `tests/**/*.test.js`。不引入测试框架。
- Python 测试：`scripts/test_*.py`，使用标准 `assert`，不引入额外框架。训练脚本的输出也是 JS 引擎的对照依据，因此 Node 是必需的。

## 本地运行

在项目根目录执行：

```text
python -m http.server 8080
```

然后打开 `http://localhost:8080/`。无需构建，无需后端。

## 测试与精度约定

- `npm test`：前端、交易引擎、果蝇模型与 golden 样本比对。
- `python scripts/test_us_scenarios.py`、`python scripts/test_cn_scenarios.py`：场景数据的前视、对齐、选股与规则检查。
- `python scripts/test_train_scenarios.py`、`python scripts/test_train_cn_models.py`：训练数据时间边界、模型复现与 Python/JS 一致性。
- 误差阈值：特征与前向的 Python/JS 比对误差小于 1e-9。引擎与基准的资产误差小于 0.01（美股为美元，A 股为人民币）。
- 随机种子固定（训练用 7 与 19）。果蝇决策本身不使用随机数。

## 数据与行情口径

- 美股：Yahoo Finance 公开 chart 接口，无需 API Key。历史成分股来自 fja05680/sp500 公开文件。
- A 股：历史行情统一使用新浪源（AKShare `stock_zh_a_hist_sina`）。东方财富接口已限流，不使用。
- A 股成交、整手、涨跌停与停牌用不复权价。收益与估值用后复权价。除权日持股数按复权因子调整。
- 美股成交与估值都用 adjclose。
- 费用规则在 `rules` 配置中。每边成交额计费，买入与卖出各收一次。待核实参数（A 股佣金、印花税税率、新股涨跌幅规则）必须标注"待核实"。

## 约束

- 前端只做推理和交易，不训练模型。训练只在本地离线进行，读取 `data/markets/` 的缓存。
- 不使用 API Key，不调用付费接口，不接券商、交易所或支付。
- 不修改 `data/` 下已验证的文件，除非用户确认。
- 没有 `.git` 之外的版本控制约定。提交与推送前需要用户确认。
