#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 回归脚本（CommonJS）。 */
// 第37轮（补改后）：2026-10 及以前工资条锁死；11 月照旧规则在系统里正常生成/修改/发出；12 月起新规则。
// 老板（系统分不出老板本人 → 所有管理员）对单张解锁、改数字、锁上，全程留记录。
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
const FULL = { base_salary: 20000, diligence_bonus: 1000, skill_allowance: 2000 };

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
  const emp = native.prepare("INSERT INTO employees(id,name,email,role,status,hire_date,resignation_date,base_salary,diligence_bonus,skill_allowance) VALUES (?,?,?,?,?,?,?,?,?,?)");
  emp.run(ADMIN.id, ADMIN.name, 'boss@x.test', 'admin', '在职', '2024-01-01', '', 0, 0, 0);
  emp.run(ADMIN2.id, ADMIN2.name, 'boss2@x.test', 'admin', '在职', '2024-01-01', '', 0, 0, 0);
  emp.run(STAFF.id, STAFF.name, 'a@x.test', 'employee', '在职', '2024-01-01', '', FULL.base_salary, FULL.diligence_bonus, FULL.skill_allowance);
  emp.run(4, '月中入职乙', 'b@x.test', 'employee', '在职', '2026-11-16', '', FULL.base_salary, FULL.diligence_bonus, FULL.skill_allowance);
  emp.run(5, '员工丙', 'c@x.test', 'employee', '在职', '2024-01-01', '', 25000, 1000, 0);
  emp.run(6, '试用期丁', 'd@x.test', 'employee', '试用期', '2025-06-01', '', 15000, 500, 0);
  emp.run(7, '十二月离职戊', 'e@x.test', 'employee', '离职', '2024-01-01', '2026-12-10', 18000, 1000, 0);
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

// 已有的历史工资条（线上 9、10 月全是草稿；这里各种状态都放，锁要对所有状态生效）
const LEGACY = [
  [3, '员工甲', '2026-10', '草稿', 500, 800, 100, 320], [5, '员工丙', '2026-10', '打回', 0, 1600, 75, 210],
  [3, '员工甲', '2026-09', '已发放', 1200, 300, 150, 640], [5, '员工丙', '2026-09', '待确认', 99.5, 10, 0, 5],
  [5, '员工丙', '2026-08', '已确认', 250, 0, 0, 120],
];
const all = (h) => h.native.prepare('SELECT * FROM payslips ORDER BY id').all().map((r) => ({ ...r }));
const oldSlips = (h) => all(h).filter((r) => r.month < '2026-11');
const byKey = (h, empId, month) => { const r = h.native.prepare('SELECT * FROM payslips WHERE employee_id = ? AND month = ?').get(empId, month); return r ? { ...r } : undefined; };

async function run() {
  const h = createHarness();
  // 先按「升级前」的库插历史数据，并装上补改前的旧版触发器（锁到 2026-11 及以前），模拟已有的库升级
  const ins = h.native.prepare(`INSERT INTO payslips(employee_id,employee_name,month,status,bonus,commission,overtime,withholding_tax,base_salary,diligence_bonus,skill_allowance,merit_income,social_security,late_deduction,personal_leave_deduction,sick_leave_deduction,absence_deduction,demerit_deduction,reject_reason,summary)
    VALUES (?,?,?,?,?,?,?,?,20000,1000,2000,30,750,45.5,0,0,333.33,20,?,'{"attendance_days":20}')`);
  for (const [e, n, m, st, b, c, o, t] of LEGACY) ins.run(e, n, m, st, b, c, o, t, st === '打回' ? '加班费少算了' : '');
  const beforeUpgrade = oldSlips(h);
  h.native.exec(lockBlock[1].replace(/DROP TRIGGER IF EXISTS [a-z_]+;/g, '').replace(/CREATE TRIGGER /g, 'CREATE TRIGGER IF NOT EXISTS ').replace(/'2026-11'/g, "'2026-12'"));
  h.native.exec("INSERT INTO payslips(employee_id,employee_name,month,status) VALUES (5,'员工丙','2026-11','草稿')");
  assert.throws(() => h.native.prepare("UPDATE payslips SET bonus = 1 WHERE month = '2026-11'").run(), /锁住/, '旧版触发器会锁 11 月');
  h.applyLockSchema(); h.applyLockSchema(); // 新版：先删再建，重复执行也没事
  h.native.prepare("UPDATE payslips SET bonus = 1 WHERE month = '2026-11'").run();
  h.native.prepare("DELETE FROM payslips WHERE month = '2026-11'").run();
  assert.equal(h.native.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%2026-12%'").get().c, 0, '旧版触发器已被替换');
  console.log('PASS 已有库升级：先删再建触发器，补改前锁 11 月的旧触发器被换成锁 10 月及以前，11 月可写');

  h.setActor(ADMIN);
  let r = await h.call('payslips', 'GET', undefined, '?month=2026-10'); assert.equal(r.status, 200);
  assert(r.body.length === 2 && r.body.every((p) => p.lock_state === 'locked'), '10 月工资条列表上都要标「已锁」');
  assert.deepEqual(oldSlips(h), beforeUpgrade, '升级/加锁本身不能改历史工资条任何字段');
  const oct = byKey(h, 3, '2026-10'), octOther = byKey(h, 5, '2026-10'), sep = byKey(h, 3, '2026-09');
  const snapAll = oldSlips(h);

  // ── 验证1：改 10 月奖金被拒，提示已锁住
  r = await h.call('payslips', 'PATCH', { id: oct.id, bonus: 9999 });
  assert.equal(r.status, 423); assert.match(r.body.error, /10 月及以前.*锁住/);
  for (const f of ['commission', 'overtime', 'withholding_tax']) { r = await h.call('payslips', 'PATCH', { id: oct.id, [f]: 1 }); assert.equal(r.status, 423, f); }
  r = await h.call('payslips', 'PATCH', { id: sep.id, bonus: 1 }); assert.equal(r.status, 423, '9 月已发放也锁住');
  assert.deepEqual(oldSlips(h), snapAll);
  console.log('PASS 验证1 管理员改 10 月草稿工资条奖金（以及佣金/加班费/预扣税、9 月的）→ 423「' + (await h.call('payslips', 'PATCH', { id: oct.id, bonus: 1 })).body.error + '」');

  // ── 验证2：删 10 月草稿被拒
  r = await h.call('payslips', 'DELETE', { id: oct.id }); assert.equal(r.status, 423); assert.match(r.body.error, /锁住/);
  r = await h.call('payslips', 'DELETE', { id: octOther.id }); assert.equal(r.status, 423, '10 月打回的也不能删');
  assert.throws(() => h.native.prepare('DELETE FROM payslips WHERE id = ?').run(oct.id), /锁住/, '库里触发器兜底：直接删也删不掉');
  assert.deepEqual(oldSlips(h), snapAll);
  console.log('PASS 验证2 删 10 月草稿工资条 → 423「' + r.body.error + '」；直接写 SQL 删也被库里的触发器挡住');

  // ── 验证3：重新生成 10 月，所有 10 月及以前一个数字都不变（先改员工工资、加功过，确保真要重算会不一样）
  h.native.prepare('UPDATE employees SET base_salary = base_salary + 1111 WHERE id IN (3,5)').run();
  h.native.prepare("INSERT INTO employee_records(employee_id, type, points, created_at) VALUES (3, 'merit', 5, '2026-10-15 10:00:00')").run();
  for (const m of ['2026-10', '2026-09']) { r = await h.call('payslips', 'POST', { month: m }); assert.equal(r.status, 423, m); assert.match(r.body.error, /锁住/); }
  for (const [e, m] of [[3, '2026-10'], [5, '2026-10'], [3, '2026-09'], [5, '2026-09']]) assert.equal(h.payroll.refreshPayslipAutoFields(h.db, e, m), false, '改工资后刷新草稿不碰 ' + m);
  assert.throws(() => h.native.prepare('UPDATE payslips SET base_salary = 1 WHERE id = ?').run(oct.id), /锁住/, '直接写 SQL 改也被触发器挡住');
  for (const [who, id, action] of [[ADMIN, oct.id, 'send'], [ADMIN, octOther.id, 'send'], [ADMIN, byKey(h, 5, '2026-08').id, 'pay'], [{ id: 5, name: '员工丙', role: 'employee' }, byKey(h, 5, '2026-09').id, 'confirm'], [{ id: 5, name: '员工丙', role: 'employee' }, byKey(h, 5, '2026-09').id, 'reject']]) {
    h.setActor(who); r = await h.call('flow', 'POST', { id, action, reason: '想改' }); assert.equal(r.status, 423, action); assert.match(r.body.error, /锁住/);
  }
  h.setActor(ADMIN);
  h.native.prepare('UPDATE employees SET base_salary = base_salary - 1111 WHERE id IN (3,5)').run();
  h.native.prepare("DELETE FROM employee_records").run();
  assert.deepEqual(oldSlips(h), snapAll, '重新生成/改工资/状态流转后 10 月及以前一个字段都不能变');
  console.log('PASS 验证3 改了员工工资和功过后重新生成 10 月/9 月 → 423 不动；工资档案刷新草稿跳过 ≤10 月；发送/确认/打回/发放都 423；所有 ≤10 月工资条逐字段不变');

  // ── 验证7：普通员工 / 客户去解锁或修改，被拒绝
  for (const who of [STAFF, CLIENT]) {
    h.setActor(who);
    r = await h.call('lock', 'POST', { id: oct.id, action: 'unlock', reason: '我想改' }); assert.equal(r.status, 403, who.role + ' 解锁');
    r = await h.call('lock', 'GET', undefined, '?id=' + oct.id); assert.equal(r.status, 403, who.role + ' 看记录');
    r = await h.call('payslips', 'PATCH', { id: oct.id, bonus: 1 }); assert.equal(r.status, 403, who.role + ' 修改');
    r = await h.call('payslips', 'DELETE', { id: oct.id }); assert.equal(r.status, 403, who.role + ' 删除');
  }
  h.setActor(ADMIN);
  assert.equal(h.native.prepare('SELECT COUNT(*) c FROM payslip_lock_logs').get().c, 0);
  console.log('PASS 验证7 普通员工、客户账号去解锁/看记录/修改/删除 → 403，一条记录都没写');

  // ── 验证4：不写原因被拒；写原因解锁 → 改奖金 → 锁上，三条记录
  r = await h.call('lock', 'POST', { id: oct.id, action: 'unlock' }); assert.equal(r.status, 400); assert.match(r.body.error, /原因/);
  r = await h.call('lock', 'POST', { id: oct.id, action: 'unlock', reason: '   ' }); assert.equal(r.status, 400, '只写空格也算没写');
  r = await h.call('lock', 'POST', { id: oct.id, action: 'lock' }); assert.equal(r.status, 409, '没解锁的不能锁上');
  assert.equal(h.native.prepare('SELECT COUNT(*) c FROM payslip_lock_logs').get().c, 0);
  r = await h.call('lock', 'POST', { id: oct.id, action: 'unlock', reason: '10月奖金漏算 300' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.lock_state, 'unlocked');
  r = await h.call('payslips', 'GET', undefined, '?month=2026-10');
  assert.equal(r.body.find((p) => p.id === oct.id).lock_state, 'unlocked', '列表上显示解锁中');
  assert.equal(r.body.find((p) => p.id === octOther.id).lock_state, 'locked');
  r = await h.call('payslips', 'PATCH', { id: oct.id, bonus: 800, overtime: 100 }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.bonus, 800);
  r = await h.call('flow', 'POST', { id: oct.id, action: 'send' }); assert.equal(r.status, 423, '解锁中也不能改状态');
  r = await h.call('payslips', 'DELETE', { id: oct.id }); assert.equal(r.status, 423, '解锁中也不能删');
  assert.throws(() => h.native.prepare("UPDATE payslips SET status = '已发放' WHERE id = ?").run(oct.id), /锁住/, '解锁中直接改状态也被触发器挡住');
  assert.throws(() => h.native.prepare('UPDATE payslips SET base_salary = 1 WHERE id = ?').run(oct.id), /锁住/, '解锁中只能改那四个数字');
  r = await h.call('lock', 'POST', { id: oct.id, action: 'lock' }); assert.equal(r.status, 200); assert.equal(r.body.lock_state, 'locked');
  r = await h.call('payslips', 'PATCH', { id: oct.id, bonus: 900 }); assert.equal(r.status, 423, '锁上后又改不了');
  r = await h.call('lock', 'GET', undefined, '?id=' + oct.id); assert.equal(r.status, 200);
  const logs = r.body.logs;
  assert.deepEqual(logs.map((l) => l.action), ['解锁', '修改', '锁上'], JSON.stringify(logs));
  for (const l of logs) { assert.equal(l.actor_name, '老板'); assert.equal(l.reason, '10月奖金漏算 300'); assert.match(l.created_at, /^\d{4}-\d{2}-\d{2}T/); }
  assert.equal(logs[1].field, 'bonus'); assert.equal(logs[1].field_label, '奖金'); assert.equal(logs[1].old_value, 500); assert.equal(logs[1].new_value, 800);
  assert.deepEqual({ ...byKey(h, 3, '2026-10'), bonus: 500 }, oct, '这张只有奖金变了，其他字段（含状态、加班费）都没动');
  assert.throws(() => h.native.prepare('DELETE FROM payslip_lock_logs').run(), /不能删除/, '记录不能删');
  assert.throws(() => h.native.prepare("UPDATE payslip_lock_logs SET reason = 'x'").run(), /不能修改/, '记录不能改');
  console.log('PASS 验证4 不写原因 → 400「解锁要写原因」；写原因解锁 10 月一张 → 奖金 500 改成 800 → 锁上。这张上 3 条记录：' + logs.map((l) => `${l.action}${l.action === '修改' ? `(${l.field_label} ${l.old_value}→${l.new_value})` : ''}「${l.reason}」`).join('、') + '；记录删不掉也改不了');

  // ── 验证5：解锁一张时，同月别的仍改不了
  r = await h.call('lock', 'POST', { id: oct.id, action: 'unlock', reason: '再核一次' }); assert.equal(r.status, 200);
  for (const other of [octOther, sep, byKey(h, 5, '2026-09')]) {
    r = await h.call('payslips', 'PATCH', { id: other.id, bonus: 1 }); assert.equal(r.status, 423, '同月/别月其他工资条仍锁着');
    assert.throws(() => h.native.prepare('UPDATE payslips SET bonus = 1 WHERE id = ?').run(other.id), /锁住/);
  }
  r = await h.call('payslips', 'POST', { month: '2026-10' }); assert.equal(r.status, 423, '有一张解锁中，重新生成仍不动');
  r = await h.call('lock', 'POST', { id: oct.id, action: 'lock', reason: '核对无误' }); assert.equal(r.status, 200);
  assert.equal(r.body.logs.at(-1).reason, '核对无误');
  console.log('PASS 验证5 解锁 员工甲 10 月这一张时，员工丙 10 月和 9 月工资条改 → 423，直接写 SQL 也挡住');

  // ── 验证6：分不清老板本人 → 所有管理员都能解锁
  h.setActor(ADMIN2);
  assert.equal(h.lock.canUnlockPayslip(ADMIN2), true);
  r = await h.call('lock', 'POST', { id: sep.id, action: 'unlock', reason: '副总核对' }); assert.equal(r.status, 200, '系统分不出老板本人，按所有管理员都能解锁');
  r = await h.call('lock', 'POST', { id: sep.id, action: 'lock' }); assert.equal(r.status, 200);
  assert.deepEqual(r.body.logs.map((l) => [l.action, l.actor_name, l.reason]), [['解锁', '副总', '副总核对'], ['锁上', '副总', '副总核对']]);
  h.setActor(ADMIN);
  console.log('PASS 验证6 系统里管理员都是 role=admin，没有区分老板本人的字段 → 按所有管理员都能解锁处理（另一个管理员「副总」解锁成功，记录上写的是副总）');

  // ── 11 月：照旧规则（35/36 轮之前）在系统里正常走完
  r = await h.call('payslips', 'POST', { month: '2026-11' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.created, 3);
  assert.deepEqual(r.body.payslips.map((p) => p.employee_id).sort(), [3, 4, 5], '11 月旧挑人规则：只出在职（试用期丁、离职戊不出）');
  assert(r.body.payslips.every((p) => p.lock_state === undefined || p.lock_state === 'open'));
  r = await h.call('payslips', 'GET', undefined, '?month=2026-11'); assert(r.body.every((p) => p.lock_state === 'open'), '11 月列表不显示锁');
  const novMid = byKey(h, 4, '2026-11');
  assert.deepEqual([novMid.base_salary, novMid.diligence_bonus, novMid.skill_allowance], [FULL.base_salary, FULL.diligence_bonus, FULL.skill_allowance], '11 月 16 日入职的按整月金额，不折算');
  assert(!('proration' in JSON.parse(novMid.summary)), '11 月不出现在职折算');
  r = await h.call('lock', 'POST', { id: novMid.id, action: 'unlock', reason: 'x' }); assert.equal(r.status, 400, '11 月没有锁，不用解锁'); assert.match(r.body.error, /11 月起/);
  const nov = byKey(h, 3, '2026-11');
  r = await h.call('payslips', 'PATCH', { id: nov.id, bonus: 300, commission: 450, overtime: 60, withholding_tax: 90 }); assert.equal(r.status, 200);
  assert.deepEqual([r.body.bonus, r.body.commission, r.body.overtime, r.body.withholding_tax], [300, 450, 60, 90], '11 月照旧能手填佣金');
  h.native.prepare('UPDATE employees SET skill_allowance = 2500 WHERE id = 3').run();
  assert.equal(h.payroll.refreshPayslipAutoFields(h.db, 3, '2026-11'), true, '11 月草稿照常随工资档案刷新');
  r = await h.call('payslips', 'POST', { month: '2026-11' }); assert.equal(r.status, 200); assert.equal(r.body.created, 0);
  assert.equal(byKey(h, 3, '2026-11').skill_allowance, 2500); assert.equal(byKey(h, 3, '2026-11').bonus, 300, '重新生成保留手填');
  r = await h.call('flow', 'POST', { id: nov.id, action: 'send' }); assert.equal(r.status, 200); assert.equal(r.body.status, '待确认');
  h.setActor({ id: 3, name: '员工甲', role: 'employee' });
  r = await h.call('flow', 'POST', { id: nov.id, action: 'confirm' }); assert.equal(r.status, 200); assert.equal(r.body.status, '已确认');
  h.setActor(ADMIN);
  r = await h.call('flow', 'POST', { id: nov.id, action: 'pay' }); assert.equal(r.status, 200); assert.equal(r.body.status, '已发放');
  r = await h.call('payslips', 'DELETE', { id: byKey(h, 5, '2026-11').id }); assert.equal(r.status, 200, '11 月草稿照常能删');
  assert.equal(byKey(h, 5, '2026-11'), undefined);
  assert.equal(h.native.prepare("SELECT COUNT(*) c FROM payslip_lock_logs WHERE month = '2026-11'").get().c, 0, '11 月的操作不进锁记录');
  console.log('PASS 11 月照旧规则：生成只出在职（试用期/离职不出）、月中入职按整月不折算；改草稿（含手填佣金）、工资档案刷新、重新生成、发送、员工确认、发放、删草稿全部照常；11 月不能也不用解锁');

  // ── 验证8：12 月照新规则
  r = await h.call('payslips', 'POST', { month: '2026-12' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.payslips.map((p) => p.employee_id).sort(), [3, 4, 5, 6, 7], '12 月新挑人规则：试用期、本月离职的也出');
  const decLeave = byKey(h, 7, '2026-12');
  assert(JSON.parse(decLeave.summary).proration, '12 月 10 日离职的按在职工作日折算'); assert(decLeave.base_salary < 18000);
  const dec = byKey(h, 3, '2026-12');
  r = await h.call('payslips', 'PATCH', { id: dec.id, bonus: 456, overtime: 78 }); assert.equal(r.status, 200); assert.equal(r.body.bonus, 456);
  r = await h.call('payslips', 'PATCH', { id: dec.id, commission: 1 }); assert.equal(r.status, 400, '12 月佣金不能手填');
  h.native.prepare('UPDATE employees SET base_salary = 22222 WHERE id = 3').run();
  r = await h.call('payslips', 'POST', { month: '2026-12' }); assert.equal(r.status, 200); assert.equal(r.body.created, 0);
  assert.equal(byKey(h, 3, '2026-12').base_salary, 22222, '重新生成按最新工资刷新自动项'); assert.equal(byKey(h, 3, '2026-12').bonus, 456, '手填奖金保留');
  r = await h.call('flow', 'POST', { id: byKey(h, 4, '2026-12').id, action: 'send' }); assert.equal(r.status, 200, '12 月照常发送');
  r = await h.call('payslips', 'DELETE', { id: byKey(h, 5, '2026-12').id }); assert.equal(r.status, 200, '12 月草稿照常能删');
  console.log('PASS 验证8 12 月新规则：试用期/本月离职也出、月中离职折算；改奖金/加班费（佣金不能手填）、重新生成、发送、删除都照常');

  // ── 验证9：10 月及以前全部工资条逐项对比（除了验证4 里老板解锁改过奖金的那一张的奖金）
  const final = oldSlips(h);
  assert.deepEqual(final.map((row) => row.id === oct.id ? { ...row, bonus: 500 } : row), beforeUpgrade, '≤10 月全部内容逐项一致');
  assert.deepEqual(final.filter((row) => row.id !== oct.id), beforeUpgrade.filter((row) => row.id !== oct.id), '没解锁过的工资条一个字段都没变');
  const fieldCount = Object.keys(beforeUpgrade[0]).length * beforeUpgrade.length;
  console.log(`PASS 验证9 加锁前后 ${beforeUpgrade.length} 张 ≤10 月工资条 × 全部字段（共 ${fieldCount} 项）逐项对比一致；唯一差别是验证4 老板解锁后有记录的那次奖金 500→800`);
  console.log('PASS 全部在内存 SQLite 里跑，没碰 data.db / 线上');
}
if (require.main === module) run().catch((e) => { console.error(e); process.exitCode = 1; });
