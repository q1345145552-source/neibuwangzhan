#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 回归脚本（CommonJS）。 */
// 第36轮：2026-12 起月中入职/离职按在职工作日折算底薪/勤奋奖/技能津贴。
// 真实 POST /api/payslips、考勤汇总、导出路由 + db.ts 里的真实建表语句和 2026 泰国假日种子，全在内存 SQLite 里跑；不碰 data.db、不联网。
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');
const root = path.resolve(__dirname, '..');
const BEFORE_ROUND_36 = '83ebf0f'; // 第35轮提交，本轮改动之前

function loadSource(source, deps) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, URL, Response, Date, Buffer, console, require(name) { if (Object.hasOwn(deps, name)) return deps[name]; throw Error('Forbidden dependency ' + name); } });
  return exports;
}
const current = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const old = (file) => execFileSync('git', ['show', `${BEFORE_ROUND_36}:${file}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const schema = current('src/lib/db.ts');
// 系统真实的 2026 泰国法定假日种子（db.ts 里的 holidays2026）
const HOLIDAYS_2026 = [...schema.match(/const holidays2026 = \[([\s\S]*?)\];/)[1].matchAll(/\["(\d{4}-\d{2}-\d{2})", "([^"]+)"\]/g)].map((m) => [m[1], m[2]]);

const PEOPLE = {
  full: { name: '整月甲', status: '在职', hire_date: '2025-01-01' },
  hire15: { name: '十五入职乙', status: '在职', hire_date: '2026-12-15' },
  resign10: { name: '十号离职丙', status: '离职', hire_date: '2025-03-01', resignation_date: '2026-12-10' },
  wholeMonth: { name: '一号入职卅一离职丁', status: '离职', hire_date: '2026-12-01', resignation_date: '2026-12-31' },
  hireHoliday: { name: '假日入职戊', status: '试用期', hire_date: '2026-12-05' },
};

function createHarness(version) {
  const src = version === 'old' ? old : current;
  const native = new DatabaseSync(':memory:');
  for (const table of ['employees', 'leave_requests', 'attendance', 'leave_medical_proofs', 'audit_logs', 'payslips', 'employee_records', 'attendance_summaries', 'thai_holidays']) {
    const m = schema.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' \\([\\s\\S]*?\\n\\s*\\)(?=;|\\n)'));
    assert(m, '找不到建表语句 ' + table); native.exec(m[0]);
  }
  const hol = native.prepare('INSERT INTO thai_holidays(year,date,name) VALUES (2026,?,?)');
  for (const [d, n] of HOLIDAYS_2026) hol.run(d, n);
  let actor = { id: 1, name: '老板', role: 'admin' };
  const db = { prepare: (sql) => native.prepare(sql), exec: (sql) => native.exec(sql), transaction(fn) { const run = () => { native.exec('BEGIN IMMEDIATE'); try { const v = fn(); native.exec('COMMIT'); return v; } catch (e) { native.exec('ROLLBACK'); throw e; } }; run.immediate = run; return run; } };
  loadSource(current('src/lib/leave-pay-schema.ts'), {}).ensureLeavePaySchema(db);
  const commission = { AUTO_COMMISSION_MONTH: '2026-12', refreshCommissionPayslips() {} };
  const workday = loadSource(current('src/lib/workday.ts'), {});
  // 第37轮起 ≤2026-11 锁死；这里测的是折算/旧月份算法本身，用不锁月份的锁模块（锁由 test-payslip-37-lock 覆盖）
  const lock = require('./lib/payslip-lock-off.cjs').loadPayslipLockOff();
  const payroll = loadSource(src('src/lib/payslips.ts'), { './workday': workday, './commission-payslips': commission, './payslip-lock': lock });
  const breakdown = loadSource(src('src/lib/payslip-breakdown.ts'), {});
  const deps = {
    'next/server': { NextResponse: Object.assign(function (body, init) { return new Response(body, init); }, { json: (body, init) => Response.json(body, init) }) },
    '@/lib/db': { getDb: () => db, logOperation: (a, action, t, id, detail = '') => native.prepare('INSERT INTO audit_logs(actor,action,target_type,target_id,detail) VALUES (?,?,?,?,?)').run(a, action, t, id, detail) },
    '@/lib/auth': { verifyAuth: async () => actor, isStaff: (a) => ['admin', 'employee'].includes(a.role) },
    '@/lib/req': { readJson: (r) => r.json() },
    '@/lib/commission-payslips': commission,
    '@/lib/payslips': payroll,
    '@/lib/payslip-lock': lock,
    '@/lib/payslip-breakdown': breakdown,
    '@/lib/time': { bangkokMonthKey: () => '2027-01' },
    xlsx: XLSX,
  };
  const routes = {
    payslips: loadSource(src('src/app/api/payslips/route.ts'), deps),
    summaries: loadSource(src('src/app/api/attendance/summaries/route.ts'), deps),
    export: loadSource(src('src/app/api/payslips/export/route.ts'), deps),
  };
  const ids = { boss: Number(native.prepare("INSERT INTO employees(name,email,role,status,hire_date) VALUES ('老板','boss@example.test','admin','在职','2020-01-01')").run().lastInsertRowid) };
  for (const [key, p] of Object.entries(PEOPLE)) {
    const r = { email: key + '@example.test', role: 'employee', base_salary: 26000, diligence_bonus: 1300, skill_allowance: 2600, resignation_date: '', ...p };
    const keys = Object.keys(r);
    ids[key] = Number(native.prepare(`INSERT INTO employees(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`).run(...keys.map((k) => r[k])).lastInsertRowid);
  }
  const att = native.prepare("INSERT INTO attendance(employee_name,date,check_in,check_out,type,work_hours) VALUES (?,?,?,?,'正常',8)");
  const leave = native.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status,pay_status) VALUES (?,?,?,?,'08:00','17:00','已通过','不带薪')");
  // 整月甲：11、12 月有迟到、请假、缺勤，金额要和本轮之前逐字段一致
  for (const month of ['2026-11', '2026-12']) {
    for (let d = 2; d <= 20; d++) {
      const date = `${month}-${String(d).padStart(2, '0')}`;
      if (new Date(date + 'T00:00:00Z').getUTCDay() === 0) continue;
      att.run(PEOPLE.full.name, date, `${date} ${d % 4 === 0 ? '01:20:00' : '00:55:00'}`, `${date} 10:05:00`);
    }
    leave.run(PEOPLE.full.name, '事假', `${month}-23`, `${month}-24`);
  }
  // 十五入职乙：12-15 起每个工作日都打卡（12-01～12-14 没有任何打卡）；另有一条入职前就批了的请假，不能扣钱
  for (let d = 15; d <= 31; d++) {
    const date = `2026-12-${d}`;
    if (new Date(date + 'T00:00:00Z').getUTCDay() === 0) continue;
    att.run(PEOPLE.hire15.name, date, `${date} 00:55:00`, `${date} 10:05:00`);
  }
  leave.run(PEOPLE.hire15.name, '事假', '2026-12-03', '2026-12-04');
  // 十号离职丙：12-01～12-10 每个工作日都打卡，之后没有
  for (let d = 1; d <= 10; d++) {
    const date = `2026-12-${String(d).padStart(2, '0')}`;
    if (new Date(date + 'T00:00:00Z').getUTCDay() === 0) continue;
    att.run(PEOPLE.resign10.name, date, `${date} 00:55:00`, `${date} 10:05:00`);
  }
  return {
    native, ids, payroll, breakdown, setActor(a) { actor = a; },
    async call(route, method, body, query = '') {
      const res = await routes[route][method](new Request('http://fixture/api/x' + query, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }));
      return res;
    },
    async generate(month) { const res = await this.call('payslips', 'POST', { month }); assert.equal(res.status, 200); return res.json(); },
    slip: (key, month = '2026-12') => ({ ...native.prepare('SELECT * FROM payslips WHERE employee_id = ? AND month = ?').get(ids[key], month) }),
    slips: (month) => native.prepare('SELECT * FROM payslips WHERE month = ? ORDER BY employee_id').all(month).map((r) => { const { id: _id, created_at: _c, ...rest } = r; void _id; void _c; return { ...rest }; }),
  };
}

// 手算：逐天列出工作日（周一到周六且不在假日种子里），和系统结果对照
function handWorkdays(from, to) {
  const hol = new Set(HOLIDAYS_2026.map(([d]) => d));
  const days = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (new Date(t).getUTCDay() !== 0 && !hol.has(d)) days.push(d);
  }
  return days;
}

async function run() {
  const decHolidays = HOLIDAYS_2026.filter(([d]) => d.startsWith('2026-12'));
  assert.deepEqual(decHolidays.map(([d]) => d), ['2026-12-05'], '假日种子里 12 月只有 12-05 父亲节');
  const h = createHarness('new');
  const p = h.payroll;

  // 验证1：12 月工作日 26 个；12-15 入职在职 15 个，底薪 26000 × 15/26 = 15000
  const monthDays = handWorkdays('2026-12-01', '2026-12-31');
  assert.equal(monthDays.length, 26);
  assert.equal(p.countWorkdays(h.native, '2026-12-01', '2026-12-31'), 26);
  await h.generate('2026-12');
  const s15 = h.slip('hire15'), pr15 = JSON.parse(s15.summary).proration;
  assert.equal(handWorkdays('2026-12-15', '2026-12-31').length, 15);
  assert.equal(pr15.month_workdays, 26); assert.equal(pr15.employed_workdays, 15);
  assert.equal(s15.base_salary, 15000); assert.equal(s15.diligence_bonus, 750); assert.equal(s15.skill_allowance, 1500);
  console.log('PASS 验证1 12 月 26 个工作日；12-15 入职在职 15 个，底薪 26000×15/26=15000（勤奋奖 1300→750，技能津贴 2600→1500）');

  // 验证2：12-10 离职：12-01～12-10 去掉周日 12-06、假日 12-05 → 8 个
  const s10 = h.slip('resign10'), pr10 = JSON.parse(s10.summary).proration;
  assert.equal(handWorkdays('2026-12-01', '2026-12-10').length, 8);
  assert.equal(pr10.employed_workdays, 8); assert.equal(pr10.employed_to, '2026-12-10');
  assert.equal(s10.base_salary, 8000); assert.equal(s10.diligence_bonus, 400); assert.equal(s10.skill_allowance, 800);
  assert.equal(s10.absence_deduction, 0, '离职后的日子不算缺勤');
  console.log('PASS 验证2 12-10 离职在职 8 个工作日，底薪 26000×8/26=8000，离职后不算缺勤');

  // 验证3：12-01 入职、12-31 离职 = 整月，不折算，和整月在职同样金额
  const sw = h.slip('wholeMonth'), sf = h.slip('full');
  assert.equal(JSON.parse(sw.summary).proration, undefined);
  assert.equal(sw.base_salary, 26000); assert.equal(sw.diligence_bonus, 1300); assert.equal(sw.skill_allowance, 2600);
  assert.equal(sw.social_security, sf.social_security);
  console.log('PASS 验证3 12-01 入职、12-31 离职按整月：26000/1300/2600，无折算');

  // 验证4：入职前没有缺勤扣款；入职前的请假也不扣钱；考勤汇总不算缺勤
  assert.equal(s15.absence_deduction, 0); assert.equal(s15.personal_leave_deduction, 0);
  const c15 = JSON.parse(s15.summary).calculation;
  assert.equal(c15.expected_days, 15); assert.equal(c15.absence_days, 0); assert.equal(c15.employment_from, '2026-12-15');
  let res = await h.call('summaries', 'POST', { month: '2026-12' }); assert.equal(res.status, 200);
  const sum15 = h.native.prepare('SELECT * FROM attendance_summaries WHERE employee_id = ? AND month = ?').get(h.ids.hire15, '2026-12');
  assert.equal(sum15.expected_days, 15); assert.equal(sum15.absence_days, 0); assert.equal(sum15.leave_details, '[]');
  const sum10 = h.native.prepare('SELECT * FROM attendance_summaries WHERE employee_id = ? AND month = ?').get(h.ids.resign10, '2026-12');
  assert.equal(sum10, undefined, '考勤汇总原来只统计在职状态，已离职的照旧不出现');
  // 反面对照：同样数据用本轮之前的代码会扣 11 天缺勤
  const hOld = createHarness('old');
  await hOld.generate('2026-12');
  assert(hOld.slip('hire15').absence_deduction > 0, '对照：旧代码确实把入职前算成缺勤');
  console.log(`PASS 验证4 12-15 入职：缺勤扣款 0、入职前请假不扣、考勤汇总应出勤 15 缺勤 0（旧代码会扣缺勤 ${hOld.slip('hire15').absence_deduction} 铢）`);

  // 验证5：入职当天 12-05 是泰国法定假日（系统种子），不算工作日
  const sh = h.slip('hireHoliday'), prh = JSON.parse(sh.summary).proration;
  assert.equal(handWorkdays('2026-12-05', '2026-12-31').length, 22);
  assert.equal(prh.employed_workdays, 22); assert.equal(prh.employed_from, '2026-12-05');
  assert.equal(sh.base_salary, 22000);
  console.log('PASS 验证5 12-05（父亲节）入职：当天不算工作日，在职 22 个，底薪 26000×22/26=22000');

  // 验证6：整月在职员工，12 月工资条和本轮之前逐字段一致（含 summary）
  // 第39轮起 12 月工资条的 summary 多了早退字段（early_details、calculation.early_minutes 等）；这里的人没有早退，去掉这些字段后应和第36轮之前逐字段一致
  const withoutRound39 = (row) => { const sm = JSON.parse(row.summary); delete sm.early_details; for (const k of ['early_minutes', 'late_early_minutes', 'late_early_rule']) delete sm.calculation[k]; return { ...row, summary: JSON.stringify(sm) }; };
  const fullNew = h.slips('2026-12').find((r) => r.employee_id === h.ids.full);
  assert.deepEqual(JSON.parse(fullNew.summary).early_details, [], '整月甲 17:05 下班，没有早退');
  assert.deepEqual(withoutRound39(fullNew), hOld.slips('2026-12').find((r) => r.employee_id === hOld.ids.full));
  assert(sf.late_deduction > 0 && sf.personal_leave_deduction > 0 && sf.absence_deduction > 0, '整月甲应有迟到/事假/缺勤扣款，用来对比');
  console.log('PASS 验证6 整月在职的 12 月工资条和本轮之前逐字段一致（迟到/事假/缺勤/社保都一样）');

  // 验证7：11 月重新生成，和本轮之前逐字段一致；考勤汇总 11 月也一致
  for (const month of ['2026-11', '2026-10']) {
    const a = createHarness('new'), b = createHarness('old');
    await a.generate(month); await b.generate(month);
    assert.deepEqual(a.slips(month), b.slips(month), month);
    await a.call('summaries', 'POST', { month }); await b.call('summaries', 'POST', { month });
    const sums = (x) => x.native.prepare('SELECT employee_id,attendance_days,expected_days,late_details,early_details,leave_details,work_hours,absence_days FROM attendance_summaries ORDER BY employee_id').all().map((r) => ({ ...r }));
    assert.deepEqual(sums(a), sums(b), month + ' 考勤汇总');
  }
  // 已存在的 11 月工资条（各种状态）在生成 12 月时一张不变；12 月锁定的也不变
  const hist = h.native.prepare("INSERT INTO payslips(employee_id,employee_name,month,base_salary,status,summary) VALUES (?,?,?,26000,?,'{\"legacy\":true}')");
  hist.run(h.ids.hire15, PEOPLE.hire15.name, '2026-11', '已发放'); hist.run(h.ids.full, PEOPLE.full.name, '2026-11', '草稿');
  h.native.prepare("UPDATE payslips SET status='待确认' WHERE employee_id=? AND month='2026-12'").run(h.ids.resign10);
  const frozen = JSON.stringify(h.native.prepare("SELECT * FROM payslips WHERE month <= '2026-11' OR status NOT IN ('草稿','打回') ORDER BY id").all());
  h.native.exec("UPDATE employees SET base_salary = 30000");
  await h.generate('2026-12');
  assert.equal(JSON.stringify(h.native.prepare("SELECT * FROM payslips WHERE month <= '2026-11' OR status NOT IN ('草稿','打回') ORDER BY id").all()), frozen);
  assert.equal(h.slip('hire15').base_salary, Math.round(30000 * 15 / 26), '草稿照常按新工资折算');
  h.native.exec("UPDATE employees SET base_salary = 26000");
  await h.generate('2026-12');
  console.log('PASS 验证7 2026-11/2026-10 生成的工资条和考勤汇总与本轮之前逐字段一致；已有 11 月工资条、12 月待确认的都没变');

  // 草稿刷新（改工资设置后）和生成算出来一样
  const before = h.slip('hire15');
  h.native.prepare("UPDATE payslips SET base_salary=1, summary='{}' WHERE id=?").run(before.id);
  assert.equal(p.refreshPayslipAutoFields(h.native, h.ids.hire15, '2026-12'), true);
  assert.deepEqual(h.slip('hire15'), before);
  console.log('PASS 补充 改工资设置后的草稿刷新与生成结果一致（同样折算）');

  // 验证8：明细和导出表格里有折算比例和前后金额
  const bd = h.breakdown.buildPayslipBreakdown(h.slip('hire15'));
  const sec = bd.sections.find((s) => s.title === '在职折算');
  assert(sec, '明细里要有「在职折算」');
  const text = sec.lines.map((l) => `${l.label} ${l.formula}`).join('\n');
  for (const s of ['26 天', '15 天', '2026-12-15 至 2026-12-31', '15/26 = 57.69%', '折算前 26000.00', '折算后 15000.00', '折算前 1300.00', '折算后 750.00', '折算前 2600.00', '折算后 1500.00', '四舍五入到整数泰铢']) assert(text.includes(s), '明细缺少 ' + s + '\n' + text);
  assert(!bd.sections.flatMap((s) => s.lines).some((l) => l.label.endsWith('金额差异')), '社保等不应出现金额差异');
  assert(!h.breakdown.buildPayslipBreakdown(h.slip('full')).sections.some((s) => s.title === '在职折算'), '整月在职不显示折算');
  res = await h.call('export', 'GET', undefined, '?month=2026-12'); assert.equal(res.status, 200);
  const wb = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
  const cells = XLSX.utils.sheet_to_json(wb.Sheets[PEOPLE.hire15.name], { header: 1 }).flat().map(String).join('|');
  for (const s of ['在职折算', '15/26 = 57.69%', '折算前 26000.00', '折算后 15000.00']) assert(cells.includes(s), '导出表格缺少 ' + s);
  console.log('PASS 验证8 明细和导出表格都有「在职折算」：26 天 / 在职 15 天 / 15/26=57.69% / 每项折算前后金额');
  console.log('PASS 全部在内存 SQLite 里跑，没碰 data.db / 线上');
}
if (require.main === module) run().catch((e) => { console.error(e); process.exitCode = 1; });
