#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 回归脚本（CommonJS）。 */
// 第35轮：试用期 / 待离职 / 本月离职的员工也出工资条（2026-12 起）。
// 真实 POST /api/payslips 路由 + db.ts 里的真实建表语句，全在内存 SQLite 里跑；不碰 data.db、不联网。
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { load } = require('./test-company-archives.cjs');
const root = path.resolve(__dirname, '..');
const ROUTE = 'src/app/api/payslips/route.ts';
const BEFORE_ROUND_35 = '2a57dd4'; // 第34轮提交，第35轮改动之前的工资条路由

function loadSource(source, deps) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, URL, Response, Date, Buffer, console, require(name) { if (Object.hasOwn(deps, name)) return deps[name]; throw Error('Forbidden dependency ' + name); } });
  return exports;
}

function createHarness(routeSource) {
  const native = new DatabaseSync(':memory:'), schema = fs.readFileSync(path.join(root, 'src/lib/db.ts'), 'utf8');
  for (const table of ['employees', 'leave_requests', 'attendance', 'leave_medical_proofs', 'audit_logs', 'payslips', 'employee_records']) {
    const m = schema.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' \\([\\s\\S]*?\\n\\s*\\)(?=;|\\n)'));
    assert(m, '找不到建表语句 ' + table); native.exec(m[0]);
  }
  let actor = { id: 1, name: '老板', role: 'admin' };
  const db = { prepare: (sql) => native.prepare(sql), exec: (sql) => native.exec(sql), transaction(fn) { const run = () => { native.exec('BEGIN IMMEDIATE'); try { const v = fn(); native.exec('COMMIT'); return v; } catch (e) { native.exec('ROLLBACK'); throw e; } }; run.immediate = run; return run; } };
  load('src/lib/leave-pay-schema.ts').ensureLeavePaySchema(db);
  const commission = { AUTO_COMMISSION_MONTH: '2026-12', refreshCommissionPayslips() {} };
  const payroll = load('src/lib/payslips.ts', { './payslip-lock': require('./lib/payslip-lock-off.cjs').loadPayslipLockOff(), './workday': load('src/lib/workday.ts'), './commission-payslips': commission });
  const deps = {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/db': { getDb: () => db, logOperation: (a, action, t, id, detail = '') => native.prepare('INSERT INTO audit_logs(actor,action,target_type,target_id,detail) VALUES (?,?,?,?,?)').run(a, action, t, id, detail) },
    '@/lib/auth': { verifyAuth: async () => actor, isStaff: (a) => ['admin', 'employee'].includes(a.role) },
    '@/lib/req': { readJson: (r) => r.json() },
    '@/lib/commission-payslips': commission,
    '@/lib/payslip-lock': require('./lib/payslip-lock-off.cjs').loadPayslipLockOff(),
    '@/lib/payslips': payroll,
    '@/lib/time': { bangkokMonthKey: () => '2027-01' },
  };
  const route = routeSource ? loadSource(routeSource, deps) : load(ROUTE, deps);
  const add = (name, role, status, extra = {}) => {
    const r = { name, email: name + '@example.test', role, status, base_salary: 10000, diligence_bonus: 500, skill_allowance: 300, hire_date: '2025-01-01', resignation_date: '', ...extra };
    const keys = Object.keys(r);
    return Number(native.prepare(`INSERT INTO employees(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...keys.map((k) => r[k])).lastInsertRowid);
  };
  const ids = {
    boss: add('老板', 'admin', '在职'),
    active: add('在职甲', 'employee', '在职'),
    probation: add('试用乙', 'employee', '试用期', { base_salary: 7777, diligence_bonus: null, skill_allowance: 0 }),
    leaving: add('待离职丙', 'employee', '待离职', { resignation_date: '2027-01-31' }),
    leftDec: add('离职丁', 'employee', '离职', { resignation_date: '2026-12-15' }),
    leftNov: add('离职戊', 'employee', '离职', { resignation_date: '2026-11-20' }),
    suspended: add('停薪己', 'employee', '停薪留职'),
    client: add('客户庚', 'client', '在职'),
    futureHire: add('新人辛', 'employee', '在职', { hire_date: '2027-01-05' }),
    futureProbation: add('新人壬', 'employee', '试用期', { hire_date: '2027-01-05' }),
    leftNoDate: add('离职无日期癸', 'employee', '离职', { resignation_date: '' }),
    decHireProbation: add('月中入职子', 'employee', '试用期', { hire_date: '2026-12-10' }),
  };
  native.prepare("INSERT INTO attendance(employee_name,date,check_in,type) VALUES ('离职丁','2026-12-01','2026-12-01 01:05:00','正常')").run();
  return {
    native, ids, setActor(a) { actor = a; },
    async generate(month) { const res = await route.POST(new Request('http://fixture/api/payslips', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ month }) })); return { status: res.status, body: await res.json() }; },
    slips: (month) => native.prepare('SELECT * FROM payslips WHERE month = ? ORDER BY employee_id, id').all(month).map((r) => ({ ...r })),
    all: () => JSON.stringify(native.prepare('SELECT * FROM payslips ORDER BY id').all()),
  };
}

const stripVolatile = (rows) => rows.map(({ id, created_at, ...rest }) => rest); // eslint-disable-line no-unused-vars

async function run() {
  const h = createHarness(), { ids } = h;

  // 先放几张 2026-11 及以前的历史工资条（各种状态），12 月生成后一张都不能变
  const hist = h.native.prepare("INSERT INTO payslips(employee_id,employee_name,month,base_salary,bonus,commission,withholding_tax,status,summary) VALUES (?,?,?,9999,111,222,33,?,'{\"legacy\":true}')");
  hist.run(ids.active, '在职甲', '2026-11', '已发放'); hist.run(ids.probation, '试用乙', '2026-11', '草稿'); hist.run(ids.leftNov, '离职戊', '2026-10', '打回'); hist.run(ids.leaving, '待离职丙', '2026-11', '已确认');
  const histBefore = JSON.stringify(h.native.prepare("SELECT * FROM payslips WHERE month <= '2026-11' ORDER BY id").all());

  // 验证1/2/3：12 月生成
  let r = await h.generate('2026-12');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const decIds = h.slips('2026-12').map((p) => p.employee_id);
  const expected = [ids.active, ids.probation, ids.leaving, ids.leftDec, ids.decHireProbation].sort((a, b) => a - b);
  assert.deepEqual(decIds, expected);
  assert.equal(r.body.created, 5);
  for (const k of ['leftNov', 'suspended', 'client', 'futureHire', 'futureProbation', 'leftNoDate', 'boss']) assert(!decIds.includes(ids[k]), k + ' 不应有 12 月工资条');
  console.log('PASS 验证1 在职/试用期/待离职/12-15离职 都有 12 月工资条，11-20 离职的没有');
  console.log('PASS 验证2 停薪留职、客户账号（以及管理员、离职却没填离职日期的）都没有');
  console.log('PASS 验证3 2027-01-05 入职的（在职、试用期两种）都没有；12-10 入职的试用期员工有');
  const probation = h.slips('2026-12').find((p) => p.employee_id === ids.probation);
  assert.equal(probation.base_salary, 7777); assert.equal(probation.diligence_bonus, 0); assert.equal(probation.skill_allowance, 0);
  const leftDec = h.slips('2026-12').find((p) => p.employee_id === ids.leftDec);
  // 第36轮起 12 月中离职按在职工作日折算：这个内存库没有假日表，只扣周日 → 12 月 27 个工作日，12-01～12-15 在职 13 个
  assert.equal(leftDec.base_salary, Math.round(10000 * 13 / 27)); assert.equal(leftDec.diligence_bonus, Math.round(500 * 13 / 27)); assert.equal(leftDec.skill_allowance, Math.round(300 * 13 / 27)); assert.equal(leftDec.status, '草稿');
  console.log('PASS 试用期按档案现填工资整月算（7777/0/0）；12 月中离职的有工资条，金额按第36轮在职工作日折算');
  assert.equal(JSON.stringify(h.native.prepare("SELECT * FROM payslips WHERE month <= '2026-11' ORDER BY id").all()), histBefore);
  console.log('PASS 生成 12 月时 2026-11 及以前的工资条一张都没变');

  // 验证6：重复生成两次，每人仍一张
  assert.equal((await h.generate('2026-12')).body.created, 0);
  assert.equal((await h.generate('2026-12')).body.created, 0);
  const dup = h.native.prepare("SELECT employee_id, COUNT(*) n FROM payslips WHERE month = '2026-12' GROUP BY employee_id HAVING n > 1").all();
  assert.equal(dup.length, 0); assert.equal(h.slips('2026-12').length, 5);
  console.log('PASS 验证6 同月重复生成，每人仍只有一张');

  // 验证5：已发出/确认/发放的 12 月工资条，重生成时一个数字都不变（改了档案工资也不变）
  const lock = (id, status) => h.native.prepare("UPDATE payslips SET status = ?, bonus = 456.78, withholding_tax = 12.34 WHERE employee_id = ? AND month = '2026-12'").run(status, id);
  lock(ids.active, '待确认'); lock(ids.leftDec, '已确认'); lock(ids.leaving, '已发放');
  const lockedBefore = JSON.stringify(h.native.prepare("SELECT * FROM payslips WHERE month = '2026-12' AND status NOT IN ('草稿','打回') ORDER BY id").all());
  h.native.exec("UPDATE employees SET base_salary = 55555, diligence_bonus = 1, skill_allowance = 2");
  h.native.prepare("INSERT INTO employee_records(employee_id,type,points,content,created_at) VALUES (?,'merit',5,'x','2026-12-05 03:00:00')").run(ids.leftDec);
  assert.equal((await h.generate('2026-12')).status, 200);
  assert.equal(JSON.stringify(h.native.prepare("SELECT * FROM payslips WHERE month = '2026-12' AND status NOT IN ('草稿','打回') ORDER BY id").all()), lockedBefore);
  assert.equal(h.slips('2026-12').find((p) => p.employee_id === ids.probation).base_salary, 55555, '草稿应照常刷新');
  console.log('PASS 验证5 待确认/已确认/已发放的 12 月工资条重新生成后完全不变（草稿照常刷新）');

  // 验证7：普通员工、客户、未登录去生成，被拒，数据不变
  const snap = h.all();
  for (const actor of [{ id: ids.active, name: '在职甲', role: 'employee' }, { id: ids.client, name: '客户庚', role: 'client' }, null]) {
    h.setActor(actor);
    const res = await h.generate('2026-12');
    assert.equal(res.status, actor ? 403 : 401);
    assert.equal(h.all(), snap);
  }
  h.setActor({ id: 1, name: '老板', role: 'admin' });
  console.log('PASS 验证7 普通员工生成被拒（403），客户 403、未登录 401，数据不变');

  // 验证4：11 月生成只给在职员工出，和第35轮之前的路由结果一模一样
  const fresh = createHarness();
  assert.equal((await fresh.generate('2026-11')).status, 200);
  const novIds = fresh.slips('2026-11').map((p) => p.employee_id);
  assert.deepEqual(novIds, [fresh.ids.active]);
  let oldSource = null;
  try { oldSource = execFileSync('git', ['show', `${BEFORE_ROUND_35}:${ROUTE}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* 没有 git 历史时只比名单 */ }
  if (oldSource) {
    assert(!oldSource.includes('WIDER_ELIGIBILITY_MONTH'), '对照版本应是第35轮之前的路由');
    for (const month of ['2026-11', '2026-10', '2025-12']) {
      const a = createHarness(), b = createHarness(oldSource);
      assert.equal((await a.generate(month)).status, 200); assert.equal((await b.generate(month)).status, 200);
      assert.deepEqual(stripVolatile(a.slips(month)), stripVolatile(b.slips(month)), month);
    }
    // 12 月用旧路由只会出在职，用新路由多出 4 人——确认差异只在 12 月起
    const oldDec = createHarness(oldSource); await oldDec.generate('2026-12');
    assert.deepEqual(oldDec.slips('2026-12').map((p) => p.employee_id), [oldDec.ids.active]);
    console.log(`PASS 验证4 生成 2026-11/2026-10/2025-12 和第35轮之前（${BEFORE_ROUND_35}）的路由结果逐字段一致，只出在职员工`);
  } else {
    console.log('PASS 验证4 生成 2026-11 只出在职员工（没有 git 历史，未做旧版逐字段对比）');
  }
  console.log('PASS 全部在内存 SQLite 里跑，没碰 data.db / 线上');
}
if (require.main === module) run().catch((e) => { console.error(e); process.exitCode = 1; });
