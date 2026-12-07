# 演练提示与复盘服务说明

服务是 `tools/fixture.mjs` 合成台架之上的本地应用层。台架契约（端口格式、
成帧、control 操作、来件字段）仍以 [terminals.md](terminals.md) 为准；本文描述
服务自身的 HTTP API、领域模型与排障口径。

## 启动与连接

```bash
npm start                         # 进程内台架 + 自动回放 fixtures/session.json
PORT=8787 node server.mjs         # 默认 127.0.0.1:8787，仅本机
node server.mjs --bench addrs.json
BENCH_ADDRS='{"controller":..,"devices":{..}}' node server.mjs
```

`GET /api/health` 返回时钟、每个设备客户端的 `mode/port/connected/ready/boot`、
控制端连接与回放状态。服务不主动访问网络，所有连接目标都是 `127.0.0.1`。

## HTTP API（JSON，UTF-8）

### 指导员

| 方法/路径 | 作用 |
| --- | --- |
| `GET /api/state` | 全量快照：时钟、参数、回合（含尝试链）、资源配置、腕带、seat/screen/haptic/checkpoint 来件、聚合 episodes、gap、有效覆盖、换座连续性 |
| `GET /api/params` | 归一化后的现场参数（含 groupProfile、geometry） |
| `GET /api/coverage?group=g2` | 换座连续性分析 |
| `GET /api/plans?round=r2` / `POST /api/plans` | 两种备用配置的独立分段计划与最低条件（不改变状态） |
| `POST /api/allocation` | `{mode:'light'|'mixed', roundId?, at?, point?, note?}` 配置唯一备用资源；互斥/窗口冲突返回 409 |
| `POST /api/allocation/release` | 释放当前配置 |
| `POST /api/rounds` | 下发新回合：`{id?, track='start', at?, groups?, policy?, segments?}`。无 segments 时按当前资源配置自动生成分段并**真正向设备发请求**，返回回合视图与名册 |
| `GET /api/rounds/:id` | 回合视图 + 实时名册 |
| `POST /api/rounds/:id/dispatch` | 重新领带/新绑定后对同一回合补发：`{group, band, channel?:'haptic'|'mixed', segmentId?}`。**不创建新回合** |
| `POST /api/rounds/:id/close` | 关闭回合（证据仍可追加） |
| `POST /api/debrief` | `{roundId}` 计算并保存正式复盘报告 |
| `GET /api/debrief/:id` | 最近一次复盘（没有则即时计算） |
| `GET /api/events` | SSE：引擎证据/回合/资源事件 |
| `GET /api/commands` | 台架 control `commands`：设备已收请求及收到时的代次 |

### 现场终端（操作经服务 → 台架 control `inject` → 设备协议回流引擎）

| 路径 | body 关键字段 | 落到的模拟设备/kind |
| --- | --- | --- |
| `POST /api/field/advance` | `to`（整数时钟） | control `advance` |
| `POST /api/field/inject` | `{device, kind, body}` | 通用注入 |
| `POST /api/field/seat` | `group,row,arrivedFrom,arrivedTo` | floor / `seat` |
| `POST /api/field/wear` | `device,group,stage,actualAt`（stage：`unconfirmed/lent/wearing/bound/returned`） | haptic / `wear` |
| `POST /api/field/haptic` | `device,round,track,from,to,actual,mode?` | haptic / `haptic` |
| `POST /api/field/screen` | `panel,boot,page,flashAt,optical,device?='legacy'` | legacy / `screen` |
| `POST /api/field/optical` | `panel,boot,page,flashAt`（强制 `optical:true`） | optical / `screen` |
| `POST /api/field/checkpoint` | `group,round,at,seenBy` | checkpoint / `checkpoint` |
| `POST /api/field/control` | `{op:'isolate'|'resume'|'restart'|'drop-reply', device}` | 单设备链路控制 |

## 名册状态语义

`GET /api/rounds/:id` 的 `roster[].state`：

- `complete`：存在完整证据束；`mode` 取**该组所属分段**的合格通路（主通路），
  `completePaths` 列出所有合格通路（含物理上额外可见的路径，不丢证据）；
  `verdict` 为 `confirmed` 或 `confirmed-late`。
- `awaiting-confirmation`：指令已派发，`awaiting.kind` 指出卡点：
  `receipt`（无 received）、`optical-confirmation`（等光学实发/切页证实）、
  `actual-vibration`（等 actual 实振）、`wear-confirm`（腕带未确认佩戴/需重领）、
  `blocked`（派发时无确认终端）、`terminal-evidence`（备用配置-only，等终端实报）、
  `dispatch-failed`。
- `provisional`：证据基本齐但在场确定性不足等。
- `departed`：相关腕带已 `returned` 且无重绑，或座区记录指向离开；`provenance`
  给出归还来件 eid/时间、换座记录与先前合格回合来源。
- `not-covered`：带 `reasons` 的未认定说明。

每条到点记录在复盘里带 `pathSnapshot`：按到点真实时间 `at` 做时点快照，
列出当时各尝试的接收时间与已见实发证据；断线补读不会改写它。

## 时间与代次纪律

- 引擎总账只追加；信封按 `device:boot:index` 去重；同一历史读回口径不跨 boot。
- 设备重启后 `boot+1`、index 归零、历史/回执清空；旧 boot 的 `read` 返回
  `gap:true` 与空事件，服务记录 `gaps`，不把两代历史拼接解释。
- 事件信封 `at` 是发送/摄入时钟；body 内 `flashAt / actualAt / from-to / at /
  arrivedFrom-arrivedTo` 才是现场真实时间，资格判定一律用 body 时间。
- 回合严格按 `round` 标识关联；视觉缺省靠服务请求的 `page` 锚点关联；
  任何旧回合证据都不会进入新回合资格束（有专门测试与断线剧本）。

## 程序化使用

```js
import { createBench } from './tools/fixture.mjs';
import { DrillService } from './src/service.mjs';
import { createHttpServer } from './src/http.mjs';

const session = JSON.parse(await readFile('fixtures/session.json', 'utf8'));
const bench = await createBench(session);
const service = new DrillService({ params: session.parameters });
await service.attach(bench.addresses);
await service.advance(23);                 // 回放原始来件
service.allocate('light', { roundId: 'r2', at: 25 });
await service.issueRound({ id: 'r2', at: 25 });
// …通过 service.inject(...) / 各字段方法上报终端实际来件…
const report = service.debrief('r2');      // 正式复盘
const http = createHttpServer(service);   // 可选：挂 HTTP 手持台
```

纯引擎（无端口）可直接 `import { DrillEngine } from './src/engine.mjs'`，
便于把同一套判定嵌入其它本地工具。`tools/scenario.mjs` 是可复用的端到端剧本，
`test/drill.test.mjs` 是可执行规格。
