# 宽基 ETF 份额背离信号

通过净申赎、指数走势和信号密度观察宽基 ETF 背离。资金流全景提供日、5 日及 21 日聚合、累计净申赎、极值日和 ETF 篮子。事件检验比较背离、纯资金和纯价格口径。

## 数据与口径

行情来源为 FtShare 的 ETF 日份额 `ft_v2_etf_share`、单位净值 `ft_v2_etf_net_value` 及指数日线 `ft_v1_index_candlesticks`。看板标明来源、指数截止日、完整篮子净申赎截止日和覆盖范围。

份额变动与净值对齐复用 ETF 资金观测台的 `fundDaily`。沪市用当日记录，深市用下一实际交易日的份额记录。缺少份额、净值或折算依据时留空。资金流比例使用日净申赎除以前一交易日篮子规模。研究篮子来自存档中的 ETF 清单，历史覆盖受存档范围和篮子选择影响。份额变动本身无法识别申赎主体。

背离度为滚动资金流比例的 z 分数减去指数同期涨跌幅的 z 分数。全样本分位用于事后对照，扩展窗口按当日及此前的归属日计算，标准化和分位各需 120 个有效值。默认使用 5 日滚动和 2.5% 尾部分位，卖出过滤参考上证指数的 150 日收益。事件收益以簇首日后第一交易日的收盘为统计基准，所需观测缺失时留空。存档无法核验份额及净值在盘中的可用时间，事件统计只用于历史研究。随机日对照固定种子抽样 2,000 次。

## 生成与验收

行情输入放在仓库忽略的 `.local/`。研究 ZIP 中的 `data/` 目录提供 `universe.json` 和 `share/`、`nav/`、`index/` 下的 FtShare 原始记录。

```sh
node cases/etf-divergence/scripts/build-market-snapshot.mjs .local/etf-divergence-input .local/etf-divergence-market.json
node --test cases/etf-divergence/signal.test.mjs
```

在已获授权的采集环境注入 `FTSHARE_API_KEY`，使用 `refresh-ftshare.mjs <存档目录> <开始日期> <结束日期> <快照路径>` 查询 FtShare 并重建带采集时间的快照。刷新窗口应与原存档重叠。核验覆盖率、指数及资金截止日后，通过 `FTSHARE_DIVERGENCE_SNAPSHOT` 将快照传给 Pages 打包。只发布图表与统计所需的聚合结果。源数据及凭据留在采集环境。
