/* eslint-disable @typescript-eslint/no-require-imports -- Node 24；临时 SQLite，真实返佣/工资单路由，禁止联网。 */
// 老板于 2026-12-02 改定规则：内部单成交时间取付清收款的录入时间，不再取老板核对时间。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const fixture = fs.mkdtempSync('/tmp/xt-commission-entry-time-'), root = path.resolve(__dirname, '..');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'entry-time-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { runCommissionCheck: run } = require('../src/lib/commissions.ts');
const { NextRequest } = require('next/server'), { signToken } = require('../src/lib/auth.ts');
const flow = require('../src/app/api/payslips/flow/route.ts');
const { mutateCommission: mutate } = require('../src/lib/commission-overview.ts');
const add = (name, role = 'employee') => Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name, role).lastInsertRowid);
const employee = add('录入员工甲'), other = add('录入员工乙'), admin = add('录入管理员', 'admin');
db.prepare("INSERT INTO commission_rates VALUES (1,'',500)").run();
db.prepare("INSERT INTO commission_monthly_rates VALUES ('2026-12',48000)").run();
const recorded = '2026-12-03 02:34:56', verified = '2026-12-05T04:00:00Z', now = Date.parse('2026-12-06T00:00:00Z');
const reason = '成交后订单负责人可能被修改过，请确认返佣对象';
function order(id, owner = '录入员工甲', source = '') {
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status,source_system) VALUES (?,'隔离合成客户',1,?,10000,'CNY','进行中',?)").run(id, owner, source);
}
function receipt(id, amount = 10000, createdAt = recorded, verifyAt = verified, options = {}) {
  const r = { status: 'paid', type: 'income', currency: 'CNY', ...options };
  return Number(db.prepare('INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES (?,?,?,?,?,?,?)').run(id, r.type, amount, r.currency, r.status, createdAt, verifyAt).lastInsertRowid);
}
const entry = id => db.prepare('SELECT * FROM commission_records WHERE order_id=?').get(id);
const seen = id => db.prepare('SELECT * FROM commission_observations WHERE order_id=?').get(id);
const rows = t => db.prepare('SELECT * FROM "' + t + '" ORDER BY rowid').all();
const sourceTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'commission_%' AND name NOT IN ('audit_logs','payslips') ORDER BY name").all().map(t => t.name);
const immutableTables = ['commission_observations', 'commission_records', 'commission_adjustments', 'commission_manual_entries', 'commission_assigned_adjustments', 'commission_pending_resolutions', 'commission_receipt_owners'];
function check(at = now) {
  const sources = Object.fromEntries(sourceTables.map(t => [t, rows(t)]));
  const previous = Object.fromEntries(immutableTables.map(t => [t, rows(t)]));
  const protectedSlips = rows('payslips').filter(p => p.month < '2026-12' || !['草稿', '打回'].includes(p.status));
  const result = run(at, '录入管理员');
  for (const [t, before] of Object.entries(sources)) assert.deepEqual(rows(t), before, t + '只能读取');
  for (const [t, before] of Object.entries(previous)) {
    const after = rows(t);
    for (const row of before) assert(after.some(r => JSON.stringify(r) === JSON.stringify(row)), t + '已有行永远保留且不变');
  }
  for (const p of protectedSlips) assert.deepEqual(db.prepare('SELECT * FROM payslips WHERE id=?').get(p.id), p, '历史及锁定工资单逐列不变');
  return result;
}
let groups = 0;
async function group(label, test) {
  db.exec('SAVEPOINT scenario');
  try { await test(); groups++; console.log('PASS ' + label); }
  finally { db.exec('ROLLBACK TO scenario; RELEASE scenario'); }
}
function excluded(id, expectedAt) {
  assert.equal(entry(id), undefined);
  assert.equal(seen(id).outcome, '不返佣');
  assert.equal(seen(id).reason, '成交时间早于返佣启用时间');
  assert.equal(seen(id).deal_at, expectedAt);
}
function audit(id, action, detail, at) {
  db.prepare("INSERT INTO audit_logs(actor,action,target_type,target_id,detail,created_at) VALUES ('录入管理员',?,'order',?,?,?)").run(action, id, detail, at);
}
async function main() {
  try {
    await group('01 10月20日录入、12月2日核对：未核对时不记，核对后永久不返佣；连续检查不变', () => {
      order('ENTRY-01', ''); const finance = receipt('ENTRY-01', 10000, '2026-10-20 03:00:00', '', { status: '待核对' });
      assert.deepEqual(check(), { commissions: 0, pending: 0 }); assert(!seen('ENTRY-01'));
      db.prepare("UPDATE finances SET status='paid',verify_at='2026-12-02 04:00:00' WHERE id=?").run(finance);
      audit('ENTRY-01', '待分类改派', '{}', '2026-11-01 00:00:00');
      db.prepare('UPDATE commission_rates SET rate_units=NULL').run();
      assert.deepEqual(check(), { commissions: 0, pending: 0 }); excluded('ENTRY-01', '2026-10-20T03:00:00.000Z');
      const frozen = seen('ENTRY-01');
      for (let i = 0; i < 3; i++) { assert.deepEqual(check(now + i * 3600000), { commissions: 0, pending: 0 }); assert.deepEqual(seen('ENTRY-01'), frozen); }
      assert.equal(rows('commission_records').length, 0, '负责人/比例有问题的旧成交也不进待处理');
    });
    await group('02 12月3日录入、12月5日核对：成交时间精确到录入秒，计入2026-12，返佣500元', () => {
      order('ENTRY-02'); receipt('ENTRY-02'); assert.deepEqual(check(), { commissions: 1, pending: 0 });
      const row = entry('ENTRY-02'); assert.equal(row.deal_at, '2026-12-03T02:34:56.000Z'); assert.equal(row.month, '2026-12'); assert.equal(row.commission_cents, 50000); assert.equal(row.employee_id, employee);
    });
    await group('03 11月25日6000+12月3日4000：录入顺序与核对顺序相反，成交仍取12月3日', () => {
      order('ENTRY-03'); receipt('ENTRY-03', 4000, recorded, '2026-12-04 00:00:00'); receipt('ENTRY-03', 6000, '2026-11-25T10:00:00+07:00', verified);
      check(); assert.equal(entry('ENTRY-03').status, '返佣'); assert.equal(entry('ENTRY-03').deal_at, '2026-12-03T02:34:56.000Z'); assert.equal(entry('ENTRY-03').received_cents, 1000000);
    });
    await group('04 11月25日已录满10000、12月3日再录500：成交取11月25日，永久不返佣', () => {
      order('ENTRY-04'); receipt('ENTRY-04', 500); receipt('ENTRY-04', 10000, '2026-11-25 03:00:00');
      assert.deepEqual(check(), { commissions: 0, pending: 0 }); excluded('ENTRY-04', '2026-11-25T03:00:00.000Z');
    });
    await group('05 曼谷11月30日23:59不返，12月1日00:00及00:01返；UTC/ISO/时区后缀、跨月正确', () => {
      for (const [i, createdAt, expected, month] of [
        [0, '2026-11-30 16:59:00', false, null], [1, '2026-11-30T17:00:00Z', true, '2026-12'],
        [2, '2026-12-01T00:01:00+07:00', true, '2026-12'], [3, '2026-12-31 17:01:00', true, '2027-01'],
      ]) {
        const id = 'ENTRY-05-' + i; order(id); receipt(id, 10000, createdAt, '2027-01-02T00:00:00Z'); check(Date.parse('2027-01-03T00:00:00Z'));
        assert.equal(Boolean(entry(id)), expected); assert.equal(seen(id).outcome, expected ? '返佣' : '不返佣'); if (expected) assert.equal(entry(id).month, month);
      }
    });
    await group('06 12月3日录入后、12月4日改负责人、12月5日核对：有无快照均待处理，两类操作都检查', () => {
      for (const snapshot of [true, false]) for (const action of ['修改订单', '待分类改派']) {
        const id = 'ENTRY-06-' + snapshot + action; order(id); const finance = receipt(id, 10000, recorded, '', { status: '待核对' });
        db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('录入员工乙', id);
        audit(id, action, action === '修改订单' ? 'responsible_person = ?' : '{}', '2026-12-04T10:00:00+07:00');
        db.prepare("UPDATE finances SET status='paid',verify_at=? WHERE id=?").run(verified, finance);
        assert.equal(db.prepare('SELECT responsible_person FROM commission_receipt_owners WHERE finance_id=?').get(finance).responsible_person, '录入员工乙');
        if (!snapshot) db.prepare('DELETE FROM commission_receipt_owners WHERE finance_id=?').run(finance);
        assert.deepEqual(check(), { commissions: 0, pending: 1 }); const row = entry(id);
        assert.equal(row.status, '待处理'); assert.equal(row.reason, reason); assert.equal(row.employee_id, null); assert.equal(row.deal_at, '2026-12-03T02:34:56.000Z');
      }
    });
    await group('07 12月2日改负责人早于12月3日录入：正常返佣给核对时快照；仅改描述不拦截', () => {
      order('ENTRY-07', '录入员工乙'); audit('ENTRY-07', '修改订单', 'responsible_person = ?', '2026-12-02 02:00:00'); receipt('ENTRY-07');
      audit('ENTRY-07', '修改订单', 'description = ?', '2026-12-04 02:00:00');
      db.prepare("UPDATE orders SET responsible_person='录入员工甲' WHERE id='ENTRY-07'").run();
      check(); assert.equal(entry('ENTRY-07').status, '返佣'); assert.equal(entry('ENTRY-07').employee_id, other); assert.equal(entry('ENTRY-07').responsible_person, '录入员工乙');
    });
    await group('08 12月工资单真实提交待确认后，新返佣自动进2027-01；12月整行及锁定标记不变', async () => {
      const december = Number(db.prepare("INSERT INTO payslips(employee_id,employee_name,month,bonus,summary) VALUES (?,'录入员工甲','2026-12',123,'{\"keep\":true}')").run(employee).lastInsertRowid);
      const january = Number(db.prepare("INSERT INTO payslips(employee_id,employee_name,month) VALUES (?,'录入员工甲','2027-01')").run(employee).lastInsertRowid);
      const token = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(admin));
      const res = await flow.POST(new NextRequest('http://fixture/api/payslips/flow', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: december, action: 'send' }) }));
      assert.equal(res.status, 200, await res.text());
      const frozen = db.prepare('SELECT * FROM payslips WHERE id=?').get(december), links = rows('commission_payslip_links'); assert.equal(frozen.status, '待确认');
      order('ENTRY-08'); receipt('ENTRY-08'); check(); check();
      assert.equal(entry('ENTRY-08').month, '2026-12'); assert.deepEqual(db.prepare('SELECT * FROM payslips WHERE id=?').get(december), frozen); assert.deepEqual(rows('commission_payslip_links'), links);
      const slip = db.prepare('SELECT * FROM payslips WHERE id=?').get(january); assert.equal(slip.commission, 2400);
      assert.equal(JSON.parse(slip.summary).commission_details[0].order_id, 'ENTRY-08');
    });
    await group('09 网站单保持原规则：净额、首次检查成交时间、旧账单排除、未付款不记', () => {
      for (const [id, updated, paid] of [['WEB-NEW', verified, true], ['WEB-OLD', '2026-10-15 00:00:00', true], ['WEB-UNPAID', verified, false]]) {
        order(id, '录入员工甲', 'storefront'); receipt(id, 10000, '2026-10-01 00:00:00'); audit(id, '待分类改派', '{}', '2026-12-04 00:00:00');
        db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,internal_order_id,payload) VALUES (?,?,1,?,'{}')").run(id, 'SRC-' + id, id);
        db.prepare("INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload,updated_at) VALUES (?,'fixture','storefront','CNY',1,900000,50000,850000,'{}',?,'{}',?)").run('SRC-' + id, JSON.stringify({ billingStatus: paid ? 'paid' : 'unpaid' }), updated);
      }
      const at = Date.parse('2026-12-31T17:01:00Z'); check(at); const row = entry('WEB-NEW');
      assert.equal(row.deal_at, new Date(at).toISOString()); assert.equal(row.month, '2027-01'); assert.equal(row.received_cents, 850000); assert.equal(row.commission_cents, 42500); assert.equal(row.status, '返佣');
      assert.equal(seen('WEB-OLD').outcome, '不返佣'); assert(!entry('WEB-OLD')); assert(!seen('WEB-UNPAID')); check(at + 3600000); assert.deepEqual(entry('WEB-NEW'), row);
    });
    await group('10 已有返佣/扣回/补回/手动调整逐行保留；旧录入时间不会重算原始成交记录', () => {
      order('EXISTING'); receipt('EXISTING'); check(); const original = entry('EXISTING');
      db.prepare("UPDATE finances SET amount=6000 WHERE order_id='EXISTING'").run(); check();
      db.prepare("UPDATE finances SET amount=10000 WHERE order_id='EXISTING'").run(); check();
      mutate({ kind: 'amount', targetKey: 'r:' + original.id, version: 0, amount: 450, reason: '隔离测试保留旧流水', requestKey: 'entry-time-preserve-0001' }, '录入管理员', now);
      db.prepare("UPDATE finances SET created_at='2026-10-20 00:00:00' WHERE order_id='EXISTING'").run();
      const frozen = Object.fromEntries(immutableTables.map(t => [t, rows(t)])); check(); check(now + 3600000);
      for (const [t, before] of Object.entries(frozen)) assert.deepEqual(rows(t), before, t);
      assert.equal(rows('commission_adjustments').length, 2); assert.equal(rows('commission_manual_entries').length, 1); assert.deepEqual(entry('EXISTING'), original);
    });
    await group('补充 只计paid同币种收入；未来录入排除；过滤按录入时间；无效录入时间跳过后可重试', () => {
      order('FILTER'); receipt('FILTER', 6000);
      for (const options of [{ status: '待核对' }, { status: '未到账' }, { type: 'expense' }]) receipt('FILTER', 10000, recorded, verified, options);
      receipt('FILTER', 4000, '2026-12-07 00:00:00'); assert.deepEqual(check(), { commissions: 0, pending: 0 });
      check(Date.parse('2026-12-08T00:00:00Z')); assert.equal(entry('FILTER').deal_at, '2026-12-07T00:00:00.000Z');
      order('VERIFY-FUTURE'); receipt('VERIFY-FUTURE', 10000, recorded, '2026-12-10 00:00:00'); check(); assert.equal(entry('VERIFY-FUTURE').status, '返佣', 'paid的收入只用录入时间作now过滤');
      order('INVALID'); const invalid = receipt('INVALID', 10000, 'invalid'); const log = console.error;
      try { console.error = () => {}; check(); } finally { console.error = log; }
      assert(!seen('INVALID')); db.prepare('UPDATE finances SET created_at=? WHERE id=?').run(recorded, invalid); check(); assert.equal(entry('INVALID').status, '返佣');
    });
    assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
    console.log(`COMMISSION ENTRY TIME: ${groups} groups passed; ${fixture}`);
  } finally { db.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
