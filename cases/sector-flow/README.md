# 板块资金动向

[案例库入口](https://etf.jtxaionline.com/cases/sector-flow/?utm_source=ftshare_fincase&utm_medium=referral&utm_campaign=ftshare-ecosystem) · [独立看板](https://etf.jtxaionline.com/suf?utm_source=ftshare_fincase&utm_medium=referral&utm_campaign=ftshare-ecosystem)

跟踪沪深行业和概念板块的分钟主力净流入，支持近一周交易日回放、成分股查看及 PNG 导出。数据核验面板提供来源、时间和覆盖情况。

交易时段，云端每分钟直接从 FtShare 读取板块分钟资金，按当日资金和成分股选出 26 个净流入板块、6 个净流出板块。相同成分的板块去重，历史成分股回放单独更新。主采集延迟时，本机备用采集可补充已核验的快照。案例页通过只读接口查看最近七天的数据。默认显示最近一个有分钟数据的交易日，并标明实际日期。当日数据到达后自动切回，手动选择的历史日期保持不变。实时曲线使用 v4 分钟接口，历史曲线使用 v2 分钟接口。缺失分钟保留断点，盘后核定单独展示。

前端目录包含 HTML、绘图、交互和行情读取脚本。行情由后台提供，构建时只复制界面资源。


## 分钟采集

现有云端定时任务通过私有服务绑定唤起采集器。交易日历、板块目录、成分、分钟资金、个股和指数行情都从 FtShare 获取。业务时钟使用北京时间，午休保留上午最近行情，收盘后核对归档。读页面或切换日期只访问已发布的快照。

采集器使用 `collector/worker.mjs`，部署配置示例见 `collector/wrangler.example.jsonc`。只给采集器配置 `FTSHARE_API_KEY` Secret。时钟使用 `collector/clock.mjs` 和 `collector/clock.example.jsonc`，私有服务绑定指向 `ScheduledCollection`。验证模式写入独立缓存；确认来源、交易日、覆盖数与分钟值后，再启用正式缓存。正式缓存每天按行情分钟去重，接口限速时遵守冷却时间。
