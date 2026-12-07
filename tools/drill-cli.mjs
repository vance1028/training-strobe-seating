#!/usr/bin/env node
// 指导员/终端命令行：通过本地 HTTP API 操作演练服务。
// 例：
//   node tools/drill-cli.mjs state
//   node tools/drill-cli.mjs allocate --mode light --round r2
//   node tools/drill-cli.mjs issue --id r2
//   node tools/drill-cli.mjs seat --group g2 --row west --from 6 --to 9
//   node tools/drill-cli.mjs wear --device b5 --group g4 --stage wearing --at 27
//   node tools/drill-cli.mjs optical --panel reserve-west --page 2 --flash-at 28
//   node tools/drill-cli.mjs checkpoint --group g1 --round r2 --at 36
//   node tools/drill-cli.mjs debrief --round r2
// 可用 DRILL_URL 或 --url 指定服务地址（默认 http://127.0.0.1:8787）。
const args = process.argv.slice(2);
const urlIdx = args.indexOf('--url');
const BASE = (urlIdx >= 0 ? args[urlIdx + 1] : process.env.DRILL_URL) || 'http://127.0.0.1:8787';
const command = args[0];
const flags = {};
for (let i = 1; i < args.length; i += 1) {
  if (args[i].startsWith('--')) flags[args[i].slice(2)] = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true;
}
const num = (v, d) => (v === undefined || v === true ? d : Number(v));

async function call(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`✗ ${data.error || res.statusText}`);
    process.exitCode = 1;
    return null;
  }
  return data;
}
function print(data, asJson) {
  if (asJson || flags.json) console.log(JSON.stringify(data, null, 2));
  else console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2));
}

const field = (kind, body) => call(`/api/field/${kind}`, body);

switch (command) {
  case 'health': print(await call('/api/health')); break;
  case 'state': print(await call('/api/state')); break;
  case 'plans': print(await call(`/api/plans?round=${encodeURIComponent(flags.round ?? 'r2')}`)); break;
  case 'commands': print(await call('/api/commands')); break;
  case 'allocate':
    print(await call('/api/allocation', { mode: flags.mode ?? 'light', roundId: flags.round ?? 'r2', at: num(flags.at, undefined), point: flags.point }));
    break;
  case 'release': print(await call('/api/allocation/release', { at: num(flags.at, undefined) })); break;
  case 'issue':
    print(await call('/api/rounds', { id: flags.id ?? undefined, track: flags.track ?? 'start', at: num(flags.at, undefined) }));
    break;
  case 'cue':
    // 重新领带/新绑定后，对同一回合同一组补发该轮提示（不是新回合）
    print(await call(`/api/rounds/${encodeURIComponent(flags.round ?? 'r2')}/dispatch`, {
      group: flags.group, band: flags.band ?? flags.device, channel: flags.channel ?? 'haptic',
      segmentId: flags.segment ?? undefined,
    }));
    break;
  case 'close': print(await call(`/api/rounds/${encodeURIComponent(flags.round ?? 'r2')}/close`, { at: num(flags.at, undefined) })); break;
  case 'roster': print(await call(`/api/rounds/${encodeURIComponent(flags.round ?? 'r2')}`)); break;
  case 'debrief':
    print(await call('/api/debrief', { roundId: flags.round ?? 'r2' }));
    break;
  case 'seat':
    print(await field('seat', { group: flags.group, row: flags.row ?? 'west', arrivedFrom: num(flags.from), arrivedTo: num(flags.to) }));
    break;
  case 'wear':
    print(await field('wear', { device: flags.device, group: flags.group ?? null, stage: flags.stage ?? 'wearing', actualAt: num(flags.at) }));
    break;
  case 'return':
    print(await field('wear', { device: flags.device, group: flags.group ?? null, stage: 'returned', actualAt: num(flags.at) }));
    break;
  case 'haptic':
    print(await field('haptic', {
      device: flags.device, round: flags.round ?? 'r2', track: flags.track ?? 'start',
      from: num(flags.from), to: num(flags.to), actual: flags.actual !== 'false', mode: flags.mode,
    }));
    break;
  case 'screen':
    print(await field('screen', {
      panel: flags.panel, boot: num(flags.boot, 4), page: num(flags.page), flashAt: num(flags['flash-at'] ?? flags.flashat),
      optical: flags.optical === 'true' || flags.optical === true, device: flags.device ?? 'legacy',
    }));
    break;
  case 'optical':
    print(await field('optical', { panel: flags.panel, boot: num(flags.boot, 4), page: num(flags.page), flashAt: num(flags['flash-at'] ?? flags.flashat) }));
    break;
  case 'checkpoint':
    print(await field('checkpoint', { group: flags.group, round: flags.round ?? 'r2', at: num(flags.at), seenBy: flags.seenby ?? 't9' }));
    break;
  case 'advance': print(await call('/api/field/advance', { to: num(flags.to) })); break;
  case 'isolate':
  case 'resume':
  case 'restart':
  case 'drop-reply':
    print(await call('/api/field/control', { op: command, device: flags.device }));
    break;
  default:
    console.log(`用法: node tools/drill-cli.mjs <health|state|plans|allocate|release|issue|cue|debrief|roster|seat|wear|return|haptic|screen|optical|checkpoint|advance|isolate|resume|restart|drop-reply|commands> [--url ...] [--json]`);
    process.exit(1);
}
