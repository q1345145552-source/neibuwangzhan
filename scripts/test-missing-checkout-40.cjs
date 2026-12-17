#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 隔离 SQLite fixture + TS 即时转译。 */
// 第40轮：下班没打卡提醒补卡。真实 my-today / 补卡申请 / 工资条路由 + 真实建表，DB 在 /tmp 新建临时目录；不碰 data.db、不联网。
// 覆盖任务里的 8 条验证。旧代码对照用第39轮提交（本轮改动之前）。
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), vm = require('node:vm'), ts = require('typescript');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-missing-checkout-40-');
const BEFORE_ROUND_40 = 'a19d941';
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'missing-checkout-40-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
const compile = (source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
require.extensions['.ts'] = (m, file) => m._compile(compile(fs.readFileSync(file, 'utf8')), file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function (id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };

const RealDate = Date;
let clock = RealDate.now();
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [clock])); }
  static now() { return clock; }
};
// 曼谷某天 HH:MM → 时刻；同时拨动全局时钟
const bkk = (date, hhmm = '12:00') => { const [h, m] = hhmm.split(':').map(Number); return new RealDate(RealDate.parse(`${date}T00:00:00Z`) + ((h - 7) * 60 + m) * 60000); };
const setNow = (date, hhmm) => { const d = bkk(date, hhmm); clock = d.getTime(); return d; };
const utc = (date, hhmm) => bkk(date, hhmm).toISOString().replace('T', ' ').slice(0, 19);

const db = require('../src/lib/db.ts').getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const { myToday } = require('../src/lib/my-today.ts');
const { bossTodayWithStaff } = require('../src/lib/boss-today-staff.ts');
const { myTodayLabels } = require('../src/lib/my-today-labels.ts');
const { isWorkday } = require('../src/lib/workday.ts');
const { buildPayslipBreakdown, missingCheckoutDates } = require('../src/lib/payslip-breakdown.ts');
const myTodayRoute = require('../src/app/api/my-today/route.ts');
const requestRoute = require('../src/app/api/attendance/request/route.ts');
const payslipRoute = require('../src/app/api/payslips/route.ts');

let passed = 0;
const pass = (n, msg) => { passed++; console.log(`PASS ${n}: ${msg}`); };
const people = {};
const addPerson = (key, name, role = 'employee') => {
  const id = Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password,base_salary,diligence_bonus,skill_allowance,hire_date) VALUES (?,?,?,0,15000,1000,500,'2026-01-01')").run(name, role, '在职').lastInsertRowid);
  people[key] = db.prepare('SELECT * FROM employees WHERE id=?').get(id);
};
const token = (key) => signToken(people[key], { remember: true });
const call = async (fn, key, url, init = {}) => {
  const headers = { ...(init.headers || {}), Authorization: 'Bearer ' + await token(key) };
  if (init.body) headers['Content-Type'] = 'application/json';
  const res = await fn(new NextRequest('http://fixture' + url, { ...init, headers }));
  return { status: res.status, body: await res.json() };
};
const attend = (name, date, inAt, outAt = '') => db.prepare("INSERT INTO attendance(employee_name,date,check_in,check_out) VALUES (?,?,?,?)").run(name, date, inAt ? utc(date, inAt) : '', outAt ? utc(date, outAt) : '');
const checkoutItems = (r) => r.must_do.filter((x) => x.kind === 'checkout');
const today = (key, date, hhmm = '12:00') => myToday(db, people[key], setNow(date, hhmm));

(async () => {
  addPerson('a', '缺卡甲'); addPerson('b', '请假乙'); addPerson('c', '周六丙'); addPerson('d', '工资丁'); addPerson('twin', '对照戊');
  addPerson('n', '十一月己'); addPerson('other', '旁人庚'); addPerson('boss', '测试老板', 'admin');
  for (const d of ['2026-12-01', '2026-12-02', '2026-12-08', '2026-12-09', '2026-12-12', '2026-12-14', '2026-12-15', '2026-12-16']) assert(isWorkday(db, d), d + ' 应为工作日');
  assert(!isWorkday(db, '2026-12-13'), '12-13 是星期日');

  // ── 1. 星期二（12-01）上班打卡、下班没打卡 → 星期三（12-02）我的今日出现，泰中双语，按钮进补卡申请 ──
  attend('缺卡甲', '2026-12-01', '08:00');
  let r = today('a', '2026-12-02');
  let items = checkoutItems(r);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], { key: 'checkout:2026-12-01', kind: 'checkout', date: '2026-12-01', href: '/internal', yesterday: true, pending: false });
  assert.equal(myTodayLabels.checkoutYesterday, 'เมื่อวานยังไม่ได้ลงเวลาออกงาน / 昨天下班没打卡');
  assert.equal(myTodayLabels.goCheckout, 'ไปขอแก้เวลา / 去补卡');
  const page = fs.readFileSync(path.join(root, 'src/app/(app)/my-today/page.tsx'), 'utf8');
  assert(/checkout: \{ icon: \w+, action: t\.goCheckout \}/.test(page), '我的今日页面给 checkout 条目配了「去补卡」按钮');
  assert(page.includes('item.yesterday ? t.checkoutYesterday : t.checkoutOn(item.date)'), '昨天的用原文，更早的带日期');
  // 补卡申请入口：/internal 页面上有「补卡申请」表单（现有入口，不改那个页面）
  assert(fs.readFileSync(path.join(root, 'src/app/(app)/internal/page.tsx'), 'utf8').includes('补卡申请'));
  let api = await call(myTodayRoute.GET, 'a', '/api/my-today');
  assert.equal(api.status, 200); assert.deepEqual(checkoutItems(api.body), items);
  assert.equal(r.summary.must_do, r.must_do.length);
  // 第二天以后仍在（还没补），带日期的文案
  r = today('a', '2026-12-04');
  assert.deepEqual(checkoutItems(r).map((x) => [x.date, x.yesterday]), [['2026-12-01', false]]);
  assert.equal(myTodayLabels.checkoutOn('2026-12-01'), 'วันที่ 1/12 ยังไม่ได้ลงเวลาออกงาน / 12/1 下班没打卡');
  pass('1', '12-01(周二)缺下班卡 → 12-02 出现 checkout 条目（昨天下班没打卡 / เมื่อวานยังไม่ได้ลงเวลาออกงาน，按钮 去补卡 / ไปขอแก้เวลา → /internal 补卡申请）；之后几天带日期继续显示');

  // ── 2. 补卡并被批准 → 消失（待审批时仍在，并注明已提交） ──
  setNow('2026-12-04', '10:00');
  const created = await call(requestRoute.POST, 'a', '/api/attendance/request', { method: 'POST', body: JSON.stringify({ date: '2026-12-01', time: '18:05', reason: '忘了打下班卡' }) });
  assert.equal(created.status, 201);
  items = checkoutItems(today('a', '2026-12-04'));
  assert.equal(items.length, 1); assert.equal(items[0].pending, true);
  const attBefore = JSON.stringify(db.prepare("SELECT * FROM attendance WHERE employee_name='缺卡甲' ORDER BY id").all());
  const approved = await call(requestRoute.PATCH, 'boss', '/api/attendance/request', { method: 'PATCH', body: JSON.stringify({ id: created.body.id, status: '已通过' }) });
  assert.equal(approved.status, 200); assert.equal(approved.body.status, '已通过');
  assert.equal(JSON.stringify(db.prepare("SELECT * FROM attendance WHERE employee_name='缺卡甲' ORDER BY id").all()), attBefore, '审批流程不变（已有上班卡时原样不改考勤）');
  assert.equal(checkoutItems(today('a', '2026-12-04')).length, 0);
  // 驳回的补卡不算补了
  attend('缺卡甲', '2026-12-02', '08:00');
  const rejectedReq = await call(requestRoute.POST, 'a', '/api/attendance/request', { method: 'POST', body: JSON.stringify({ date: '2026-12-02', time: '18:00' }) });
  await call(requestRoute.PATCH, 'boss', '/api/attendance/request', { method: 'PATCH', body: JSON.stringify({ id: rejectedReq.body.id, status: '已驳回', rejection_reason: '没有证明' }) });
  assert.deepEqual(checkoutItems(today('a', '2026-12-04')).map((x) => [x.date, x.pending]), [['2026-12-02', false]]);
  pass('2', '提交补卡后仍显示并标「已提交补卡，等审批」；老板批准后条目消失（考勤记录不被改动）；被驳回的照样提醒');

  // ── 3. 星期二请了全天假 → 星期三没有；只请半天的照样提醒 ──
  attend('请假乙', '2026-12-08', '08:00');
  db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status) VALUES ('请假乙','事假','2026-12-08','2026-12-08','09:00','17:00','已通过')").run();
  assert.equal(checkoutItems(today('b', '2026-12-09')).length, 0);
  attend('请假乙', '2026-12-07', '08:00');
  db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status) VALUES ('请假乙','事假','2026-12-07','2026-12-07','13:00','17:00','已通过')").run();
  assert.deepEqual(checkoutItems(today('b', '2026-12-09')).map((x) => x.date), ['2026-12-07']);
  pass('3', '12-08 全天已批准请假 → 12-09 没有；只请下午半天的 12-07 仍提醒');

  // ── 4. 星期六缺下班卡 → 下一个工作日（周一）出现；星期日不上班不提醒 ──
  attend('周六丙', '2026-12-12', '08:00');
  attend('周六丙', '2026-12-13', '09:00');
  r = today('c', '2026-12-14');
  assert.deepEqual(checkoutItems(r).map((x) => [x.date, x.yesterday]), [['2026-12-12', false]]);
  pass('4', '12-12(周六)缺下班卡 → 12-14(周一)出现「12/12 下班没打卡」；12-13(周日)不提醒');

  // ── 5. 今天上班打了卡、还没下班 → 今天不出现 ──
  attend('缺卡甲', '2026-12-15', '08:00');
  r = today('a', '2026-12-15', '15:00');
  assert(!checkoutItems(r).some((x) => x.date === '2026-12-15'));
  r = today('a', '2026-12-16');
  assert(checkoutItems(r).some((x) => x.date === '2026-12-15' && x.yesterday));
  pass('5', '12-15 当天 15:00 不出现；第二天 12-16 才出现');

  // ── 7. 其他员工看不到；老板在他的我的今日里能看到 ──
  setNow('2026-12-16', '12:00');
  api = await call(myTodayRoute.GET, 'other', `/api/my-today?employee_id=${people.a.id}`);
  assert.equal(api.status, 200); assert.equal(api.body.viewing_employee, undefined);
  assert.equal(checkoutItems(api.body).length, 0, '旁人带参数也只算自己');
  api = await call(myTodayRoute.GET, 'boss', `/api/my-today?employee_id=${people.a.id}`);
  assert.equal(api.status, 200); assert.deepEqual(api.body.viewing_employee, { id: people.a.id, name: '缺卡甲' });
  assert.deepEqual(checkoutItems(api.body).map((x) => x.date), ['2026-12-02', '2026-12-15']);
  const staff = bossTodayWithStaff(db, '测试老板', '2026-12-16', bkk('2026-12-16')).staff_today.find((s) => s.employee_id === people.a.id);
  assert.equal(staff.must_do, myToday(db, people.a, bkk('2026-12-16')).must_do.length, '老板今日按员工的「今天必须做」件数含这条');
  pass('7', '旁人带 employee_id 也只看到自己的（无此条）；老板 /my-today?employee_id=甲 能看到甲的两条，老板今日员工行的件数也算上');

  // ── 6. 12 月两天缺下班卡、补了一天 → 生成 12 月工资条，草稿标出剩下那天，金额不因此扣钱 ──
  for (const [name, out] of [['工资丁', ''], ['对照戊', '17:30']]) {
    for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) attend(name, d, '07:55', '17:30');
    attend(name, '2026-12-15', '07:55', out); attend(name, '2026-12-16', '07:55', out);
  }
  setNow('2026-12-17', '10:00');
  const dReq = await call(requestRoute.POST, 'd', '/api/attendance/request', { method: 'POST', body: JSON.stringify({ date: '2026-12-16', time: '17:30' }) });
  await call(requestRoute.PATCH, 'boss', '/api/attendance/request', { method: 'PATCH', body: JSON.stringify({ id: dReq.body.id, status: '已通过' }) });
  assert.deepEqual(checkoutItems(today('d', '2026-12-17')).map((x) => x.date), ['2026-12-15']);
  setNow('2027-01-05', '10:00');
  const gen = await call(payslipRoute.POST, 'boss', '/api/payslips', { method: 'POST', body: JSON.stringify({ month: '2026-12' }) });
  assert.equal(gen.status, 200, JSON.stringify(gen.body));
  const slip = (name) => db.prepare("SELECT * FROM payslips WHERE employee_name=? AND month='2026-12'").get(name);
  const ding = slip('工资丁'), twin = slip('对照戊');
  assert.equal(ding.status, '草稿');
  assert.deepEqual(JSON.parse(ding.summary).missing_checkout, ['2026-12-15']);
  assert(!('missing_checkout' in JSON.parse(twin.summary)), '没有缺卡的不加字段');
  const money = ['base_salary', 'diligence_bonus', 'skill_allowance', 'bonus', 'commission', 'overtime', 'merit_income', 'social_security', 'late_deduction', 'personal_leave_deduction', 'sick_leave_deduction', 'absence_deduction', 'demerit_deduction', 'withholding_tax'];
  for (const f of money) assert.equal(ding[f], twin[f], `${f} 和每天都打了下班卡的对照一样`);
  const dingCalc = JSON.parse(ding.summary).calculation, twinCalc = JSON.parse(twin.summary).calculation;
  assert.deepEqual({ ...dingCalc }, { ...twinCalc });
  const bd = buildPayslipBreakdown({ ...ding, month: '2026-12' });
  const sec = bd.sections.find((s) => s.title === '下班没打卡（未补卡）');
  assert(sec && sec.lines.some((l) => l.label === '2026-12-15 下班没打卡') && sec.lines.every((l) => l.amount === undefined), '明细列出日期且不带金额');
  assert.equal(bd.net, buildPayslipBreakdown({ ...twin, month: '2026-12' }).net);
  assert.deepEqual(missingCheckoutDates(ding.summary), ['2026-12-15']);
  assert.deepEqual(missingCheckoutDates(twin.summary), []);
  // 列表：接口返回 summary，页面用 missingCheckoutDates 画标记
  const list = await call(payslipRoute.GET, 'boss', '/api/payslips?month=2026-12');
  const marked = Object.fromEntries(list.body.filter((p) => missingCheckoutDates(p.summary).length).map((p) => [p.employee_name, missingCheckoutDates(p.summary)]));
  assert.deepEqual(marked, { '缺卡甲': ['2026-12-02', '2026-12-15'], '请假乙': ['2026-12-07'], '周六丙': ['2026-12-12'], '工资丁': ['2026-12-15'] });
  const listPage = fs.readFileSync(path.join(root, 'src/app/(app)/internal/payslips/page.tsx'), 'utf8');
  assert.equal((listPage.match(/<MissingCheckoutBadge summary=\{p\.summary\} \/>/g) || []).length, 2, '月列表和历史列表都有标记');
  // 工资条生成后，这个月的提醒不再显示
  assert.equal(checkoutItems(myToday(db, people.d, bkk('2027-01-05'))).length, 0);
  assert.equal(checkoutItems(myToday(db, people.a, bkk('2027-01-05'))).length, 0);
  pass('6', '丁 12-15、12-16 缺下班卡，12-16 补卡批准 → 12 月草稿 summary.missing_checkout=[2026-12-15]，明细与列表有标记；14 项金额、计算依据与每天都打卡的对照完全一致；工资条生成后提醒消失');

  // ── 8. 11 月工资条重新生成，结果和这一轮之前一样 ──
  for (const d of ['2026-11-02', '2026-11-03', '2026-11-04']) attend('十一月己', d, '08:20');
  attend('十一月己', '2026-11-05', '08:00', '16:10'); attend('十一月己', '2026-11-30', '08:00');
  db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status) VALUES ('十一月己','事假','2026-11-10','2026-11-10','09:00','12:00','已通过')").run();
  // 11 月缺卡不进 12 月的提醒
  assert.equal(checkoutItems(myToday(db, people.n, bkk('2026-12-01'))).length, 0);
  const genNov = await call(payslipRoute.POST, 'boss', '/api/payslips', { method: 'POST', body: JSON.stringify({ month: '2026-11' }) });
  assert.equal(genNov.status, 200, JSON.stringify(genNov.body));
  // 旧代码（第39轮）在同一个库上算 11 月
  const loadOld = (file, deps) => {
    const exports = {}, mod = { exports };
    const src = execFileSync('git', ['show', `${BEFORE_ROUND_40}:${file}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    vm.runInNewContext(compile(src), { exports, module: mod, Date, Math, JSON, Number, String, Array, Object, Set, Map, console, require(name) { if (Object.hasOwn(deps, name)) return deps[name]; throw Error('Forbidden dependency ' + name); } });
    return mod.exports;
  };
  const oldPayroll = loadOld('src/lib/payslips.ts', { './workday': require('../src/lib/workday.ts'), './commission-payslips': { refreshCommissionPayslips() {} }, './payslip-lock': require('../src/lib/payslip-lock.ts') });
  const novRows = db.prepare("SELECT * FROM payslips WHERE month='2026-11' ORDER BY employee_name").all();
  assert(novRows.length >= 8);
  for (const p of novRows) {
    const e = db.prepare('SELECT id,name,base_salary,diligence_bonus,skill_allowance FROM employees WHERE id=?').get(p.employee_id);
    const o = oldPayroll.computePayslipAutoItems(db, e, '2026-11');
    assert.deepEqual([p.base_salary, p.diligence_bonus, p.skill_allowance, p.social_security, p.late_deduction, p.personal_leave_deduction, p.sick_leave_deduction, p.absence_deduction, p.summary],
      [o.base, o.diligence, o.skill, o.ded.social, o.ded.late, o.ded.personalLeave, o.ded.sickLeave, o.ded.absenceDeduction, o.summary], p.employee_name + ' 11 月逐字段一致');
    assert(!('missing_checkout' in JSON.parse(p.summary)));
    assert.deepEqual(buildPayslipBreakdown({ ...p, month: '2026-11' }).sections.map((s) => s.title).includes('下班没打卡（未补卡）'), false);
  }
  const n = novRows.find((p) => p.employee_name === '十一月己');
  assert(n.late_deduction > 0, '11 月数据确有迟到，覆盖到计算');
  pass('8', `11 月重新生成 ${novRows.length} 张，与第39轮代码逐字段一致（金额 + summary 原文），没有 missing_checkout 字段；11-30 缺卡不进 12 月提醒`);

  assert.equal(passed, 8);
  console.log(`\n全部 ${passed} 条验证通过`);
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* ignore */ } });
