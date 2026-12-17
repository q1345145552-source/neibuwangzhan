#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 回归脚本（CommonJS）。 */
// 第39轮：2026-12 起早退并入迟到扣款（迟到 + 早退合计，前 30 分钟豁免，超出每分钟 10 铢）。
// 真实 POST /api/payslips、考勤汇总、工资条导出、考勤导出路由 + db.ts 里的真实建表语句和 2026 泰国假日种子，
// 全在内存 SQLite 里跑；不碰 data.db、不联网。旧代码对照用第38轮提交（本轮改动之前）。
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');
const root = path.resolve(__dirname, '..');
const BEFORE_ROUND_39 = '33fdf78'; // 第38轮提交，本轮改动之前

function loadSource(source, deps) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText,
    { exports, URL, Response, Request, Date, Buffer, Uint8Array, Map, Set, console, require(name) { if (Object.hasOwn(deps, name)) return deps[name]; throw Error('Forbidden dependency ' + name); } });
  return exports;
}
const current = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const old = (file) => execFileSync('git', ['show', `${BEFORE_ROUND_39}:${file}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const schema = current('src/lib/db.ts');
const HOLIDAYS_2026 = [...schema.match(/const holidays2026 = \[([\s\S]*?)\];/)[1].matchAll(/\["(\d{4}-\d{2}-\d{2})", "([^"]+)"\]/g)].map((m) => [m[1], m[2]]);

// 曼谷 HH:MM → 存库的 UTC 字符串（曼谷 = UTC+7）
function utc(date, bkk) {
  const [h, m] = bkk.split(':').map(Number);
  return new Date(Date.parse(`${date}T00:00:00Z`) + ((h - 7) * 60 + m) * 60000).toISOString().replace('T', ' ').slice(0, 19);
}
const isSunday = (date) => new Date(date + 'T00:00:00Z').getUTCDay() === 0;

const PEOPLE = {
  jia: '迟到加早退甲', yi: '只早退乙', bing: '请假早退丙', ding: '周日早退丁', wu: '准点下班戊', ji: '没签退己',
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
  const lock = loadSource(src('src/lib/payslip-lock.ts'), {}); // 真实锁模块：≤2026-10 锁死，11 月照常
  const payroll = loadSource(src('src/lib/payslips.ts'), { './workday': workday, './commission-payslips': commission, './payslip-lock': lock });
  const breakdown = loadSource(src('src/lib/payslip-breakdown.ts'), {});
  const time = { ...loadSource(current('src/lib/time.ts'), {}), bangkokMonthKey: () => '2027-01', bangkokToday: () => '2027-01-05' };
  const deps = {
    'next/server': { NextResponse: Object.assign(function (body, init) { return new Response(body, init); }, { json: (body, init) => Response.json(body, init) }) },
    '@/lib/db': { getDb: () => db, logOperation: (a, action, t, id, detail = '') => native.prepare('INSERT INTO audit_logs(actor,action,target_type,target_id,detail) VALUES (?,?,?,?,?)').run(a, action, t, id, detail) },
    '@/lib/auth': { verifyAuth: async () => actor, isStaff: (a) => ['admin', 'employee'].includes(a.role) },
    '@/lib/req': { readJson: (r) => r.json() },
    '@/lib/commission-payslips': commission,
    '@/lib/payslips': payroll,
    '@/lib/payslip-lock': lock,
    '@/lib/payslip-breakdown': breakdown,
    '@/lib/time': time,
    '@/lib/attendance-sick-notes': { attendanceSickNotes: async () => ({ rows: [['病假条']], files: [] }), sickNotesZip: () => Buffer.alloc(0) },
    xlsx: XLSX,
  };
  const routes = {
    payslips: loadSource(src('src/app/api/payslips/route.ts'), deps),
    summaries: loadSource(src('src/app/api/attendance/summaries/route.ts'), deps),
    export: loadSource(src('src/app/api/payslips/export/route.ts'), deps),
    attExport: loadSource(src('src/app/api/attendance/export/route.ts'), deps),
  };
  const ids = { boss: Number(native.prepare("INSERT INTO employees(name,email,role,status,hire_date) VALUES ('老板','boss@example.test','admin','在职','2020-01-01')").run().lastInsertRowid) };
  for (const [key, name] of Object.entries(PEOPLE)) {
    ids[key] = Number(native.prepare("INSERT INTO employees(name,email,role,status,hire_date,resignation_date,base_salary,diligence_bonus,skill_allowance) VALUES (?,?,'employee','在职','2025-01-01','',26000,1300,2600)").run(name, key + '@example.test').lastInsertRowid);
  }
  const att = native.prepare('INSERT INTO attendance(employee_name,date,check_in,check_out,type,work_hours) VALUES (?,?,?,?,?,8)');
  const leave = native.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status,pay_status) VALUES (?,?,?,?,?,?,?,'不带薪')");
  // 11 月和 12 月同样的打卡情形（11 月要和本轮之前完全一样，12 月按新规则）
  for (const month of ['2026-11', '2026-12']) {
    const special = {
      jia: { '07': { in: '08:20' }, '08': { out: '16:35' } },
      yi: { '08': { out: '16:40' } },
      bing: { '09': { out: '15:00', type: '请假' }, '10': { out: '14:30', type: '请假' }, '11': { out: '15:00' } },
      ding: { '05': { out: '15:00' } },
      wu: { '08': { out: '17:00' }, '09': { out: '17:30' } },
      ji: { '08': { out: '' }, '09': { out: '' } },
    };
    const days = new Date(Date.UTC(2026, Number(month.slice(5)), 0)).getUTCDate();
    for (const [key, name] of Object.entries(PEOPLE)) {
      for (let d = 1; d <= days; d++) {
        const dd = String(d).padStart(2, '0'), date = `${month}-${dd}`;
        if (isSunday(date)) continue;
        const s = special[key][dd] || {};
        const out = s.out === '' ? '' : utc(date, s.out || '17:05');
        att.run(name, date, utc(date, s.in || '07:55'), out, s.type || '正常');
      }
    }
    // 丁：星期天 15:00 打卡下班（12-13、11-15 都是周日）
    const sunday = month === '2026-12' ? '2026-12-13' : '2026-11-15';
    assert(isSunday(sunday));
    att.run(PEOPLE.ding, sunday, utc(sunday, '07:55'), utc(sunday, '15:00'), '正常');
    // 丙：09 号下午 15:00-17:00 请了两小时假（已批准）；10 号同样的假但 14:30 就走（只盖住一部分）；11 号的请假没批准
    leave.run(PEOPLE.bing, '事假', `${month}-09`, `${month}-09`, '15:00', '17:00', '已通过');
    leave.run(PEOPLE.bing, '事假', `${month}-10`, `${month}-10`, '15:00', '17:00', '已通过');
    leave.run(PEOPLE.bing, '事假', `${month}-11`, `${month}-11`, '15:00', '17:00', '待审批');
  }
  return {
    native, ids, payroll, breakdown, setActor(a) { actor = a; },
    async call(route, method, query = '', body) {
      return routes[route][method](new Request('http://fixture/api/x' + query, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }));
    },
    async generate(month) { const res = await this.call('payslips', 'POST', '', { month }); assert.equal(res.status, 200, month); return res.json(); },
    async summarize(month) { const res = await this.call('summaries', 'POST', '', { month }); assert.equal(res.status, 200); return res.json(); },
    slip: (key, month = '2026-12') => ({ ...native.prepare('SELECT * FROM payslips WHERE employee_id = ? AND month = ?').get(ids[key], month) }),
    slips: (month) => native.prepare('SELECT * FROM payslips WHERE month = ? ORDER BY employee_id').all(month).map((r) => { const { id: _id, created_at: _c, ...rest } = r; void _id; void _c; return { ...rest }; }),
    sums: (month) => native.prepare('SELECT employee_id,attendance_days,expected_days,late_details,early_details,leave_details,work_hours,absence_days FROM attendance_summaries WHERE month = ? ORDER BY employee_id').all(month).map((r) => ({ ...r })),
    summaryOf: (key, month = '2026-12') => native.prepare('SELECT * FROM attendance_summaries WHERE employee_id = ? AND month = ?').get(ids[key], month),
  };
}

async function readXlsx(res) {
  assert.equal(res.status, 200);
  return XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
}
const sheetRows = (wb, name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });

async function run() {
  const h = createHarness('new');
  const hOld = createHarness('old');
  await h.generate('2026-12');
  await hOld.generate('2026-12');
  const calc = (key) => JSON.parse(h.slip(key).summary).calculation;
  const early = (key) => JSON.parse(h.slip(key).summary).early_details;

  // 验证1：迟到 20 分钟 + 16:35 下班（早退 25 分钟）= 45 分钟，扣 15 分钟 = 150 铢
  const jia = h.slip('jia');
  assert.equal(calc('jia').late_minutes, 20); assert.equal(calc('jia').early_minutes, 25); assert.equal(calc('jia').late_early_minutes, 45);
  assert.deepEqual(early('jia'), [{ date: '2026-12-08', check_out: '16:35', minutes: 25, leave_minutes: 0 }]);
  assert.equal(jia.late_deduction, 150);
  assert.equal(hOld.slip('jia').late_deduction, 0, '对照：旧规则只算迟到 20 分钟，在 30 分钟内不扣');
  console.log('PASS 验证1 12 月迟到 20 分钟 + 12-08 16:35 下班早退 25 分钟 = 合计 45 分钟，扣 15 分钟 × 10 = 150 铢（旧规则 0 铢）');

  // 验证2：只早退 20 分钟，没迟到 → 30 分钟以内不扣
  assert.equal(calc('yi').late_minutes, 0); assert.equal(calc('yi').early_minutes, 20);
  assert.equal(h.slip('yi').late_deduction, 0);
  console.log('PASS 验证2 只早退 20 分钟（16:40 下班）、没迟到：合计 20 分钟在 30 分钟豁免内，扣 0 铢');

  // 验证3：下午 15:00-17:00 两小时假已批准，15:00 下班 → 不算早退；只盖住一部分的（14:30 走）只算没盖住的 30 分钟；没批准的假照算
  const bingDays = early('bing');
  assert(!bingDays.some((d) => d.date === '2026-12-09'), '12-09 请假盖住 15:00-17:00，不算早退');
  assert.deepEqual(bingDays.find((d) => d.date === '2026-12-10'), { date: '2026-12-10', check_out: '14:30', minutes: 30, leave_minutes: 120 });
  assert.deepEqual(bingDays.find((d) => d.date === '2026-12-11'), { date: '2026-12-11', check_out: '15:00', minutes: 120, leave_minutes: 0 }, '请假待审批不算批准，照算早退');
  assert.equal(calc('bing').early_minutes, 150);
  console.log('PASS 验证3 12-09 下午两小时假已批准、15:00 下班：不算早退；补充：14:30 走只盖住一部分 → 算 30 分钟；待审批的假不算，照记 120 分钟');

  // 验证4：星期天 15:00 打卡下班不算早退；12-05 父亲节（法定假日，周六）15:00 下班也不算
  assert.deepEqual(early('ding'), []); assert.equal(calc('ding').early_minutes, 0);
  assert.equal(h.slip('ding').late_deduction, 0);
  console.log('PASS 验证4 星期天 12-13 15:00 下班、法定假日 12-05 15:00 下班：都不算早退（早退 0 分钟）');

  // 验证5：17:00 整、17:30 下班不算早退
  assert.deepEqual(early('wu'), []); assert.equal(calc('wu').early_minutes, 0);
  console.log('PASS 验证5 17:00 整、17:30 下班：不算早退');

  // 验证6：没有下班打卡的那天不算早退
  assert.deepEqual(early('ji'), []); assert.equal(calc('ji').early_minutes, 0); assert.equal(h.slip('ji').late_deduction, 0);
  console.log('PASS 验证6 12-08、12-09 只有上班打卡没有下班打卡：不算早退');

  // 考勤汇总（12 月）和工资条同一口径
  await h.summarize('2026-12');
  const sj = h.summaryOf('jia');
  const sjEarly = JSON.parse(sj.early_details), sjLate = JSON.parse(sj.late_details);
  assert.deepEqual(sjEarly.map((d) => [d.date, d.check_out, d.minutes]), [['2026-12-08', '16:35', 25]]);
  assert.deepEqual(sjLate.map((d) => [d.date, d.minutes]), [['2026-12-07', 20]]);
  for (const key of Object.keys(PEOPLE)) {
    const s = h.summaryOf(key);
    const sum = (arr) => arr.reduce((a, d) => a + d.exact_minutes, 0);
    assert.equal(sum(JSON.parse(s.early_details)), calc(key).early_minutes, key + ' 考勤汇总早退分钟 = 工资条');
    assert.equal(sum(JSON.parse(s.late_details)), calc(key).late_minutes, key + ' 考勤汇总迟到分钟 = 工资条');
  }
  // 早退 12-13 周日的那条在旧考勤汇总里会被记上，新口径不记
  await hOld.summarize('2026-12');
  assert(JSON.parse(hOld.summaryOf('ding').early_details).length > 0, '对照：旧考勤汇总把周日/假日也记成早退');
  assert.deepEqual(JSON.parse(h.summaryOf('ding').early_details), []);
  console.log('PASS 补充 12 月考勤汇总的迟到/早退分钟和工资条逐人一致（周日、假日、请假盖住的不记）');

  // 验证7：11 月重新生成（以及 11 月考勤汇总、导出），和本轮之前逐字段一致；10 月仍锁死
  {
    const a = createHarness('new'), b = createHarness('old');
    await a.generate('2026-11'); await b.generate('2026-11');
    assert.deepEqual(a.slips('2026-11'), b.slips('2026-11'));
    assert(a.slip('jia', '2026-11').late_deduction === 0 && a.slip('bing', '2026-11').late_deduction === 0, '11 月只算迟到，早退不扣');
    // 再生成一次（草稿刷新）仍一样
    await a.generate('2026-11');
    assert.deepEqual(a.slips('2026-11'), b.slips('2026-11'));
    await a.summarize('2026-11'); await b.summarize('2026-11');
    assert.deepEqual(a.sums('2026-11'), b.sums('2026-11'), '11 月考勤汇总');
    for (const key of Object.keys(PEOPLE)) {
      assert.equal(JSON.stringify(a.breakdown.buildPayslipBreakdown(a.slip(key, '2026-11'))), JSON.stringify(b.breakdown.buildPayslipBreakdown(b.slip(key, '2026-11'))), key + ' 11 月明细'); // 两个 vm 环境的对象原型不同，按 JSON 逐字比
    }
    const ea = await readXlsx(await a.call('export', 'GET', '?month=2026-11')), eb = await readXlsx(await b.call('export', 'GET', '?month=2026-11'));
    assert.deepEqual(ea.SheetNames, eb.SheetNames);
    for (const n of ea.SheetNames) assert.deepEqual(sheetRows(ea, n), sheetRows(eb, n), '11 月工资条导出 ' + n);
    assert(sheetRows(ea, PEOPLE.jia).some((r) => r[0] === '迟到扣款'), '11 月仍叫「迟到扣款」');
    const xa = await readXlsx(await a.call('attExport', 'GET', '?type=summary&month=2026-11')), xb = await readXlsx(await b.call('attExport', 'GET', '?type=summary&month=2026-11'));
    assert.deepEqual(xa.SheetNames, xb.SheetNames);
    for (const n of xa.SheetNames) assert.deepEqual(sheetRows(xa, n), sheetRows(xb, n), '11 月考勤导出 ' + n);
    const locked = await a.call('payslips', 'POST', '', { month: '2026-10' });
    assert.equal(locked.status, 423, '10 月及以前仍锁死');
  }
  // 已经不是草稿/打回的 12 月工资条，新加了早退记录再重新生成也不变
  h.native.prepare("UPDATE payslips SET status='待确认' WHERE employee_id=? AND month='2026-12'").run(h.ids.wu);
  const frozenWu = h.slip('wu');
  h.native.prepare('UPDATE attendance SET check_out=? WHERE employee_name=? AND date=?').run(utc('2026-12-15', '15:00'), PEOPLE.wu, '2026-12-15');
  await h.generate('2026-12');
  assert.deepEqual(h.slip('wu'), frozenWu);
  // 草稿刷新（改工资设置后）和生成算出来一样
  const beforeJia = h.slip('jia');
  h.native.prepare("UPDATE payslips SET late_deduction=0, summary='{}' WHERE id=?").run(beforeJia.id);
  assert.equal(h.payroll.refreshPayslipAutoFields(h.native, h.ids.jia, '2026-12'), true);
  assert.deepEqual(h.slip('jia'), beforeJia);
  console.log('PASS 验证7 11 月重新生成：工资条、明细、导出、考勤汇总、考勤导出和本轮之前逐字段一致（11 月仍叫「迟到扣款」，早退不扣）；10 月仍锁；12 月待确认的不变；草稿刷新 = 生成');

  // 验证8：工资条明细（页面/导出共用）和导出的考勤汇总里能看到迟到/早退分钟、合计、扣款、每天早退时间
  const bd = h.breakdown.buildPayslipBreakdown(h.slip('jia'));
  const lines = bd.sections.find((s) => s.title === '扣除明细').lines;
  const text = lines.map((l) => `${l.label} ${l.formula} ${l.amount ?? ''}`).join('\n');
  for (const s of ['迟到分钟 本月累计迟到 20 分钟', '早退分钟 本月累计早退 25 分钟', '2026-12-08 早退 16:35 下班打卡，早退 25 分钟', '迟到早退合计 迟到 20 + 早退 25 = 45 分钟', '迟到早退扣款 max(0, 45 − 30 分钟豁免) = 扣 15 分钟 × 10 = 150.00 铢 150'])
    assert(text.includes(s), '明细缺少 ' + s + '\n' + text);
  assert(!lines.some((l) => l.label.endsWith('金额差异')), '迟到早退扣款不应出现金额差异');
  const bingText = h.breakdown.buildPayslipBreakdown(h.slip('bing')).sections.flatMap((s) => s.lines).map((l) => l.formula).join('\n');
  assert(bingText.includes('14:30 下班打卡，早退 30 分钟，其中 120 分钟有批准的请假，不算'), bingText);
  const ex = await readXlsx(await h.call('export', 'GET', '?month=2026-12'));
  const cells = sheetRows(ex, PEOPLE.jia);
  assert(cells.some((r) => r[0] === '迟到早退扣款' && r[1] === 150), '工资条导出这一项叫「迟到早退扣款」150');
  const flat = cells.flat().map(String).join('|');
  for (const s of ['迟到分钟', '早退分钟', '迟到早退合计', '2026-12-08 早退', '16:35 下班打卡']) assert(flat.includes(s), '工资条导出缺少 ' + s);
  const ax = await readXlsx(await h.call('attExport', 'GET', '?type=summary&month=2026-12'));
  const sumRows = sheetRows(ax, '月度汇总');
  const head = sumRows[0];
  for (const c of ['迟到分钟', '早退分钟', '迟到早退合计分钟', '迟到早退扣款(铢)']) assert(head.includes(c), '考勤导出缺少列 ' + c);
  const rowJia = sumRows.find((r) => r[0] === PEOPLE.jia);
  assert.deepEqual(rowJia.slice(head.indexOf('迟到分钟')), [20, 25, 45, 150]);
  const rowBing = sumRows.find((r) => r[0] === PEOPLE.bing);
  assert.deepEqual(rowBing.slice(head.indexOf('迟到分钟')), [0, 150, 150, 1200]);
  const earlySheet = sheetRows(ax, '早退明细');
  assert.deepEqual(earlySheet[0], ['员工', '日期', '下班打卡', '早退分钟', '请假盖住分钟(不算)']);
  assert(earlySheet.some((r) => r.join('|') === `${PEOPLE.jia}|2026-12-08|16:35|25|0`));
  assert(earlySheet.some((r) => r.join('|') === `${PEOPLE.bing}|2026-12-10|14:30|30|120`));
  assert(!earlySheet.some((r) => r[0] === PEOPLE.ding || r[0] === PEOPLE.ji), '周日、没签退的不出现在早退明细');
  console.log('PASS 验证8 工资条明细/工资条导出有「迟到 20 + 早退 25 = 45 分钟，扣 150 铢」和每天早退时间；考勤汇总导出有迟到/早退/合计/扣款四列和「早退明细」表');
  console.log('PASS 全部在内存 SQLite 里跑，没碰 data.db / 线上');
}
if (require.main === module) run().catch((e) => { console.error(e); process.exitCode = 1; });
