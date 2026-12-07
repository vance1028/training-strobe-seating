// 本地演练提示与复盘服务入口。
//
// 用法：
//   node server.mjs                     # 自带合成台架（fixtures/session.json）并逐步回放已有来件
//   node server.mjs --no-replay         # 自带台架但不自动回放
//   node server.mjs --bench '<JSON>'    # 连接 `npm run fixture` 首行公布的地址 JSON
//   BENCH_ADDRS='{"controller":..,"devices":{...}}' node server.mjs
//   PORT=9000 node server.mjs
//
// 仅监听 127.0.0.1；只接模拟灯屏/光学端/触觉终端/登记端/指导员手持台，不用于真实疏散。
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createBench } from './tools/fixture.mjs';
import { DrillService } from './src/service.mjs';
import { createHttpServer } from './src/http.mjs';

const ROOT = new URL('.', import.meta.url);
const host = '127.0.0.1';
let port = Number(process.env.PORT ?? 8787);

function parseArgs(argv) {
  const args = { replay: true, bench: process.env.BENCH_ADDRS ?? null, fixture: new URL('./fixtures/session.json', ROOT).pathname, port: null };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--no-replay') args.replay = false;
    else if (a === '--replay') args.replay = true;
    else if (a === '--bench') args.bench = argv[++i];
    else if (a === '--fixture') args.fixture = argv[++i];
    else if (a === '--port') args.port = Number(argv[++i]);
  }
  if (args.port) port = args.port;
  return args;
}

async function resolveAddresses(args, session) {
  if (args.bench) {
    const raw = args.bench.startsWith('{') ? args.bench : await readFile(args.bench, 'utf8');
    return { addresses: JSON.parse(raw), managedBench: null };
  }
  const bench = await createBench(session);
  return { addresses: bench.addresses, managedBench: bench };
}

async function main() {
  const args = parseArgs(process.argv);
  const session = JSON.parse(await readFile(args.fixture, 'utf8'));
  const { addresses, managedBench } = await resolveAddresses(args, session);

  const service = new DrillService({ params: session.parameters });
  await service.attach(addresses);

  const http = createHttpServer(service);
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, resolve);
  });

  console.log('');
  console.log('  无声疏散演练 · 本地提示与复盘服务（仅合成设备，不用于真实疏散）');
  console.log(`  指导员手持台 / 终端控制台: http://${host}:${http.address().port}/`);
  console.log(`  健康检查: http://${host}:${http.address().port}/api/health`);
  console.log(`  台架地址: ${JSON.stringify(addresses)}`);
  if (managedBench) console.log('  台架模式: 进程内合成设备（随服务关闭）');
  else console.log('  台架模式: 连接外部 `npm run fixture` 公布的地址');
  console.log('');

  if (args.replay && managedBench && Array.isArray(session.events)) {
    service.replayFixture(session.events, { stepMs: Number(process.env.REPLAY_STEP_MS ?? 90) }).catch((err) => {
      console.error('回放失败：', err);
    });
  }

  const shutdown = async (signal) => {
    console.log(`\n收到 ${signal}，正在关闭…`);
    await http.closeAsync().catch(() => {});
    await service.close().catch(() => {});
    await managedBench?.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
