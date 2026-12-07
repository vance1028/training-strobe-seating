#!/usr/bin/env node
// 端到端演示：node tools/demo.mjs [--branch light|mixed|failure|disconnect|all]
// 在真实本地端口上跑完整叙事并打印复盘；任一断言失败以非零码退出。
import { runBranchLight, runBranchMixed, runBoundaryFailure, runDisconnectCase, createContext, closeContext, Checks } from './scenario.mjs';
import { formatDebrief } from '../src/engine.mjs';

const branch = (process.argv.find((a) => a.startsWith('--branch='))?.split('=')[1])
  ?? (process.argv.includes('--branch') ? process.argv[process.argv.indexOf('--branch') + 1] : 'all');

const titles = {
  light: '分支 A：备用资源配置为临时光屏（west 视觉覆盖 + 既有腕带 + g4 重新领带）',
  mixed: '分支 B：备用资源配置为双方式终端（g2/g4 补触觉 + 视觉独立边界段）',
  failure: '闸门演示：边界旧屏新页无光学确认时视觉段不得认定',
  disconnect: '断线恢复：到点记录保留通路，旧轮公告不得追加给新轮',
};

function printChecks(checks) {
  let pass = 0;
  for (const item of checks.items) {
    if (item.ok) { pass += 1; console.log(`  ✅ ${item.name}`); }
    else console.log(`  ❌ ${item.name}\n     ${item.detail}`);
  }
  return { pass, total: checks.items.length };
}

async function runOne(key) {
  console.log('\n' + '═'.repeat(78));
  console.log(titles[key] ?? key);
  console.log('═'.repeat(78));
  const ctx = await createContext();
  const checks = new Checks();
  let result;
  try {
    if (key === 'light') result = await runBranchLight(ctx, checks);
    else if (key === 'mixed') result = await runBranchMixed(ctx, checks);
    else if (key === 'failure') result = await runBoundaryFailure(ctx, checks);
    else if (key === 'disconnect') result = await runDisconnectCase(ctx, checks);
    else throw new Error(`未知分支 ${key}`);
  } catch (err) {
    console.error('场景执行异常：', err);
    checks.check(`场景 ${key} 未抛异常`, false, err.stack ?? String(err));
  } finally {
    await closeContext(ctx);
  }
  const stats = printChecks(checks);
  if (result?.report?.debrief) console.log('\n' + formatDebrief(result.report.debrief));
  else if (result?.debrief) console.log('\n' + formatDebrief(result.debrief));
  return { key, ...stats, failed: checks.failed().length };
}

const keys = branch === 'all' ? ['light', 'mixed', 'failure', 'disconnect'] : [branch];
const summaries = [];
for (const key of keys) summaries.push(await runOne(key));

console.log('\n' + '─'.repeat(78));
console.log('演示断言汇总：');
for (const s of summaries) console.log(`  ${s.key.padEnd(12)} ${s.pass}/${s.total} 通过${s.failed ? `，${s.failed} 失败` : ''}`);
const totalFailed = summaries.reduce((n, s) => n + s.failed, 0);
if (totalFailed) { console.error('\n存在失败断言。'); process.exit(1); }
console.log('\n全部场景通过。本服务仅连接本机合成设备，不用于真实疏散。');
