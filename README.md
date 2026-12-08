# 农品订货台

农交会批发买手可按目录查看展品，查阅一件商品的可发货日和批次余量，再对整份采购单核算到货资格、分批供货与运费。示例中展馆可自提，大同集散点仅承接常温货，杭州城区有单独的冷藏运费和停运日。商品、时间、价格、库存与订单为本地合成样本。

报价明确列出批次、到期时间、商品金额和按温层合并的发运费用。提交时服务会核对这些承诺；因并发下单导致批次变化后，买手需重新核算并确认。已确认单据可用确认编号找回，也可下载供货清单。演示服务只监听回环地址，适用于本地单进程订货。

## 本地运行

在使用 Node.js 22.23.4 与锁定依赖的环境中运行：

```sh
npm test
npm run build
npm start
```

浏览器访问 `http://127.0.0.1:4173`。可设置 `PORT`、`HARVEST_ARCHIVE`。服务使用订单档案保留已确认承诺，无需网络或第三方服务。确认编号用于复查单据，应由买手保管。

`npm run acceptance` 用固定 Chromium 比较两种真实 Rollup 发布。用同一窄屏（390×844）Chromium、慢网（120 ms 延迟、约 100 KB/s）与 CPU 4 倍节流，分别跑少量目录（6 件）与百件以上目录（106 件），覆盖快速换类的旧响应竞态、逐段“加载下一段”、杂粮→鲜食跨类采购、双买手抢同一批次、末批售罄后的计数与详情、采购单保留售罄选择并给出当前报价、按编号找回单据与供货清单、以及开启缓存后重载命中不可变首屏资源。百件工况第一次目录请求的响应体必须小于现有全量请求的一半，首段可操作前不得发出后续段请求；浏览器时序、实际网络字节、缓存命中、每段查询的参数/字节/状态与全部关卡结果写入 `reports/browser-report.json`。可用 `HARVEST_CHROMIUM` 指向对应的 Chromium 可执行文件，`HARVEST_ACCEPT_LOG=1` 可输出分步进度。

## 业务入口

- `GET /api/catalog` 支持 `q`、`group` 与分段参数 `limit`（1–50，默认 12；`limit=all` 返回全部可订记录）、`offset`（或从 1 起的 `page`）。响应为 `{records,total,matched,soldOut,offset,limit,hasMore,nextOffset}`：默认只返回账面合计余量（各批次当前余量之和）达到该商品起订量的记录，`total` 为可订数，`soldOut` 为同筛选下低于起订量（含售罄）的件数；每条记录带 `remaining`。筛选世代在浏览器侧由序号与 AbortController 双重保护，晚到的旧响应不会写回或追加到当前分类。商品批次通过 `GET /api/product/<sku>` 单独读取，售罄商品仍按原编号返回 200 与零余量批次。
- `GET /api/delivery` 列出配送方案。`POST /api/quote` 接收 `destination`、`day`、`lines`。其中 `day` 从合成展会首日起算，`lines` 由 `sku` 与 `quantity` 组成；报价始终保留采购单中的全部选择，耗尽行以 `issue:'UNAVAILABLE'` 与 `available:0` 给出当前可办结果。
- `POST /api/orders` 接收 `requestId`、`pickup` 和报价返回的 `proof`。报价对应的承诺变化时返回 409 及当前报价。相同确认请求可重试。
- `GET /api/order/<requestId>` 找回承诺，`GET /api/packing/<requestId>` 下载按温层分组的供货清单。
