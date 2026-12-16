#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 脚本（CommonJS）。 */
// 一键检查：接口登录校验 → 类型检查 → 生产编译 → 全部非界面测试（scripts/test-*.cjs，不含 *-ui.cjs）。
// 用法：
//   npm run check          完整（接口登录校验 + 类型检查 + 生产编译 + 测试）
//   npm run check:fast     快速（接口登录校验 + 测试，跳过类型检查和生产编译）
// 接口登录校验：scripts/check-api-auth.cjs，放行名单 scripts/api-auth-allowlist.txt；有不在名单又没登录校验的接口入口 → 失败。
// 可选（默认不用）：
//   CHECK_KNOWN_FAILURES=<文件>      换一份已知失败名单（默认 scripts/check-known-failures.txt）
//   CHECK_EXTRA_TEST_DIRS=<目录[:目录]>  额外加入这些目录里的 test-*.cjs
//   CHECK_TEST_TIMEOUT_SEC=<秒>     每个测试的超时（默认 180）
//   CHECK_ONLY=<子串[,子串]>        只跑名字含这些子串的测试（调试用）
// 不在已知名单里的测试没通过（非超时）时会自动重跑一次，重跑通过记为「不稳定」按通过算。
// 跳过：测试自己发现缺外部软件/服务时打印以 "SKIP:" 开头的一行并以 0 退出，这里记为「跳过」单独列出原因，不算失败。
// 隔离编译：源码里写了 ISOLATED_COMPILED_ROOT_REQUIRED 的测试（visualization round3～9），先用
//   scripts/build-isolated-compiled-root.cjs 在 /private/tmp 下编译一份 src，再把那个目录作为第一个参数传给测试。
// 退出码：有新弄坏的测试、或接口登录校验/类型检查/编译没过 → 1；否则 0。
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildIsolatedCompiledRoot } = require('./build-isolated-compiled-root.cjs');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const fast = args.includes('--fast') || process.env.CHECK_FAST === '1';

// 子进程一律用 node 24（better-sqlite3 按 node 24 编译）
const node24Dir = path.join(os.homedir(), '.local', 'node24', 'bin');
const nodeBin = fs.existsSync(path.join(node24Dir, 'node')) ? path.join(node24Dir, 'node') : process.execPath;
if (nodeBin === process.execPath && !process.execPath.startsWith(node24Dir)) {
  console.warn(`[提醒] 没找到 ${node24Dir}/node，改用当前 node ${process.version}，better-sqlite3 可能报版本不匹配。`);
}
const childEnv = { ...process.env, PATH: [path.dirname(nodeBin), process.env.PATH || ''].join(path.delimiter) };
for (const k of ['CHECK_KNOWN_FAILURES', 'CHECK_EXTRA_TEST_DIRS', 'CHECK_TEST_TIMEOUT_SEC', 'CHECK_ONLY', 'CHECK_FAST']) delete childEnv[k];

const timeoutSec = Number(process.env.CHECK_TEST_TIMEOUT_SEC) > 0 ? Number(process.env.CHECK_TEST_TIMEOUT_SEC) : 180;
const knownFile = path.resolve(root, process.env.CHECK_KNOWN_FAILURES || 'scripts/check-known-failures.txt');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-check-all-'));
let current = null; // 正在跑的子进程，用于 Ctrl-C 时清理
let compiledBase = null; // 隔离编译目录（/private/tmp 下），结束时删掉
function cleanup() {
  if (current && current.pid) killGroup(current.pid, 'SIGKILL');
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  if (compiledBase) try { fs.rmSync(compiledBase, { recursive: true, force: true }); } catch { /* ignore */ }
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { console.log(`\n收到 ${sig}，清理后退出。`); cleanup(); process.exit(130); });

function killGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch { /* 进程组已不存在 */ }
}

// 在独立进程组里跑一条命令；超时杀整个进程组。结束后无论如何再清一次进程组，避免遗留后台服务。
function run(cmd, cmdArgs, { env = childEnv, timeoutMs, logFile }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const out = fs.openSync(logFile, 'w');
    const child = spawn(cmd, cmdArgs, { cwd: root, env, detached: true, stdio: ['ignore', out, out] });
    current = child;
    let timedOut = false, done = false;
    const timer = timeoutMs ? setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGTERM');
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), 5000).unref();
    }, timeoutMs) : null;
    const finish = (code, signal, error) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      killGroup(child.pid, 'SIGKILL');
      fs.closeSync(out);
      current = null;
      resolve({ code, signal, timedOut, error, seconds: (Date.now() - started) / 1000, output: fs.readFileSync(logFile, 'utf8') });
    };
    child.on('error', (e) => finish(null, null, e));
    child.on('exit', (code, signal) => {
      // 超时被杀时等 SIGKILL 补刀也完成
      if (timedOut) setTimeout(() => finish(code, signal), 5200); else finish(code, signal);
    });
  });
}

function tail(text, n) {
  const lines = text.replace(/\s+$/, '').split('\n');
  return lines.slice(-n).map((l) => '      | ' + l).join('\n');
}

function readKnown(file) {
  if (!fs.existsSync(file)) { console.warn(`[提醒] 已知失败名单不存在：${file}，按空名单处理。`); return []; }
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((n) => n.replace(/\.cjs$/, ''));
}

function listTests() {
  const dirs = [path.join(root, 'scripts')];
  for (const d of (process.env.CHECK_EXTRA_TEST_DIRS || '').split(path.delimiter).filter(Boolean)) dirs.push(path.resolve(root, d));
  const only = (process.env.CHECK_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
  const seen = new Map();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) { console.warn(`[提醒] 测试目录不存在：${dir}`); continue; }
    for (const f of fs.readdirSync(dir).sort()) {
      if (!/^test-.*\.cjs$/.test(f) || /-ui\.cjs$/.test(f)) continue;
      const name = f.replace(/\.cjs$/, '');
      if (only.length && !only.some((s) => name.includes(s))) continue;
      if (seen.has(name)) { console.warn(`[提醒] 测试重名，跳过 ${path.join(dir, f)}`); continue; }
      seen.set(name, path.join(dir, f));
    }
  }
  return [...seen.entries()].map(([name, file]) => ({ name, file, isolated: fs.readFileSync(file, 'utf8').includes('ISOLATED_COMPILED_ROOT_REQUIRED') }));
}

const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)}分${Math.round(s % 60)}秒` : `${s.toFixed(1)}秒`);

(async () => {
  const t0 = Date.now();
  console.log(`一键检查（${fast ? '快速模式：接口登录校验 + 测试' : '完整模式'}），node：${nodeBin}`);
  const steps = []; // { name, ok, note }

  // 0. 接口登录校验（很快，快速模式也跑）
  {
    process.stdout.write('\n[接口登录校验] check-api-auth … ');
    const r = await run(nodeBin, [path.join(root, 'scripts/check-api-auth.cjs')], { timeoutMs: 5 * 60 * 1000, logFile: path.join(tmpRoot, 'api-auth.log') });
    const ok = !r.timedOut && !r.error && r.code === 0;
    console.log(`${ok ? '通过' : '没通过'}（${fmtSec(r.seconds)}）`);
    const lines = r.output.split('\n');
    // 通过时只打印四行统计；没通过时打印统计和问题清单（放行名单明细太长，略去）
    const head = lines.filter((l) => /^(接口登录校验检查|  有登录校验|  放行名单：|  有问题：)/.test(l));
    if (head.length) console.log(head.map((l) => '      | ' + l.trim()).join('\n'));
    if (!ok) {
      const cut = lines.findIndex((l) => l.startsWith('放行名单里的入口'));
      const body = lines.slice(head.length ? lines.indexOf(head[head.length - 1]) + 1 : 0, cut >= 0 ? cut : undefined).filter((l) => l.trim());
      console.log(body.length ? body.map((l) => '      | ' + l).join('\n') : tail(r.output || String(r.error || '超时'), 30));
    }
    const problemLine = head.find((l) => l.includes('有问题：'));
    steps.push({ name: '接口登录校验', ok, note: ok ? '' : (problemLine ? problemLine.trim() : (r.code === 2 ? '检查工具自身出错' : `退出码 ${r.code}`)) });
  }

  // 1. 类型检查
  if (fast) {
    steps.push({ name: '类型检查', ok: null, note: '跳过（快速模式）' });
  } else {
    process.stdout.write('\n[类型检查] tsc --noEmit … ');
    const r = await run(nodeBin, [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', '.'], { timeoutMs: 15 * 60 * 1000, logFile: path.join(tmpRoot, 'tsc.log') });
    // 忽略 .next/ 开头的历史遗留错误（含其缩进的续行）
    const kept = []; let skipping = false;
    for (const line of r.output.split('\n')) {
      if (line.startsWith('.next/')) { skipping = true; continue; }
      if (skipping && /^\s/.test(line)) continue;
      skipping = false;
      if (line.trim()) kept.push(line);
    }
    const ok = !r.timedOut && !r.error && kept.length === 0 && (r.code === 0 || r.output.trim() !== '');
    console.log(`${ok ? '通过' : '没通过'}（${fmtSec(r.seconds)}）`);
    if (!ok) console.log(kept.length ? kept.slice(0, 40).map((l) => '      | ' + l).join('\n') + (kept.length > 40 ? `\n      | …… 共 ${kept.length} 行` : '') : tail(r.output || String(r.error || '超时'), 20));
    steps.push({ name: '类型检查', ok, note: ok ? '' : `${kept.length} 行报错` });
  }

  // 2. 生产编译
  if (fast) {
    steps.push({ name: '生产编译', ok: null, note: '跳过（快速模式）' });
  } else {
    process.stdout.write('[生产编译] next build … ');
    const buildDir = fs.mkdtempSync(path.join(tmpRoot, 'build-'));
    const env = { ...childEnv, JWT_SECRET: 'build-check', DB_PATH: path.join(buildDir, 'b.db'), ALLOW_EMPTY_DB: '1' };
    const r = await run(nodeBin, [path.join(root, 'node_modules/next/dist/bin/next'), 'build'], { env, timeoutMs: 30 * 60 * 1000, logFile: path.join(tmpRoot, 'build.log') });
    const ok = !r.timedOut && !r.error && r.code === 0;
    console.log(`${ok ? '通过' : '没通过'}（${fmtSec(r.seconds)}）`);
    if (!ok) console.log(tail(r.output || String(r.error || ''), 30));
    steps.push({ name: '生产编译', ok, note: ok ? '' : (r.timedOut ? '超时' : `退出码 ${r.code}`) });
  }

  // 3. 测试（串行：有些测试会起本地服务占端口）
  const known = readKnown(knownFile);
  const knownSet = new Set(known);
  const tests = listTests();
  console.log(`\n[测试] 共 ${tests.length} 个，每个最多 ${timeoutSec} 秒，串行运行`);
  let compiledRoot = null, compiledError = '';
  if (tests.some((t) => t.isolated)) {
    try {
      const started = Date.now();
      const built = buildIsolatedCompiledRoot();
      compiledBase = built.base; compiledRoot = built.root;
      console.log(`  （隔离编译目录 ${compiledRoot} 已准备好，${fmtSec((Date.now() - started) / 1000)}；给 ${tests.filter((t) => t.isolated).map((t) => t.name).join('、')} 用）`);
    } catch (e) { compiledError = e.message; console.log(`  隔离编译目录准备失败：${compiledError}`); }
  }
  const results = [];
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    const once = () => (t.isolated && !compiledRoot)
      ? Promise.resolve({ code: 1, signal: null, timedOut: false, error: new Error('隔离编译目录准备失败：' + compiledError), seconds: 0, output: '' })
      : run(nodeBin, t.isolated ? [t.file, compiledRoot] : [t.file], { timeoutMs: timeoutSec * 1000, logFile: path.join(tmpRoot, t.name + '.log') });
    const isOk = (x) => !x.timedOut && !x.error && x.code === 0;
    let r = await once(), flaky = false, firstWhy = '';
    const whyOf = (x) => x.timedOut ? `超时（超过 ${timeoutSec} 秒被终止）` : x.error ? `启动失败 ${x.error.message}` : x.signal ? `被信号 ${x.signal} 终止` : `退出码 ${x.code}`;
    // 不在名单里、又不是超时的失败，重跑一次排除机器繁忙导致的偶发失败（如耗时断言）
    if (!isOk(r) && !r.timedOut && !knownSet.has(t.name)) {
      firstWhy = whyOf(r);
      const firstOutput = r.output;
      r = await once();
      if (isOk(r)) flaky = true; else r.output = firstOutput;
    }
    const ok = isOk(r);
    const skipLine = ok ? (r.output.split('\n').find((l) => l.startsWith('SKIP:')) || '') : '';
    const skipped = Boolean(skipLine);
    const why = skipped ? skipLine.replace(/^SKIP:\s*/, '跳过：') : ok ? (flaky ? `第一次没通过（${firstWhy}），重跑通过，可能不稳定` : '') : whyOf(r) + (firstWhy ? '（重跑一次仍没通过）' : '');
    results.push({ ...t, ok, skipped, flaky, why, output: r.output, seconds: r.seconds });
    const tag = skipped ? '跳过' : ok ? (flaky ? '通过（重跑）' : '通过') : knownSet.has(t.name) ? '没通过（老毛病）' : '没通过（新弄坏）';
    console.log(`  ${String(i + 1).padStart(3)}/${tests.length} ${tag.padEnd(10)} ${t.name}  ${fmtSec(r.seconds)}${why ? '  ' + why : ''}`);
  }

  const failed = results.filter((r) => !r.ok);
  const oldFail = failed.filter((r) => knownSet.has(r.name));
  const newFail = failed.filter((r) => !knownSet.has(r.name));
  const ranNames = new Set(results.map((r) => r.name));
  const knownPassed = results.filter((r) => r.ok && !r.skipped && knownSet.has(r.name));
  const skippedOnes = results.filter((r) => r.skipped);
  const knownMissing = process.env.CHECK_ONLY ? [] : known.filter((n) => !ranNames.has(n));

  // 汇总清单
  console.log('\n================ 检查清单 ================');
  for (const s of steps) console.log(`  ${s.ok === null ? '跳过  ' : s.ok ? '通过  ' : '没通过'}  ${s.name}${s.note ? '  ' + s.note : ''}`);
  for (const r of results) console.log(`  ${r.skipped ? '跳过  ' : r.ok ? '通过  ' : '没通过'}  ${r.name}${r.why ? '  ' + r.why : ''}`);

  console.log(`\n跳过（缺外部软件或服务，不算失败，${skippedOnes.length} 个）：`);
  console.log(skippedOnes.length ? skippedOnes.map((r) => `  - ${r.name}  ${r.why}`).join('\n') : '  无');

  console.log(`\n老毛病（已知失败名单里的，${oldFail.length} 个）：`);
  console.log(oldFail.length ? oldFail.map((r) => `  - ${r.name}  ${r.why}`).join('\n') : '  无');
  console.log(`\n新弄坏的（${newFail.length} 个）：`);
  if (!newFail.length) console.log('  无');
  for (const r of newFail) console.log(`  - ${r.name}  ${r.why}\n${tail(r.output, 15)}`);
  const flakyOnes = results.filter((r) => r.flaky);
  if (flakyOnes.length) {
    console.log('\n不稳定（第一次没通过、重跑通过，按通过算，留意一下）：');
    for (const r of flakyOnes) console.log(`  - ${r.name}  ${r.why}`);
  }
  if (knownPassed.length) {
    console.log('\n可以从已知失败名单拿掉（这次通过了）：');
    for (const r of knownPassed) console.log(`  - ${r.name}  → 这个测试这次通过了，可以把它从 ${path.relative(root, knownFile)} 里删掉`);
  }
  if (knownMissing.length) {
    console.log('\n名单里有、但这次没找到的测试（可能已改名或删除）：');
    for (const n of knownMissing) console.log(`  - ${n}`);
  }

  const stepFail = steps.filter((s) => s.ok === false);
  const passed = steps.filter((s) => s.ok).length + results.filter((r) => r.ok && !r.skipped).length;
  const total = steps.filter((s) => s.ok !== null).length + results.length;
  const ok = stepFail.length === 0 && newFail.length === 0;
  console.log(`\n结果：${ok ? '通过' : '失败'}`
    + (stepFail.length ? `（${stepFail.map((s) => s.name).join('、')}没通过）` : ''));
  console.log(`总计 ${total} 项：通过 ${passed}，跳过 ${skippedOnes.length}，没通过 ${total - passed - skippedOnes.length}（老毛病 ${oldFail.length}，新弄坏 ${newFail.length}${stepFail.length ? `，接口登录校验/类型检查/编译 ${stepFail.length}` : ''}）`
    + `${steps.some((s) => s.ok === null) ? '，跳过 ' + steps.filter((s) => s.ok === null).map((s) => s.name).join('、') : ''}，用时 ${fmtSec((Date.now() - t0) / 1000)}`);
  cleanup();
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('一键检查自身出错：', e); cleanup(); process.exit(2); });
