# 活动场地临时网络准入台

活动参与方按用途申请临时接入。运营审批从隔离网段分配一个地址并签发两份指令。接入侧和边界侧分别确认实际安装并各自签名。两侧对同一代地址的同一政策存在有效确认时，系统才对已授权目的服务返回允许。撤销或到期立即停止准入。该地址留在清退区，直到两侧都确认撤除干净后才重新分配。

此服务负责控制面和独立证据。接入侧负责根据现场实际状态核实终端绑定，边界侧负责核实边界隔离。控制器命令行提供本地持久记录与签名能力，由各操作员根据实际隔离状态选择证明内容。它不会配置路由器或发起到目的服务的连接。示例和验收仅使用本地合成控制器与环回 HTTP。

## 运行

使用 Node.js 22.23.4、npm 10.9.9 和内置 SQLite。通过实际接口执行验收时无需联网。

```sh
npm test
npm run build
npm run acceptance
npm run acceptance:trial
npm start -- --registry ./venue.json --issuer ./issuer.pem --database ./venue.sqlite --port 8080
```

`npm run acceptance:trial` 跑通完整试通剧本：一侧晚启动、区间交叠、合成正向/禁止判定、开放前可信偏差、重新核验、只正式化一个目的、清退复用地址，以及试通端与普通参与方分别发起真实判定。

服务绑定 IPv4 环回地址。跨主机接入应由可信 HTTPS 入口提供传输保护。为签署方与控制器分别保管 Ed25519 私钥，使用独立高熵 Bearer 凭据，注册表只含凭据的 SHA-256 摘要及公钥。操作者可以按照 `samples/venue.js` 生成自己的本地注册表和凭据。已建账本绑定可信注册表的实质内容，允许等价的无序清单重排。

## 注册表

顶层字段为 `version`（1）、`issuer`（无填充 base64url 的 Ed25519 DER SPKI 公钥）、`clockSkewMs`、`locations`、`services`、`principals`。

- 地点包含 `id`、`cidr`、`spareSlots`、`purposes` 和 `controllers`。每个网络使用对齐、互不重叠的私有 IPv4 /24 至 /30。槽位按地址偏移编号，从第一个可分配主机起为 1，`spareSlots` 永远不发给临时终端。
- 服务包含 `id`、私有 IPv4 `address` 与 TCP `port`。可列出的服务须位于临时网段之外。用途由 `id`、允许的 `services` 及最长毫秒数 `maxDuration` 构成。
- 每个地点的两个 `controllers` 键分别为 `edge` 和 `border`。每个包含唯一 `id`、独立的 `key` 和 `tokenHash`。主体包含 `id`、`role`、允许的 `locations` 和 `tokenHash`，分别可担任参与方、调度员、审批员、审计员或专用验收端（`acceptance`；其主体 `id` 必须与试通申请填报的 `terminal` 相同，凭独立 Bearer 只对自己的验收运行发起判定）。
- 终端标识由参与方申请填报。同地点不允许同一终端有两个未结请求，接入控制器必须核对批准计划中的参与方和现场真实终端。

时钟以 Unix 毫秒计，中央账本保持已处理时间的单调下限。允许时间从批准起计，达到截止时刻后停止。地点有下一次有效操作时即处理该地点的到期清退，已到期作业不会再由该地点提供安装指令。收到清退确认时，控制台要求不能以未来时刻证明已经清理。

## 接口

以下路径统一以 `/v1/locations/L` 开头，其中 `L` 是地点 ID，`G` 是准入申请 ID。所有请求带 `Authorization: Bearer …`，写入发送不超过 24 KiB 的 UTF-8 JSON。写入首次成功为 201，精确重试为 200。读结果禁用缓存。

| 方法与后缀 | 用途 |
| --- | --- |
| POST `/grants` | 参与方提交 `requestId`、`terminal`、`purpose`、`services` 和毫秒 `duration` |
| GET `/grants`，`/grants/G` | 查询申请及当前证据。参与方只看自己的申请 |
| POST `/grants/G/approve`，`/decline`，`/revoke` | 审批员提交含 `requestId` 的决定 |
| POST `/grants/G/release` | 申请方申请释放自己的权限 |
| GET `/work` | 受权控制器获取本地点本侧当前阶段的签名指令，按地址槽位分页 |
| GET `/work/G` | 受权控制器检查指定分配现阶段指令 |
| POST `/observations` | 控制器提交签名观察事实 |
| POST `/grants/G/decision` | 申请方提供 `{address, port}`，获得该 TCP 目的地址的允许或拒绝及依据 |
| GET `/pool` | 运营岗位查询尚可分配地址、正在清退的地址及具体待证 |
| GET `/events`，`/grants/G/events` | 审计员读取按事件序号分页的业务记录 |
| GET `/grants/G/commands/edge`，`/grants/G/evidence/edge` | 审计员读取该侧历史签名指令及原回执，亦可使用 `border` |
| POST `/grants/G/proof` | 审计员指定目的地址，导出当时可用的权限及独立签名 |
| GET `/grants/G/clearance` | 审计员对已完成撤除的分配导出清退证据 |
| POST `/trials` | 调度员为获准的专用验收端创建试通运行，填报 `requestId`、`terminal`、`purposes` 与毫秒 `duration`；创建即分配地址并向两侧签发 `accept` 指令 |
| GET `/trials` | 调度员/审批员/审计员分页查询试通运行及交叠报告 |
| GET `/trials/T` | 运营岗位或该验收端凭据读取试通报告：各侧覆盖时段、真实交叠段、偏差、状态与正式化结果 |
| GET `/trials/work`，`/trials/T/work` | 受权控制器获取本地点本侧当前试通阶段的签名指令（队列按槽位分页；字面量 `/trials/work` 优先于 `/trials/T` 路由） |
| POST `/trial-observations` | 控制器提交带覆盖时段的签名试通观察（域 `venue-access:trial-observation:v1`） |
| POST `/trials/T/decision` | 专用验收端（或运营岗位）提供 `{address,port}`，获得试通路径的允许/拒绝及交叠依据 |
| POST `/trials/T/promote` | 审批员提交 `{requestId,purposes[]}`，把交叠证明覆盖的一部分目的正式化为来宾可申请服务 |
| POST `/trials/T/close` | 调度员/审批员结束试通，签发 `remove` 指令；两侧 `cleared` 后运行关闭并释放槽位 |
| POST `/trials/T/certificate` | 审计员导出含两侧指令、原回执与交叠结论的 `trial-acceptance` 签名证书 |
| GET `/trials/T/commands/(edge\|border)`，`/trials/T/evidence/(edge\|border)` | 审计员读取该试通侧的历史签名指令及带覆盖时段的原回执（证据按 `seq` 分页） |
| GET `/trials/T/events`，`/trial-events` | 审计员按事件序号分页读取试通业务记录 |

列表接收 `after` 和 `limit`，下一个开区间起点由 `nextCursor` 提供。工作队列在读页之间可以变化，重新检查现场时从第一页开始。

## 试通验收（Trial Acceptance）

新控制器上线时，两侧可能各自签了正常，却观察的是同一次切换前后的不同状态；只拼接最近两张签名无法证明活动真正切开的那段时间隔离连续生效。试通验收把“哪次验收、哪段时间、两侧是否同时覆盖”做成独立的一等证据。

- 调度员用 `POST /v1/locations/L/trials` 为**获准的专用验收端**（注册表中 `role:"acceptance"`、`id` 等于 `terminal` 的主体，持有独立 Bearer）创建一次试通，范围是若干已注册 `purposes` 及其全部服务；创建即在共享地址池中分配槽位与跨表代次（与来宾分配互斥，代次跨 `grants`/`trials` 单调递增），并向 edge、border 分别签发 `kind:"trial"` 的 `accept` 指令（仍用 `venue-access:job:v1` 域与同一策略指纹）。
- 控制器的试通观察在普通字段之外必须签署 `coverFrom`、`coverTo`（该侧在本次验收中**确实连续核实**的闭区间，毫秒），签名域为 `venue-access:trial-observation:v1`。受理要求区间落在指令签发之后、签名时刻之前且不越过试通截止；序号递增、观察时间不回退、精确匹配 `commandHash` 等治理与普通观察一致。`verified`/`deviation` 用于 accept 阶段，`cleared`/`residual` 用于 close 后的 remove 阶段。
- `GET /trials/T` 的报告按平面合并 `verified` 区间，求两侧区间并集的**交集**，逐段给出可追溯到具体 `seq`/摘要的 `overlaps`。报告状态：
  - `waiting_evidence`：一侧缺记录，或两侧覆盖区间根本不相交（例如一侧开始过晚且区间无交叠）；
  - `overlap_ready`：存在一段由两侧单条或链状覆盖共同包含、且当前仍有效的连续交叠 `currentOverlap`，可用于合成判定与正式化；
  - `reverify_required`：最新回执为 `deviation`，或交叠不能由偏差之后的两侧覆盖支撑。报告同时保留历史交叠段并标记 `current:false`，`blockers` 与 `lastDeviation` 说明**为什么必须重新核验**。
- 运营用试通端凭据调用 `POST /trials/T/decision`，以合成目的地址检查：范围内正向目的返回 `allow`/`authorized_service`，范围外目的（如 `management` 或错误端口）返回 `deny`/`destination_denied`；证据未交叠时返回 `verification_pending`/`overlap_pending`，存在未消解偏差时返回 `isolation_deviation`。该判定与来宾 `/grants/G/decision` 完全分通道：验收端凭据不能访问来宾申请，参与方凭据不能访问试通。
- 只有报告处于 `overlap_ready`（同一验收阶段、同一代次、两侧覆盖在同一连续交叠段上）时，审批员才能 `POST /trials/T/promote`。`purposes` 必须是本次试通覆盖的子集；审批员可只让**证据可独立证明的一部分目的先服务**。正式化记录只从可信注册表解析该目的的正式服务端点，并绑定交叠段与两侧回执序号/摘要。
- 正式化是地点×目的级的开门：该地点一旦存在任一正式化记录，来宾 `POST /grants` 的 `approve` 只允许已正式化的目的；未正式化目的返回 `purpose_not_formalized`（409）。没有任何试通正式化的地点保持基线行为，既有流程不受影响。
- **范围不继承**：试通策略里的临时额外范围（如本示例的 `checkin`/`kiosk`）只存在于试通运行；正式化只写入所选目的在注册表中的服务，来宾授权仍按自己的申请与普通两侧安装核验生成。试通关闭并由两侧 `cleared` 后槽位才释放，后续来宾分配使用更高代次，控制器本地 journal 的地址栅栏同样拒绝旧代次/旧阶段指令。
- `POST /trials/T/certificate` 由审批/审计侧导出 `type:"trial-acceptance"` 的签发证书（决策域签名，含报告交叠与两侧完整指令、原回执）；`node service/main.js --verify <cert>` 或 `verifyTrialAcceptance(config, packet)` 可离线重算两侧覆盖的精确交集并核验全部签名与作用域。
- 值班员可用控制器 CLI 推进真实记录：`node attest/cli.js --registry ./venue.json --location tasting --plane edge --command ./trial-job.json --verdict verified --cover-from <ms> --cover-to <ms>`（试通指令会被自动识别；`--inspect` 同样适用），再把输出的签名包提交到 `/trial-observations`。

`npm run acceptance:trial` 以固定合成时钟的推进脚本完整演示上述“晚启动→真交叠→合成正反判定→偏差→重新核验→部分正式化→清退复用→试通端与来宾各自真实判定”，并打印哪段证据真正交叠、为何重验、当前哪项现场行为获准。

## 对照指令与观察

签名对象形如 `{body, signature}`。签名字节是用途域、一字节换行及按字段名排序的紧凑 JSON，数组保留原顺序。指令、观察和证书的域分别为 `venue-access:job:v1`、`venue-access:observation:v1`、`venue-access:decision:v1`；试通观察使用独立域 `venue-access:trial-observation:v1`，试通指令仍用 job 域并以 `kind:"trial"` 与 `trial` 字段区分。观察中的 `commandHash` 是对应指令签名输入的 SHA-256 小写十六进制。消息作用域包括地点、控制侧、控制器身份、准入 ID（试通为验收运行 ID）、槽位代次和阶段；试通观察还携带 `coverFrom`/`coverTo` 覆盖时段。安装可回传 `verified` 或 `deviation`，清退可回传 `cleared` 或 `residual`。同一分配及控制侧按不断增加的 `seq` 和非递减的观察时间治理新旧回执。完全相同的已受理回执在阶段结束后仍可确认。

在本侧开始实际核实前检查所收指令，完成后按真实结果签署。分别用 `--inspect` 查验作用域，或提供本侧签名文件与账本生成观察。网络不通时用 `--last` 和地址取回已保存的最后一份观察。

```sh
node attest/cli.js --help
node attest/cli.js --registry ./venue.json --location tasting --plane edge --command ./job.json --inspect
node service/main.js --registry ./venue.json --verify ./certificate.json
```

离线核验确认可信注册表下当时有效的访问或已清退事实。在线使用仍应调用当前决策。依赖清退事实来复用地址时，现场系统要持续维持代次隔离和本侧拒绝旧指令的边界。
