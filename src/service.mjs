// 本地演练提示与复盘服务：把合成终端协议适配与领域引擎接起来。
// 服务只对接：模拟灯屏（legacy+optical）、触觉终端网关（haptic/UDP）、
// 座区登记端（floor）、到点登记端（checkpoint）、现场控制端（台架）与指导员手持台（HTTP/CLI）。
import { EventEmitter } from 'node:events';
import { DrillEngine, AllocationConflictError, ReserveWindowError } from './engine.mjs';
import { DeviceClient, ControlClient, newRequestId } from './bench-client.mjs';

export { DrillEngine, AllocationConflictError, ReserveWindowError };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DrillService extends EventEmitter {
  constructor({ params = {}, engine = null } = {}) {
    super();
    this.engine = engine ?? new DrillEngine(params);
    // 统一使用引擎归一化后的参数（group→groupProfile、窗口数组、几何默认值等）。
    this.params = this.engine.params;
    this.clients = new Map();
    this.control = null;
    this.addresses = null;
    this.stopping = false;
    this.replayState = { done: false, stepping: false };

    this.engine.on((e) => this.emit('engine', e));
  }

  /**
   * 连接台架地址。addresses 形如 createBench().addresses：
   * { controller:number, devices:{ legacy:{mode:'line',port}, optical:{mode:'binary',port}, ... } }
   */
  async attach(addresses, { useControl = true } = {}) {
    this.addresses = addresses;
    for (const [id, addr] of Object.entries(addresses.devices ?? {})) {
      const client = new DeviceClient({
        id,
        mode: addr.mode,
        port: addr.port,
        onEvent: (env) => this.engine.ingestEvent(env),
        onGap: (gap) => this.engine.recordGap({ ...gap, device: id }),
        onStatus: (status) => this.emit('device-status', status),
      });
      await client.start();
      this.clients.set(id, client);
    }
    if (useControl && addresses.controller != null) {
      this.control = new ControlClient({ port: addresses.controller });
      await this.control.start();
    }
    this.emit('attached', { devices: [...this.clients.keys()], control: Boolean(this.control) });
    return this;
  }

  device(id) {
    return this.clients.get(id) ?? null;
  }

  /** 轮询等待引擎满足谓词（本地环回，通常几十毫秒内）。 */
  async waitFor(predicate, { timeout = 5000, interval = 15, label = '条件' } = {}) {
    const until = Date.now() + timeout;
    let lastError = null;
    while (Date.now() < until) {
      try {
        const value = predicate(this.engine);
        if (value) return value;
      } catch (err) { lastError = err; }
      await sleep(interval);
    }
    throw new Error(`等待${label}超时${lastError ? `：${lastError.message}` : ''}`);
  }

  async settle({ events = null, timeout = 4000 } = {}) {
    if (events != null) {
      await this.waitFor((e) => e.ledger.filter((r) => r.kind === 'event').length >= events, { timeout, label: `${events} 条设备事件到账` });
    }
    await sleep(20);
  }

  // ===== 台架现场控制（终端操作经此真正落到各模拟设备） =====

  async advance(to) {
    if (!this.control) throw new Error('未连接现场控制端');
    const ack = await this.control.advance(to);
    this.engine.setClock(typeof ack.at === 'number' ? ack.at : to);
    return ack;
  }

  async inject(device, kind, body) {
    if (!this.control) throw new Error('未连接现场控制端');
    const ack = await this.control.inject(device, kind, body);
    return ack;
  }

  async isolate(device) {
    const ack = await this.control.isolate(device);
    return ack;
  }

  async resumeDevice(device) {
    const ack = await this.control.resume(device);
    const client = this.clients.get(device);
    // TCP 端会自动重连；这里再触发一次补读，UDP 重发 listen。
    await sleep(60);
    if (client) await client.sync().catch(() => {});
    return ack;
  }

  async restartDevice(device) {
    const ack = await this.control.restart(device);
    await sleep(80);
    const client = this.clients.get(device);
    if (client) await client.sync().catch(() => {});
    return ack;
  }

  async dropReply(device) {
    return this.control.dropReply(device);
  }

  async commands() {
    return this.control.commands();
  }

  /** 按 fixture 事件时间逐步回放已有来件（npm start 自带台架时使用）。 */
  async replayFixture(events, { stepMs = 120 } = {}) {
    if (this.replayState.stepping) return;
    this.replayState.stepping = true;
    try {
      for (const [at] of events) {
        await this.advance(at);
        if (stepMs) await sleep(stepMs);
      }
      this.replayState.done = true;
    } finally {
      this.replayState.stepping = false;
    }
  }

  // ===== 指导员：发新回合 =====

  /**
   * 下发一个新回合到同一批参与者。
   * spec: { id?, track='start', at?, groups?, policy?, segments?, dispatch=true }
   * 若未给 segments，则按当前备用资源配置与现场参数构造最小可执行分段并真正向设备发请求。
   */
  async issueRound(spec = {}) {
    const at = spec.at ?? this.engine.clock;
    this.engine.setClock(at);
    // 新回合的“及时”窗口默认下发后 6 个时钟单位；外层接受截止沿用现场 minimum.delayAllowedUntil。
    // 已存在的观测回合（如 fixture 的 r1）使用引擎默认策略 minimum.timely / delayAllowedUntil。
    const policy = spec.policy ?? {
      timelyAt: spec.timelyAt ?? at + 6,
      deadlineAt: spec.deadlineAt ?? this.params.minimum?.delayAllowedUntil ?? null,
    };
    const round = this.engine.createRound({
      id: spec.id,
      track: spec.track ?? 'start',
      at,
      groups: spec.groups ?? null,
      policy,
      segments: spec.segments ?? [],
      note: spec.note ?? '',
    });

    if (!round.segments.length) {
      round.segments = this.buildSegments(round, spec);
    }
    this.emit('round-issued', { roundId: round.id });

    if (spec.dispatch !== false) {
      await this.dispatchRound(round, spec);
    }
    return this.getRoundView(round.id);
  }

  /**
   * 根据备用资源配置生成独立分段计划。
   * light：west 视觉段（visualSupports）+ 既有腕带触觉段（stillValid.haptic）+ 待重领带触觉组。
   * mixed：边界视觉独立段（west 中不在 mixedSupports 的组）+ 双方式补充段（mixedSupports）+ 既有腕带段。
   * 无配置时：按 groupProfile 给每个组档案生成通道段（visual/haptic/either 两路都准备）。
   */
  buildSegments(round, spec = {}) {
    const p = this.params;
    const alloc = this.engine.activeAllocation();
    const segments = [];
    const push = (seg) => segments.push({
      id: seg.id, key: seg.key ?? seg.id, label: seg.label ?? seg.key ?? seg.id,
      channel: seg.channel, zone: seg.zone ?? null, scopeGroups: seg.scopeGroups,
      independent: true, minConditions: seg.minConditions ?? [], route: seg.route ?? null,
    });

    if (alloc?.mode === 'light') {
      push({
        id: `${round.id}-visual-west`, key: 'visual-west', label: '备用光屏·west 视觉覆盖',
        channel: 'visual', zone: alloc.point ?? p.alternate.point ?? 'west',
        scopeGroups: [...p.alternate.visualSupports],
        route: { kind: 'reserve-light', panel: 'reserve-west', page: this._nextPage('reserve-west') },
        minConditions: [
          '备用光屏同轮页号关联（round+track 齐全）',
          '独立光学端确认实际亮灭',
          '覆盖时刻各组在 west 在场确定',
        ],
      });
      push({
        id: `${round.id}-haptic-existing`, key: 'haptic-existing', label: '既有腕带继续',
        channel: 'haptic', zone: p.seats.east ? 'east' : null,
        scopeGroups: [...p.stillValid.haptic],
        route: { kind: 'haptic-gateway' },
        minConditions: ['腕带确认佩戴且绑定本组', '同轮 actual:true 振动区间'],
      });
      const missing = Object.entries(p.groupProfile)
        .filter(([, profile]) => profile === 'haptic')
        .map(([g]) => g)
        .filter((g) => !p.stillValid.haptic.includes(g));
      if (missing.length) {
        push({
          id: `${round.id}-haptic-reissue`, key: 'haptic-reissue', label: '缺失触觉组·重新领带',
          channel: 'haptic', zone: 'east', scopeGroups: missing,
          route: { kind: 'haptic-gateway', pendingBands: true },
          minConditions: ['旧未确认腕带归还', '新腕带 stage=wearing 绑定', '同轮 actual:true 实振且在窗口内'],
        });
      }
      return segments;
    }

    if (alloc?.mode === 'mixed') {
      const visualOnly = (p.seats.west?.groups ?? []).filter((g) => !p.alternate.mixedSupports.includes(g));
      if (visualOnly.length) {
        push({
          id: `${round.id}-visual-boundary`, key: 'visual-boundary', label: '视觉座区·独立边界内演练',
          channel: 'visual', zone: 'west',
          scopeGroups: visualOnly,
          route: { kind: 'boundary-screen', device: 'legacy', panel: 'east-old', page: this._nextPage('east-old') },
          minConditions: ['边界旧屏新页由独立光学端当场确认', '同轮页号关联含 round+track', '组在边界可视范围在场确定'],
        });
      }
      push({
        id: `${round.id}-mixed-supplement`, key: 'mixed-supplement', label: '备用双方式终端·补足触觉',
        channel: 'mixed', zone: null, // 终端随组携带（g2 在 west、g4 在 east），位置以佩戴绑定与 seat 记录为准
        point: alloc.point ?? p.alternate.point,
        scopeGroups: [...p.alternate.mixedSupports],
        route: { kind: 'reserve-mixed', terminals: this._mixedTerminalIds(p.alternate.mixedSupports) },
        minConditions: ['双方式终端与组建立 wearing/bound 关联', '同轮实际发出证据（光学亮屏或 actual 振动）', '元素含 round+track'],
      });
      if (p.stillValid.haptic.length) {
        push({
          id: `${round.id}-haptic-existing`, key: 'haptic-existing', label: '既有腕带继续',
          channel: 'haptic', zone: 'east', scopeGroups: [...p.stillValid.haptic],
          route: { kind: 'haptic-gateway' },
          minConditions: ['既有有效腕带收到同轮 actual:true 实振'],
        });
      }
      return segments;
    }

    // 无备用配置：按组档案给出默认通道段。
    for (const [g, profile] of Object.entries(p.groupProfile)) {
      if (profile === 'visual') {
        push({
          id: `${round.id}-visual-${g}`, key: `visual-${g}`, label: `${g} 视觉提示`,
          channel: 'visual', zone: this.engine.primaryZone(g),
          scopeGroups: [g],
          route: { kind: 'boundary-screen', device: 'legacy', panel: this._defaultPanelForZone(this.engine.primaryZone(g)), page: this._nextPage('legacy') },
          minConditions: ['光学确认同轮页屏实际亮灭', '组在覆盖座区确定在场'],
        });
      } else if (profile === 'haptic') {
        push({
          id: `${round.id}-haptic-${g}`, key: `haptic-${g}`, label: `${g} 触觉提示`,
          channel: 'haptic', zone: this.engine.primaryZone(g), scopeGroups: [g],
          route: { kind: 'haptic-gateway' },
          minConditions: ['腕带确认佩戴绑定', '同轮 actual:true 实振'],
        });
      } else {
        push({
          id: `${round.id}-either-${g}`, key: `either-${g}`, label: `${g} 视觉/触觉任一通路`,
          channel: 'visual', zone: this.engine.primaryZone(g), scopeGroups: [g],
          route: { kind: 'boundary-screen', device: 'legacy', panel: this._defaultPanelForZone(this.engine.primaryZone(g)), page: this._nextPage('legacy') },
          minConditions: ['视觉或触觉任一通路具备完整证据'],
        });
      }
    }
    return segments;
  }

  _pageCounters = new Map();
  _nextPage(key) {
    const n = (this._pageCounters.get(key) ?? 1) + 1; // 1 保留给 fixture 已有 page 1
    this._pageCounters.set(key, n);
    return n;
  }

  _defaultPanelForZone(zone) {
    if (zone === 'west') return 'west-main';
    if (zone === 'east') return 'east-old';
    return 'east-old';
  }

  _mixedTerminalIds(groups) {
    return groups.map((g) => `mx-${g.replace(/^g/, '')}`);
  }

  /** 真正向各终端发送回合提示请求，并把请求/回执写入引擎。 */
  async dispatchRound(round, spec = {}) {
    const tasks = [];
    for (const seg of round.segments) {
      if (seg.channel === 'visual') tasks.push(this._dispatchVisual(round, seg));
      else if (seg.channel === 'haptic') tasks.push(this._dispatchHapticSegments(round, seg));
      else if (seg.channel === 'mixed') tasks.push(this._dispatchMixed(round, seg));
    }
    await Promise.allSettled(tasks);
  }

  async _dispatchVisual(round, seg) {
    const route = seg.route ?? {};
    const panel = route.panel ?? 'east-old';
    const page = route.page ?? this._nextPage(panel);
    const deviceId = route.device ?? (route.kind === 'reserve-light' && this.clients.has('reserve') ? 'reserve' : 'legacy');
    const client = this.clients.get(deviceId);
    const payload = { op: 'show', round: round.id, track: round.track, panel, page, seq: seg.id };
    const attempt = this.engine.recordAttempt({
      roundId: round.id, segmentId: seg.id, groupIds: seg.scopeGroups, channel: 'visual',
      transport: client ? 'device' : 'config-only', device: client ? deviceId : null,
      target: { panel, page }, payload, requestId: newRequestId(`show-${round.id}`),
      sentAt: this.engine.clock, status: client ? 'sent' : 'config-only',
    });
    if (!client) {
      // 备用资源在本台架中没有独立端点（使用随仓 session.json 的五设备台架）：
      // 配置动作即资源分配本身；实际亮屏证据由光学端/屏端来件闭环。
      return attempt;
    }
    try {
      const reply = await client.call({ ...payload, id: attempt.requestId });
      this.engine.ingestReceipt(reply, { requestId: attempt.requestId, device: deviceId });
    } catch (err) {
      attempt.status = 'failed';
      attempt.error = err.message;
    }
    return attempt;
  }

  async _dispatchHapticSegments(round, seg) {
    const client = this.clients.get('haptic');
    for (const groupId of seg.scopeGroups) {
      // 找到该组当前确认佩戴的腕带；没有则登记 blocked，等待重新领带后用 sendHapticToBand 补发同轮。
      const bands = this.engine.wearRecords
        .filter((w) => w.group === groupId)
        .sort((a, b) => b.actualAt - a.actualAt);
      const confirmed = bands.find((w) => this.engine.bindingAt(w.device, this.engine.clock).confirmedWearing);
      if (!confirmed) {
        this.engine.recordAttempt({
          roundId: round.id, segmentId: seg.id, groupIds: [groupId], channel: 'haptic',
          transport: 'device', device: 'haptic', target: { band: null },
          payload: { op: 'haptic', round: round.id, track: round.track, group: groupId },
          requestId: newRequestId(`haptic-${round.id}-${groupId}`), sentAt: this.engine.clock,
          status: 'blocked', error: '该组没有确认佩戴的腕带，需出借/重新领带后补发同轮提示',
        });
        continue;
      }
      await this._sendHapticRequest(round, seg, groupId, confirmed.device, client);
    }
  }

  async _sendHapticRequest(round, seg, groupId, band, client = this.clients.get('haptic')) {
    const payload = { op: 'haptic', round: round.id, track: round.track, target: band, group: groupId };
    const attempt = this.engine.recordAttempt({
      roundId: round.id, segmentId: seg.id, groupIds: [groupId], channel: 'haptic',
      transport: client ? 'device' : 'config-only', device: client ? 'haptic' : null,
      target: { band }, payload, requestId: newRequestId(`haptic-${round.id}-${band}`),
      sentAt: this.engine.clock, status: client ? 'sent' : 'config-only',
    });
    if (!client) return attempt;
    try {
      const reply = await client.call({ ...payload, id: attempt.requestId }, { timeout: 2000 });
      this.engine.ingestReceipt(reply, { requestId: attempt.requestId, device: 'haptic' });
    } catch (err) {
      attempt.status = 'failed';
      attempt.error = err.message;
    }
    return attempt;
  }

  async _dispatchMixed(round, seg) {
    const terminalIds = seg.route?.terminals ?? seg.scopeGroups.map((g) => `mx-${g.replace(/^g/, '')}`);
    const reserveClient = this.clients.get('reserve');
    for (const [i, groupId] of seg.scopeGroups.entries()) {
      const terminal = seg.route?.terminalMap?.[groupId] ?? terminalIds[i] ?? `mx-${groupId}`;
      const payload = { op: 'prompt', mode: 'mixed', round: round.id, track: round.track, target: terminal, group: groupId };
      const attempt = this.engine.recordAttempt({
        roundId: round.id, segmentId: seg.id, groupIds: [groupId], channel: 'mixed',
        transport: reserveClient ? 'device' : 'config-only',
        device: reserveClient ? 'reserve' : null,
        target: { terminal }, payload,
        requestId: newRequestId(`mixed-${round.id}-${terminal}`),
        sentAt: this.engine.clock, status: reserveClient ? 'sent' : 'config-only',
      });
      if (reserveClient) {
        try {
          const reply = await reserveClient.call({ ...payload, id: attempt.requestId });
          this.engine.ingestReceipt(reply, { requestId: attempt.requestId, device: 'reserve' });
        } catch (err) {
          attempt.status = 'failed';
          attempt.error = err.message;
        }
      }
    }
  }

  /** 腕带重新领带/新终端绑定后，对同一回合同一组补发该轮提示（不是新回合）。 */
  async sendHapticToBand(roundId, groupId, band, { channel = 'haptic', segmentId = null } = {}) {
    const round = this.engine.requireRound(roundId);
    const seg = segmentId ? round.segments.find((s) => s.id === segmentId) :
      round.segments.find((s) => s.channel === channel && s.scopeGroups.includes(groupId));
    return this._sendHapticRequest(round, seg ?? { id: null }, groupId, band,
      channel === 'mixed' ? this.clients.get('reserve') : this.clients.get('haptic'));
  }

  allocate(mode, opts = {}) {
    return this.engine.allocateReserve({ ...opts, mode });
  }

  releaseAllocation(at) {
    return this.engine.releaseReserve(at);
  }

  contingencyPlans(roundId) {
    return this.engine.contingencyPlans(roundId);
  }

  debrief(roundId) {
    return this.engine.buildDebrief(roundId);
  }

  roster(roundId) {
    return this.engine.getRoster(roundId);
  }

  getRoundView(roundId) {
    const round = this.engine.requireRound(roundId);
    return {
      round: {
        id: round.id, origin: round.origin, track: round.track, issuedAt: round.issuedAt,
        status: round.status, policy: round.policy, scopeGroups: round.scopeGroups,
        segments: round.segments, attempts: round.attempts,
      },
      roster: this.engine.getRoster(roundId),
      debrief: this.engine.latestDebrief(roundId),
    };
  }

  state() {
    return this.engine.snapshot();
  }

  async close() {
    this.stopping = true;
    for (const client of this.clients.values()) await client.close().catch(() => {});
    this.control?.close();
  }
}

export { sleep };
