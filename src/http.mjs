// 指导员手持台 / 现场终端使用的本地 HTTP+JSON 接口（无第三方依赖）。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';
import { AllocationConflictError, ReserveWindowError, RoundNotFoundError } from './engine.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', 'public');
const MAX_BODY = 256 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, object) {
  const body = JSON.stringify(object);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new Error('JSON 解析失败：' + err.message)); }
    });
    req.on('error', reject);
  });
}

export function createHttpServer(service, { publicDir = PUBLIC_DIR } = {}) {
  const sseClients = new Set();
  const unsubscribe = service.engine.on((event) => {
    const data = JSON.stringify({ type: event.type, payload: event.payload, at: event.at });
    for (const res of sseClients) {
      try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
    }
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method;

    try {
      if (path === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          clock: service.engine.clock,
          devices: Object.fromEntries([...service.clients.entries()].map(([id, c]) => [id, {
            mode: c.mode, port: c.port, connected: c.connected, ready: c.ready, boot: c.boot,
          }])),
          control: Boolean(service.control?.connected),
          replay: service.replayState,
        });
      }

      if (path === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        });
        res.write('retry: 2000\n\n');
        sseClients.add(res);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 15000);
        req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
        return;
      }

      if (path === '/api/state' && method === 'GET') {
        return sendJson(res, 200, service.state());
      }

      if (path === '/api/params' && method === 'GET') {
        return sendJson(res, 200, service.params);
      }

      if (path === '/api/coverage' && method === 'GET') {
        return sendJson(res, 200, { continuity: service.engine.seatContinuity(url.searchParams.get('group') ?? undefined) });
      }

      if (path === '/api/commands' && method === 'GET') {
        const commands = service.control ? await service.commands() : { commands: [] };
        return sendJson(res, 200, commands);
      }

      // ---- 指导员：回合 / 复盘 / 备用资源 ----
      if (path === '/api/rounds' && method === 'POST') {
        const body = await readBody(req);
        const view = await service.issueRound(body);
        return sendJson(res, 201, view);
      }

      const roundMatch = path.match(/^\/api\/rounds\/([^/]+)(?:\/(close|debrief|roster|dispatch))?$/);
      if (roundMatch) {
        const roundId = decodeURIComponent(roundMatch[1]);
        const action = roundMatch[2];
        if (method === 'GET' && (!action || action === 'roster')) {
          return sendJson(res, 200, service.getRoundView(roundId));
        }
        if (method === 'POST' && action === 'close') {
          const closeBody = await readBody(req).catch(() => ({}));
          return sendJson(res, 200, { round: service.engine.closeRound(roundId, closeBody.at ?? service.engine.clock) });
        }
        if (method === 'POST' && action === 'dispatch') {
          const body = await readBody(req);
          if (!body.group || !body.band) return sendJson(res, 400, { error: 'dispatch 需要 group 与 band（新领带的腕带/终端）' });
          const attempt = await service.sendHapticToBand(roundId, body.group, body.band, {
            channel: body.channel ?? 'haptic', segmentId: body.segmentId ?? null,
          });
          return sendJson(res, 201, { ok: true, attempt, view: service.getRoundView(roundId) });
        }
        if (method === 'POST' && action === 'debrief') {
          return sendJson(res, 200, service.debrief(roundId));
        }
        if (method === 'GET' && action === 'debrief') {
          const report = service.engine.latestDebrief(roundId) ?? service.debrief(roundId);
          return sendJson(res, 200, report);
        }
      }

      if (path === '/api/debrief' && method === 'POST') {
        const body = await readBody(req);
        if (!body.roundId) return sendJson(res, 400, { error: '缺少 roundId' });
        return sendJson(res, 200, service.debrief(body.roundId));
      }

      if (path === '/api/plans' && method === 'GET') {
        return sendJson(res, 200, service.contingencyPlans(url.searchParams.get('round') ?? null));
      }
      if (path === '/api/plans' && method === 'POST') {
        const body = await readBody(req);
        return sendJson(res, 200, service.contingencyPlans(body.roundId ?? null));
      }

      if (path === '/api/allocation' && method === 'POST') {
        const body = await readBody(req);
        try {
          const alloc = service.allocate(body.mode, { roundId: body.roundId ?? null, at: body.at ?? service.engine.clock, point: body.point ?? undefined, note: body.note ?? '' });
          return sendJson(res, 201, { allocation: alloc, plans: service.contingencyPlans(body.roundId ?? null) });
        } catch (err) {
          return allocationError(res, err);
        }
      }
      if (path === '/api/allocation/release' && method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        return sendJson(res, 200, { allocation: service.releaseAllocation(body.at ?? service.engine.clock) });
      }

      // ---- 终端现场操作：经控制端 inject，事件再经设备协议回流入引擎 ----
      if (path.startsWith('/api/field/') && method === 'POST') {
        const body = await readBody(req);
        return handleFieldAction(service, path, body, res);
      }

      // ---- 静态手持台页面 ----
      if (method === 'GET') return serveStatic(path, res, publicDir);

      return sendJson(res, 404, { error: '未知接口', path });
    } catch (err) {
      if (err instanceof AllocationConflictError || err instanceof ReserveWindowError) return allocationError(res, err);
      if (err instanceof RoundNotFoundError) return sendJson(res, 404, { error: err.message, code: err.code });
      return sendJson(res, 500, { error: String(err.message ?? err) });
    }
  });

  server.closeAsync = () => new Promise((resolve) => server.close(() => { unsubscribe(); resolve(); }));
  return server;
}

function allocationError(res, err) {
  const status = err.code === 'ALLOCATION_CONFLICT' ? 409 : err.code === 'RESERVE_WINDOW' ? 409 : 400;
  return sendJson(res, status, { error: err.message, code: err.code });
}

async function handleFieldAction(service, path, body, res) {
  const now = service.engine.clock;
  switch (path) {
    case '/api/field/advance': {
      if (!Number.isInteger(body.to)) return sendJson(res, 400, { error: 'advance 需要整数 to' });
      const ack = await service.advance(body.to);
      return sendJson(res, 200, { ok: true, ack });
    }
    case '/api/field/inject': {
      if (!body.device || !body.kind || typeof body.body !== 'object') {
        return sendJson(res, 400, { error: 'inject 需要 device/kind/body' });
      }
      const ack = await service.inject(body.device, body.kind, body.body);
      return sendJson(res, 201, { ok: true, ack });
    }
    case '/api/field/seat': {
      const b = {
        group: body.group, row: body.row,
        arrivedFrom: Number(body.arrivedFrom), arrivedTo: Number(body.arrivedTo),
      };
      if (!b.group || !b.row || !Number.isFinite(b.arrivedFrom) || !Number.isFinite(b.arrivedTo)) {
        return sendJson(res, 400, { error: 'seat 需要 group/row/arrivedFrom/arrivedTo' });
      }
      const ack = await service.inject('floor', 'seat', b);
      return sendJson(res, 201, { ok: true, ack, sent: b });
    }
    case '/api/field/wear': {
      const b = { device: body.device, group: body.group ?? null, stage: body.stage ?? 'wearing', actualAt: Number(body.actualAt ?? now) };
      if (!b.device || !b.stage || !Number.isFinite(b.actualAt)) return sendJson(res, 400, { error: 'wear 需要 device/stage/actualAt' });
      const ack = await service.inject('haptic', 'wear', b);
      return sendJson(res, 201, { ok: true, ack, sent: b });
    }
    case '/api/field/haptic': {
      const b = {
        device: body.device, round: body.round, track: body.track ?? 'start',
        from: Number(body.from), to: Number(body.to), actual: body.actual !== false,
        ...(body.mode ? { mode: body.mode } : {}),
      };
      if (!b.device || !b.round || !Number.isFinite(b.from) || !Number.isFinite(b.to)) {
        return sendJson(res, 400, { error: 'haptic 需要 device/round/from/to' });
      }
      const ack = await service.inject('haptic', 'haptic', b);
      return sendJson(res, 201, { ok: true, ack, sent: b });
    }
    case '/api/field/screen': {
      const b = {
        panel: body.panel, boot: Number(body.boot ?? 4), page: Number(body.page),
        flashAt: Number(body.flashAt ?? now), optical: Boolean(body.optical),
      };
      if (!b.panel || !Number.isFinite(b.page) || !Number.isFinite(b.flashAt)) {
        return sendJson(res, 400, { error: 'screen 需要 panel/page/flashAt' });
      }
      const device = body.device === 'optical' ? 'optical' : 'legacy';
      const ack = await service.inject(device, 'screen', b);
      return sendJson(res, 201, { ok: true, ack, sent: b, device });
    }
    case '/api/field/optical': {
      const b = {
        panel: body.panel, boot: Number(body.boot ?? 4), page: Number(body.page),
        flashAt: Number(body.flashAt ?? now), optical: true,
      };
      if (!b.panel || !Number.isFinite(b.page) || !Number.isFinite(b.flashAt)) {
        return sendJson(res, 400, { error: 'optical 需要 panel/page/flashAt' });
      }
      const ack = await service.inject('optical', 'screen', b);
      return sendJson(res, 201, { ok: true, ack, sent: b });
    }
    case '/api/field/checkpoint': {
      const b = { group: body.group, round: body.round, at: Number(body.at ?? now), seenBy: body.seenBy ?? 'terminal' };
      if (!b.group || !b.round || !Number.isFinite(b.at)) return sendJson(res, 400, { error: 'checkpoint 需要 group/round/at' });
      const ack = await service.inject('checkpoint', 'checkpoint', b);
      return sendJson(res, 201, { ok: true, ack, sent: b });
    }
    case '/api/field/control': {
      const { op, device } = body;
      const allowed = { isolate: service.isolate.bind(service), resume: service.resumeDevice.bind(service), restart: service.restartDevice.bind(service), 'drop-reply': service.dropReply.bind(service) };
      if (!allowed[op] || !device) return sendJson(res, 400, { error: 'control 需要 op(isolate/resume/restart/drop-reply) 与 device' });
      const ack = await allowed[op](device);
      return sendJson(res, 200, { ok: true, ack });
    }
    default:
      return sendJson(res, 404, { error: `未知终端操作 ${path}` });
  }
}

async function serveStatic(path, res, publicDir) {
  let rel = path === '/' ? '/index.html' : path;
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(publicDir, rel);
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(403); return res.end('forbidden');
  }
  try {
    const data = await readFile(filePath);
    const ext = filePath.slice(filePath.lastIndexOf('.'));
    res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    // 未命中静态文件时回到手持台单页（便于任意前端路由）
    try {
      const index = await readFile(join(publicDir, 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'] });
      res.end(index);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('未找到手持台页面（public/index.html）');
    }
  }
}
