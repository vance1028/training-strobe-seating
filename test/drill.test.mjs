import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { DrillEngine, normalizeParams, formatDebrief } from '../src/engine.mjs';
import { DrillService } from '../src/service.mjs';
import { createHttpServer } from '../src/http.mjs';
import { createBench } from '../tools/fixture.mjs';
import {
  createContext, closeContext, replayBaseline,
  runBranchLight, runBranchMixed, runBoundaryFailure, runDisconnectCase, Checks,
} from '../tools/scenario.mjs';

const session = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const params = session.parameters;

// ---------- 纯引擎：三种时间事实 ----------

test('接收回执、屏端自报、光学实发、座区窗口被分别解释', () => {
  const eng = new DrillEngine(params);
  eng.setClock(25);
  // 服务请求 -> received（接收时间 25）
  const attempt = eng.recordAttempt({
    roundId: 'r9', channel: 'visual', groupIds: ['g1'],
    device: 'legacy', target: { panel: 'west-main', page: 2 },
    payload: { op: 'show', round: 'r9', track: 'start', panel: 'west-main', page: 2 },
    requestId: 'req-1', sentAt: 25,
  });
  eng.ingestReceipt({ id: 'req-1', device: 'legacy', boot: 2, at: 25, type: 'received' });
  assert.equal(attempt.receivedAt, 25);

  // 老屏自报切页/闪光（无光学）
  eng.ingestEvent({ device: 'legacy', at: 26, boot: 2, index: 10, kind: 'screen',
    body: { panel: 'west-main', boot: 4, page: 2, flashAt: 26, optical: false } });
  let ev = eng.evaluateGroup('r9', 'g1');
  assert.equal(ev.qualified, false, '只有 received+自报不能认定');
  assert.equal(ev.awaiting?.kind, 'optical-confirmation');

  // 独立光学端确认实际亮灭
  eng.ingestEvent({ device: 'optical', at: 27, boot: 3, index: 3, kind: 'screen',
    body: { panel: 'west-main', boot: 4, page: 2, flashAt: 27, optical: true } });
  ev = eng.evaluateGroup('r9', 'g1');
  assert.equal(ev.qualified, true);
  const bundle = ev.bundles.find((b) => b.channel === 'visual');
  assert.equal(bundle.receive.receivedAt, 25, '接收时间');
  assert.equal(bundle.actualEmission.confirmedAt, 27, '实际发出时间');
  assert.equal(bundle.presence.status, 'certain', 'g1 默认 west 在场');
});

test('换座不确定窗口：跨前后两次提示的可见性与连续覆盖', () => {
  const eng = new DrillEngine(params);
  // g2 在 6..9 之间到达 west 的新座
  eng.ingestEvent({ device: 'floor', at: 7, boot: 5, index: 1, kind: 'seat',
    body: { group: 'g2', row: 'west', arrivedFrom: 6, arrivedTo: 9 } });
  // 前一段 t=5：老屏自报，未光学证实
  eng.ingestEvent({ device: 'legacy', at: 5, boot: 2, index: 1, kind: 'screen',
    body: { panel: 'east-old', boot: 4, page: 1, flashAt: 5, optical: false } });
  // 后一段 t=12：光学证实
  eng.ingestEvent({ device: 'optical', at: 12, boot: 3, index: 1, kind: 'screen',
    body: { panel: 'east-old', boot: 4, page: 1, flashAt: 12, optical: true } });

  const report = eng.seatContinuity('g2')[0];
  assert.equal(report.rows[0].time, 5);
  assert.equal(report.rows[0].view, 'prompt-unverified');
  assert.equal(report.rows[1].time, 12);
  assert.equal(report.rows[1].view, 'seen-certain');
  assert.equal(report.pattern, 'only-later-certain');
  assert.equal(report.continuousCoverage, false);
  assert.ok(report.gaps.some((g) => g.window?.[0] === 6 && g.window?.[1] === 9));

  // 到达窗口中点 t=7.5 用整数时钟 7：在场状态 uncertain
  const pMid = eng.presenceAt('g2', 'west', 7);
  assert.equal(pMid.status, 'uncertain');
  assert.equal(eng.presenceAt('g2', 'west', 9).status, 'certain');
  assert.equal(eng.presenceAt('g2', 'west', 5).status, 'absent');

  // 无换座的 g1 始终默认在 west
  assert.equal(eng.presenceAt('g1', 'west', 5).status, 'certain');
  assert.equal(eng.presenceAt('g1', 'west', 12).status, 'certain');
});

test('必要元素不足：无回合关联的裸屏闪、到点证明都不能认定', () => {
  const eng = new DrillEngine(params);
  eng.ingestEvent({ device: 'optical', at: 12, boot: 3, index: 1, kind: 'screen',
    body: { panel: 'east-old', boot: 4, page: 1, flashAt: 12, optical: true } });
  eng.ingestEvent({ device: 'checkpoint', at: 19, boot: 6, index: 1, kind: 'checkpoint',
    body: { group: 'g1', round: 'r1', at: 19, seenBy: 't9' } });
  // 裸屏闪没有 round/track 也没有页锚点 -> 不能归到 r1
  const g1 = eng.evaluateGroup('r1', 'g1');
  assert.equal(g1.qualified, false);
  assert.equal(g1.arrivalOnly, true);
  assert.ok(g1.arrivals[0].at === 19);
  // 复盘文本必须包含规则说明
  const report = eng.buildDebrief('r1');
  assert.match(formatDebrief(report), /到点证明不替代中途可达性/);
});

test('腕带状态机：unconfirmed 不算；wearing+actual 才算；returned 后可重新绑定', () => {
  const eng = new DrillEngine(params);
  eng.ingestEvent({ device: 'haptic', at: 23, boot: 4, index: 3, kind: 'wear',
    body: { device: 'b4', group: 'g4', stage: 'unconfirmed', actualAt: 23 } });
  eng.ingestEvent({ device: 'haptic', at: 25, boot: 4, index: 4, kind: 'haptic',
    body: { device: 'b4', round: 'r2', track: 'start', from: 25, to: 27, actual: true } });
  let g4 = eng.evaluateGroup('r2', 'g4');
  assert.equal(g4.qualified, false, 'unconfirmed 绑定下的实振不能认定');
  assert.equal(g4.awaiting?.kind, 'wear-confirm');

  // 归还旧带
  eng.ingestEvent({ device: 'haptic', at: 26, boot: 4, index: 5, kind: 'wear',
    body: { device: 'b4', group: 'g4', stage: 'returned', actualAt: 26 } });
  assert.equal(eng.bindingAt('b4', 30).returned, true);

  // 新带 b5 佩戴并实振
  eng.ingestEvent({ device: 'haptic', at: 27, boot: 4, index: 6, kind: 'wear',
    body: { device: 'b5', group: 'g4', stage: 'wearing', actualAt: 27 } });
  eng.ingestEvent({ device: 'haptic', at: 33, boot: 4, index: 7, kind: 'haptic',
    body: { device: 'b5', round: 'r2', track: 'start', from: 33, to: 35, actual: true } });
  g4 = eng.evaluateGroup('r2', 'g4');
  assert.equal(g4.qualified, true);
  assert.equal(g4.mode, 'haptic');
  assert.equal(g4.timeClass, 'late', '33 超过 r2 默认及时窗（25+6=31）但在 39 截止内');
});

test('回合隔离：旧一轮证据永不进入新一轮资格束', () => {
  const eng = new DrillEngine(params);
  eng.createRound({ id: 'r1', at: 1, policy: { timelyAt: 24, deadlineAt: 39 } });
  eng.createRound({ id: 'r2', at: 25, policy: { timelyAt: 31, deadlineAt: 39 } });
  eng.ingestEvent({ device: 'haptic', at: 15, boot: 4, index: 2, kind: 'haptic',
    body: { device: 'b3', round: 'r1', track: 'start', from: 13, to: 15, actual: true } });
  eng.ingestEvent({ device: 'haptic', at: 9, boot: 4, index: 1, kind: 'wear',
    body: { device: 'b3', group: 'g3', stage: 'wearing', actualAt: 9 } });
  const r1 = eng.evaluateGroup('r1', 'g3');
  const r2 = eng.evaluateGroup('r2', 'g3');
  assert.equal(r1.qualified, true);
  assert.equal(r2.qualified, false);
  assert.equal(eng.hapticBundlesForRound(eng.requireRound('r2'), 'g3').length, 0);
});

test('备用资源互斥与窗口强制', () => {
  const eng = new DrillEngine(params);
  const a = eng.allocateReserve({ mode: 'light', at: 25, roundId: 'r2' });
  assert.equal(a.mode, 'light');
  assert.throws(() => eng.allocateReserve({ mode: 'mixed', at: 25 }), /同一时间只能交给一处/);
  eng.releaseReserve(26);
  const b = eng.allocateReserve({ mode: 'mixed', at: 26 });
  assert.equal(b.mode, 'mixed');
  eng.releaseReserve(27);
  assert.throws(() => eng.allocateReserve({ mode: 'light', at: 30 }), /可用窗口/);
  assert.throws(() => eng.allocateReserve({ mode: 'bogus', at: 25 }), /必须是 light|mixed/);
});

test('离开者状态带来源链：归还腕带且无重绑 => departed + provenance', () => {
  const eng = new DrillEngine(params);
  eng.createRound({ id: 'r2', at: 25, groups: ['g1', 'g2', 'g3', 'g4'] });
  // g2 的临时腕带 b2 在 r2 前归还，且 g2 无其它通路证据
  eng.ingestEvent({ device: 'haptic', at: 20, boot: 4, index: 1, kind: 'wear',
    body: { device: 'b2', group: 'g2', stage: 'wearing', actualAt: 18 } });
  eng.ingestEvent({ device: 'haptic', at: 24, boot: 4, index: 2, kind: 'wear',
    body: { device: 'b2', group: 'g2', stage: 'returned', actualAt: 24 } });
  const g2 = eng.evaluateGroup('r2', 'g2');
  assert.equal(g2.departed, true);
  assert.equal(g2.state, 'departed');
  assert.ok(g2.provenance.some((p) => p.kind === 'wristband-return' && p.device === 'b2' && p.at === 24));
});

test('回归：跨回合归还溯源不得递归栈溢出（g4 在 r2 重领等待窗口）', () => {
  const eng = new DrillEngine(params);
  eng.createRound({ id: 'r1', at: 1, policy: { timelyAt: 24, deadlineAt: 39 } });
  eng.createRound({ id: 'r2', at: 25, policy: { timelyAt: 31, deadlineAt: 39 } });
  // r1 中 b4 出借未确认；r2 进行中 b4 被归还，b5 已出借但尚未实振
  eng.ingestEvent({ device: 'haptic', at: 23, boot: 4, index: 3, kind: 'wear',
    body: { device: 'b4', group: 'g4', stage: 'unconfirmed', actualAt: 23 } });
  eng.ingestEvent({ device: 'haptic', at: 26, boot: 4, index: 4, kind: 'wear',
    body: { device: 'b4', group: 'g4', stage: 'returned', actualAt: 26 } });
  eng.ingestEvent({ device: 'haptic', at: 27, boot: 4, index: 5, kind: 'wear',
    body: { device: 'b5', group: 'g4', stage: 'wearing', actualAt: 27 } });
  eng.setClock(27);
  // 模拟指导员对新领带 b5 补发同轮提示（cue），请求已收到回执但尚无实振
  const att = eng.recordAttempt({ roundId: 'r2', channel: 'haptic', groupIds: ['g4'], device: 'haptic',
    target: { band: 'b5' }, payload: { op: 'haptic', round: 'r2', track: 'start', target: 'b5' },
    requestId: 'cue-b5', sentAt: 27, status: 'sent' });
  eng.ingestReceipt({ id: 'cue-b5', device: 'haptic', boot: 4, at: 27 });
  assert.equal(att.status, 'received');
  // 多次评估与全量快照都必须正常返回
  const g4r2 = eng.evaluateGroup('r2', 'g4');
  assert.doesNotThrow(() => eng.snapshot());
  assert.ok(g4r2);
  // b5 已确认佩戴但本轮尚无实振 => 等待 actual-vibration；旧 b4 归还进入溯源
  assert.equal(g4r2.qualified, false);
  assert.equal(g4r2.awaiting?.kind, 'actual-vibration');
  assert.ok(g4r2.provenance.some((p) => p.kind === 'wristband-return' && p.device === 'b4'));
});

test('证据信封按 设备/代次/index 去重，读回重复不双计', () => {
  const eng = new DrillEngine(params);
  const env = { device: 'optical', at: 12, boot: 3, index: 1, kind: 'screen',
    body: { panel: 'east-old', boot: 4, page: 1, flashAt: 12, optical: true } };
  eng.ingestEvent(env);
  eng.ingestEvent(structuredClone(env));
  assert.equal(eng.screenRecords.length, 1);
});

// ---------- 端到端：真实端口 + 完整剧本断言 ----------

for (const [name, runner] of [
  ['分支A 光屏方案全流程', runBranchLight],
  ['分支B 双方式方案全流程', runBranchMixed],
  ['边界无光学确认的失败闸门', runBoundaryFailure],
  ['断线补读与回合隔离', runDisconnectCase],
]) {
  test(`端到端剧本：${name} 的全部断言通过`, async () => {
    const ctx = await createContext();
    const checks = new Checks();
    try {
      await runner(ctx, checks);
      const failed = checks.failed();
      assert.deepEqual(failed, [], `失败断言：\n${failed.map((f) => `✗ ${f.name} :: ${f.detail}`).join('\n')}`);
      assert.ok(checks.items.length >= 8);
    } finally {
      await closeContext(ctx);
    }
  });
}

test('随仓 fixture 回放后基线覆盖与 parameters.stillValid 一致（经服务真实链路）', async () => {
  const ctx = await createContext();
  const checks = new Checks();
  try {
    await replayBaseline(ctx, checks);
    assert.ok(checks.allPassed, checks.failed());
    const snap = ctx.service.state();
    assert.deepEqual(snap.validCoverage, { haptic: ['g3'], visual: [] });
    // 所有设备客户端都已连上并完成 hello/补读
    for (const [id, client] of ctx.service.clients) {
      assert.equal(client.connected, true, `${id} 已连接`);
      assert.equal(client.ready, true, `${id} 已完成 hello`);
    }
  } finally {
    await closeContext(ctx);
  }
});

test('备用资源作为独立 reserve 设备端点时，指令请求走真实套接字并收到 received', async () => {
  const ctx = await createContext({ withReserveDevice: true });
  const checks = new Checks();
  try {
    const { service } = ctx;
    await service.advance(23);
    await service.settle({ events: 8 });
    await service.advance(25);
    service.allocate('light', { roundId: 'r2', at: 25 });
    await service.issueRound({ id: 'r2', at: 25 });
    const reserveClient = service.device('reserve');
    assert.ok(reserveClient, 'reserve 设备端点存在');
    const visualAttempt = service.engine.rounds.get('r2').attempts.find((a) => a.channel === 'visual');
    assert.equal(visualAttempt.device, 'reserve');
    assert.equal(visualAttempt.status, 'received');
    assert.equal(typeof visualAttempt.receivedAt, 'number');
    const commands = await service.commands();
    assert.ok(commands.commands.some((c) => c.device === 'reserve' && c.request?.op === 'show'));
    checks.check('reserve 端点链路', visualAttempt.status === 'received');
  } finally {
    await closeContext(ctx);
  }
});

// ---------- HTTP 接口冒烟 ----------

test('HTTP 手持台 API：健康/状态/终端操作/分配/复盘', async () => {
  const bench = await createBench(session);
  const service = new DrillService({ params });
  await service.attach(bench.addresses);
  const http = createHttpServer(service);
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${http.address().port}`;
  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.ok(health.devices.legacy);

    const state0 = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(state0.clock, 0);

    // 终端操作：座区登记（经控制端 inject，事件回流）
    const seatRes = await fetch(`${base}/api/field/seat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ group: 'g2', row: 'west', arrivedFrom: 6, arrivedTo: 9 }),
    });
    assert.equal(seatRes.status, 201);
    await service.waitFor((e) => e.seatRecords.some((s) => s.group === 'g2'), { label: 'HTTP 座区事件回流' });

    // 分配互斥返回 409
    await fetch(`${base}/api/allocation`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'light', at: 12 }),
    });
    const conflict = await fetch(`${base}/api/allocation`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'mixed', at: 12 }),
    });
    assert.equal(conflict.status, 409);

    // 发回合 + 复盘接口可用
    const issued = await fetch(`${base}/api/rounds`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'r-http', at: 12 }),
    }).then((r) => r.json());
    assert.equal(issued.round.id, 'r-http');

    // 重新领带后对同一回合补发 cue（HTTP dispatch 路由，走真实 UDP 触觉设备回执）
    const cue = await fetch(`${base}/api/rounds/r-http/dispatch`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ group: 'g4', band: 'b9', channel: 'haptic' }),
    });
    assert.equal(cue.status, 201);
    const cueBody = await cue.json();
    assert.equal(cueBody.attempt.status, 'received');
    assert.equal(cueBody.attempt.target.band, 'b9');

    const debrief = await fetch(`${base}/api/debrief`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roundId: 'r-http' }),
    }).then((r) => r.json());
    assert.equal(debrief.roundId, 'r-http');
    assert.equal(debrief.summary.total, 4);

    // 静态手持台页面
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /无声疏散/);
  } finally {
    await http.closeAsync();
    await service.close();
    await bench.close();
  }
});

test('参数归一化兼容缺省几何', () => {
  const p = normalizeParams({ seats: { west: { light: true, groups: ['g1'] } }, group: { g1: 'visual' } });
  assert.deepEqual(p.groupProfile, { g1: 'visual' });
  assert.deepEqual(p.reserve.window, [0, Infinity]);
  assert.equal(p.alternate.excludesSameSlot, true);
});
