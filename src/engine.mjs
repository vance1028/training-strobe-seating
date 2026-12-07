// 演练提示与复盘核心领域引擎（纯 Node，无 I/O、无第三方依赖）。
//
// 本引擎只处理三类彼此不可互相替代的时间/空间事实：
//   1. 接收时间：模拟终端对服务请求的 received 回执（只证明请求到达设备）；
//   2. 实际发出：灯屏经独立光学端确认的亮灭（screen/optical），或腕带 actual:true
//      的振动区间（haptic.from/to）——设备“真的发出了提示”；
//   3. 人所在区域：座区登记 seat 的 arrivedFrom/arrivedTo 不确定到达窗口。
//
// 正式复盘认定某组得到指示，必须同时满足：
//   - 证据包含该回合必要提示元素（round + track/start；视觉通道还要能把页号
//     与服务下发的回合指令关联起来）；
//   - 提示有“实际发出”证据（光学确认 / 腕带实振），而不是只有 received 或自报；
//   - 提示时刻该组在被覆盖座区的在场状态达到要求的确定性；
//   - 时间落在回合接受窗口内。
// 到点登记（checkpoint）只证明到达，永不替代中途消息可达性。

export const REQUIRED_ELEMENTS = ['round', 'track'];

export class AllocationConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AllocationConflictError';
    this.code = 'ALLOCATION_CONFLICT';
  }
}

export class ReserveWindowError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReserveWindowError';
    this.code = 'RESERVE_WINDOW';
  }
}

export class RoundNotFoundError extends Error {
  constructor(roundId) {
    super(`找不到回合 ${roundId}`);
    this.name = 'RoundNotFoundError';
    this.code = 'ROUND_NOT_FOUND';
  }
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null) return [];
  return [value];
}

// ---------- 参数（来自 fixtures/session.json 的 parameters，可被调用方覆盖） ----------

export function normalizeParams(raw = {}) {
  const seats = {};
  for (const [zone, cfg] of Object.entries(raw.seats ?? {})) {
    seats[zone] = {
      light: Boolean(cfg?.light),
      groups: asArray(cfg?.groups),
      label: cfg?.label ?? zone,
    };
  }
  return {
    seats,
    reserve: {
      count: raw.reserve?.count ?? 1,
      window: Array.isArray(raw.reserve?.window) ? [...raw.reserve.window] : [0, Infinity],
      lightUse: raw.reserve?.lightUse ?? null,
      mixedUse: raw.reserve?.mixedUse ?? null,
    },
    minimum: {
      timely: raw.minimum?.timely ?? null,
      delayAllowedUntil: raw.minimum?.delayAllowedUntil ?? null,
    },
    groupProfile: { ...(raw.group ?? {}) },
    alternate: {
      point: raw.alternate?.point ?? null,
      mixedSupports: asArray(raw.alternate?.mixedSupports),
      visualSupports: asArray(raw.alternate?.visualSupports),
      excludesSameSlot: raw.alternate?.excludesSameSlot !== false,
    },
    deliveryAt: raw.deliveryAt ?? null,
    stillValid: raw.stillValid ?? { haptic: [], visual: [] },
    // 可选现场几何：{ panels: { 'east-old': { coversZones:['west'], boundary:true } } }
    geometry: raw.geometry ?? { panels: {} },
  };
}

// ---------- 引擎 ----------

export class DrillEngine {
  constructor(params = {}) {
    this.params = normalizeParams(params);
    this.ledger = [];            // 只追加的证据总账
    this.seenEnvelopes = new Set();
    this.rounds = new Map();     // roundId -> Round
    this.allocations = [];       // 备用资源配置历史
    this.pageAnchors = [];       // 页号 -> 回合指令元素 的关联锚点
    this.wearRecords = [];       // 全部 wear 来件（按摄入顺序）
    this.seatRecords = [];       // 全部 seat 来件
    this.screenRecords = [];     // 全部 screen 来件（每次报告一个提示发生点）
    this.hapticRecords = [];     // 全部 haptic 来件
    this.checkpointRecords = []; // 全部 checkpoint 来件
    this.gaps = [];              // 历史读回缺口 / 代次断裂
    this.debrefs = new Map();
    this.clock = 0;
    this._seq = 0;
    this._listeners = new Set();
  }

  on(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  emit(type, payload) {
    for (const fn of this._listeners) {
      try { fn({ type, payload, at: this.clock }); } catch { /* 监听者异常不影响总账 */ }
    }
  }

  nextId(prefix) {
    this._seq += 1;
    return `${prefix}${this._seq}`;
  }

  setClock(t) {
    if (Number.isInteger(t) && t >= this.clock) this.clock = t;
  }

  // ===== 证据摄入 =====

  /** 摄入一条设备事件外层信封 {device,at,boot,index,kind,body}。同代次同 index 去重。 */
  ingestEvent(env) {
    if (!env || typeof env.kind !== 'string') return null;
    const dedupKey = `${env.device}:${env.boot ?? '?'}:${env.index ?? '?'}`;
    if (this.seenEnvelopes.has(dedupKey)) return this.ledger.find((r) => r.dedupKey === dedupKey) ?? null;
    this.seenEnvelopes.add(dedupKey);

    const rec = {
      eid: this.nextId('e'),
      dedupKey,
      kind: 'event',
      eventKind: env.kind,
      source: env.device,
      at: Number.isInteger(env.at) ? env.at : this.clock, // 信封时间（发送/摄入时钟）
      boot: env.boot ?? null,
      index: env.index ?? null,
      body: env.body ?? {},
      ingestedAt: this.clock,
    };
    this.setClock(rec.at);
    this.ledger.push(rec);

    switch (env.kind) {
      case 'seat': this._indexSeat(rec); break;
      case 'wear': this._indexWear(rec); break;
      case 'screen': this._indexScreen(rec); break;
      case 'haptic': this._indexHaptic(rec); break;
      case 'checkpoint': this._indexCheckpoint(rec); break;
      default: break;
    }
    this.emit('evidence', rec);
    return rec;
  }

  /** 服务发出的提示请求（指令元素与目标），是视觉页号关联的锚点来源。 */
  recordAttempt(attempt) {
    const round = this.ensureRound(attempt.roundId, { origin: 'issued' });
    const rec = {
      aid: attempt.aid ?? this.nextId('a'),
      roundId: attempt.roundId,
      segmentId: attempt.segmentId ?? null,
      groupIds: asArray(attempt.groupIds),
      channel: attempt.channel,               // visual | haptic | mixed
      transport: attempt.transport ?? 'device',
      device: attempt.device ?? null,
      target: attempt.target ?? null,         // {panel,page} 或 {band} / {terminal}
      requestId: attempt.requestId ?? null,
      payload: attempt.payload ?? {},         // 携带 round/track 等必要元素
      sentAt: attempt.sentAt ?? this.clock,
      receivedAt: null,
      receiptBoot: null,
      receiptAt: null,
      status: attempt.status ?? 'sent',       // sent | received | failed | blocked | config-only
      error: attempt.error ?? null,
    };
    if (round) {
      round.attempts.push(rec);
      if (rec.channel === 'visual' && rec.target?.panel && rec.target?.page != null) {
        this.pageAnchors.push({
          anchorId: this.nextId('p'),
          roundId: round.id,
          track: rec.payload.track ?? round.track,
          panel: rec.target.panel,
          page: rec.target.page,
          requestId: rec.requestId,
          aid: rec.aid,
          createdAt: rec.sentAt,
        });
      }
    }
    this.ledger.push({
      eid: this.nextId('e'), kind: 'attempt', at: rec.sentAt, source: 'service',
      body: rec,
    });
    this.emit('attempt', rec);
    return rec;
  }

  /** 设备对请求的 received 回执：只证明请求到达设备（接收时间）。 */
  ingestReceipt(receipt, requestMeta = {}) {
    const rec = {
      eid: this.nextId('e'),
      kind: 'receipt',
      source: receipt.device ?? requestMeta.device ?? null,
      at: receipt.at ?? this.clock,
      boot: receipt.boot ?? null,
      requestId: receipt.id ?? requestMeta.requestId ?? null,
      receivedAt: receipt.at ?? this.clock,
      body: receipt,
    };
    this.ledger.push(rec);
    const attempt = this._findAttemptByRequest(rec.requestId);
    if (attempt) {
      attempt.status = 'received';
      attempt.receivedAt = rec.receivedAt;
      attempt.receiptAt = rec.receivedAt;
      attempt.receiptBoot = rec.boot;
    }
    this.emit('receipt', rec);
    return rec;
  }

  recordGap(info) {
    const gap = { gid: this.nextId('g'), at: this.clock, ...info };
    this.gaps.push(gap);
    this.ledger.push({ eid: gap.gid, kind: 'gap', at: this.clock, source: info.device ?? 'bench', body: info });
    this.emit('gap', gap);
    return gap;
  }

  _findAttemptByRequest(requestId) {
    if (!requestId) return null;
    for (const round of this.rounds.values()) {
      const hit = round.attempts.find((a) => a.requestId === requestId);
      if (hit) return hit;
    }
    return null;
  }

  // ===== 来件索引与时间解释 =====

  _indexSeat(rec) {
    const b = rec.body;
    const item = {
      eid: rec.eid, source: rec.source, envelopeAt: rec.at,
      group: b.group, row: b.row,
      from: Number.isFinite(b.arrivedFrom) ? b.arrivedFrom : null,
      to: Number.isFinite(b.arrivedTo) ? b.arrivedTo : null,
      raw: b,
    };
    this.seatRecords.push(item);
    this.emit('seat', item);
  }

  _indexWear(rec) {
    const b = rec.body;
    const item = {
      eid: rec.eid, source: rec.source, envelopeAt: rec.at,
      device: b.device, group: b.group ?? null, stage: b.stage,
      actualAt: Number.isFinite(b.actualAt) ? b.actualAt : rec.at,
      raw: b,
    };
    this.wearRecords.push(item);
    this.emit('wear', item);
  }

  _indexScreen(rec) {
    const b = rec.body;
    const verified = rec.source === 'optical' || b.optical === true;
    const item = {
      eid: rec.eid, source: rec.source, envelopeAt: rec.at,
      panel: b.panel, panelBoot: b.boot ?? null, page: b.page ?? null,
      flashAt: Number.isFinite(b.flashAt) ? b.flashAt : rec.at,
      opticalFlag: b.optical ?? false,
      verified, // 该次报告本身是否来自独立光学端/带光学确认
      round: b.round ?? null,
      track: b.track ?? null,
      raw: b,
    };
    this.screenRecords.push(item);
    if (item.round) this.ensureRound(item.round);
    this.emit('screen', item);
  }

  _indexHaptic(rec) {
    const b = rec.body;
    const item = {
      eid: rec.eid, source: rec.source, envelopeAt: rec.at,
      device: b.device, round: b.round ?? null, track: b.track ?? null,
      mode: b.mode ?? b.pattern ?? null,
      from: Number.isFinite(b.from) ? b.from : null,
      to: Number.isFinite(b.to) ? b.to : null,
      actual: b.actual === true,
      raw: b,
    };
    this.hapticRecords.push(item);
    if (item.round) this.ensureRound(item.round);
    this.emit('haptic', item);
  }

  _indexCheckpoint(rec) {
    const b = rec.body;
    const item = {
      eid: rec.eid, source: rec.source, envelopeAt: rec.at,
      group: b.group, round: b.round ?? null,
      at: Number.isFinite(b.at) ? b.at : rec.at,
      seenBy: b.seenBy ?? null,
      pathSnapshot: null, // 复盘/查询时按到点真实时间做“当时通路”快照
      raw: b,
    };
    this.checkpointRecords.push(item);
    if (item.round) this.ensureRound(item.round);
    this.emit('checkpoint', item);
  }

  // ===== 回合 =====

  /** 证据里首次出现某回合时自动登记（observed），与指导员显式下发的 issued 回合并存。 */
  ensureRound(id, init = {}) {
    if (!id) return null;
    let round = this.rounds.get(id);
    if (!round) {
      round = {
        id,
        origin: init.origin ?? 'observed',
        createdAt: this.clock,
        issuedAt: init.issuedAt ?? null,
        track: init.track ?? 'start',
        requiredElements: init.requiredElements ?? [...REQUIRED_ELEMENTS],
        policy: init.policy ?? this.defaultPolicy(),
        scopeGroups: init.scopeGroups ?? null, // null => 现场全部组
        segments: init.segments ?? [],
        attempts: [],
        status: 'active',
        closedAt: null,
        note: init.note ?? '',
      };
      this.rounds.set(id, round);
      this.emit('round-created', round);
    }
    return round;
  }

  defaultPolicy() {
    return {
      timelyAt: this.params.minimum.timely ?? null,
      deadlineAt: this.params.minimum.delayAllowedUntil ?? null,
    };
  }

  createRound(spec = {}) {
    const id = spec.id ?? `r${this.rounds.size + 1}`;
    if (this.rounds.has(id) && spec.replace !== true) {
      throw new Error(`回合 ${id} 已存在（回合不可覆盖，证据只追加）`);
    }
    const round = this.ensureRound(id, {
      origin: 'issued',
      issuedAt: spec.at ?? this.clock,
      track: spec.track ?? 'start',
      requiredElements: spec.requiredElements ?? [...REQUIRED_ELEMENTS],
      policy: spec.policy ?? this.defaultPolicy(),
      scopeGroups: spec.groups ?? null,
      segments: spec.segments ?? [],
      note: spec.note ?? '',
    });
    round.origin = 'issued';
    round.issuedAt = spec.at ?? this.clock;
    if (spec.title) round.title = spec.title;
    this.emit('round-issued', round);
    return round;
  }

  closeRound(roundId, at = this.clock) {
    const round = this.requireRound(roundId);
    round.status = 'closed';
    round.closedAt = at;
    this.emit('round-closed', round);
    return round;
  }

  requireRound(roundId) {
    const round = this.rounds.get(roundId);
    if (!round) throw new RoundNotFoundError(roundId);
    return round;
  }

  batchGroups(round) {
    if (round.scopeGroups && round.scopeGroups.length) return [...round.scopeGroups];
    return Object.values(this.params.seats).flatMap((z) => z.groups);
  }

  primaryZone(groupId) {
    for (const [zone, cfg] of Object.entries(this.params.seats)) {
      if (cfg.groups.includes(groupId)) return zone;
    }
    return null;
  }

  groupProfile(groupId) {
    return this.params.groupProfile[groupId] ?? 'either';
  }

  // ===== 备用提示资源（唯一一套接收设备，同一时间只能交给一处） =====

  activeAllocation() {
    return [...this.allocations].reverse().find((a) => a.status === 'active') ?? null;
  }

  allocateReserve(spec = {}) {
    const mode = spec.mode;
    if (mode !== 'light' && mode !== 'mixed') {
      throw new Error('备用资源配置模式必须是 light（临时光屏）或 mixed（双方式签到终端）');
    }
    const at = Number.isInteger(spec.at) ? spec.at : this.clock;
    const active = this.activeAllocation();
    if (active && this.params.alternate.excludesSameSlot) {
      throw new AllocationConflictError(
        `备用接收设备已配置给 ${active.mode === 'light' ? '临时光屏' : '双方式终端'}（${active.id}），同一时间只能交给一处；请先释放或改用另一独立边界`,
      );
    }
    const [w0, w1] = this.params.reserve.window;
    if (at < w0 || at > w1) {
      throw new ReserveWindowError(
        `备用资源可用窗口为 [${w0}, ${w1}]，当前时钟 ${at} 不在窗口内`,
      );
    }
    const supports = mode === 'light'
      ? [...this.params.alternate.visualSupports]
      : [...this.params.alternate.mixedSupports];
    const alloc = {
      id: this.nextId('alloc'),
      resource: 'reserve-rx-1',
      count: this.params.reserve.count,
      mode,
      point: spec.point ?? this.params.alternate.point,
      supports,
      roundId: spec.roundId ?? null,
      allocatedAt: at,
      status: 'active',
      note: spec.note ?? '',
    };
    this.allocations.push(alloc);
    this.emit('allocation', alloc);
    return alloc;
  }

  releaseReserve(at = this.clock) {
    const active = this.activeAllocation();
    if (!active) return null;
    active.status = 'released';
    active.releasedAt = at;
    this.emit('allocation-released', active);
    return active;
  }

  /** 两种应急配置的独立已知部分计划（只做规划，不改状态）。 */
  contingencyPlans(roundId = null) {
    const alt = this.params.alternate;
    return {
      roundId,
      resource: { id: 'reserve-rx-1', count: this.params.reserve.count, window: this.params.reserve.window },
      mutex: alt.excludesSameSlot,
      plans: [
        {
          key: 'reserve-light',
          mode: 'light',
          title: '备用资源配置为临时光屏，实际覆盖有视觉条件的座区',
          point: alt.point,
          supports: [...alt.visualSupports],
          coverage: '让备用光屏实际点亮并经独立光学端确认；g1/g2 凭同轮页号关联获得完整视觉提示',
          continueExisting: { haptic: [...this.params.stillValid.haptic] },
          waitReissue: this._hapticMissingGroups(),
          independentSegments: [
            {
              key: 'visual-west',
              channel: 'visual',
              scopeGroups: [...alt.visualSupports],
              zone: alt.point,
              minConditions: [
                '备用光屏完成同轮页号/指令关联（round+track 元素齐全）',
                '独立光学端确认实际亮灭（不能只有老屏自报）',
                '覆盖时刻各组在 west 座区的在场确定性为 certain',
              ],
            },
            {
              key: 'haptic-existing',
              channel: 'haptic',
              scopeGroups: [...this.params.stillValid.haptic],
              zone: this.primaryZone(this.params.stillValid.haptic[0]) ?? 'east',
              minConditions: ['已有腕带处于 wearing 且绑定本组', '收到同轮 track=start 的 actual:true 振动区间'],
            },
            {
              key: 'haptic-reissue',
              channel: 'haptic',
              scopeGroups: [...this._hapticMissingGroups()],
              zone: 'east',
              minConditions: ['未确认腕带先归还/注销', '重新领带并收到 stage=wearing 绑定', '收到同轮 actual:true 振动且在接受窗口内'],
            },
          ],
        },
        {
          key: 'reserve-mixed',
          mode: 'mixed',
          title: '备用资源配置为一组双方式签到终端，补足尚不确定群体的触觉',
          point: alt.point,
          supports: [...alt.mixedSupports],
          coverage: '双方式终端带到 g2/g4；视觉座区只在独立边界内办受限演练，按各自最低条件分别认定',
          independentSegments: [
            {
              key: 'visual-boundary',
              channel: 'visual',
              scopeGroups: (this.params.seats.west?.groups ?? []).filter((g) => !alt.mixedSupports.includes(g)),
              zone: 'west',
              minConditions: [
                '边界旧屏新页切换由独立光学端当场确认（未确认则该独立部分不成立）',
                '同轮页号关联携带 round+track',
                '组在边界可视范围内在场确定',
              ],
              note: '视觉座区只能办独立边界内的已知部分，不借备用资源、不把旧轮公告当本轮',
            },
            {
              key: 'mixed-supplement',
              channel: 'mixed',
              scopeGroups: [...alt.mixedSupports],
              zone: alt.point,
              minConditions: ['双方式终端与组建立 wearing/bound 关联', '同轮提示有实际发出证据（光学亮屏或 actual 振动任一）', '元素含 round+track'],
            },
            {
              key: 'haptic-existing',
              channel: 'haptic',
              scopeGroups: [...this.params.stillValid.haptic],
              zone: this.primaryZone(this.params.stillValid.haptic[0]) ?? 'east',
              minConditions: ['已有有效腕带继续按实有通路收到同轮实振'],
            },
          ],
        },
      ],
    };
  }

  _hapticMissingGroups() {
    // 参数 stillValid 给出交接时仍有效的触觉组；其余 haptic 档案组视为缺失/待重领。
    return (this.params.groupProfile && Object.entries(this.params.groupProfile)
      .filter(([, profile]) => profile === 'haptic')
      .map(([g]) => g))
      .filter((g) => !this.params.stillValid.haptic.includes(g));
  }

  // ===== 几何 / 在场不确定性 =====

  /** 面板可见座区解析：显式 geometry 优先；否则按面板名前缀匹配座区；旧屏/边界屏标记 boundary。 */
  resolvePanel(panel) {
    const explicit = this.params.geometry.panels?.[panel];
    if (explicit) {
      return { panel, coversZones: [...(explicit.coversZones ?? [])], boundary: Boolean(explicit.boundary), label: explicit.label ?? panel };
    }
    const zone = Object.keys(this.params.seats).find((z) => panel === z || panel.startsWith(`${z}-`) || panel.startsWith(z));
    if (zone) {
      return {
        panel,
        coversZones: [zone],
        boundary: panel.includes('old') || panel.includes('boundary') || panel.includes('分界'),
        label: panel,
      };
    }
    return { panel, coversZones: [], boundary: true, label: panel };
  }

  /**
   * 某组在时刻 t 位于 zone 的确定性。
   * 返回 { status: 'certain'|'uncertain'|'absent', basis }
   * 换座记录的到达是区间 [from,to]：t>=to 确定到达；from<=t<to 不确定；t<from 该记录尚未到达。
   * 无任何 seat 记录时回退到 parameters.seats 的计划归属（默认座区）。
   */
  presenceAt(groupId, zone, t) {
    const records = this.seatRecords.filter((r) => r.group === groupId && (r.row === zone || r.row?.startsWith?.(`${zone}-`)));
    if (records.length) {
      let uncertain = false;
      for (const r of records) {
        const f = r.from ?? -Infinity;
        const to = r.to ?? Infinity;
        if (t >= to) return { status: 'certain', basis: `seat ${r.eid}: 到达窗口[${f},${to}]已结束（t=${t}≥${to}）`, record: r };
        if (t >= f && t < to) uncertain = true;
        if (t < f) { /* 这条换座记录的到达还没开始 */ }
      }
      if (uncertain) return { status: 'uncertain', basis: `seat 到达窗口与 t=${t} 重叠，到达时点不确定`, record: records[records.length - 1] };
      // 有该 zone 的记录但所有窗口都在未来：再看是否有指向其他 zone 的更近记录
      return { status: 'absent', basis: `换座记录显示该组在 t=${t} 尚未到达 ${zone}（到达窗口在其后）`, record: records[0] };
    }
    const cfg = this.params.seats[zone];
    if (cfg?.groups.includes(groupId)) {
      return { status: 'certain', basis: `无换座记录，按现场配置默认座区 ${zone} 在场`, default: true };
    }
    return { status: 'absent', basis: `无 ${zone} 座区/换座记录`, default: false };
  }

  /** 腕带/终端在时刻 t 的绑定状态（按 wear 真实时间 actualAt 做点-in-time 解释）。 */
  bindingAt(device, t) {
    const history = this.wearRecords
      .filter((w) => w.device === device)
      .sort((a, b) => a.actualAt - b.actualAt || a.envelopeAt - b.envelopeAt);
    let current = null;
    for (const w of history) {
      if (w.actualAt <= t) current = w;
      else break;
    }
    if (!current) return { bound: false, stage: null, group: null, record: null };
    const stage = current.stage;
    const returned = stage === 'returned' || stage === 'return';
    const confirmed = stage === 'wearing' || stage === 'bound' || stage === 'active';
    return {
      bound: !returned && (confirmed || stage === 'unconfirmed' || stage === 'lent'),
      confirmedWearing: confirmed && !returned,
      pending: !confirmed && !returned,
      returned,
      stage,
      group: current.group,
      record: current,
    };
  }

  latestBandState(device) {
    const history = this.wearRecords.filter((w) => w.device === device).sort((a, b) => b.actualAt - a.actualAt);
    return history[0] ?? null;
  }

  // ===== 提示发生点与关联 =====

  /** 把 screen 来件整理成“提示发生点”列表（每次报告一个时间点，带是否独立证实）。 */
  promptOccurrences() {
    return this.screenRecords.map((s) => ({
      occurrenceId: s.eid,
      panel: s.panel,
      panelBoot: s.panelBoot,
      page: s.page,
      time: s.flashAt,
      source: s.source,
      verified: s.verified,
      corroboratedBy: s.verified ? s.eid : this._opticalCorroboration(s)?.eid ?? null,
      round: s.round,
      eid: s.eid,
    })).sort((a, b) => a.time - b.time);
  }

  _opticalCorroboration(screen) {
    return this.screenRecords.find((o) =>
      o.source === 'optical' && o.panel === screen.panel && o.panelBoot === screen.panelBoot && o.page === screen.page);
  }

  /**
   * 把同一面板代次+页号的自报与光学确认聚合成 DisplayEpisode。
   * 正式资格只承认 confirmed 的 episode；自报时间与光学实际时间分别保留。
   */
  displayEpisodes() {
    const groups = new Map();
    for (const s of this.screenRecords) {
      const key = `${s.panel}|${s.panelBoot}|${s.page}`;
      if (!groups.has(key)) groups.set(key, { key, panel: s.panel, panelBoot: s.panelBoot, page: s.page, claims: [], confirmations: [] });
      const g = groups.get(key);
      if (s.source === 'optical' || s.opticalFlag) g.confirmations.push(s);
      else g.claims.push(s);
    }
    return [...groups.values()].map((g) => {
      const optical = g.confirmations.filter((c) => c.source === 'optical')[0] ?? g.confirmations[0] ?? null;
      const claim = g.claims[0] ?? null;
      const confirmed = Boolean(optical);
      return {
        episodeId: `disp-${g.key}`,
        key: g.key,
        panel: g.panel,
        panelBoot: g.panelBoot,
        page: g.page,
        confirmed,
        claimedFlashAt: claim?.flashAt ?? null,
        confirmedFlashAt: optical?.flashAt ?? null,
        actualTime: confirmed ? optical.flashAt : claim?.flashAt ?? null,
        claimEids: g.claims.map((c) => c.eid),
        confirmationEids: g.confirmations.map((c) => c.eid),
        round: optical?.round ?? claim?.round ?? null,
        track: optical?.track ?? claim?.track ?? null,
        anchor: this.pageAnchors.find((a) => a.panel === g.panel && a.page === g.page) ?? null,
      };
    }).sort((a, b) => (a.actualTime ?? 0) - (b.actualTime ?? 0));
  }

  /** 某回合某组的视觉证据束：episode 必须能通过页锚点或自带 round 关联到本回合。 */
  visualBundlesForRound(round, groupId, zone) {
    const bundles = [];
    for (const ep of this.displayEpisodes()) {
      const anchor = ep.anchor && ep.anchor.roundId === round.id ? ep.anchor : null;
      const selfTagged = ep.round === round.id;
      if (!anchor && !selfTagged) continue;
      const elements = anchor
        ? { round: round.id, track: anchor.track ?? round.track }
        : { round: ep.round, track: ep.track ?? round.track };
      if (!round.requiredElements.every((k) => elements[k] != null && elements[k] !== '')) continue;
      if (elements.track !== round.track && !asArray(round.acceptTracks).includes(elements.track)) continue;

      const geometry = this.resolvePanel(ep.panel);
      const coverZones = zone ? [zone] : geometry.coversZones;
      let presence = null;
      for (const z of coverZones.length ? coverZones : [this.primaryZone(groupId)].filter(Boolean)) {
        const p = this.presenceAt(groupId, z, ep.actualTime ?? 0);
        if (!presence || p.status === 'certain' || (presence.status === 'absent' && p.status !== 'absent')) presence = { ...p, zone: z };
      }
      const attempt = anchor ? round.attempts.find((a) => a.aid === anchor.aid) : null;
      const timeClass = this.classifyTime(ep.confirmedFlashAt ?? ep.claimedFlashAt, round.policy);
      bundles.push({
        channel: 'visual',
        groupId,
        panel: ep.panel,
        page: ep.page,
        episode: ep,
        elements,
        actualEmission: {
          confirmed: ep.confirmed,
          claimedAt: ep.claimedFlashAt,
          confirmedAt: ep.confirmedFlashAt,
          decisiveAt: ep.confirmedFlashAt ?? ep.claimedFlashAt,
          sourceEids: [...ep.claimEids, ...ep.confirmationEids],
        },
        receive: attempt ? { requestId: attempt.requestId, sentAt: attempt.sentAt, receivedAt: attempt.receivedAt, boot: attempt.receiptBoot } : null,
        segmentId: attempt?.segmentId ?? null,
        presence,
        timeClass,
        complete: ep.confirmed && presence?.status === 'certain' && timeClass !== 'expired',
        missing: [
          ...(!ep.confirmed ? ['optical-confirmation'] : []),
          ...(presence?.status === 'uncertain' ? ['presence-uncertain'] : []),
          ...(presence?.status === 'absent' ? ['outside-coverage'] : []),
          ...(timeClass === 'expired' ? ['outside-accept-window'] : []),
        ],
      });
    }
    return bundles;
  }

  /** 某回合某组的触觉/双方式终端证据束（按尝试路由与终端编号推断通道，避免重复计数）。 */
  hapticBundlesForRound(round, groupId) {
    const bundles = [];
    for (const h of this.hapticRecords) {
      if (h.round !== round.id) continue;
      if (h.track && round.track && h.track !== round.track && !asArray(round.acceptTracks).includes(h.track)) continue;
      const binding = this.bindingAt(h.device, h.from ?? h.envelopeAt);
      if (!binding.record || binding.group !== groupId) continue;
      const attempt = round.attempts.find((a) =>
        (a.target?.band === h.device || a.target?.terminal === h.device || a.device === h.device) &&
        (a.channel === 'haptic' || a.channel === 'mixed'));
      const channel = attempt?.channel ?? (String(h.device).startsWith('mx-') ? 'mixed' : 'haptic');
      const timeClass = this.classifyTime(h.from, round.policy);
      const elementsOk = h.round === round.id && Boolean(h.track || round.track);
      bundles.push({
        channel,
        groupId,
        device: h.device,
        mode: h.mode,
        interval: { from: h.from, to: h.to },
        elements: { round: h.round, track: h.track ?? round.track, mode: h.mode },
        actualEmission: { confirmed: h.actual, decisiveAt: h.from, to: h.to, sourceEids: [h.eid] },
        binding: { ...binding, effectiveAt: binding.record?.actualAt },
        receive: attempt ? { requestId: attempt.requestId, sentAt: attempt.sentAt, receivedAt: attempt.receivedAt, boot: attempt.receiptBoot } : null,
        segmentId: attempt?.segmentId ?? null,
        presence: { status: binding.confirmedWearing ? 'certain' : 'uncertain', basis: `终端 ${h.device} 绑定在 ${groupId}（${binding.stage}）` },
        timeClass,
        complete: h.actual && binding.confirmedWearing && elementsOk && timeClass !== 'expired',
        missing: [
          ...(!h.actual ? ['actual-vibration'] : []),
          ...(!binding.confirmedWearing ? ['wear-confirmed'] : []),
          ...(!elementsOk ? ['required-elements'] : []),
          ...(timeClass === 'expired' ? ['outside-accept-window'] : []),
        ],
      });
    }
    return bundles;
  }

  classifyTime(t, policy) {
    if (t == null) return 'unknown';
    if (policy?.deadlineAt != null && t > policy.deadlineAt) return 'expired';
    if (policy?.timelyAt != null && t <= policy.timelyAt) return 'timely';
    if (policy?.deadlineAt != null && t <= policy.deadlineAt) return 'late';
    return 'timely';
  }

  _pathSummary(b) {
    return {
      channel: b.channel,
      segmentId: b.segmentId ?? null,
      target: b.panel ? { panel: b.panel, page: b.page } : { device: b.device },
      decisiveAt: b.actualEmission?.decisiveAt ?? null,
      timeClass: b.timeClass,
      receiveAt: b.receive?.receivedAt ?? null,
    };
  }

  checkpointsFor(roundId, groupId) {
    return this.checkpointRecords.filter((c) => c.round === roundId && c.group === groupId)
      .map((c) => ({ ...c, timeClass: this.classifyTime(c.at, this.rounds.get(roundId)?.policy ?? this.defaultPolicy()) }));
  }

  /**
   * 到点记录的“当时提示通路”快照：只取真实时间 ≤ 到点时间的证据/尝试，
   * 保证断线补读回来的到点记录保留它发生时采用的通路，而不是被恢复后的新证据改写。
   */
  pathSnapshot(roundId, groupId, at) {
    const round = this.rounds.get(roundId);
    const channels = [];
    if (round) {
      for (const a of round.attempts.filter((x) => x.groupIds.includes(groupId))) {
        const ev = this._attemptEvidenceAt(a, at);
        channels.push({
          channel: a.channel, segmentId: a.segmentId, device: a.device, target: a.target,
          sentAt: a.sentAt, receivedAt: a.receivedAt,
          evidenceByAt: ev,
          stateAtCheckpoint: ev.length ? 'emitted-evidence-seen' : (a.receivedAt != null && a.receivedAt <= at ? 'request-received-only' : 'not-yet'),
        });
      }
    }
    const alloc = [...this.allocations].reverse().find((x) => x.allocatedAt <= at && (x.status === 'active' || x.releasedAt > at));
    return {
      at,
      roundId,
      groupId,
      allocation: alloc ? { id: alloc.id, mode: alloc.mode, point: alloc.point, supports: alloc.supports } : null,
      channels,
      principle: '到点证明不替代中途可达性；本快照按到点真实时间保留当时通路',
    };
  }

  _attemptEvidenceAt(attempt, at) {
    const out = [];
    if (attempt.channel === 'visual' && attempt.target?.panel) {
      for (const ep of this.displayEpisodes()) {
        if (ep.panel === attempt.target.panel && ep.page === attempt.target.page && (ep.confirmedFlashAt ?? ep.claimedFlashAt ?? Infinity) <= at) {
          out.push({ kind: 'display', time: ep.confirmedFlashAt ?? ep.claimedFlashAt, confirmed: ep.confirmed, eids: [...ep.claimEids, ...ep.confirmationEids] });
        }
      }
    }
    if ((attempt.channel === 'haptic' || attempt.channel === 'mixed')) {
      const device = attempt.target?.band ?? attempt.target?.terminal ?? attempt.device;
      for (const h of this.hapticRecords.filter((x) => x.device === device && x.round === attempt.roundId)) {
        if ((h.from ?? Infinity) <= at) out.push({ kind: 'haptic', time: h.from, actual: h.actual, interval: [h.from, h.to], eid: h.eid });
      }
    }
    return out;
  }

  // ===== 组级评估 / 名册 =====

  segmentForGroup(round, groupId) {
    return round.segments.find((s) => s.scopeGroups.includes(groupId)) ?? null;
  }

  /** 评估某回合某组的完整接收状态（正式复盘的唯一判定入口）。带重入保护：
   *  离开溯源会跨回合调用评估，防止 r1↔r2 互相溯源导致无限递归。 */
  evaluateGroup(roundId, groupId, asOf = this.clock) {
    this._evalStack ??= new Set();
    const key = `${roundId}::${groupId}::${asOf}`;
    if (this._evalStack.has(key)) {
      return { qualified: false, mode: null, timeClass: null, completeBundles: [], provenance: [] };
    }
    this._evalStack.add(key);
    try {
      return this._evaluateGroup(roundId, groupId, asOf);
    } finally {
      this._evalStack.delete(key);
    }
  }

  _evaluateGroup(roundId, groupId, asOf = this.clock) {
    const round = this.rounds.get(roundId) ?? this.ensureRound(roundId);
    const segment = this.segmentForGroup(round, groupId);
    const profile = this.groupProfile(groupId);
    const zone = segment?.zone ?? this.primaryZone(groupId);

    const bundles = [
      ...this.visualBundlesForRound(round, groupId, segment?.channel === 'visual' ? segment.zone : null),
      ...this.hapticBundlesForRound(round, groupId),
    ].filter((b) => {
      const t = b.actualEmission.decisiveAt;
      return t == null || t <= asOf;
    });

    const completeBundles = bundles.filter((b) => b.complete);
    const timeRank = (b) => (b.timeClass === 'timely' ? 0 : 1);
    const best = completeBundles.sort((a, b2) => timeRank(a) - timeRank(b2))[0] ?? null;
    // 主通路优先取该组所属分段自己的证据束（复盘按独立分段认定）；
    // 其它物理可见/可感知的合格通路保留在 completePaths 中，不丢证据。
    const assignedComplete = completeBundles.filter((b) => segment?.id && b.segmentId === segment.id);
    const primary = (assignedComplete.sort((a, b2) => timeRank(a) - timeRank(b2))[0]) ?? best;

    const arrivals = this.checkpointsFor(roundId, groupId).filter((c) => c.at <= asOf)
      .map((c) => ({ ...c, pathSnapshot: this.pathSnapshot(roundId, groupId, c.at) }));

    // 离开/归还溯源：该组相关腕带最近状态为 returned，且之后没有重新佩戴。
    const bandDevices = new Set([
      ...this.wearRecords.filter((w) => w.group === groupId).map((w) => w.device),
      ...round.attempts.flatMap((a) => (a.groupIds.includes(groupId) && a.target?.band ? [a.target.band] : [])),
    ]);
    const bandProvenance = [...bandDevices].map((device) => ({ device, latest: this.latestBandState(device), bindingAtNow: this.bindingAt(device, asOf) }));
    const returnedBands = bandProvenance.filter((b) => b.bindingAtNow.returned);

    const seatHere = zone ? this.presenceAt(groupId, zone, asOf) : null;
    const result = {
      roundId,
      group: groupId,
      profile,
      zone,
      segmentId: segment?.id ?? null,
      segmentLabel: segment?.label ?? segment?.key ?? null,
      state: 'not-covered',
      verdict: 'not-reached',
      mode: primary?.channel ?? null,
      timeClass: primary?.timeClass ?? null,
      bestTimeClass: best?.timeClass ?? null,
      primaryPath: primary ? this._pathSummary(primary) : null,
      completePaths: completeBundles.map((b) => this._pathSummary(b)),
      qualified: false,
      provisional: false,
      bundles,
      completeBundles: completeBundles.map((b) => ({
        channel: b.channel, segmentId: b.segmentId,
        target: b.panel ? { panel: b.panel, page: b.page } : { device: b.device },
        decisiveAt: b.actualEmission.decisiveAt, timeClass: b.timeClass, missing: b.missing,
      })),
      arrivalOnly: arrivals.length > 0 && !completeBundles.length,
      arrivals,
      presenceNow: seatHere,
      bandProvenance,
      returnedBands: returnedBands.map((b) => ({ device: b.device, returnedAt: b.latest?.actualAt, eid: b.latest?.eid })),
      awaiting: null,
      departed: false,
      provenance: [],
      reasons: [],
    };

    if (primary) {
      result.qualified = true;
      result.state = 'complete';
      result.verdict = primary.timeClass === 'late' ? 'confirmed-late' : 'confirmed';
      result.mode = primary.channel;
      result.timeClass = primary.timeClass;
      return result;
    }

    // 不确定但接近：有证据束只差确定性条件
    const provisional = bundles.find((b) => b.missing.includes('presence-uncertain') ||
      (b.channel === 'visual' && !b.actualEmission.confirmed && b.receive) ||
      (b.channel !== 'visual' && !b.actualEmission.confirmed));
    if (provisional) {
      result.provisional = true;
      result.state = 'provisional';
      result.verdict = 'provisional';
      result.mode = provisional.channel;
      result.reasons = [...new Set(provisional.missing)];
    }

    // 等待确认：找该组本回合的尝试链，定位“卡在哪一种确认”
    const attempts = round.attempts.filter((a) => a.groupIds.includes(groupId));
    result.awaiting = this._awaitingState(round, groupId, attempts, bundles);

    // 先前离开者：腕带已归还且无重绑，或座区记录显示离开已知座区
    const lastSeat = [...this.seatRecords].filter((r) => r.group === groupId).sort((a, b2) => b2.envelopeAt - a.envelopeAt)[0] ?? null;
    const leftSeat = lastSeat && (lastSeat.row === 'exit' || lastSeat.row === 'lobby' || /离开|出口|大厅/.test(lastSeat.row));
    if (returnedBands.length || leftSeat) {
      result.departed = true;
      if (!result.awaiting) {
        result.state = 'departed';
        result.verdict = 'departed';
      }
      result.provenance = [
        ...returnedBands.map((b) => ({
          kind: 'wristband-return', device: b.device, at: b.latest?.actualAt, eid: b.latest?.eid,
          from: '腕带归还来件（wear stage=returned）',
        })),
        ...(leftSeat ? [{ kind: 'seat-change', row: lastSeat.row, window: [lastSeat.from, lastSeat.to], eid: lastSeat.eid, from: '座区登记换座/离开记录' }] : []),
        ...this._lastQualifiedProvenance(groupId, round.id),
      ];
    }

    if (!result.awaiting && !result.departed && !result.provisional) {
      result.reasons = this._coverageReasons(round, groupId, bundles, attempts);
      result.state = 'not-covered';
      result.verdict = 'not-reached';
    } else if (result.awaiting && result.state !== 'departed') {
      result.state = 'awaiting-confirmation';
      result.verdict = 'awaiting';
    }
    return result;
  }

  _awaitingState(round, groupId, attempts, bundles) {
    // 从最近的尝试往前看：重新领带/补发会产生新尝试，旧的 blocked 不应再主导等待状态。
    for (let idx = attempts.length - 1; idx >= 0; idx -= 1) {
      const a = attempts[idx];
      if (a.status === 'blocked') {
        // 该 blocked 之后若还有尝试（例如重新领带后的补发），交给更晚的通路判断。
        if (idx < attempts.length - 1) continue;
        return { channel: a.channel, kind: 'blocked', detail: a.error ?? '目标终端未就绪', target: a.target, at: a.sentAt };
      }
      if (a.status === 'failed') {
        return { channel: a.channel, kind: 'dispatch-failed', detail: a.error ?? '请求未送达设备', target: a.target, at: a.sentAt };
      }
      if (a.channel === 'visual') {
        const ep = this.displayEpisodes().find((e) => e.panel === a.target?.panel && e.page === a.target?.page && e.anchor?.roundId === round.id);
        if (a.status === 'config-only') {
          return { channel: 'visual', kind: 'terminal-evidence', detail: '备用光屏已配置，等待实际亮屏与光学确认', target: a.target, at: a.sentAt };
        }
        if (a.receivedAt == null) return { channel: 'visual', kind: 'receipt', detail: '提示请求尚未收到设备回执', target: a.target, at: a.sentAt };
        if (!ep) return { channel: 'visual', kind: 'optical-confirmation', detail: `老屏已收请求（${a.receivedAt}），但未见同页显示/光学确认`, receivedAt: a.receivedAt, target: a.target };
        if (!ep.confirmed) return { channel: 'visual', kind: 'optical-confirmation', detail: '有屏端自报但独立光学端尚未确认实际亮灭/切页', claimedAt: ep.claimedFlashAt, receivedAt: a.receivedAt, target: a.target };
      }
      if (a.channel === 'haptic' || a.channel === 'mixed') {
        const band = a.target?.band ?? a.target?.terminal ?? a.device;
        const binding = band ? this.bindingAt(band, this.clock) : null;
        if (binding && !binding.confirmedWearing) {
          return { channel: a.channel, kind: 'wear-confirm', detail: `终端 ${band} 绑定状态为 ${binding.stage ?? '未知'}，需重新领带并确认佩戴`, device: band, target: a.target, at: a.sentAt };
        }
        const hv = this.hapticRecords.filter((h) => h.device === band && h.round === round.id).at(-1);
        if (a.receivedAt == null && a.status !== 'config-only') {
          return { channel: a.channel, kind: 'receipt', detail: '振动指令已发，等待设备接收回执', device: band, at: a.sentAt };
        }
        if (!hv) return { channel: a.channel, kind: 'actual-vibration', detail: `已接收指令（${a.receivedAt ?? '配置'}），等待本轮 actual:true 振动区间`, device: band, receivedAt: a.receivedAt };
        if (!hv.actual) return { channel: a.channel, kind: 'actual-vibration', detail: '有振动报告但 actual 不为 true（不能算实发）', device: band };
      }
    }
    // 没有显式尝试，但存在未完成的证据束
    const weak = bundles.find((b) => !b.complete);
    if (weak) {
      const rawMiss = weak.missing[0] ?? 'evidence-gap';
      const kindMap = { 'wear-confirmed': 'wear-confirm', 'presence-uncertain': 'presence-uncertain', 'outside-coverage': 'coverage', 'outside-accept-window': 'accept-window' };
      const miss = kindMap[rawMiss] ?? rawMiss;
      return { channel: weak.channel, kind: miss, detail: `证据不足：${rawMiss}`, target: weak.panel ? { panel: weak.panel, page: weak.page } : { band: weak.device } };
    }
    return null;
  }

  _coverageReasons(round, groupId, bundles, attempts) {
    const reasons = [];
    if (!attempts.length) reasons.push('本回合没有向该组派发过提示通路');
    if (!bundles.length) {
      reasons.push('没有任何可关联到本回合的实际发出证据（received 不等于发出）');
    }
    for (const b of bundles) reasons.push(...b.missing.map((m) => `${b.channel}:${m}`));
    const profile = this.groupProfile(groupId);
    if (profile === 'haptic') {
      const bands = this.wearRecords.filter((w) => w.group === groupId);
      if (!bands.length) reasons.push('该触觉组没有任何腕带绑定记录');
      else if (!bands.some((w) => this.bindingAt(w.device, this.clock).confirmedWearing)) reasons.push('腕带均未处于确认佩戴状态（出借 unconfirmed/已归还）');
    }
    if (profile === 'visual') reasons.push('该组为纯视觉组，需要光学确认的同轮屏幕提示');
    return [...new Set(reasons)];
  }

  _lastQualifiedProvenance(groupId, currentRoundId) {
    const out = [];
    for (const round of this.rounds.values()) {
      if (round.id === currentRoundId) continue;
      const ev = this.evaluateGroup(round.id, groupId, this.clock);
      if (ev.qualified) {
        out.push({ kind: 'prior-round-qualified', roundId: round.id, mode: ev.mode, at: ev.completeBundles[0]?.decisiveAt, eids: ev.completeBundles.map((b) => b.decisiveAt), from: `先前回合 ${round.id} 的完整证据链` });
      }
    }
    return out;
  }

  getRoster(roundId, asOf = this.clock) {
    const round = this.requireRound(roundId);
    return this.batchGroups(round).map((g) => this.evaluateGroup(roundId, g, asOf));
  }

  /** 交接基线：当前证据下仍有效的通道覆盖（应对照 parameters.stillValid）。 */
  currentValidCoverage(asOf = this.clock) {
    const haptic = new Set();
    const visual = new Set();
    for (const round of this.rounds.values()) {
      for (const g of this.batchGroups(round)) {
        const ev = this.evaluateGroup(round.id, g, asOf);
        if (ev.qualified && ev.timeClass !== 'expired') {
          if (ev.mode === 'visual') visual.add(g);
          else haptic.add(g);
        }
      }
    }
    return { haptic: [...haptic].sort(), visual: [...visual].sort() };
  }

  // ===== 换座连续性分析 =====

  /**
   * 针对一次/多次换座记录，识别各组对“前后两种提示”的可见性与连续覆盖。
   * episodes 缺省取全部 screen 提示发生点（含自报与光学确认两个时间点）。
   */
  seatContinuity(groupId = null) {
    const groups = groupId ? [groupId] : [...new Set(this.seatRecords.map((r) => r.group))];
    const occurrences = this.promptOccurrences();
    return groups.map((g) => {
      const rows = occurrences.map((occ) => {
        const geometry = this.resolvePanel(occ.panel);
        const zones = geometry.coversZones.length ? geometry.coversZones : [this.primaryZone(g)].filter(Boolean);
        let presence = { status: 'absent', basis: '无匹配座区' };
        for (const z of zones) {
          const p = this.presenceAt(g, z, occ.time);
          if (p.status === 'certain') { presence = { ...p, zone: z }; break; }
          if (p.status === 'uncertain' && presence.status !== 'certain') presence = { ...p, zone: z };
        }
        let view;
        if (!occ.verified) view = 'prompt-unverified';
        else if (presence.status === 'certain') view = 'seen-certain';
        else if (presence.status === 'uncertain') view = 'possible-uncertain';
        else view = 'not-seen';
        return { occurrenceId: occ.occurrenceId, panel: occ.panel, time: occ.time, source: occ.source, verified: occ.verified, presence, view };
      });
      const certainSeen = rows.filter((r) => r.view === 'seen-certain');
      const first = rows[0];
      const second = rows[1] ?? null;
      let pattern = 'single';
      let continuous = null;
      const gaps = [];
      if (rows.length >= 2) {
        const before = rows[0];
        const after = rows[rows.length - 1];
        const beforeOk = before.view === 'seen-certain';
        const afterOk = after.view === 'seen-certain';
        if (beforeOk && afterOk) { pattern = 'both-certain'; continuous = true; }
        else if (!beforeOk && afterOk) { pattern = 'only-later-certain'; continuous = false; }
        else if (beforeOk && !afterOk) { pattern = 'only-earlier-certain'; continuous = false; }
        else { pattern = 'neither-certain'; continuous = false; }
        // 换座不确定窗口落在相邻提示之间 => 连续覆盖缺口
        for (const sr of this.seatRecords.filter((r) => r.group === g)) {
          if (sr.from != null && sr.to != null && sr.from < after.time && sr.to > before.time) {
            gaps.push({
              from: Math.max(sr.from, before.time),
              to: Math.min(sr.to, after.time),
              window: [sr.from, sr.to],
              eid: sr.eid,
              reason: `换座到达不确定窗口[${sr.from},${sr.to}]跨越提示时段[${before.time},${after.time}]，无法保证连续在场`,
            });
          }
        }
        if (!before.verified) gaps.push({ between: [before.time, after.time], reason: `前一提示（t=${before.time}）仅有屏端自报、无独立光学证实，不能计为实际可见提示` });
      }
      return {
        group: g,
        seatRecords: this.seatRecords.filter((r) => r.group === g),
        rows,
        pattern,
        continuousCoverage: continuous,
        certainlySaw: certainSeen.map((r) => ({ panel: r.panel, time: r.time })),
        gaps,
        summary: this._continuitySummary(g, rows, pattern, gaps),
      };
    });
  }

  _continuitySummary(g, rows, pattern, gaps) {
    const byTime = rows.map((r) => `t=${r.time} ${r.panel}(${r.source}${r.verified ? '/光学证实' : '/未证实'})→${r.view}`).join('；');
    const map = {
      'both-certain': `${g} 对前后提示均有确定在场且提示经证实，具备连续覆盖。`,
      'only-later-certain': `${g} 只能确定看到后一段提示；前一段发生在换座到达窗口之前/当时且本身证据不足，存在连续覆盖缺口。`,
      'only-earlier-certain': `${g} 只能确定看到前一段提示，后一段时已不在覆盖座区或证据不足。`,
      'neither-certain': `${g} 对前后提示都无法形成确定感知证据。`,
      single: `${g} 只有一段提示发生点可分析：${byTime}。`,
    };
    return `${map[pattern] ?? ''} ${byTime}${gaps.length ? `；缺口：${gaps.map((x) => x.reason).join('；')}` : ''}`.trim();
  }

  // ===== 复盘报告 =====

  buildDebrief(roundId) {
    const round = this.requireRound(roundId);
    const roster = this.getRoster(roundId);
    const reports = this.seatContinuity();
    const continuityByGroup = new Map(reports.map((r) => [r.group, r]));

    const segments = round.segments.map((seg) => {
      const groups = roster.filter((r) => r.segmentId === seg.id);
      const checks = (seg.minConditions ?? []).map((text, i) => ({
        index: i, text, met: this._minConditionMet(seg, groups, i),
      }));
      return {
        id: seg.id, key: seg.key ?? seg.id, label: seg.label ?? seg.key ?? seg.id,
        channel: seg.channel, zone: seg.zone ?? null, scopeGroups: seg.scopeGroups,
        independent: seg.independent !== false,
        minConditions: checks,
        groups: groups.map((g) => ({ group: g.group, state: g.state, verdict: g.verdict, mode: g.mode, qualified: g.qualified })),
      };
    });

    const report = {
      roundId,
      round: {
        id: round.id, origin: round.origin, track: round.track,
        issuedAt: round.issuedAt, createdAt: round.createdAt, status: round.status,
        policy: round.policy, requiredElements: round.requiredElements,
      },
      generatedAt: this.clock,
      summary: {
        total: roster.length,
        complete: roster.filter((r) => r.qualified).length,
        confirmedTimely: roster.filter((r) => r.qualified && r.timeClass === 'timely').length,
        confirmedLate: roster.filter((r) => r.qualified && r.timeClass === 'late').length,
        provisional: roster.filter((r) => r.provisional).length,
        awaiting: roster.filter((r) => r.state === 'awaiting-confirmation').length,
        departed: roster.filter((r) => r.departed).length,
        notReached: roster.filter((r) => r.state === 'not-covered').length,
      },
      groups: roster.map((r) => ({
        ...r,
        continuity: continuityByGroup.get(r.group) ? {
          pattern: continuityByGroup.get(r.group).pattern,
          continuousCoverage: continuityByGroup.get(r.group).continuousCoverage,
          gaps: continuityByGroup.get(r.group).gaps,
        } : null,
      })),
      segments,
      allocations: this.allocations.map((a) => ({ ...a })),
      rule: 'received 只证明接到请求；光学确认/实振才证明实际发出；seat 不确定窗口解释人所在区域；到点证明不替代中途可达性。',
    };
    this.debrefs.set(roundId, report);
    this.emit('debrief', report);
    return report;
  }

  _minConditionMet(seg, groups, index) {
    // 最低条件清单按通道做可核验判定；文本条件与证据束缺口对应。
    const qualified = groups.filter((g) => g.qualified);
    if (index === 0 && seg.channel === 'visual') {
      return groups.some((g) => g.bundles?.some?.((b) => b.channel === 'visual' && b.actualEmission.confirmed && b.elements?.round));
    }
    if (seg.channel === 'haptic' || seg.channel === 'mixed') {
      return groups.every((g) => g.qualified) && groups.length > 0;
    }
    return qualified.length === groups.length && groups.length > 0;
  }

  latestDebrief(roundId) {
    return this.debrefs.get(roundId) ?? null;
  }

  // ===== 快照（给 HTTP/CLI） =====

  snapshot() {
    return {
      clock: this.clock,
      params: this.params,
      rounds: [...this.rounds.values()].map((r) => ({
        id: r.id, origin: r.origin, track: r.track, issuedAt: r.issuedAt,
        status: r.status, policy: r.policy, scopeGroups: r.scopeGroups,
        segments: r.segments, attempts: r.attempts.map((a) => ({ ...a })),
      })),
      allocations: this.allocations,
      activeAllocation: this.activeAllocation(),
      wristbands: [...new Set(this.wearRecords.map((w) => w.device))].map((device) => ({
        device,
        ...this.latestBandState(device),
        binding: this.bindingAt(device, this.clock),
      })),
      seatRecords: this.seatRecords,
      screenRecords: this.screenRecords,
      displayEpisodes: this.displayEpisodes(),
      hapticRecords: this.hapticRecords,
      checkpointRecords: this.checkpointRecords,
      gaps: this.gaps,
      ledgerCount: this.ledger.length,
      validCoverage: this.currentValidCoverage(),
      continuity: this.seatContinuity(),
    };
  }
}

// ---------- 中文复盘文本 ----------

export function formatDebrief(report) {
  const lines = [];
  lines.push(`===== 演练复盘 ${report.roundId}（时钟 ${report.generatedAt}）=====`);
  lines.push(`汇总：完整认定 ${report.summary.complete}/${report.summary.total}（及时 ${report.summary.confirmedTimely}，延迟接受 ${report.summary.confirmedLate}）；待确认 ${report.summary.awaiting}；临时/不确定 ${report.summary.provisional}；离开 ${report.summary.departed}；未达 ${report.summary.notReached}`);
  for (const g of report.groups) {
    const mode = g.mode ? `通路=${g.mode}` : '无合格通路';
    const t = g.timeClass ? `时序=${g.timeClass}` : '';
    lines.push(`- [${g.verdict}] ${g.group}（档案=${g.profile}，座区=${g.zone ?? '?'}，分段=${g.segmentId ?? '—'}）${mode} ${t}`);
    for (const b of g.completeBundles) {
      lines.push(`    合格证据束: ${b.channel} @${b.decisiveAt} ${b.timeClass}（${b.missing.length ? `缺口=${b.missing.join(',')}` : '元素/实发/在场齐全'}）`);
    }
    for (const a of g.arrivals) {
      lines.push(`    到点登记: ${a.group} ${a.round} at=${a.at}（${a.timeClass}，seenBy=${a.seenBy ?? '?'}）——仅证明到达`);
      if (a.pathSnapshot?.channels?.length) {
        for (const ch of a.pathSnapshot.channels) {
          lines.push(`      当时通路快照: ${ch.channel} ${JSON.stringify(ch.target ?? {})} 接收=${ch.receivedAt ?? '—'} 状态=${ch.stateAtCheckpoint}`);
        }
      }
    }
    if (g.awaiting) lines.push(`    等待确认: ${g.awaiting.channel}/${g.awaiting.kind} — ${g.awaiting.detail}`);
    if (g.departed) lines.push(`    先前离开溯源: ${g.provenance.map((p) => `${p.kind}@${p.at ?? '?'}`).join('；') || '无'}`);
    if (g.reasons?.length) lines.push(`    未认定原因: ${g.reasons.join('；')}`);
    if (g.continuity?.gaps?.length) lines.push(`    换座连续覆盖: ${g.continuity.pattern}；缺口 ${g.continuity.gaps.length} 处`);
  }
  if (report.segments.length) {
    lines.push('--- 独立分段最低条件 ---');
    for (const seg of report.segments) {
      lines.push(`* ${seg.id} [${seg.channel}] 范围=${seg.scopeGroups.join(',')}`);
      for (const c of seg.minConditions) lines.push(`    ${c.met ? '✓' : '✗'} ${c.text}`);
    }
  }
  lines.push('规则：' + report.rule);
  return lines.join('\n');
}
