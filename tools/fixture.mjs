import { createServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const host = '127.0.0.1';
const limit = 16384;

export function pack(mode, object) {
  const payload = Buffer.from(JSON.stringify(object));
  if (payload.length > limit) throw new Error('报文超过设备上限');
  if (mode === 'udp') return payload;
  if (mode === 'line') return Buffer.concat([payload, Buffer.from('\n')]);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(payload.length);
  return Buffer.concat([size, payload]);
}

export function unpack(mode, deliver) {
  if (mode === 'udp') return (packet) => deliver(JSON.parse(packet.toString('utf8')));
  let buffered = Buffer.alloc(0);
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      const prefix = mode === 'binary' ? 2 : 0;
      if (buffered.length < prefix) return;
      const end = prefix ? prefix + buffered.readUInt16BE() : buffered.indexOf(10);
      if (end > limit + prefix || (end < 0 && buffered.length > limit)) throw new Error('报文过长');
      if (end < 0) return;
      const next = end + (prefix ? 0 : 1);
      if (buffered.length < next) return;
      const block = buffered.subarray(prefix, end);
      buffered = buffered.subarray(next);
      if (block.length) deliver(JSON.parse(block.toString('utf8')));
    }
  };
}

async function endpoint(mode, receive) {
  if (mode === 'udp') {
    const udp = createSocket('udp4');
    const listeners = new Set();
    udp.on('message', (data, addr) => {
      if (addr.address !== host) return;
      try {
        const request = JSON.parse(data);
        const respond = (object) => udp.send(pack(mode, object), addr.port, host);
        const drop = () => listeners.delete(addr.port);
        if (request.op === 'listen') listeners.add(addr.port);
        receive(request, respond, drop);
      } catch {
        // 无法解码的本地数据报不提供响应。
      }
    });
    udp.bind(0, host);
    await once(udp, 'listening');
    return {
      port: udp.address().port,
      emit(value) { for (const port of listeners) udp.send(pack(mode, value), port, host); },
      disconnect() { listeners.clear(); },
      close() { return new Promise((resolve) => udp.close(resolve)); },
    };
  }

  const peers = new Set();
  const server = createServer((connection) => {
    peers.add(connection);
    connection.on('error', () => {});
    connection.once('close', () => peers.delete(connection));
    const respond = (object) => connection.write(pack(mode, object));
    const drop = () => connection.destroy();
    const input = unpack(mode, (request) => receive(request, respond, drop));
    connection.on('data', (chunk) => {
      try { input(chunk); } catch { drop(); }
    });
  });
  server.listen(0, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    emit(value) { for (const connection of peers) connection.write(pack(mode, value)); },
    disconnect() { for (const connection of peers) connection.destroy(); },
    close() {
      this.disconnect();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function createBench(fixture) {
  const devices = new Map();
  const seenCommands = [];
  let sceneTime = 0;
  let cursor = 0;
  for (const profile of fixture.devices) {
    const { id, mode } = profile;
    const state = { boot: profile.boot, index: 0, cache: [], receipts: new Map(),
      online: true, cutResponse: false };
    state.connection = await endpoint(mode, (request, send, close) => {
      if (!state.online) {
        close();
        return;
      }
      const meta = { id: request.id ?? null, device: id, boot: state.boot };
      if (request.op === 'hello' || request.op === 'listen') {
        send({ ...meta, type: 'hello', depth: profile.history });
        return;
      }
      if (request.op === 'read') {
        const after = request.after ?? 0;
        const sameBoot = (request.boot ?? state.boot) === state.boot;
        const first = state.cache[0]?.index ?? state.index + 1;
        send({ ...meta, type: 'history', gap: !sameBoot || first > after + 1,
          events: sameBoot ? state.cache.filter((item) => item.index > after) : [],
          receipts: sameBoot ? [...state.receipts.values()] : [] });
        return;
      }
      if (typeof request.id !== 'string' || !request.id || typeof request.op !== 'string') {
        send({ ...meta, type: 'unsupported' });
        return;
      }
      if (state.receipts.has(request.id)) {
        send(state.receipts.get(request.id));
        return;
      }
      const received = { ...meta, type: 'received', at: sceneTime };
      state.receipts.set(request.id, received);
      if (state.receipts.size > profile.receipts) state.receipts.delete(state.receipts.keys().next().value);
      seenCommands.push({ ...meta, at: sceneTime, request });
      if (state.cutResponse) {
        state.cutResponse = false;
        close();
      } else {
        send(received);
      }
    });
    state.history = profile.history;
    devices.set(id, state);
  }

  function emit(at, id, kind, body) {
    const state = devices.get(id);
    const message = { device: id, at, boot: state.boot, index: ++state.index, kind, body };
    state.cache.push(message);
    if (state.cache.length > state.history) state.cache.shift();
    if (state.online) state.connection.emit(message);
  }

  const control = await endpoint('line', (operation, send) => {
    const { op, device } = operation;
    if (op === 'advance' && Number.isInteger(operation.to) && operation.to >= sceneTime) {
      while (cursor < fixture.events.length && fixture.events[cursor][0] <= operation.to) {
        emit(...fixture.events[cursor++]);
      }
      sceneTime = operation.to;
      send({ type: 'advance', at: sceneTime });
      return;
    }
    if (op === 'commands') {
      send({ type: 'commands', commands: seenCommands });
      return;
    }
    const state = devices.get(device);
    if (!state) {
      send({ type: 'unknown-device' });
      return;
    }
    if (op === 'inject' && typeof operation.kind === 'string' && operation.body &&
        typeof operation.body === 'object') {
      emit(sceneTime, device, operation.kind, operation.body);
    } else if (op === 'restart') {
      state.boot += 1;
      state.index = 0;
      state.receipts.clear();
      state.cache.length = 0;
      state.cutResponse = false;
      state.connection.disconnect();
    } else if (op === 'isolate') {
      state.online = false;
      state.connection.disconnect();
    } else if (op === 'resume') {
      state.online = true;
    } else if (op === 'drop-reply') {
      state.cutResponse = true;
    } else {
      send({ type: 'invalid-operation' });
      return;
    }
    send({ type: 'control', op, device, boot: state.boot, index: state.index });
  });

  return {
    addresses: { controller: control.port, devices: Object.fromEntries(fixture.devices.map(
      ({ id, mode }) => [id, { mode, port: devices.get(id).connection.port }])) },
    async close() {
      await control.close();
      await Promise.all([...devices.values()].map((state) => state.connection.close()));
    },
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const input = process.argv[2] ?? new URL('../fixtures/session.json', import.meta.url);
  const bench = await createBench(JSON.parse(await readFile(input, 'utf8')));
  process.stdout.write(JSON.stringify(bench.addresses) + '\n');
  const stop = () => bench.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

