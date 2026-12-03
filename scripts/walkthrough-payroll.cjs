/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 offline walkthrough, real routes and disposable SQLite. */
// Run: ~/.local/node24/bin/node scripts/walkthrough-payroll.cjs [--tests]
// Only this source file is added. All fixtures, exports and evidence stay in /tmp.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const NativeDate = Date;
const denyNetwork = () => { throw Error('NETWORK_DISABLED: payroll walkthrough is offline'); };
function installOfflineGuard() {
  global.fetch = async () => denyNetwork();
  for (const name of ['node:http', 'node:https']) {
    const mod = require(name);
    mod.request = denyNetwork; mod.get = denyNetwork;
  }
  const net = require('node:net');
  net.connect = denyNetwork; net.createConnection = denyNetwork;
  net.Socket.prototype.connect = denyNetwork;
  net.Server.prototype.listen = denyNetwork;
  require('node:tls').connect = denyNetwork;
  const dgram = require('node:dgram');
  dgram.createSocket = denyNetwork;
  const dns = require('node:dns');
  for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6']) dns[key] = denyNetwork;
  const originalLoad = Module._load;
  Module._load = function (id, ...rest) {
    const value = originalLoad.call(this, id, ...rest);
    if (id !== 'better-sqlite3') return value;
    return new Proxy(value, {
      construct(target, args) { checkDb(args[0]); return Reflect.construct(target, args); },
      apply(target, receiver, args) { checkDb(args[0]); return Reflect.apply(target, receiver, args); },
    });
  };
}
function checkDb(filename) {
  if (filename === ':memory:' || filename === '') return;
  const resolved = path.resolve(String(filename));
  assert(resolved.startsWith('/tmp/') || resolved.startsWith('/private/tmp/'), 'REFUSED_NON_TEMP_DATABASE: ' + resolved);
}
installOfflineGuard();

// Used as an offline preload by the existing regression tests, including their child workers.
if (process.env.PAYROLL_WALKTHROUGH_PRELOAD !== '1') {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}

async function main() {
  assert.equal(process.versions.node.split('.')[0], '24', 'Use ~/.local/node24/bin/node');
  const fixture = fs.mkdtempSync('/tmp/xt-payroll-walkthrough-');
  Object.assign(process.env, {
    DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture,
    NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'offline-payroll-walkthrough-only',
    CUSTOMER_SYNC_URL: '', SYNC_SECRET: '',
  });
  const ts = require('typescript');
  require.extensions['.ts'] = (m, filename) => m._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText, filename);
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function (id, ...rest) {
    return originalResolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest);
  };
  // Prevent the initializer from adding its demo staff; do not delete or alter any demo rows.
  const Database = require('better-sqlite3');
  const bootstrap = new Database(process.env.DB_PATH);
  const source = fs.readFileSync(path.join(root, 'src/lib/db.ts'), 'utf8');
  for (const table of ['employees', 'business_types', 'orders', 'order_steps']) {
    const tableSchema = source.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + table + ' \\([\\s\\S]*?\\n\\s*\\)(?=;|\\n)'));
    assert(tableSchema, 'Actual schema must be available: ' + table);
    bootstrap.exec(tableSchema[0]);
  }
  bootstrap.prepare("INSERT INTO employees(name,role,status,must_change_password,hire_date,base_salary) VALUES ('走查老板','admin','在职',0,'2020-01-01',30000)").run();
  bootstrap.close();
  const db = require('../src/lib/db.ts').getDb();
  const { NextRequest } = require('next/server');
  const { signToken } = require('../src/lib/auth.ts');
  const XLSX = require('xlsx');
  const breakdown = require('../src/lib/payslip-breakdown.ts').buildPayslipBreakdown;
  const routes = {
    slips: require('../src/app/api/payslips/route.ts'),
    flow: require('../src/app/api/payslips/flow/route.ts'),
    detail: require('../src/app/api/payslips/[id]/route.ts'),
    export: require('../src/app/api/payslips/export/route.ts'),
    attendance: require('../src/app/api/attendance/summaries/route.ts'),
    employees: require('../src/app/api/employees/route.ts'),
    settings: require('../src/app/api/internal/commission-settings/route.ts'),
    check: require('../src/app/api/internal/commission-settings/check/route.ts'),
  };
  const report = { fixture, node: process.version, actual_time: new NativeDate().toISOString(), month: '2026-12',
    clock_note: 'First try uses actual time; main December walkthrough uses 2027-01-05 Bangkok. Real auth/calculation/routes are retained.',
    employees: [], steps: [], comparisons: [], checks: [], tests: [] };
  const incomeFields = ['base_salary', 'diligence_bonus', 'skill_allowance', 'bonus', 'commission', 'overtime', 'merit_income'];
  const deductionFields = ['social_security', 'late_deduction', 'personal_leave_deduction', 'sick_leave_deduction', 'absence_deduction', 'demerit_deduction', 'withholding_tax'];
  const round = n => Math.round(n * 100) / 100;
  const totals = p => {
    const income = round(incomeFields.reduce((s, k) => s + (Number(p[k]) || 0), 0));
    const deduction = round(deductionFields.reduce((s, k) => s + (Number(p[k]) || 0), 0));
    return { income, deduction, net: round(income - deduction) };
  };
  const snapshot = () => db.prepare('SELECT * FROM payslips ORDER BY month, employee_id').all().map(p => ({ ...p, ...totals(p), parsed_summary: JSON.parse(p.summary) }));
  const save = () => fs.writeFileSync(path.join(fixture, 'report.json'), JSON.stringify(report, null, 2));
  const add = (name, status, base, diligence = 0, skill = 0, hire = '2020-01-01', resignation = '') => Number(db.prepare(
    "INSERT INTO employees(name,role,status,must_change_password,hire_date,resignation_date,base_salary,diligence_bonus,skill_allowance) VALUES (?,'employee',?,0,?,?,?,?,?)"
  ).run(name, status, hire, resignation, base, diligence, skill).lastInsertRowid);
  const ids = { boss: 1, regular: add('走查甲', '在职', 18000, 600, 600), trial: add('走查试用', '试用期', 12000, 300, 300),
    joiner: add('走查中途入职', '在职', 15000, 300, 300, '2026-12-16'),
    leaver: add('走查中途离职', '离职', 15000, 300, 300, '2020-01-01', '2026-12-15'),
    absent: add('走查无考勤', '在职', 9000), zero: add('走查零底薪', '在职', 0) };
  report.employees = db.prepare('SELECT id,name,role,status,hire_date,resignation_date,base_salary,diligence_bonus,skill_allowance FROM employees').all();
  let tokens = {};
  async function retoken() {
    tokens = {};
    for (const [key, id] of Object.entries(ids)) tokens[key] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  }
  async function call(label, route, method = 'GET', body, query = '', actor = 'boss', id) {
    const entry = { label, route, method, body, query, actor, at: new Date().toISOString() };
    try {
      const response = await routes[route][method](new NextRequest('http://fixture/api/' + route + query, {
        method, headers: { Authorization: 'Bearer ' + tokens[actor], 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), { params: Promise.resolve({ id: String(id) }) });
      entry.status = response.status;
      if (route === 'export' && response.ok) {
        const buffer = Buffer.from(await response.arrayBuffer());
        const exportPath = path.join(fixture, label.replace(/[^a-z0-9-]/gi, '_') + '.xlsx');
        fs.writeFileSync(exportPath, buffer);
        const book = XLSX.read(buffer, { type: 'buffer' });
        entry.response = { file: exportPath, headers: Object.fromEntries(response.headers), bytes: buffer.length,
          sheets: Object.fromEntries(book.SheetNames.map(name => [name, XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1 })])) };
        entry.response.comparisons = db.prepare('SELECT * FROM payslips WHERE month=? ORDER BY id').all(new URL('http://fixture/' + query).searchParams.get('month')).map(p => {
          const rows = entry.response.sheets[p.employee_name];
          const saved = totals(p);
          const exported = { income: rows?.find(row => row[0] === '收入合计')?.[1], deduction: rows?.find(row => row[0] === '扣除合计')?.[1], net: rows?.find(row => row[0] === '净收入')?.[1] };
          return { employee: p.employee_name, saved, exported, matches: JSON.stringify(saved) === JSON.stringify(exported) };
        });
      } else entry.response = await response.json();
    } catch (error) { entry.error = error.stack; }
    entry.slips = snapshot();
    entry.links = db.prepare('SELECT * FROM commission_payslip_links ORDER BY ledger_key').all();
    report.steps.push(entry); save();
    console.log(label + ': ' + (entry.error || entry.status + ' ' + JSON.stringify(entry.response?.error || entry.response?.status || { created: entry.response?.created })));
    return entry;
  }
  const slip = (key, month = '2026-12') => db.prepare('SELECT * FROM payslips WHERE employee_id=? AND month=?').get(ids[key], month);
  const flow = (label, key, action, actor = 'boss', reason) => call(label, 'flow', 'POST', { id: slip(key).id, action, ...(reason ? { reason } : {}) }, '', actor);
  function check(label, pass, detail) { report.checks.push({ label, pass, detail }); save(); }
  try {
    await retoken();
    await call('00-actual-clock-generate', 'slips', 'POST', { month: '2026-12' });
    let clock = NativeDate.parse('2027-01-05T03:00:00Z');
    global.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [clock])); }
      static now() { return clock; }
    };
    await retoken();
    // Full calendar represented: Sundays and 12/05 are rest days. Others are work/leave/missing punches.
    const working = Array.from({ length: 31 }, (_, i) => i + 1).filter(day => new NativeDate(Date.UTC(2026, 11, day)).getUTCDay() !== 0 && day !== 5);
    report.calendar = { work_days: working, rest_days: [5, 6, 13, 20, 27], expected_days: 26,
      regular: '12/03 late20, 12/04 late20, 12/07 no check-in, 12/08 no check-out, 12/09 unpaid personal4h, 12/10 unpaid sick1d, 12/11 paid annual1d, 12/12 overtime2h, 12/14 early60m' };
    const punch = (key, day, kind = 'normal') => {
      const date = `2026-12-${String(day).padStart(2, '0')}`;
      const checkIn = kind === 'missing-in' ? '' : date + (kind === 'late' ? ' 01:20:00' : ' 01:00:00');
      const checkOut = kind === 'missing-out' ? '' : date + (kind === 'overtime' ? ' 12:00:00' : kind === 'early' ? ' 09:00:00' : ' 10:00:00');
      db.prepare('INSERT INTO attendance(employee_name,date,check_in,check_out,work_hours,type) VALUES (?,?,?,?,?,?)').run(
        report.employees.find(e => e.id === ids[key]).name, date, checkIn, checkOut,
        kind.startsWith('missing') ? 0 : kind === 'overtime' ? 10 : kind === 'early' ? 7 : 8, '正常');
    };
    for (const day of working) {
      if (![9, 10, 11].includes(day)) punch('regular', day, [3, 4].includes(day) ? 'late' : day === 7 ? 'missing-in' : day === 8 ? 'missing-out' : day === 12 ? 'overtime' : day === 14 ? 'early' : 'normal');
      punch('trial', day); punch('zero', day);
      if (day >= 16) punch('joiner', day);
      if (day <= 15) punch('leaver', day);
    }
    for (const [day, type, pay, end] of [[9, '事假', '不带薪', '13:00'], [10, '病假', '不带薪', '17:00'], [11, '年假', '带薪', '17:00']]) {
      const date = `2026-12-${String(day).padStart(2, '0')}`;
      db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status,pay_status) VALUES ('走查甲',?,?,?,'09:00',?,'已通过',?)").run(type, date, date, end, pay);
    }
    for (const [type, points] of [['merit', 3], ['demerit', 2]]) db.prepare("INSERT INTO employee_records(employee_id,type,points,content,created_by,created_at) VALUES (?,?,?,'走查记录','走查老板','2026-12-15 03:00:00')").run(ids.regular, type, points);
    await call('01-rate-five-percent', 'settings', 'POST', { kind: 'rate', businessTypeId: 1, subServiceKey: '', value: '5' });
    await call('02-exchange-4-8', 'settings', 'POST', { kind: 'exchange', month: '2026-12', value: '4.8' });
    function order(id, key, currency, amount, at = '2026-12-15 02:00:00') {
      const owner = report.employees.find(e => e.id === ids[key]).name;
      db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status,created_at) VALUES (?,'走查客户',1,?,?,?,'进行中',?)").run(id, owner, amount, currency, at);
      db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_by,created_at,verify_at) VALUES (?,'income',?,?,'paid','走查老板',?,?)").run(id, amount, currency, at, at);
    }
    order('WALK-CNY', 'regular', 'CNY', 10000); order('WALK-THB', 'regular', 'THB', 20000);
    order('WALK-TRIAL', 'trial', 'THB', 10000);
    await call('03-real-commission-check', 'check', 'POST');
    report.ledger = db.prepare('SELECT * FROM commission_records ORDER BY id').all();
    await call('04-attendance-summary', 'attendance', 'POST', { month: '2026-12' });
    await call('05-generate-december', 'slips', 'POST', { month: '2026-12' });
    check('probation and leaver omitted', !slip('trial') && !slip('leaver'), { trial: slip('trial') || null, leaver: slip('leaver') || null });
    await call('06-refresh-auto-via-salary-save', 'employees', 'PATCH', { id: ids.regular, base_salary: 18000, diligence_bonus: 600, skill_allowance: 600 });
    await call('07-manual-bonus-overtime-tax', 'slips', 'PATCH', { id: slip('regular').id, bonus: 500, overtime: 300, withholding_tax: 200 });
    await call('08-admin-detail', 'detail', 'GET', undefined, '', 'boss', slip('regular').id);
    report.breakdown = breakdown(slip('regular'));
    const beforeRepeat = snapshot();
    const repeated = await call('09-duplicate-generate', 'slips', 'POST', { month: '2026-12' });
    check('repeat creates no duplicates and keeps all saved numbers', repeated.response?.created === 0 && JSON.stringify(beforeRepeat) === JSON.stringify(snapshot()));
    await flow('10-skip-confirm-direct-pay', 'regular', 'pay');
    await call('11-employee-other-detail', 'detail', 'GET', undefined, '', 'joiner', slip('regular').id);
    const own = await call('12-employee-list-spoof-id', 'slips', 'GET', undefined, '?month=2026-12&employee_id=' + ids.regular, 'joiner');
    check('list is employee-id scoped', own.response?.every(p => p.employee_id === ids.joiner));
    await call('13-employee-self-edit', 'slips', 'PATCH', { id: slip('regular').id, bonus: 999 }, '', 'regular');
    await call('14-auto-commission-edit', 'slips', 'PATCH', { id: slip('regular').id, commission: 999 });
    await flow('15-send-regular', 'regular', 'send');
    async function lockedChecks(key, tag) {
      const before = JSON.stringify(slip(key));
      for (const field of ['bonus', 'commission', 'overtime', 'withholding_tax']) await call(tag + '-patch-' + field, 'slips', 'PATCH', { id: slip(key).id, [field]: 999 });
      await call(tag + '-regenerate', 'slips', 'POST', { month: '2026-12' });
      await call(tag + '-salary-refresh', 'employees', 'PATCH', { id: ids[key], base_salary: 18000 });
      await call(tag + '-read', 'slips', 'GET', undefined, '?month=2026-12');
      check(tag + ' every saved column unchanged', before === JSON.stringify(slip(key)));
    }
    await lockedChecks('regular', '16-pending-lock');
    await flow('17-other-employee-confirm', 'regular', 'confirm', 'joiner');
    await flow('18-reject-no-reason', 'regular', 'reject', 'regular');
    await flow('19-employee-reject', 'regular', 'reject', 'regular', '加班费应为400，请核对');
    check('reject releases commission links', db.prepare('SELECT count(*) n FROM commission_payslip_links WHERE payslip_id=?').get(slip('regular').id).n === 0);
    await call('20-correct-overtime', 'slips', 'PATCH', { id: slip('regular').id, overtime: 400 });
    await flow('21-resend', 'regular', 'send');
    await call('22-employee-own-list', 'slips', 'GET', undefined, '?month=2026-12', 'regular');
    await flow('23-employee-confirm', 'regular', 'confirm', 'regular');
    await lockedChecks('regular', '24-confirmed-lock');
    await flow('25-mark-paid', 'regular', 'pay');
    await lockedChecks('regular', '26-paid-lock');
    await flow('27-repeat-pay', 'regular', 'pay');
    // Complete the same real flow for each other generated employee, including the zero and absent cases.
    for (const key of ['joiner', 'absent', 'zero']) {
      await flow('28-send-' + key, key, 'send');
      await flow('29-confirm-' + key, key, 'confirm', key);
      await flow('30-pay-' + key, key, 'pay');
    }
    await call('31-export-december', 'export', 'GET', undefined, '?month=2026-12');
    await call('32-employee-export', 'export', 'GET', undefined, '?month=2026-12', 'regular');
    // Independent arithmetic: these fixture expectations do not call production deduction/conversion helpers.
    const manual = {
      regular: { base_salary: 18000, diligence_bonus: 600, skill_allowance: 600, bonus: 500, commission: 500 * 4.8 + 1000, overtime: 400, merit_income: 30,
        social_security: 900, late_deduction: (40 - 30) * 10, personal_leave_deduction: 19200 / 30 / 8 * 4, sick_leave_deduction: 19200 / 30, absence_deduction: 19200 / 30, demerit_deduction: 20, withholding_tax: 200 },
      joiner: { base_salary: 15000, diligence_bonus: 300, skill_allowance: 300, absence_deduction: 12 * (15600 / 30), social_security: 750 },
      absent: { base_salary: 9000, absence_deduction: 26 * (9000 / 30), social_security: 450 },
      zero: { base_salary: 0 },
      trial: { base_salary: 12000, diligence_bonus: 300, skill_allowance: 300, commission: 500, social_security: 600 },
      leaver: { base_salary: 15000, diligence_bonus: 300, skill_allowance: 300, absence_deduction: 14 * (15600 / 30), social_security: 750 },
      // No company-approved hire/leaver proration is supplied; leave this as a policy question, not invented payroll law.
    };
    for (const [key, expected] of Object.entries(manual)) {
      const expectedFields = Object.fromEntries([...incomeFields, ...deductionFields].map(field => [field, round(expected[field] || 0)]));
      const actual = slip(key);
      const fields = Object.fromEntries(Object.keys(expectedFields).map(field => [field, { manual: expectedFields[field], system: actual?.[field] ?? null,
        matches: actual ? expectedFields[field] === actual[field] : false }]));
      report.comparisons.push({ key, employee: report.employees.find(e => e.id === ids[key]).name, fields,
        manual: totals(expectedFields), system: actual ? totals(actual) : null,
        note: key === 'joiner' ? 'Arithmetic follows current full-month absence rule only; 12 pre-employment workdays are deducted. Intended company proration is unknown.' : key === 'trial' ? 'Illustrative same payroll rules for probation; no slip was generated.' : key === 'leaver' ? 'Illustrative same full-month absence formula for 12 attended days; no slip generated, approved leaver proration unknown.' : undefined });
    }
    report.comparisons.push({ key: 'boss', system: null, note: 'Admin excluded by explicit role filter; not an arithmetic mismatch.' });
    const finalDecember = JSON.stringify(snapshot());
    // Historical locking boundary, created as a synthetic record only.
    const legacyId = Number(db.prepare("INSERT INTO payslips(employee_id,employee_name,month,status,bonus,base_salary,summary) VALUES (?,'走查甲','2026-11','已发放',123,18000,'{}')").run(ids.regular).lastInsertRowid);
    await call('33-legacy-paid-edit', 'slips', 'PATCH', { id: legacyId, bonus: 999 });
    for (const month of ['2026/12', '2026-1', 'abcd', '2026-00', '2026-13']) await call('34-invalid-month-' + month.replace('/', '_'), 'slips', 'POST', { month });
    // Missing exchange rate on a genuinely different month, with CNY + THB and the real generated payroll flow.
    clock = NativeDate.parse('2027-03-05T03:00:00Z'); await retoken();
    order('WALK-NORATE-CNY', 'regular', 'CNY', 1000, '2027-02-15 02:00:00');
    order('WALK-NORATE-THB', 'regular', 'THB', 2000, '2027-02-15 02:00:00');
    await call('35-check-missing-rate-month', 'check', 'POST');
    await call('36-generate-missing-rate-month', 'slips', 'POST', { month: '2027-02' });
    await call('37-send-with-missing-rate', 'flow', 'POST', { id: slip('regular', '2027-02').id, action: 'send' });
    await call('38-set-rate-after-lock', 'settings', 'POST', { kind: 'exchange', month: '2027-02', value: '4.8' });
    await call('39-locked-missing-rate-detail', 'detail', 'GET', undefined, '', 'boss', slip('regular', '2027-02').id);
    check('December final rows survive all later boundary experiments', finalDecember === JSON.stringify(snapshot().filter(p => p.month === '2026-12')));
    report.final = snapshot();
    report.notifications = db.prepare('SELECT * FROM notifications ORDER BY id').all();
    report.audit = db.prepare('SELECT * FROM audit_logs ORDER BY id').all();
    if (process.argv.includes('--tests')) runExistingTests(report, fixture);
    save();
    console.log('REPORT: ' + path.join(fixture, 'report.json'));
    console.log('CHECKS: ' + JSON.stringify(report.checks));
    console.log('TOTALS: ' + JSON.stringify(report.comparisons.map(c => ({ key: c.key, manual: c.manual, system: c.system }))));
  } finally { global.Date = NativeDate; save(); db.close(); }
}

function runExistingTests(report, fixture) {
  const { spawnSync } = require('node:child_process');
  const files = fs.readdirSync(path.join(root, 'scripts')).filter(name => /^test-.*(?:payslip|payroll).*\.(?:cjs|mts|js)$/.test(name));
  files.push('test-commission-adjustments.cjs');
  for (const filename of [...new Set(files)].sort()) {
    const env = { ...process.env, DB_PATH: path.join(fixture, 'regression-fallback.db'), INTERNAL_APP_ROOT: fixture,
      NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', PAYROLL_WALKTHROUGH_PRELOAD: '1',
      NODE_OPTIONS: '--require ' + JSON.stringify(__filename) };
    // UI scripts need a listening local server/browser, which this explicitly offline direct-route run forbids.
    if (filename.includes('-ui.')) {
      let missing = '';
      if (filename !== 'test-commission-payroll-ui.cjs') {
        try { require.resolve(process.env.PLAYWRIGHT_MODULE || 'playwright'); } catch (error) { missing = error.message.split('\n')[0]; }
      }
      report.tests.push({ filename, result: 'blocked', reason: missing || 'Requires Orca browser and a listening Next production server; networking/listen are disabled. Existing .next build is not rebuilt or modified.' });
      continue;
    }
    const result = spawnSync(process.execPath, ['--require', __filename, path.join(root, 'scripts', filename)], {
      cwd: fixture, env, encoding: 'utf8', timeout: 60000, maxBuffer: 10 * 1024 * 1024,
    });
    const log = path.join(fixture, filename + '.log');
    fs.writeFileSync(log, (result.stdout || '') + (result.stderr || ''));
    report.tests.push({ filename, result: result.status === 0 ? 'pass' : 'fail', status: result.status, signal: result.signal, error: result.error?.message, log,
      output: (result.stdout || '') + (result.stderr || '') });
    console.log('TEST ' + filename + ': ' + (result.status === 0 ? 'PASS' : 'FAIL'));
  }
}
