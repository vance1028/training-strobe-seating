// 端到端现场剧本：在真实 TCP/UDP 端口上跑通“基线来件 → 备用资源二选一 → 发新回合 →
// 换座/出借/实发/到点 → 复盘 → 断线补读与回合隔离”的完整叙事。
// 同时被 tools/demo.mjs（人工演示，打印中文报告）和 test/drill.test.mjs（断言）复用。
import { readFile } from 'node:fs/promises';
import { createBench } from './fixture.mjs';
import { DrillService } from '../src/service.mjs';
import { AllocationConflictError } from '../src/engine.mjs';

const sessionUrl = new URL('../fixtures/session.json', import.meta.url);

export class Checks {
  constructor() { this.items = []; }
  check(name, cond, detail = '') {
    const ok = Boolean(cond);
    this.items.push({ name, ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    return ok;
  }
  get allPassed() { return this.items.every((i) => i.ok); }
  failed() { return this.items.filter((i) => !i.ok); }
}

export async function createContext({ withReserveDevice = false } = {}) {
  const session = JSON.parse(await readFile(sessionUrl, 'utf8'));
  const fixture = withReserveDevice
    ? { ...session, devices: [...session.devices, { id: 'reserve', mode: 'line', boot: 1, history: 8, receipts: 4 }] }
    : session;
  const bench = await createBench(fixture);
  const service = new DrillService({ params: session.parameters });
  await service.attach(bench.addresses);
  return { session, bench, service };
}

export async function closeContext(ctx) {
  await ctx.service.close().catch(() => {});
  await ctx.bench.close().catch(() => {});
}

/** 回放 fixtures/session.json 的 8 条原始来件到时钟 23。 */
export async function replayBaseline(ctx, checks) {
  const { service } = ctx;
  await service.advance(23);
  await service.settle({ events: 8, timeout: 5000 });

  const coverage = service.engine.currentValidCoverage();
  checks.check('基线：仅 g3 的触觉链路仍有效（对照 parameters.stillValid）',
    JSON.stringify(coverage) === JSON.stringify({ haptic: ['g3'], visual: [] }), coverage);

  const r1g3 = service.engine.evaluateGroup('r1', 'g3');
  checks.check('基线：g3/r1 凭 b3 佩戴+actual 实振被认定完整', r1g3.qualified && r1g3.mode === 'haptic' && r1g3.timeClass === 'timely',
    { verdict: r1g3.verdict, mode: r1g3.mode });

  const r1g1 = service.engine.evaluateGroup('r1', 'g1');
  checks.check('基线：g1 只有 19 时到点登记，不替代中途提示可达性',
    !r1g1.qualified && r1g1.arrivalOnly && r1g1.arrivals.length === 1,
    { qualified: r1g1.qualified, arrivalOnly: r1g1.arrivalOnly });

  const r1g4 = service.engine.evaluateGroup('r1', 'g4');
  checks.check('基线：g4 的 b4 仅 unconfirmed，不能认定触觉指示',
    !r1g4.qualified && r1g4.reasons.some((r) => r.includes('腕带')), r1g4.reasons);

  const g2Cont = service.engine.seatContinuity('g2')[0];
  checks.check('基线换座：g2 对 t=5 前段（窗口[6,9]之前且未光学证实）无确定感知',
    g2Cont.rows[0].view === 'prompt-unverified' || g2Cont.rows[0].view === 'not-seen', g2Cont.rows[0]);
  checks.check('基线换座：g2 对 t=12 光学证实的后段确定可见（12≥arrivedTo 9）',
    g2Cont.rows[1].view === 'seen-certain', g2Cont.rows[1]);
  checks.check('基线换座：g2 模式为 only-later-certain 且存在连续覆盖缺口',
    g2Cont.pattern === 'only-later-certain' && g2Cont.continuousCoverage === false && g2Cont.gaps.length >= 1,
    { pattern: g2Cont.pattern, gaps: g2Cont.gaps });

  return { g2Continuity: g2Cont };
}

function rosterMap(service, roundId) {
  return Object.fromEntries(service.roster(roundId).map((r) => [r.group, r]));
}

/** 分支 A：备用资源 → 临时光屏覆盖 west；g3 沿用腕带；g4 归还旧带、重新领带后补同轮。 */
export async function runBranchLight(ctx, checks = new Checks()) {
  const { service } = ctx;
  const baseline = await replayBaseline(ctx, checks);
  const report = { branch: 'reserve-light', baseline };

  await service.advance(25); // deliveryAt
  const plans = service.contingencyPlans('r2');
  const lightPlan = plans.plans.find((p) => p.key === 'reserve-light');
  const mixedPlan = plans.plans.find((p) => p.key === 'reserve-mixed');
  checks.check('计划：光屏分支支持 g1/g2', JSON.stringify(lightPlan.supports) === JSON.stringify(['g1', 'g2']), lightPlan.supports);
  checks.check('计划：双方式分支支持 g2/g4', JSON.stringify(mixedPlan.supports) === JSON.stringify(['g2', 'g4']), mixedPlan.supports);
  checks.check('计划：同一资源互斥', plans.mutex === true);

  const alloc = service.allocate('light', { roundId: 'r2', at: 25 });
  checks.check('配置：备用接收设备交给临时光屏', alloc.mode === 'light' && alloc.point === 'west', alloc);
  let conflicted = false;
  try { service.allocate('mixed', { at: 25 }); } catch (err) { conflicted = err instanceof AllocationConflictError; }
  checks.check('配置：同一时间不能再交给双方式终端（409 互斥）', conflicted);

  const view = await service.issueRound({ id: 'r2', track: 'start', at: 25 });
  report.issueView = view;
  let roster = rosterMap(service, 'r2');
  checks.check('发回合后：g1/g2 等待光学确认（备用光屏已配页、请求已达老屏通道）',
    roster.g1.state === 'awaiting-confirmation' && roster.g1.awaiting?.kind === 'optical-confirmation' &&
    roster.g2.state === 'awaiting-confirmation' && roster.g2.awaiting?.kind === 'optical-confirmation',
    { g1: roster.g1.awaiting, g2: roster.g2.awaiting });
  checks.check('发回合后：g3 等待本轮实振', roster.g3.awaiting?.kind === 'actual-vibration', roster.g3.awaiting);
  checks.check('发回合后：g4 因无确认腕带被阻断并提示重新领带',
    roster.g4.state === 'awaiting-confirmation' && roster.g4.awaiting?.kind === 'blocked', roster.g4.awaiting);

  // t=26：老屏自报 east-old 新页（仍无光学确认，保留“切页无法证实”）；归还 b4；出借 b5。
  await service.advance(26);
  await service.inject('legacy', 'screen', { panel: 'east-old', boot: 4, page: 2, flashAt: 26, optical: false });
  await service.inject('haptic', 'wear', { device: 'b4', group: 'g4', stage: 'returned', actualAt: 26 });
  await service.inject('haptic', 'wear', { device: 'b5', group: 'g4', stage: 'unconfirmed', actualAt: 26 });
  await service.waitFor((e) => e.wearRecords.some((w) => w.device === 'b5' && w.stage === 'unconfirmed'), { label: 'b5 出借来件' });

  // t=27：b5 佩戴确认（重新领带完成），对同一 r2 补发触觉提示请求。
  await service.advance(27);
  await service.inject('haptic', 'wear', { device: 'b5', group: 'g4', stage: 'wearing', actualAt: 27 });
  await service.waitFor((e) => e.wearRecords.some((w) => w.device === 'b5' && w.stage === 'wearing'), { label: 'b5 佩戴确认' });
  await service.sendHapticToBand('r2', 'g4', 'b5');

  // t=28：备用光屏实际点亮，独立光学端确认（恰在 reserve.window 结束点）。
  await service.advance(28);
  await service.inject('optical', 'screen', { panel: 'reserve-west', boot: 1, page: 2, flashAt: 28, optical: true });
  await service.waitFor((e) => e.displayEpisodes().some((d) => d.panel === 'reserve-west' && d.confirmed && d.anchor?.roundId === 'r2'),
    { label: '备用光屏光学确认与回合关联' });

  // t=29-31：g3 沿用 b3 收到同轮实振。
  await service.advance(29);
  await service.inject('haptic', 'haptic', { device: 'b3', round: 'r2', track: 'start', from: 29, to: 31, actual: true, mode: 'pulse' });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.device === 'b3' && h.round === 'r2' && h.actual), { label: 'g3 r2 实振' });

  // t=33-35：g4 新带 b5 同轮实振（晚于及时窗 31，但在 delayAllowedUntil=39 内）。
  await service.advance(33);
  await service.inject('haptic', 'haptic', { device: 'b5', round: 'r2', track: 'start', from: 33, to: 35, actual: true });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.device === 'b5' && h.round === 'r2' && h.actual), { label: 'g4 r2 实振' });

  // 到点登记（只证明到达），时间分布 36-38。
  await service.advance(36);
  await service.inject('checkpoint', 'checkpoint', { group: 'g1', round: 'r2', at: 36, seenBy: 't9' });
  await service.inject('checkpoint', 'checkpoint', { group: 'g3', round: 'r2', at: 36, seenBy: 't9' });
  await service.advance(37);
  await service.inject('checkpoint', 'checkpoint', { group: 'g2', round: 'r2', at: 37, seenBy: 't9' });
  await service.advance(38);
  await service.inject('checkpoint', 'checkpoint', { group: 'g4', round: 'r2', at: 38, seenBy: 't9' });
  await service.waitFor((e) => e.checkpointRecords.filter((c) => c.round === 'r2').length >= 4, { label: '四条 r2 到点' });

  const debrief = service.debrief('r2');
  report.debrief = debrief;
  roster = rosterMap(service, 'r2');

  checks.check('复盘：r2 四组全部获得同轮完整提示', debrief.summary.complete === 4, debrief.summary);
  checks.check('复盘：g1/g2 经备用光屏视觉完整且及时',
    roster.g1.qualified && roster.g1.mode === 'visual' && roster.g1.timeClass === 'timely' &&
    roster.g2.qualified && roster.g2.mode === 'visual' && roster.g2.timeClass === 'timely',
    { g1: [roster.g1.verdict, roster.g1.mode, roster.g1.timeClass], g2: [roster.g2.verdict, roster.g2.mode, roster.g2.timeClass] });
  const g1Visual = roster.g1.bundles.find((b) => b.channel === 'visual');
  checks.check('三时间分离：g1 链含请求接收@25、光学实发@28、west 在场确定',
    g1Visual?.receive?.receivedAt === 25 && g1Visual.actualEmission.confirmedAt === 28 &&
    g1Visual.presence?.status === 'certain', g1Visual);
  checks.check('复盘：g3 经既有 b3 触觉完整及时', roster.g3.qualified && roster.g3.mode === 'haptic' && roster.g3.timeClass === 'timely',
    [roster.g3.verdict, roster.g3.mode, roster.g3.timeClass]);
  checks.check('复盘：g4 经新领 b5 完整但属延迟接受（33>31，≤39）',
    roster.g4.qualified && roster.g4.mode === 'haptic' && roster.g4.timeClass === 'late',
    [roster.g4.verdict, roster.g4.mode, roster.g4.timeClass]);
  checks.check('证据保留：east-old 新页自报仍未被光学证实且未被当作 r2 合格通路',
    service.engine.displayEpisodes().some((d) => d.panel === 'east-old' && d.page === 2 && !d.confirmed) &&
    !roster.g1.bundles.some((b) => b.panel === 'east-old'), 'old screen page2 remains unconfirmed/unused');
  const g4Arrival = roster.g4.arrivals[0];
  checks.check('到点通路快照：g4@38 到点保留 b5 当时已实发通路',
    g4Arrival?.at === 38 && g4Arrival.pathSnapshot.channels.some((c) => c.target?.band === 'b5' && c.stateAtCheckpoint === 'emitted-evidence-seen'),
    g4Arrival?.pathSnapshot);
  const g1Arrival = roster.g1.arrivals[0];
  checks.check('到点通路快照：g1@36 到点保留 reserve-west@28 光学通路',
    g1Arrival?.pathSnapshot.channels.some((c) => c.target?.panel === 'reserve-west' && c.stateAtCheckpoint === 'emitted-evidence-seen'),
    g1Arrival?.pathSnapshot);
  checks.check('独立分段：三个分段最低条件全部满足', debrief.segments.every((s) => s.minConditions.every((c) => c.met)),
    debrief.segments.map((s) => [s.id, s.minConditions.map((c) => c.met)]));

  return { checks, report };
}

/** 分支 B：备用资源 → 双方式终端补足 g2/g4；视觉座区只办 east-old 独立边界段（光学当场证实）。 */
export async function runBranchMixed(ctx, checks = new Checks()) {
  const { service } = ctx;
  await replayBaseline(ctx, checks);

  await service.advance(25);
  const alloc = service.allocate('mixed', { roundId: 'r2', at: 25 });
  checks.check('配置：备用接收设备交给双方式签到终端组', alloc.mode === 'mixed' && JSON.stringify(alloc.supports) === JSON.stringify(['g2', 'g4']), alloc);

  const view = await service.issueRound({ id: 'r2', track: 'start', at: 25 });
  const segmentIds = view.round.segments.map((s) => s.id);
  checks.check('发回合：形成视觉边界/双方式补充/既有腕带三个独立分段',
    segmentIds.some((id) => id.includes('visual-boundary')) && segmentIds.some((id) => id.includes('mixed-supplement')) &&
    segmentIds.some((id) => id.includes('haptic-existing')), segmentIds);

  let roster = rosterMap(service, 'r2');
  checks.check('发回合后：g1 等待 east-old 光学确认', roster.g1.awaiting?.kind === 'optical-confirmation', roster.g1.awaiting);
  checks.check('发回合后：g2/g4 等待双方式终端绑定（wear-confirm）',
    roster.g2.awaiting?.kind === 'wear-confirm' && roster.g4.awaiting?.kind === 'wear-confirm',
    { g2: roster.g2.awaiting, g4: roster.g4.awaiting });
  checks.check('发回合后：g3 等待 b3 实振', roster.g3.awaiting?.kind === 'actual-vibration', roster.g3.awaiting);

  // 双方式终端绑定：mx-2 直接佩戴确认；mx-4 先 unconfirmed 再 wearing。
  await service.advance(26);
  await service.inject('haptic', 'wear', { device: 'mx-2', group: 'g2', stage: 'wearing', actualAt: 26 });
  await service.inject('haptic', 'wear', { device: 'mx-4', group: 'g4', stage: 'unconfirmed', actualAt: 26 });
  await service.waitFor((e) => e.wearRecords.some((w) => w.device === 'mx-2' && w.stage === 'wearing'), { label: 'mx-2 绑定' });
  await service.advance(27);
  await service.inject('haptic', 'wear', { device: 'mx-4', group: 'g4', stage: 'wearing', actualAt: 27 });
  await service.waitFor((e) => e.wearRecords.some((w) => w.device === 'mx-4' && w.stage === 'wearing'), { label: 'mx-4 绑定' });

  // 视觉独立边界段：east-old 新页 r2 由独立光学端当场确认（这是该独立部分的最低条件）。
  await service.advance(27);
  await service.inject('optical', 'screen', { panel: 'east-old', boot: 4, page: 2, flashAt: 27, optical: true });
  await service.waitFor((e) => e.displayEpisodes().some((d) => d.panel === 'east-old' && d.page === 2 && d.confirmed && d.anchor?.roundId === 'r2'),
    { label: '边界旧屏 r2 光学确认' });

  await service.advance(29);
  await service.inject('haptic', 'haptic', { device: 'b3', round: 'r2', track: 'start', from: 29, to: 31, actual: true });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.device === 'b3' && h.round === 'r2'), { label: 'g3 r2' });

  await service.advance(30);
  await service.inject('haptic', 'haptic', { device: 'mx-2', round: 'r2', track: 'start', from: 30, to: 32, actual: true, mode: 'dual' });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.device === 'mx-2' && h.round === 'r2'), { label: 'mx-2 r2' });

  await service.advance(33);
  await service.inject('haptic', 'haptic', { device: 'mx-4', round: 'r2', track: 'start', from: 33, to: 35, actual: true });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.device === 'mx-4' && h.round === 'r2'), { label: 'mx-4 r2' });

  await service.advance(36);
  for (const g of ['g1', 'g2', 'g3']) {
    await service.inject('checkpoint', 'checkpoint', { group: g, round: 'r2', at: 36, seenBy: 't9' });
  }
  await service.advance(38);
  await service.inject('checkpoint', 'checkpoint', { group: 'g4', round: 'r2', at: 38, seenBy: 't9' });
  await service.waitFor((e) => e.checkpointRecords.filter((c) => c.round === 'r2').length >= 4, { label: '四条 r2 到点' });

  const debrief = service.debrief('r2');
  roster = rosterMap(service, 'r2');
  checks.check('复盘：分支 B 四组全部完整', debrief.summary.complete === 4, debrief.summary);
  checks.check('复盘：g1 经独立边界视觉段（east-old 光学@27）及时认定',
    roster.g1.qualified && roster.g1.mode === 'visual' && roster.g1.timeClass === 'timely' &&
    roster.g1.bundles[0]?.panel === 'east-old' && roster.g1.bundles[0].actualEmission.confirmedAt === 27,
    [roster.g1.verdict, roster.g1.mode, roster.g1.timeClass]);
  checks.check('复盘：g2 经双方式终端 mx-2 补足（mixed 通道）',
    roster.g2.qualified && roster.g2.mode === 'mixed' && roster.g2.bundles.some((b) => b.device === 'mx-2'),
    [roster.g2.verdict, roster.g2.mode]);
  checks.check('复盘：g4 经 mx-4 双方式终端延迟接受',
    roster.g4.qualified && roster.g4.mode === 'mixed' && roster.g4.timeClass === 'late',
    [roster.g4.verdict, roster.g4.mode, roster.g4.timeClass]);
  checks.check('复盘：g3 仍由既有 b3 腕带覆盖', roster.g3.qualified && roster.g3.mode === 'haptic', [roster.g3.verdict, roster.g3.mode]);
  checks.check('分段复盘：三个独立分段各自最低条件满足',
    debrief.segments.length === 3 && debrief.segments.every((s) => s.minConditions.every((c) => c.met)),
    debrief.segments.map((s) => [s.id, s.groups.map((g) => g.state), s.minConditions.map((c) => c.met)]));
  const g2Arrival = roster.g2.arrivals[0];
  checks.check('到点通路快照：g2@36 保留 mx-2 双方式终端当时已实发通路',
    g2Arrival?.pathSnapshot.channels.some((c) => c.target?.terminal === 'mx-2' && c.stateAtCheckpoint === 'emitted-evidence-seen'),
    g2Arrival?.pathSnapshot);
  checks.check('分段座区：跨区 mixed 段不覆盖组的主座区解释（g4 仍为 east）',
    roster.g4.zone === 'east' && roster.g2.zone === 'west', { g2: roster.g2.zone, g4: roster.g4.zone });
  return { checks, report: { branch: 'reserve-mixed', debrief } };
}

/** 分支 B 的失败闸门：边界旧屏新页始终没有光学确认时，视觉独立段不得认定。 */
export async function runBoundaryFailure(ctx, checks = new Checks()) {
  const { service } = ctx;
  await replayBaseline(ctx, checks);
  await service.advance(25);
  service.allocate('mixed', { roundId: 'r2', at: 25 });
  await service.issueRound({ id: 'r2', at: 25 });
  // 只让老屏自报新页，不注入任何 optical 确认。
  await service.advance(27);
  await service.inject('legacy', 'screen', { panel: 'east-old', boot: 4, page: 2, flashAt: 27, optical: false });
  await service.waitFor((e) => e.screenRecords.some((s) => s.panel === 'east-old' && s.page === 2), { label: '老屏自报页2' });
  // g1 仍然到点。
  await service.advance(30);
  await service.inject('checkpoint', 'checkpoint', { group: 'g1', round: 'r2', at: 30, seenBy: 't9' });
  await service.waitFor((e) => e.checkpointRecords.some((c) => c.round === 'r2' && c.group === 'g1'), { label: 'g1 到点' });

  const debrief = service.debrief('r2');
  const g1 = Object.fromEntries(service.roster('r2').map((r) => [r.group, r])) .g1;
  checks.check('失败闸门：仅有老屏自报+到点，g1 不得被正式认定',
    !g1.qualified && g1.arrivalOnly && (g1.state === 'awaiting-confirmation' || g1.state === 'not-covered'),
    { state: g1.state, verdict: g1.verdict, awaiting: g1.awaiting, reasons: g1.reasons });
  checks.check('失败闸门：等待原因明确为 optical-confirmation', g1.awaiting?.kind === 'optical-confirmation', g1.awaiting);
  checks.check('失败闸门：复盘汇总 g1 未计入 complete', debrief.summary.complete < 4 && debrief.summary.awaiting >= 1, debrief.summary);
  return { checks };
}

/**
 * 断线/恢复章节：checkpoint 区断线期间的到点记录在补读后保留当时通路；
 * 恢复后迟到的旧一轮公告不得追加到 r2。
 */
export async function runDisconnectCase(ctx, checks = new Checks()) {
  const { service } = ctx;
  await replayBaseline(ctx, checks);
  await service.advance(25);
  // 用轻量默认计划：g4 走重新领带的 b5 完成 r2。
  await service.issueRound({ id: 'r2', at: 25 });

  await service.advance(26);
  await service.inject('haptic', 'wear', { device: 'b4', group: 'g4', stage: 'returned', actualAt: 26 });
  await service.inject('haptic', 'wear', { device: 'b5', group: 'g4', stage: 'wearing', actualAt: 27 });
  await service.waitFor((e) => e.wearRecords.some((w) => w.device === 'b5' && w.stage === 'wearing'), { label: 'b5 佩戴' });
  await service.sendHapticToBand('r2', 'g4', 'b5');
  await service.advance(33);
  await service.inject('haptic', 'haptic', { device: 'b5', round: 'r2', track: 'start', from: 33, to: 35, actual: true });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.device === 'b5' && h.round === 'r2'), { label: 'g4 r2 实振' });

  // 断开到点登记端所在区链路。
  await service.isolate('checkpoint');
  await sleep(120);
  checks.check('断线：checkpoint 客户端感知连接关闭', service.device('checkpoint')?.connected === false);

  // 断线期间产生 g4/r2 到点（台架缓存但不推送），真实时间 at=36。
  await service.advance(36);
  await service.inject('checkpoint', 'checkpoint', { group: 'g4', round: 'r2', at: 36, seenBy: 't9' });
  await sleep(150);
  checks.check('断线期间：r2 到点尚未进入服务总账（设备端缓存未补读）',
    !service.engine.checkpointRecords.some((c) => c.round === 'r2' && c.group === 'g4'),
    service.engine.checkpointRecords.map((c) => [c.group, c.round]));

  // 恢复并补读。
  await service.resumeDevice('checkpoint');
  await service.waitFor((e) => e.checkpointRecords.some((c) => c.round === 'r2' && c.group === 'g4'),
    { timeout: 7000, label: '恢复后补读断线到点记录' });
  const cp = service.engine.checkpointRecords.find((c) => c.round === 'r2' && c.group === 'g4');
  checks.check('恢复补读：到点记录保留真实到点时间 36（不是补读时钟）', cp.at === 36 && cp.envelopeAt === 36, cp);

  // 恢复后才报来一条旧轮 r1 的迟到实振；系统必须把它留在 r1。
  await service.advance(37);
  await service.inject('haptic', 'haptic', { device: 'b3', round: 'r1', track: 'start', from: 37, to: 39, actual: true });
  await service.waitFor((e) => e.hapticRecords.some((h) => h.round === 'r1' && h.from === 37), { label: '旧轮迟到公告' });

  const debrief = service.debrief('r2');
  const g4 = Object.fromEntries(service.roster('r2').map((r) => [r.group, r])) .g4;
  checks.check('回合隔离：r2/g4 仍只由 b5 的 r2 实振认定',
    g4.qualified && g4.bundles.every((b) => b.channel !== 'visual') &&
    service.engine.hapticBundlesForRound(service.engine.requireRound('r2'), 'g4').every((b) => b.device === 'b5'),
    g4.completeBundles);
  checks.check('回合隔离：迟到的 r1 公告没有进入 r2 证据束',
    service.engine.hapticBundlesForRound(service.engine.requireRound('r2'), 'g4').every((b) => b.interval.from !== 37));
  const g4Arrival = debrief.groups.find((g) => g.group === 'g4').arrivals[0];
  checks.check('断线到点通路快照：保留 b5 通路且状态为已见实发证据',
    g4Arrival.pathSnapshot.channels.some((c) => c.target?.band === 'b5' && c.stateAtCheckpoint === 'emitted-evidence-seen'),
    g4Arrival.pathSnapshot);
  checks.check('到点不替代可达性：r2/g4 的合格来自中途实振而非到点',
    g4.qualified && !g4.arrivalOnly);
  return { checks, debrief };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 一次性跑全部章节（demo 用）。 */
export async function runAllScenarios() {
  const results = [];

  const ctxA = await createContext();
  try { results.push(await runBranchLight(ctxA)); } finally { await closeContext(ctxA); }

  const ctxB = await createContext();
  try { results.push(await runBranchMixed(ctxB)); } finally { await closeContext(ctxB); }

  const ctxF = await createContext();
  try { results.push(await runBoundaryFailure(ctxF)); } finally { await closeContext(ctxF); }

  const ctxD = await createContext();
  try { results.push(await runDisconnectCase(ctxD)); } finally { await closeContext(ctxD); }

  return results;
}
