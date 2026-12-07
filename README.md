# 无声疏散演练的提示触达与座区复盘

供触觉设备与光提示采集使用的本机合成台架与**演练提示/复盘服务**。所有组件只监听
`127.0.0.1`，只接模拟灯屏、独立光学端、触觉终端、座区/到点登记端与指导员手持台，
**不包含、也不用于任何真实疏散或火警控制**。

- Node.js 22.14.0，零第三方依赖。
- 终端通讯契约见 [docs/terminals.md](docs/terminals.md)（三种成帧、control 端、来件字段）。
- 服务接口、证据口径与剧本见 [docs/service.md](docs/service.md)。
- 现场配置与原始来件在 [`fixtures/session.json`](fixtures/session.json)。

## 快速开始

```bash
npm test          # 台架契约测试 + 服务领域/端到端测试（19 项）
npm run demo      # 在真实本地端口上跑完整叙事并打印中文复盘，断言失败则非零退出
npm start         # 启动服务 + 自带合成台架，自动回放 8 条原始来件
                  # 手持台/终端控制台： http://127.0.0.1:8787/
```

`npm start` 默认在进程内创建台架并按事件时间逐步回放 `fixtures/session.json`；
`PORT=9000 npm start` 可改端口，`--no-replay` 关闭自动回放。

也可以先启动独立台架（首行打印各端口地址 JSON），再让服务连接它：

```bash
npm run fixture                       # 保持运行，复制首行 JSON
BENCH_ADDRS='<首行 JSON>' npm start   # 或：node server.mjs --bench <地址JSON文件>
```

## 一键剧本覆盖的业务问题

`npm run demo` 依次跑四个章节，每步都有断言：

1. **基线对账**：回放原始来件后，引擎算出的当前有效覆盖与
   `parameters.stillValid` 完全一致——只有 `g3` 的腕带 `b3`（wearing + `actual:true`
   振动 13–15）构成 r1 完整触觉证据；`g1` 只有 19 时的到点登记；`g4` 的 `b4`
   停在 `unconfirmed`；视觉侧没有任何带回合元素的光学证实。
2. **分支 A（备用资源→临时光屏）**：资源在窗口 [12,28] 内于 25 配置给 west 光屏
   `reserve-west`（互斥）；r2 分三段下发。`g1/g2` 凭“页号关联 + 光学@28 确认 +
   west 确定在场”完整认定；`g3` 沿用 `b3` 实振@29；`g4` 归还 `b4`、重新领带 `b5`
   （wearing@27）、补发同轮 cue 后实振@33（晚于及时窗 31 但在截止 39 内，记
   `confirmed-late`）。east-old 新页只有老屏自报、无光学确认，始终不被当作合格通路。
3. **分支 B（备用资源→双方式终端）**：资源配给 `mx-2/mx-4` 服务 `g2/g4`；
   视觉座区 `g1` 只办 east-old **独立边界段**，且必须拿到独立光学端对 r2 新页的
   当场确认（@27）才认定；`g3` 继续用 `b3`。三个分段各自按最低条件独立复盘。
   另有“失败闸门”章节：只有老屏自报 + 到点时 `g1` 一律不得认定。
4. **断线/恢复**：隔离 `checkpoint` 后注入的 g4/r2 到点记录被台架缓存；恢复补读
   回来后保留真实到点时间 36 与“当时通路快照”（b5 已实发）；随后迟到的 r1
   旧公告仍留在 r1，绝不追加为 r2 已提示。

也可单跑：`npm run demo:light`、`npm run demo:mixed`，或
`node tools/demo.mjs --branch failure|disconnect`。

## 各终端实办（CLI / 网页 / API 三选一）

网页控制台 `http://127.0.0.1:8787/` 有三个页签：指导员手持台（资源配置、发回合、
同轮名册、正式复盘）、现场终端操作（换座、腕带出借/归还、实振、老屏自报、光学
确认、到点、断线/恢复/重启/推进时钟/commands）、证据与换座分析。

命令行示例（服务运行中）：

```bash
node tools/drill-cli.mjs allocate --mode light --round r2 --at 25
node tools/drill-cli.mjs issue --id r2
node tools/drill-cli.mjs seat --group g2 --row west --from 6 --to 9
node tools/drill-cli.mjs wear --device b5 --group g4 --stage wearing --at 27
node tools/drill-cli.mjs cue --round r2 --group g4 --band b5   # 重新领带后补发同一回合
node tools/drill-cli.mjs optical --panel reserve-west --boot 1 --page 2 --flash-at 28
node tools/drill-cli.mjs haptic --device b3 --round r2 --from 29 --to 31
node tools/drill-cli.mjs checkpoint --group g1 --round r2 --at 36
node tools/drill-cli.mjs debrief --round r2 --json
```

所有终端操作都经台架 control 端 `inject`/`isolate`/… 真正落到对应模拟设备，
再由服务的设备客户端按 `line/binary/udp` 协议收事件、读历史/回执，形成真实闭环。

## 代码结构

```
src/engine.mjs        纯领域引擎：证据总账、三时间口径、在场不确定性、
                      页号-回合关联、证据束资格判定、备用资源互斥、
                      换座连续性、名册状态、分段最低条件、复盘报告
src/bench-client.mjs  台架协议客户端（三种成帧、自动重连、boot/after 补读、
                      gap/代次处理、UDP listen 心跳、control JSON 行）
src/service.mjs       编排：连接台架、下发回合与请求、分段计划、终端操作、复盘
src/http.mjs          本地 HTTP/JSON API + SSE + 静态手持台
public/index.html     指导员手持台/终端控制台单页（零依赖）
server.mjs            服务入口（自带台架或连接外部 fixture）
tools/fixture.mjs     已有合成设备台架（契约实现，未改协议）
tools/scenario.mjs    端到端剧本与断言（demo 与测试共用）
tools/demo.mjs        剧本演示入口
tools/drill-cli.mjs   HTTP CLI
test/fixture.test.mjs 台架契约测试（原有）
test/drill.test.mjs   领域单元 + 真实端口端到端 + HTTP 冒烟（新增）
```

## 核心判定口径（务必与业务语义一致）

| 事实 | 证据来源 | 解释 |
| --- | --- | --- |
| 接收时间 | 设备对带 id 请求的 `received.at` | 只证明请求到达设备；后台“提示已发/已收请求”停在这一层 |
| 设备实际发出 | 光学端 `screen{optical:true,flashAt}` 确认；腕带 `haptic{actual:true,from,to}` | 才证明提示真的发出；老屏自报 `optical:false` 只是声明 |
| 人所在区域 | `seat{arrivedFrom,arrivedTo}` 不确定窗口 | `t≥arrivedTo` 确定在场；窗口内不确定；`t<arrivedFrom` 该记录尚未到达；无记录回退参数默认座区 |
| 到点 | `checkpoint{at}` | 只证明到达登记；复盘另附“当时通路快照”，永不替代中途可达性 |

正式复盘认定某组得到某回合指示，要求同一证据束同时具备：

1. **必要元素**：`round` + `track=start`。触觉来件自带；视觉来件通过服务下发时
   分配的 `page` 与请求载荷建立页号↔回合锚点（裸屏闪无锚点不算）；
2. **实际发出**：视觉有独立光学确认，触觉有 `actual:true` 区间；
3. **覆盖确定性**：提示真实时刻该组在分段座区的在场为 `certain`（窗口重叠只给
   `provisional`）；
4. **时间窗口**：在回合 policy 的及时/截止窗口内（超截止记 `expired`，不认定但留痕）。

备用资源 `reserve-rx-1`（`count=1`，窗口 `[12,28]`，
`alternate.excludesSameSlot=true`）同一时刻只能处于 `light` 或 `mixed` 一种配置，
冲突返回 409；释放后可改配，全部配置历史保留。回合与证据只追加、按 `round`
严格隔离；设备重启产生新 boot 代次，旧代次读回 `gap` 且不跨代次解释。
