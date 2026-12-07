// 合成终端协议适配：严格按 docs/terminals.md 的三种成帧与控制端 JSON 行。
// 只连接本机 127.0.0.1 的模拟灯屏/光学端/触觉网关/座区登记/到点端与现场控制端。
import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { pack, unpack } from '../tools/fixture.mjs';

const HOST = '127.0.0.1';
const REQUEST_TIMEOUT_MS = 2500;

let clientSeq = 0;
export function newRequestId(prefix = 'req') {
  clientSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${clientSeq}`;
}

/**
 * 单个设备端点客户端。
 * - line / binary：TCP，自动重连，hello 后按 boot/after 补读；
 * - udp：一个报文一条 JSON，周期性重发 listen 以在 isolate/resume 后重新注册推送。
 * 所有设备事件信封（实时推送或 read 回读）都交给 onEvent；同代次同 index 由引擎去重。
 */
export class DeviceClient {
  constructor({ id, mode, port, host = HOST, onEvent, onGap, onStatus }) {
    this.id = id;
    this.mode = mode;
    this.port = port;
    this.host = host;
    this.onEvent = onEvent ?? (() => {});
    this.onGap = onGap ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.socket = null;
    this.connected = false;
    this.ready = false;
    this.stopping = false;
    this.boot = null;
    this.lastIndex = 0;
    this.pending = new Map();
    this.reconnectTimer = null;
    this.listenTimer = null;
    this.tcpGeneration = 0;
    this.reconnectDelay = 200;
    this._messageHandler = (msg) => this._handleMessage(msg);
  }

  async start() {
    if (this.mode === 'udp') return this._startUdp();
    return this._startTcp();
  }

  async _startTcp() {
    const generation = ++this.tcpGeneration;
    const socket = createConnection({ port: this.port, host: this.host });
    this.socket = socket;
    socket.on('error', () => { /* close 事件会驱动重连 */ });
    socket.on('close', () => {
      if (generation !== this.tcpGeneration) return; // 旧代次套接字的延迟关闭，忽略
      this.connected = false;
      this.ready = false;
      this.onStatus({ device: this.id, connected: false });
      this._rejectAllPending(new Error(`设备 ${this.id} 连接关闭`));
      if (!this.stopping) this._scheduleReconnect();
    });
    const feed = unpack(this.mode, (item) => this._messageHandler(item));
    socket.on('data', (chunk) => {
      try { feed(chunk); } catch { socket.destroy(); }
    });
    await once(socket, 'connect');
    this.connected = true;
    this.onStatus({ device: this.id, connected: true });
    await this._hello();
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping) return;
      try {
        await this._startTcp();
      } catch {
        this._scheduleReconnect();
      }
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 2000);
  }

  async _startUdp() {
    const socket = createSocket('udp4');
    this.socket = socket;
    socket.on('message', (data, addr) => {
      if (addr.address !== this.host) return;
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      this._messageHandler(msg);
    });
    socket.on('error', () => {});
    // UDP 无需 connect；发送即绑定临时端口。
    this.connected = true;
    this.onStatus({ device: this.id, connected: true });
    await this._listen();
    this.listenTimer = setInterval(() => { if (!this.stopping) this._listen().catch(() => {}); }, 1500);
    this.listenTimer.unref?.();
  }

  _write(object) {
    const buffer = pack(this.mode, object);
    if (this.mode === 'udp') this.socket.send(buffer, this.port, this.host);
    else this.socket.write(buffer);
  }

  async _hello() {
    const reply = await this.call({ op: 'hello', id: newRequestId('hello') }, { timeout: 2000 });
    this.boot = reply.boot ?? this.boot;
    this.ready = true;
    this.reconnectDelay = 200;
    this.onStatus({ device: this.id, connected: true, boot: this.boot, hello: true });
    await this.backfill();
  }

  async _listen() {
    const reply = await this.call({ op: 'listen', id: newRequestId('listen') }, { timeout: 1500 });
    this.boot = reply.boot ?? this.boot;
    this.ready = true;
    this.onStatus({ device: this.id, connected: true, boot: this.boot, hello: true });
  }

  /** 按当前代次读回剩余事件；gap=true 或跨 boot 时如实上报缺口，绝不跨代次解释。 */
  async backfill() {
    try {
      const reply = await this.call(
        { op: 'read', id: newRequestId('read'), boot: this.boot ?? undefined, after: this.lastIndex },
        { timeout: 2000 },
      );
      if (reply.gap) {
        this.onGap({ device: this.id, boot: this.boot, after: this.lastIndex, reason: 'history-gap' });
      }
      for (const ev of reply.events ?? []) {
        this.lastIndex = Math.max(this.lastIndex, ev.index ?? 0);
        this.onEvent(ev);
      }
      return reply;
    } catch (err) {
      this.onGap({ device: this.id, reason: 'backfill-failed', error: String(err.message ?? err) });
      return null;
    }
  }

  /** 显式重新同步（断线恢复后由服务调用）。 */
  async sync() {
    if (this.mode === 'udp') return this._listen();
    if (!this.connected) {
      if (this.reconnectTimer) {
        await new Promise((r) => setTimeout(r, 30));
      }
      return;
    }
    return this.backfill();
  }

  /** 发送带 id 的请求并等待同 id 回应（received/history/...）。 */
  call(payload, { timeout = REQUEST_TIMEOUT_MS } = {}) {
    const id = payload.id ?? newRequestId('req');
    payload.id = id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`设备 ${this.id} 请求 ${id} 超时`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAllPending(error) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(error);
      this.pending.delete(id);
    }
  }

  _handleMessage(msg) {
    if (msg && typeof msg.id === 'string' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      p.resolve(msg);
      return;
    }
    // 设备事件信封：{device,at,boot,index,kind,body}
    if (msg && msg.device && msg.kind && Number.isInteger(msg.index)) {
      if (msg.boot != null && this.boot != null && msg.boot !== this.boot && this.mode !== 'udp') {
        // 代次变化：以新代次为准，旧历史口径作废。
        this.boot = msg.boot;
        this.lastIndex = 0;
        this.onGap({ device: this.id, boot: msg.boot, reason: 'boot-generation-change' });
      }
      this.lastIndex = Math.max(this.lastIndex, msg.index ?? 0);
      this.onEvent(msg);
      return;
    }
    // 无 id 的 received（理论上不会）或其它反馈：交给状态回调记录
    this.onStatus({ device: this.id, message: msg });
  }

  async close() {
    this.stopping = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.listenTimer) clearInterval(this.listenTimer);
    this._rejectAllPending(new Error('客户端已关闭'));
    if (this.socket) {
      if (this.mode === 'udp') {
        await new Promise((resolve) => this.socket.close(resolve));
      } else {
        this.socket.destroy();
      }
    }
  }
}

/**
 * 现场控制端 JSON 行客户端（advance/inject/isolate/resume/restart/drop-reply/commands）。
 * 控制端回应不带请求 id，台架按顺序处理，因此同一时刻只允许一个在途调用。
 */
export class ControlClient {
  constructor({ port, host = HOST }) {
    this.port = port;
    this.host = host;
    this.socket = null;
    this.queue = [];
    this.busy = false;
    this.connected = false;
    this.waiters = [];
  }

  async start() {
    const socket = createConnection({ port: this.port, host: this.host });
    this.socket = socket;
    socket.on('error', () => {});
    socket.on('close', () => { this.connected = false; });
    const feed = unpack('line', (msg) => this._onMessage(msg));
    socket.on('data', (chunk) => { try { feed(chunk); } catch { socket.destroy(); } });
    await once(socket, 'connect');
    this.connected = true;
  }

  _onMessage(msg) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(msg);
  }

  call(op, extra = {}, { timeout = 4000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`控制端 ${op} 超时`));
      }, timeout);
      this.waiters.push({ resolve, reject, timer });
      this.socket.write(JSON.stringify({ op, ...extra }) + '\n');
    });
  }

  advance(to) { return this.call('advance', { to }); }
  inject(device, kind, body) { return this.call('inject', { device, kind, body }); }
  isolate(device) { return this.call('isolate', { device }); }
  resume(device) { return this.call('resume', { device }); }
  restart(device) { return this.call('restart', { device }); }
  dropReply(device) { return this.call('drop-reply', { device }); }
  commands() { return this.call('commands'); }

  close() {
    this.waiters.forEach((w) => { clearTimeout(w.timer); w.reject(new Error('控制端已关闭')); });
    this.waiters = [];
    this.socket?.destroy();
  }
}

/** 连接台架公布的 addresses（createBench().addresses 或 npm run fixture 首行 JSON）。 */
export async function connectBench(addresses, handlers = {}) {
  const clients = new Map();
  for (const [id, addr] of Object.entries(addresses.devices ?? {})) {
    const client = new DeviceClient({
      id,
      mode: addr.mode,
      port: addr.port,
      onEvent: handlers.onEvent,
      onGap: handlers.onGap,
      onStatus: handlers.onStatus,
    });
    await client.start();
    clients.set(id, client);
  }
  let control = null;
  if (addresses.controller != null) {
    control = new ControlClient({ port: addresses.controller });
    await control.start();
  }
  return { clients, control };
}
