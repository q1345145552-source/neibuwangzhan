#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 回归脚本（CommonJS）。 */
// 第37轮：2026-11 及以前工资条锁死；老板（系统分不出老板本人 → 所有管理员）对单张解锁、改数字、锁上，全程留记录。
// 真实 POST/PATCH/DELETE /api/payslips、/api/payslips/flow、/api/payslips/lock、refreshPayslipAutoFields，
// 以及 db.ts 里真实的 payslips 建表语句和第37轮锁表/触发器，全在内存 SQLite 里跑；不碰 data.db、不联网。
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
const { DatabaseSync } = require('node:sqlite');
const root = path.resolve(__dirname, '..');

function loadSource(source, deps) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, URL, Response, Date, Buffer, console, require(name) { if (Object.hasOwn(deps, name)) return deps[name]; throw Error('Forbidden dependency ' + name); } });
  return exports;
}
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const schema = read('src/lib/db.ts');
const tableSql = (table) => { const m = schema.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' \\([\\s\\S]*?\\n\\s*\\)(?=;|\\n)')); assert(m, '找不到建表语句 ' + table); return m[0]; };
const lockBlock = schema.match(/\/\/ <payslip-lock-schema>\s*database\.exec\(`([\s\S]*?)`\);\s*\/\/ <\/payslip-lock-schema>/);
assert(lockBlock, 'db.ts 里找不到第37轮工资条锁建表/触发器');

const ADMIN = { id: 1, name: '老板', role: 'admin' };
const ADMIN2 = { id: 2, name: '副总', role: 'admin' };
const STAFF = { id: 3, name: '员工甲', role: 'employee' };
const CLIENT = { id: 9, name: '客户', role: 'client' };

function createHarness() {
  const native = new DatabaseSync(':memory:');
  for (const t of ['employees', 'leave_requests', 'attendance', 'leave_medical_proofs', 'audit_logs', 'payslips', 'employee_records', 'notifications', 'thai_holidays']) native.exec(tableSql(t));
  let actor = ADMIN;
  const db = { prepare: (sql) => native.prepare(sql), exec: (sql) => native.exec(sql), transaction(fn) { const run = () => { native.exec('BEGIN IMMEDIATE'); try { const v = fn(); native.exec('COMMIT'); return v; } catch (e) { native.exec('ROLLBACK'); throw e; } }; run.immediate = run; return run; } };
  loadSource(read('src/lib/leave-pay-schema.ts'), {}).ensureLeavePaySchema(db);
  const commission = { AUTO_COMMISSION_MONTH: '2026-12', refreshCommissionPayslips() {}, lockPayslipCommissions() {}, releasePayslipCommissions() {} };
  const lock = loadSource(read('src/lib/payslip-lock.ts'), {});
  const workday = loadSource(read('src/lib/workday.ts'), {});
  const payroll = loadSource(read('src/lib/payslips.ts'), { './workday': workday, './commission-payslips': commission, './payslip-lock': lock });
  const logOperation = (a, action, t, id, detail = '') => native.prepare('INSERT INTO audit_logs(actor,action,target_type,target_id,detail) VALUES (?,?,?,?,?)').run(a, action, t, id, detail);
  const deps = {
    'next/server': { NextResponse: Object.assign(function (body, init) { return new Response(body, init); }, { json: (body, init) => Response.json(body, init) }) },
    '@/lib/db': { getDb: () => db, logOperation, sendNotification() {} },
    '@/lib/auth': { verifyAuth: async () => actor, isStaff: (a) => ['admin', 'employee'].includes(a.role) },
    '@/lib/req': { readJson: (r) => r.json() },
    '@/lib/commission-payslips': commission,
    '@/lib/payslips': payroll,
    '@/lib/payslip-lock': lock,
    '@/lib/notification-types': { PAYSLIP_REJECTED_TITLE: '工资单被打回', PAYSLIP_PAID_TITLE: '工资已发放' },
    '@/lib/time': { bangkokMonthKey: () => '2027-01' },
  };
  const routes = {
    payslips: loadSource(read('src/app/api/payslips/route.ts'), deps),
    flow: loadSource(read('src/app/api/payslips/flow/route.ts'), deps),
    lock: loadSource(read('src/app/api/payslips/lock/route.ts'), deps),
  };
  const emp = native.prepare("INSERT INTO employees(id,name,email,role,status,hire_date,base_salary,diligence_bonus,skill_allowance) VALUES (?,?,?,?,'在职','2024-01-01',?,?,?)");
  emp.run(ADMIN.id, ADMIN.name, 'boss@x.test', 'admin', 0, 0, 0);
  emp.run(ADMIN2.id, ADMIN2.name, 'boss2@x.test', 'admin', 0, 0, 0);
  emp.run(STAFF.id, STAFF.name, 'a@x.test', 'employee', 20000, 1000, 2000);
  emp.run(4, '员工乙', 'b@x.test', 'employee', 18000, 1000, 1500);
  emp.run(5, '员工丙', 'c@x.test', 'employee', 25000, 1000, 0);
  return {
    native, db, payroll, lock,
    setActor(a) { actor = a; },
    applyLockSchema() { native.exec(lockBlock[1]); },
    async call(route, method, body, query = '') {
      const res = await routes[route][method](new Request('http://fixture/api/x' + query, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }));
      return { status: res.status, body: await res.json() };
    },
  };
}

// 已有的历史工资条：各种状态都有（含 11 月草稿、打回、待确认、已确认、已发放）
const LEGACY = [
  [3, '员工甲', '2026-10', '已发放', 1200, 300, 150, 640], [4, '员工乙', '2026-10', '已发放', 0, 0, 0, 0],
  [3, '员工甲', '2026-11', '草稿', 500, 800, 100, 320], [4, '员工乙', '2026-11', '已确认', 250, 0, 0, 120],
  [5, '员工丙', '2026-11', '打回', 0, 1600, 75, 210], [5, '员工丙', '2026-09', '待确认', 99.5, 10, 0, 5],
];
const all = (h) => h.native.prepare('SELECT * FROM payslips ORDER BY id').all().map((r) => ({ ...r }));
const oldSlips = (h) => all(h).filter((r) => r.month < '2026-12');
const byKey = (h, empId, month) => ({ ...h.native.prepare('SELECT * FROM payslips WHERE employee_id = ? AND month = ?').get(empId, month) });

async function run() {
  const h = createHarness();
  // 先按「升级前」的库插历史数据（还没有锁表/触发器），再升级，模拟线上已有数据
  const ins = h.native.prepare(`INSERT INTO payslips(employee_id,employee_name,month,status,bonus,commission,overtime,withholding_tax,base_salary,diligence_bonus,skill_allowance,merit_income,social_security,late_deduction,personal_leave_deduction,sick_leave_deduction,absence_deduction,demerit_deduction,reject_reason,summary)
    VALUES (?,?,?,?,?,?,?,?,20000,1000,2000,30,750,45.5,0,0,333.33,20,?,'{"attendance_days":20}')`);
  for (const [e, n, m, st, b, c, o, t] of LEGACY) ins.run(e, n, m, st, b, c, o, t, st === '打回' ? '加班费少算了' : '');
  const beforeUpgrade = oldSlips(h);
  h.applyLockSchema(); h.applyLockSchema(); // 重复执行也没事（IF NOT EXISTS）
  h.setActor(ADMIN);
  let r = await h.call('payslips', 'GET', undefined, '?month=2026-11'); assert.equal(r.status, 200);
  assert(r.body.every((p) => p.lock_state === 'locked'), '11 月工资条列表上都要标「已锁」');
  assert.deepEqual(oldSlips(h), beforeUpgrade, '升级/加锁本身不能改历史工资条任何字段');
  const oct = byKey(h, 3, '2026-10'), nov = byKey(h, 3, '2026-11'), novOther = byKey(h, 5, '2026-11');

  // 12 月草稿（之后验证8 用）
  r = await h.call('payslips', 'POST', { month: '2026-12' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.created, 3);
  const snapAll = oldSlips(h);
  assert.deepEqual(snapAll, beforeUpgrade, '生成 12 月不能碰 11 月及以前');

  // ── 验证1：改 10 月奖金被拒，提示已锁住
  r = await h.call('payslips', 'PATCH', { id: oct.id, bonus: 9999 });
  assert.equal(r.status, 423); assert.match(r.body.error, /锁住/);
  for (const f of ['commission', 'overtime', 'withholding_tax']) { r = await h.call('payslips', 'PATCH', { id: oct.id, [f]: 1 }); assert.equal(r.status, 423, f); }
  r = await h.call('payslips', 'PATCH', { id: nov.id, bonus: 1 }); assert.equal(r.status, 423, '11 月草稿也锁住');
  assert.deepEqual(oldSlips(h), snapAll);
  console.log('PASS 验证1 管理员改 10 月工资条奖金（以及佣金/加班费/预扣税、11 月草稿）→ 423「' + (await h.call('payslips', 'PATCH', { id: oct.id, bonus: 1 })).body.error + '」');

  // ── 验证2：删 11 月草稿被拒
  r = await h.call('payslips', 'DELETE', { id: nov.id }); assert.equal(r.status, 423); assert.match(r.body.error, /锁住/);
  r = await h.call('payslips', 'DELETE', { id: novOther.id }); assert.equal(r.status, 423, '11 月打回的也不能删');
  assert.throws(() => h.native.prepare('DELETE FROM payslips WHERE id = ?').run(nov.id), /锁住/, '库里触发器兜底：直接删也删不掉');
  assert.deepEqual(oldSlips(h), snapAll);
  console.log('PASS 验证2 删 11 月草稿工资条 → 423「' + r.body.error + '」；直接写 SQL 删也被库里的触发器挡住');

  // ── 验证3：重新生成 11 月，所有 11 月工资条一个数字都不变（先改员工工资、加功过，确保真要重算也会不一样）
  h.native.prepare('UPDATE employees SET base_salary = 99999, diligence_bonus = 7777 WHERE id IN (3,4,5)').run();
  h.native.prepare("INSERT INTO employee_records(employee_id, type, points, created_at) VALUES (3, 'merit', 5, '2026-11-15 10:00:00')").run();
  r = await h.call('payslips', 'POST', { month: '2026-11' }); assert.equal(r.status, 423); assert.match(r.body.error, /锁住/);
  r = await h.call('payslips', 'POST', { month: '2026-10' }); assert.equal(r.status, 423);
  for (const [e, m] of [[3, '2026-11'], [5, '2026-11'], [3, '2026-10'], [5, '2026-09']]) assert.equal(h.payroll.refreshPayslipAutoFields(h.db, e, m), false, '改工资后刷新草稿不碰 ' + m);
  assert.throws(() => h.native.prepare('UPDATE payslips SET base_salary = 1 WHERE id = ?').run(nov.id), /锁住/, '直接写 SQL 改也被触发器挡住');
  // 状态流转也都不行（发送/确认/打回/发放）
  for (const [who, id, action] of [[ADMIN, nov.id, 'send'], [ADMIN, novOther.id, 'send'], [ADMIN, byKey(h, 4, '2026-11').id, 'pay'], [STAFF, byKey(h, 5, '2026-09').id, 'confirm'], [{ id: 5, name: '员工丙', role: 'employee' }, byKey(h, 5, '2026-09').id, 'reject']]) {
    h.setActor(who); r = await h.call('flow', 'POST', { id, action, reason: '想改' }); assert.equal(r.status, 423, action); assert.match(r.body.error, /锁住/);
  }
  h.setActor(ADMIN);
  assert.deepEqual(oldSlips(h), snapAll, '重新生成/改工资/状态流转后 11 月及以前一个字段都不能变');
  console.log('PASS 验证3 改了员工工资和功过后重新生成 11 月 → 423 不动；工资档案刷新草稿跳过 ≤11 月；发送/确认/打回/发放都 423；所有 ≤11 月工资条逐字段不变');

  // ── 验证7：普通员工 / 客户去解锁或修改，被拒绝
  for (const who of [STAFF, CLIENT]) {
    h.setActor(who);
    r = await h.call('lock', 'POST', { id: nov.id, action: 'unlock', reason: '我想改' }); assert.equal(r.status, 403, who.role + ' 解锁');
    r = await h.call('lock', 'GET', undefined, '?id=' + nov.id); assert.equal(r.status, 403, who.role + ' 看记录');
    r = await h.call('payslips', 'PATCH', { id: nov.id, bonus: 1 }); assert.equal(r.status, 403, who.role + ' 修改');
    r = await h.call('payslips', 'DELETE', { id: nov.id }); assert.equal(r.status, 403, who.role + ' 删除');
  }
  h.setActor(ADMIN);
  assert.equal(h.native.prepare('SELECT COUNT(*) c FROM payslip_lock_logs').get().c, 0);
  console.log('PASS 验证7 普通员工、客户账号去解锁/看记录/修改/删除 → 403，一条记录都没写');

  // ── 验证4：不写原因被拒；写原因解锁 → 改奖金 → 锁上，三条记录
  r = await h.call('lock', 'POST', { id: nov.id, action: 'unlock' }); assert.equal(r.status, 400); assert.match(r.body.error, /原因/);
  r = await h.call('lock', 'POST', { id: nov.id, action: 'unlock', reason: '   ' }); assert.equal(r.status, 400, '只写空格也算没写');
  r = await h.call('lock', 'POST', { id: nov.id, action: 'lock' }); assert.equal(r.status, 409, '没解锁的不能锁上');
  r = await h.call('lock', 'POST', { id: byKey(h, 3, '2026-12').id, action: 'unlock', reason: 'x' }); assert.equal(r.status, 400, '12 月的不用解锁');
  assert.equal(h.native.prepare('SELECT COUNT(*) c FROM payslip_lock_logs').get().c, 0);
  r = await h.call('lock', 'POST', { id: nov.id, action: 'unlock', reason: '11月奖金漏算 300' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.lock_state, 'unlocked');
  r = await h.call('payslips', 'GET', undefined, '?month=2026-11');
  assert.equal(r.body.find((p) => p.id === nov.id).lock_state, 'unlocked', '列表上显示解锁中');
  assert(r.body.filter((p) => p.id !== nov.id).every((p) => p.lock_state === 'locked'));
  r = await h.call('payslips', 'PATCH', { id: nov.id, bonus: 800, overtime: 100 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.bonus, 800);
  // 解锁中也不能改状态、不能删
  r = await h.call('flow', 'POST', { id: nov.id, action: 'send' }); assert.equal(r.status, 423, '解锁中也不能改状态');
  r = await h.call('payslips', 'DELETE', { id: nov.id }); assert.equal(r.status, 423, '解锁中也不能删');
  assert.throws(() => h.native.prepare("UPDATE payslips SET status = '已发放' WHERE id = ?").run(nov.id), /锁住/, '解锁中直接改状态也被触发器挡住');
  assert.throws(() => h.native.prepare('UPDATE payslips SET base_salary = 1 WHERE id = ?').run(nov.id), /锁住/, '解锁中只能改那四个数字');
  r = await h.call('lock', 'POST', { id: nov.id, action: 'lock' }); assert.equal(r.status, 200); assert.equal(r.body.lock_state, 'locked');
  r = await h.call('payslips', 'PATCH', { id: nov.id, bonus: 900 }); assert.equal(r.status, 423, '锁上后又改不了');
  r = await h.call('lock', 'GET', undefined, '?id=' + nov.id); assert.equal(r.status, 200);
  const logs = r.body.logs;
  assert.equal(logs.length, 3, JSON.stringify(logs));
  assert.deepEqual(logs.map((l) => l.action), ['解锁', '修改', '锁上']);
  for (const l of logs) { assert.equal(l.actor_name, '老板'); assert.equal(l.reason, '11月奖金漏算 300'); assert.match(l.created_at, /^\d{4}-\d{2}-\d{2}T/); }
  assert.equal(logs[1].field, 'bonus'); assert.equal(logs[1].field_label, '奖金'); assert.equal(logs[1].old_value, 500); assert.equal(logs[1].new_value, 800);
  const after = byKey(h, 3, '2026-11');
  assert.deepEqual({ ...after, bonus: 500 }, nov, '这张只有奖金变了，其他字段（含状态、加班费）都没动');
  assert.throws(() => h.native.prepare('DELETE FROM payslip_lock_logs').run(), /不能删除/, '记录不能删');
  assert.throws(() => h.native.prepare("UPDATE payslip_lock_logs SET reason = 'x'").run(), /不能修改/, '记录不能改');
  console.log('PASS 验证4 不写原因 → 400「解锁要写原因」；写原因解锁成功 → 奖金 500 改成 800 → 锁上。这张上 3 条记录：' + logs.map((l) => `${l.action}${l.action === '修改' ? `(${l.field_label} ${l.old_value}→${l.new_value})` : ''}「${l.reason}」`).join('、') + '；记录删不掉也改不了');

  // 验证4 里同时传了 overtime=100，和原值一样 → 不记录（只记真的变了的数字）
  // ── 验证5：解锁一张时，同月别的仍改不了
  r = await h.call('lock', 'POST', { id: nov.id, action: 'unlock', reason: '再核一次' }); assert.equal(r.status, 200);
  for (const other of [byKey(h, 4, '2026-11'), byKey(h, 5, '2026-11'), oct]) {
    r = await h.call('payslips', 'PATCH', { id: other.id, bonus: 1 }); assert.equal(r.status, 423, '同月/别月其他工资条仍锁着');
    assert.throws(() => h.native.prepare('UPDATE payslips SET bonus = 1 WHERE id = ?').run(other.id), /锁住/);
  }
  r = await h.call('payslips', 'POST', { month: '2026-11' }); assert.equal(r.status, 423, '有一张解锁中，重新生成仍不动');
  r = await h.call('lock', 'POST', { id: nov.id, action: 'lock', reason: '核对无误' }); assert.equal(r.status, 200);
  assert.equal(r.body.logs.at(-1).reason, '核对无误');
  console.log('PASS 验证5 解锁 员工甲 11 月这一张时，员工乙/员工丙 11 月和 10 月工资条改 → 423，直接写 SQL 也挡住');

  // ── 验证6：分不清老板本人 → 所有管理员都能解锁
  h.setActor(ADMIN2);
  assert.equal(h.lock.canUnlockPayslip(ADMIN2), true);
  r = await h.call('lock', 'POST', { id: oct.id, action: 'unlock', reason: '副总核对' }); assert.equal(r.status, 200, '系统分不出老板本人，按所有管理员都能解锁');
  r = await h.call('lock', 'POST', { id: oct.id, action: 'lock' }); assert.equal(r.status, 200);
  assert.deepEqual(r.body.logs.map((l) => [l.action, l.actor_name, l.reason]), [['解锁', '副总', '副总核对'], ['锁上', '副总', '副总核对']]);
  h.setActor(ADMIN);
  console.log('PASS 验证6 系统里管理员都是 role=admin，没有区分老板本人的字段 → 按所有管理员都能解锁处理（另一个管理员「副总」解锁成功，记录上写的是副总）');

  // ── 验证8：12 月草稿照常改和重新生成
  const dec = byKey(h, 3, '2026-12');
  r = await h.call('payslips', 'PATCH', { id: dec.id, bonus: 456, overtime: 78 }); assert.equal(r.status, 200); assert.equal(r.body.bonus, 456);
  assert.equal(h.native.prepare('SELECT COUNT(*) c FROM payslip_lock_logs WHERE payslip_id = ?').get(dec.id).c, 0, '12 月的修改不进锁记录');
  r = await h.call('payslips', 'POST', { month: '2026-12' }); assert.equal(r.status, 200); assert.equal(r.body.created, 0);
  const dec2 = byKey(h, 3, '2026-12');
  assert.equal(dec2.base_salary, 99999, '重新生成按最新工资刷新自动项'); assert.equal(dec2.bonus, 456, '手填奖金保留');
  assert.equal(h.payroll.refreshPayslipAutoFields(h.db, 4, '2026-12'), true, '12 月草稿仍随工资档案刷新');
  const dec4 = byKey(h, 4, '2026-12');
  h.setActor(ADMIN); r = await h.call('flow', 'POST', { id: dec4.id, action: 'send' }); assert.equal(r.status, 200, '12 月照常发送');
  r = await h.call('payslips', 'DELETE', { id: byKey(h, 5, '2026-12').id }); assert.equal(r.status, 200, '12 月草稿照常能删');
  h.native.prepare('DELETE FROM payslips WHERE id = ?').run(dec.id); // 12 月不受触发器影响
  console.log('PASS 验证8 12 月草稿改奖金/加班费、重新生成（自动项刷新、手填保留）、发送、删除都照常');

  // ── 验证9：11 月及以前全部工资条逐项对比（除了验证4 里老板解锁改过奖金的那一张的奖金）
  const final = oldSlips(h);
  assert.deepEqual(final.map((row) => row.id === nov.id ? { ...row, bonus: 500 } : row), beforeUpgrade, '≤11 月全部内容逐项一致');
  assert.deepEqual(final.filter((row) => row.id !== nov.id), beforeUpgrade.filter((row) => row.id !== nov.id), '没解锁过的工资条一个字段都没变');
  const fieldCount = Object.keys(beforeUpgrade[0]).length * beforeUpgrade.length;
  console.log(`PASS 验证9 加锁前后 ${beforeUpgrade.length} 张 ≤11 月工资条 × 全部字段（共 ${fieldCount} 项）逐项对比一致；唯一差别是验证4 老板解锁后有记录的那次奖金 500→800`);
  console.log('PASS 全部在内存 SQLite 里跑，没碰 data.db / 线上');
}
if (require.main === module) run().catch((e) => { console.error(e); process.exitCode = 1; });
