#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- Node 24；真实接口、临时 SQLite（/tmp），禁止联网，不碰 data.db。 */
// 第38轮：有人民币返佣、对应汇率月份没设，工资条发不出去；一次发出全部只拦这几个人。
// 覆盖任务里 7 条验证 + 11 月及以前不受影响 + 页面待设汇率标记/入口。
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-payslip-38-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'payslip-38-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function (id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };

const db = require('../src/lib/db.ts').getDb(), { NextRequest } = require('next/server');
const { signToken } = require('../src/lib/auth.ts');
const check = require('../src/lib/commissions.ts').runCommissionCheck;
const routes = { slips: require('../src/app/api/payslips/route.ts'), flow: require('../src/app/api/payslips/flow/route.ts'), settings: require('../src/app/api/internal/commission-settings/route.ts') };

const add = (name, role = 'employee') => Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password,base_salary,diligence_bonus,skill_allowance) VALUES (?,?,'在职',0,18000,1000,500)").run(name, role).lastInsertRowid);
const admin = add('工资管理员', 'admin');
const jia = add('员工甲'), yi = add('员工乙'), bing = add('员工丙'), ding = add('员工丁');
db.prepare("INSERT INTO commission_rates VALUES (1,'',500)").run(); // 5%
const order = (id, currency, owner, amount, at) => {
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?,'38轮隔离客户',1,?,?,?,'进行中')").run(id, owner, amount, currency);
  db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES (?,'income',?,?,'paid',?,?)").run(id, amount, currency, at, at);
};
const slip = (emp, month = '2026-12') => db.prepare('SELECT * FROM payslips WHERE employee_id=? AND month=?').get(emp, month);
const details = (p) => JSON.parse(p.summary).commission_details || [];
const tokens = {};
async function call(route, method, body, role = 'admin') {
  const req = new NextRequest('http://fixture/api/x' + (method === 'GET' && body ? body : ''), { method, headers: { Authorization: 'Bearer ' + tokens[role], 'Content-Type': 'application/json' }, ...(method === 'GET' || body === undefined ? {} : { body: JSON.stringify(body) }) });
  const res = await routes[route][method](req);
  return { status: res.status, body: await res.json() };
}
const exchange = (month, value, role = 'admin') => call('settings', 'POST', { kind: 'exchange', month, value }, role);
const allState = () => JSON.stringify(db.prepare('SELECT * FROM payslips ORDER BY id').all()) + JSON.stringify(db.prepare('SELECT * FROM commission_payslip_links ORDER BY ledger_key').all());
let passed = 0;
async function step(label, fn) { await fn(); passed++; console.log('PASS ' + label); }

async function main() {
  for (const [role, id] of Object.entries({ admin, jia, yi })) tokens[role] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  const realNow = Date.now; Date.now = () => Date.parse('2027-01-05T00:00:00Z');
  try {
    // 甲：12 月人民币单；乙：12 月泰铢单；丙：没返佣；丁：11 月成交的人民币单（汇率月份 11 月），12 月才进工资条。
    // 返佣自动计算 12 月才启用，正常流程造不出 11 月的流水；这里直接在临时库里放一笔 11 月成交、汇率月份为 11 月的人民币返佣（1000 CNY）。
    db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES ('R38-DING-CNY','38轮隔离客户',1,'员工丁',20000,'CNY','进行中')").run();
    db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES ('R38-DING-CNY','income',20000,'CNY','paid','2026-11-20 02:00:00','2026-11-20 02:00:00')").run();
    db.prepare(`INSERT INTO commission_records(order_id,employee_id,employee_name,responsible_person,business_type_id,business_type_name,currency,received_cents,rate_units,commission_cents,deal_at,month,status,created_at)
      VALUES ('R38-DING-CNY',?,'员工丁','员工丁',1,(SELECT name FROM business_types WHERE id=1),'CNY',2000000,500,100000,'2026-11-20 09:00:00','2026-11','返佣','2026-11-20T02:00:00Z')`).run(ding);
    order('R38-JIA-CNY', 'CNY', '员工甲', 10000, '2026-12-03 02:00:00');
    order('R38-YI-THB', 'THB', '员工乙', 20000, '2026-12-03 02:00:00');
    check(Date.parse('2026-12-04T00:00:00Z'));
    assert.equal((await exchange('2026-11', '4.5')).status, 200, '11 月汇率先设好');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM commission_monthly_rates WHERE month='2026-12'").get().n, 0, '12 月汇率没设');

    // 11 月工资条（旧规则）：先生成，留作「不受影响」对照
    assert.equal((await call('slips', 'POST', { month: '2026-11' })).status, 200);
    assert.equal((await call('slips', 'POST', { month: '2026-12' })).status, 200);
    const listed = await call('slips', 'GET', '?month=2026-12');
    assert.equal(listed.status, 200);

    await step('5 列表标记：甲的 12 月工资条带「待设汇率」(2026-12)，乙/丙/丁不带；丁的人民币返佣汇率月份是 11 月且已换算', async () => {
      const pending = (row) => row.month >= '2026-12' && ['草稿', '打回'].includes(row.status) ? [...new Set(details(row).filter(d => d.currency === 'CNY' && d.exchange_rate_units === null).map(d => d.exchange_month))] : [];
      const byEmp = Object.fromEntries(listed.body.map(r => [r.employee_name, r]));
      assert.deepEqual(pending(byEmp['员工甲']), ['2026-12']);
      for (const n of ['员工乙', '员工丙', '员工丁']) assert.deepEqual(pending(byEmp[n]), [], n);
      const d = details(slip(ding)).find(x => x.order_id === 'R38-DING-CNY');
      assert(d, '丁的 11 月人民币返佣进了 12 月工资条'); assert.equal(d.month, '2026-11'); assert.equal(d.exchange_month, '2026-11'); assert.equal(d.exchange_rate_units, 45000);
      assert.equal(slip(ding).commission, 4500); // 20000×5%=1000 CNY ×4.5
      assert.equal(slip(jia).commission, 0); assert.equal(slip(yi).commission, 1000);
      // 页面上的判断和后端一致，且有「去设汇率」入口
      const page = fs.readFileSync(path.join(root, 'src/app/(app)/internal/payslips/page.tsx'), 'utf8');
      assert.match(page, /d\.currency === "CNY" && d\.exchange_rate_units === null/);
      assert.match(page, /待设汇率/); assert.match(page, /去设汇率/); assert.match(page, /\/internal\/commission-settings/); assert.match(page, /一次发出全部/);
    });

    await step('7 普通员工去发出（单张/一次全部）被拒绝，什么都没变', async () => {
      const before = allState();
      let r = await call('flow', 'POST', { id: slip(yi).id, action: 'send' }, 'jia'); assert.equal(r.status, 403);
      r = await call('flow', 'POST', { id: slip(jia).id, action: 'send' }, 'jia'); assert.equal(r.status, 403);
      r = await call('flow', 'POST', { action: 'send_all', month: '2026-12' }, 'yi'); assert.equal(r.status, 403);
      assert.equal(allState(), before);
    });

    await step('2 单独发出甲：被拦下，提示写明甲和 2026-12，工资条还是草稿', async () => {
      const before = slip(jia);
      const r = await call('flow', 'POST', { id: before.id, action: 'send' });
      assert.equal(r.status, 409); assert.equal(r.body.rate_blocked, true); assert.deepEqual(r.body.months, ['2026-12']);
      assert.match(r.body.error, /员工甲/); assert.match(r.body.error, /人民币返佣/); assert.match(r.body.error, /2026-12/);
      assert.deepEqual(slip(jia), before);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM commission_payslip_links WHERE payslip_id=?').get(before.id).n, 0);
    });

    await step('1+5 一次发出全部：乙、丙、丁发出（丁用的 11 月汇率已设），甲被拦下并写明月份', async () => {
      const r = await call('flow', 'POST', { action: 'send_all', month: '2026-12' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      // 临时库自带的种子员工也会一起照常发出（他们没有返佣）；这里只看四位测试员工
      const mine = ['员工甲', '员工乙', '员工丙', '员工丁'];
      assert.equal(r.body.sent_count, r.body.sent.length);
      assert.equal(r.body.sent_count + r.body.blocked.length, db.prepare("SELECT COUNT(*) n FROM payslips WHERE month='2026-12'").get().n, '除了被拦的，全部发出');
      assert.deepEqual(r.body.sent.map(s => s.employee_name).filter(n => mine.includes(n)).sort(), ['员工丁', '员工丙', '员工乙'].sort());
      assert.equal(r.body.blocked.length, 1); assert.equal(r.body.blocked[0].employee_name, '员工甲'); assert.deepEqual(r.body.blocked[0].months, ['2026-12']);
      assert.match(r.body.blocked[0].reason, /员工甲.*人民币返佣.*2026-12/);
      assert.deepEqual(r.body.failed, []);
      for (const e of [yi, bing, ding]) assert.equal(slip(e).status, '待确认');
      assert.equal(slip(jia).status, '草稿');
      assert.equal(slip(ding).commission, 4500); assert.equal(slip(yi).commission, 1000); assert.equal(slip(bing).commission, 0);
      // 再点一次：只剩甲，仍被拦，没有重复发
      const again = await call('flow', 'POST', { action: 'send_all', month: '2026-12' });
      assert.equal(again.body.sent_count, 0); assert.deepEqual(again.body.blocked.map(b => b.employee_name), ['员工甲']);
    });

    await step('4 汇率设成 0、负数、空、非数字、null 都设不进去，甲仍被拦', async () => {
      for (const value of ['0', 0, '0.0000', '-1', -4.8, '', '   ', null, undefined, 'abc', '4.8元', 'NaN']) {
        const r = await exchange('2026-12', value);
        assert.equal(r.status, 400, `汇率 ${JSON.stringify(value)} 应被拒绝`);
      }
      assert.equal(db.prepare("SELECT COUNT(*) n FROM commission_monthly_rates WHERE month='2026-12'").get().n, 0);
      const r = await call('flow', 'POST', { id: slip(jia).id, action: 'send' });
      assert.equal(r.status, 409); assert.equal(r.body.rate_blocked, true);
      assert.equal(slip(jia).status, '草稿'); assert.equal(slip(jia).commission, 0);
    });

    const sentBefore = Object.fromEntries([yi, bing, ding].map(e => [e, slip(e)]));
    await step('3 设好 12 月汇率 4.8：甲的佣金自动变成 500 CNY×4.8=2400 THB，发出成功', async () => {
      assert.equal((await exchange('2026-12', '4.8')).status, 200);
      const p = slip(jia);
      assert.equal(p.status, '草稿'); assert.equal(p.commission, 2400);
      const d = details(p).find(x => x.order_id === 'R38-JIA-CNY'); assert.equal(d.exchange_rate_units, 48000); assert.equal(d.thb_cents, 240000);
      const r = await call('flow', 'POST', { id: p.id, action: 'send' });
      assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.status, '待确认'); assert.equal(r.body.commission, 2400);
      assert.equal(db.prepare('SELECT thb_cents FROM commission_payslip_links WHERE payslip_id=?').get(p.id).thb_cents, 240000);
      // 已发出的乙丙丁不受设汇率影响
      for (const e of [yi, bing, ding]) assert.deepEqual(slip(e), sentBefore[e]);
    });

    await step('6 已发出的工资条不会因为后来改/删汇率而变化', async () => {
      const jiaSent = slip(jia), dingSent = slip(ding);
      await call('flow', 'POST', { id: jiaSent.id, action: 'confirm' }, 'jia');
      const jiaConfirmed = slip(jia); assert.equal(jiaConfirmed.status, '已确认');
      assert.equal((await exchange('2026-12', '5.5')).status, 200);
      assert.equal((await exchange('2026-11', '3.3')).status, 200);
      await call('slips', 'GET', '?month=2026-12');
      assert.deepEqual(slip(jia), jiaConfirmed); assert.deepEqual(slip(ding), dingSent);
      // 系统没有删汇率的接口；直接删表行模拟「删掉汇率」，再刷新，仍不变
      db.prepare("DELETE FROM commission_monthly_rates WHERE month IN ('2026-11','2026-12')").run();
      require('../src/lib/commission-payslips.ts').refreshCommissionPayslips(db);
      await call('slips', 'GET', '?month=2026-12');
      assert.deepEqual(slip(jia), jiaConfirmed); assert.deepEqual(slip(ding), dingSent);
      assert.equal(slip(jia).commission, 2400); assert.equal(slip(ding).commission, 4500);
    });

    await step('11 月及以前不受影响：11 月工资条照旧单张发出（不查汇率），一次发出全部不用于 11 月', async () => {
      const novBefore = db.prepare("SELECT * FROM payslips WHERE month='2026-11' ORDER BY id").all();
      const r = await call('flow', 'POST', { action: 'send_all', month: '2026-11' });
      assert.equal(r.status, 400);
      assert.deepEqual(db.prepare("SELECT * FROM payslips WHERE month='2026-11' ORDER BY id").all(), novBefore);
      const nov = slip(jia, '2026-11'); assert.equal(nov.status, '草稿');
      const s = await call('flow', 'POST', { id: nov.id, action: 'send' });
      assert.equal(s.status, 200); assert.equal(s.body.status, '待确认'); assert.equal(s.body.commission, nov.commission);
      // 10 月及以前锁住的工资条，一次发出全部也碰不到
      const oct = Number(db.prepare("INSERT INTO payslips(employee_id,employee_name,month,status) VALUES (?,?,'2026-10','草稿')").run(bing, '员工丙').lastInsertRowid);
      const o = await call('flow', 'POST', { action: 'send_all', month: '2026-10' });
      assert.equal(o.status, 400); assert.equal(db.prepare('SELECT status FROM payslips WHERE id=?').get(oct).status, '草稿');
    });

    await step('没有人民币返佣的员工发出流程不变：打回后重发照常', async () => {
      const p = slip(yi);
      assert.equal((await call('flow', 'POST', { id: p.id, action: 'reject', reason: '再看看' }, 'yi')).status, 200);
      const r = await call('flow', 'POST', { id: p.id, action: 'send' });
      assert.equal(r.status, 200); assert.equal(r.body.status, '待确认'); assert.equal(r.body.commission, 1000);
    });

    console.log(`PAYSLIP 38 RATE BLOCK: ${passed} steps passed; ${fixture}`);
  } finally { Date.now = realNow; db.close(); }
}
main().catch((e) => { console.error(e); try { db.close(); } catch { /* closed */ } process.exitCode = 1; });
