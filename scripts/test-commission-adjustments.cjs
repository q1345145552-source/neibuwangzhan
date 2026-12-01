/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + 真 SQLite/鉴权/路由，只用隔离合成库。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const child = process.argv[2] === '--worker';
const fixture = child ? path.dirname(process.argv[3]) : fs.mkdtempSync('/tmp/xt-commission-adjustments-');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, { DB_PATH: child ? process.argv[3] : path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'adjustments-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
require.extensions['.ts'] = (m, file) => m._compile(compile(fs.readFileSync(file, 'utf8')), file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb();
const { runCommissionCheck: run, commissionCents } = require('../src/lib/commissions.ts');
const { renumberOrder } = require('../src/lib/order-renumber.ts');
const now = Date.parse('2026-12-02T04:00:00Z'), at = '2026-12-01 02:00:00';
if (child) { run(Number(process.argv[4]), '并发检查'); db.close(); console.log('OK'); process.exit(0); }
const employee = db.prepare("SELECT id FROM employees WHERE name='Ing'").get().id;
db.prepare('UPDATE employees SET must_change_password=0 WHERE id=?').run(employee);
const addEmployee = (name, role) => Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,\'在职\',0)').run(name, role).lastInsertRowid);
const other = addEmployee('替换负责人', 'employee'), admin = addEmployee('检查管理员', 'admin'), client = addEmployee('测试客户', 'client');
db.prepare("INSERT INTO commission_rates(business_type_id,sub_service_key,rate_units) VALUES (1,'',500)").run();
function order(id, options = {}) {
  const o = { total: 10000, owner: 'Ing', currency: 'CNY', status: '进行中', source: '', ...options };
  db.prepare('INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status,source_system) VALUES (?,\'隔离客户\',1,?,?,?,?,?)')
    .run(id, o.owner, o.total, o.currency, o.status, o.source);
}
function receipt(id, amount, options = {}) {
  // 老板于2026-12-02改规则：按录入时间判断成交及实收时间范围，核对时间单独保存。
  const r = { type: 'income', currency: 'CNY', status: 'paid', at, ...options };
  const createdAt = options.createdAt ?? (r.at || at);
  return Number(db.prepare('INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at,verify_by) VALUES (?,?,?,?,?,?,?,\'检查管理员\')')
    .run(id, r.type, amount, r.currency, r.status, createdAt, r.at).lastInsertRowid);
}
function website(id, currency = 'CNY') {
  order(id, { source: 'storefront', currency });
  db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,internal_order_id,payload) VALUES (?,?,1,?,'{}')").run(id, 'SRC-' + id, id);
  db.prepare("INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload,updated_at) VALUES (?,'fixture','storefront',?,1,900000,50000,850000,'{}','{\"billingStatus\":\"paid\"}','{}',?)")
    .run('SRC-' + id, currency, new Date(now).toISOString());
}
const original = id => db.prepare('SELECT * FROM commission_records WHERE order_id=?').get(id);
const changes = id => db.prepare('SELECT * FROM commission_adjustments WHERE order_id=? ORDER BY sequence').all(id);
const balance = id => original(id).commission_cents + changes(id).reduce((s, r) => s + r.commission_cents, 0);
const tableNames = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
const rows = t => db.prepare('SELECT * FROM "' + t.replaceAll('"', '""') + '" ORDER BY rowid').all();
const sourceSnapshot = () => Object.fromEntries(tableNames().filter(t => !['commission_records', 'commission_observations', 'commission_adjustments', 'audit_logs'].includes(t)).map(t => [t, rows(t).map(row => {
  // 第05轮允许只刷新12月起可编辑工资单的佣金和返佣明细，其余字段仍逐列保护。
  if (t !== 'payslips' || row.month < '2026-12' || !['草稿','打回'].includes(row.status)) return row;
  const rest = { ...row }, parsed = JSON.parse(row.summary); delete rest.commission; delete parsed.commission_details;
  return { ...rest, summary: JSON.stringify(parsed) };
})]));
const allSnapshot = () => Object.fromEntries(tableNames().map(t => [t, rows(t)]));
function check(when = now) {
  const source = sourceSnapshot(), originals = rows('commission_records'), observations = rows('commission_observations');
  try { return run(when, '检查管理员'); } finally {
    assert.deepEqual(sourceSnapshot(), source, '全部业务表、原负责人快照和设置只能读取');
    for (const row of originals) assert.deepEqual(original(row.order_id), row, '原始返佣/待处理永远不改');
    for (const row of observations) assert.deepEqual(db.prepare('SELECT * FROM commission_observations WHERE order_id=?').get(row.order_id), row);
  }
}
let groups = 0;
function group(name, fn) {
  const rollback = Symbol();
  try { db.transaction(() => { fn(); throw rollback; }).immediate(); } catch (e) { if (e !== rollback) throw e; }
  groups++; console.log('PASS ' + name);
}
function assertChange(id, index, amount, type, expected = {}) {
  const row = changes(id)[index], base = original(id);
  assert(row); assert.equal(row.commission_cents, amount); assert.equal(row.record_type, type);
  assert.equal(row.original_commission_id, base.id); assert.equal(row.employee_id, base.employee_id);
  assert.equal(row.employee_name, base.employee_name); assert.equal(row.currency, base.currency); assert.equal(row.rate_units, base.rate_units);
  assert.equal(row.sequence, index + 1);
  for (const [key, value] of Object.entries(expected)) assert.equal(row[key], value, key);
}
async function main() {
  group('01-04 删除4000扣回-200，补付4000补回+200，超付3000封顶，取消扣到0，原始500不变', () => {
    order('CHAIN'); receipt('CHAIN', 6000); const deleted = receipt('CHAIN', 4000); check();
    const frozen = original('CHAIN'); assert.equal(frozen.commission_cents, 50000);
    db.prepare('DELETE FROM finances WHERE id=?').run(deleted); check();
    assertChange('CHAIN', 0, -20000, '扣回', { received_cents: 600000, month: '2026-12' }); assert.equal(balance('CHAIN'), 30000);
    const paid = receipt('CHAIN', 4000, { status: '待核对', at: '' }); check(); assert.equal(changes('CHAIN').length, 1);
    db.prepare("UPDATE finances SET status='paid',verify_at=? WHERE id=?").run(at, paid); check();
    assertChange('CHAIN', 1, 20000, '补回'); assert.equal(balance('CHAIN'), 50000);
    receipt('CHAIN', 3000); check(); assert.equal(changes('CHAIN').length, 2); assert.equal(balance('CHAIN'), 50000);
    db.prepare("UPDATE orders SET status='客户取消' WHERE id='CHAIN'").run(); check();
    assertChange('CHAIN', 2, -50000, '扣回', { received_cents: 0 }); assert.equal(balance('CHAIN'), 0); assert.deepEqual(original('CHAIN'), frozen);
  });
  group('05 网站按已付净额：未付款扣到0，恢复付款补回，折扣/账单金额变化重算且封顶，取消归零', () => {
    website('WEB'); receipt('WEB', 99999); check(); assert.equal(original('WEB').commission_cents, 42500);
    db.prepare('UPDATE sync_orders SET financial_json=? WHERE source_order_no=?').run('{"billingStatus":"unpaid"}', 'SRC-WEB'); check();
    assertChange('WEB', 0, -42500, '扣回'); assert.equal(balance('WEB'), 0);
    db.prepare('UPDATE sync_orders SET financial_json=? WHERE source_order_no=?').run('{"billingStatus":"paid"}', 'SRC-WEB'); check();
    assertChange('WEB', 1, 42500, '补回');
    db.prepare('UPDATE sync_orders SET discount_cents=250000,net_cents=650000 WHERE source_order_no=?').run('SRC-WEB'); check();
    assertChange('WEB', 2, -10000, '扣回'); assert.equal(balance('WEB'), 32500);
    db.prepare('UPDATE sync_orders SET total_cents=2000000,net_cents=1750000 WHERE source_order_no=?').run('SRC-WEB'); check();
    assertChange('WEB', 3, 10000, '补回'); assert.equal(balance('WEB'), 42500);
    db.prepare("UPDATE orders SET status='客户取消' WHERE id='WEB'").run(); check(); assert.equal(balance('WEB'), 0);
  });
  group('06-07 原员工、5%和币种冻结：换负责人/改比例10%/关闭参与/离职后扣回补回仍用原快照', () => {
    for (const currency of ['CNY', 'THB']) {
      const id = 'FROZEN-' + currency; order(id, { currency }); const finance = receipt(id, 10000, { currency }); check();
      const base = original(id); assert.equal(base.rate_units, 500);
      db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('替换负责人', id);
      db.prepare('UPDATE commission_rates SET rate_units=1000').run();
      db.prepare('INSERT OR REPLACE INTO commission_participants VALUES (?,0)').run(employee);
      db.prepare("UPDATE employees SET status='离职' WHERE id=?").run(employee);
      db.prepare('UPDATE finances SET amount=6000 WHERE id=?').run(finance); check();
      assertChange(id, 0, -20000, '扣回'); assert.equal(changes(id)[0].employee_id, employee); assert.notEqual(changes(id)[0].employee_id, other);
      db.prepare('UPDATE finances SET amount=10000 WHERE id=?').run(finance); check(); assertChange(id, 1, 20000, '补回');
      db.prepare('UPDATE commission_rates SET rate_units=500').run(); db.prepare('DELETE FROM commission_participants WHERE employee_id=?').run(employee);
      db.prepare("UPDATE employees SET status='在职' WHERE id=?").run(employee);
    }
  });
  group('08 不变三检无流水；同一变化三检仅一笔；再次扣回到相同目标可新增一笔', () => {
    order('REPEAT'); const finance = receipt('REPEAT', 10000); check(); for (let i = 0; i < 3; i++) check(); assert.equal(changes('REPEAT').length, 0);
    db.prepare('UPDATE finances SET amount=6000 WHERE id=?').run(finance); for (let i = 0; i < 3; i++) check();
    assert.equal(changes('REPEAT').length, 1); assertChange('REPEAT', 0, -20000, '扣回');
    db.prepare('UPDATE finances SET amount=10000 WHERE id=?').run(finance); check();
    db.prepare('UPDATE finances SET amount=6000 WHERE id=?').run(finance); check();
    assert.equal(changes('REPEAT').length, 3); assertChange('REPEAT', 2, -20000, '扣回');
  });
  group('09 待处理、12月以前成交、未成交、不返佣、成交前取消的单不记变动', () => {
    for (const [id, options] of [['PENDING', { owner: '' }], ['OLD', {}], ['PARTIAL', {}], ['ZERO', {}], ['CANCELLED', { status: '客户取消' }]]) {
      order(id, options); receipt(id, id === 'PARTIAL' ? 1000 : 10000, { at: id === 'OLD' ? '2026-11-30 16:59:59' : at });
      if (id === 'ZERO') db.prepare('UPDATE commission_rates SET rate_units=0').run();
      check(); db.prepare('UPDATE commission_rates SET rate_units=500').run();
    }
    assert.equal(original('PENDING').status, '待处理'); assert(!original('OLD')); assert(!original('PARTIAL')); assert(!original('ZERO')); assert(!original('CANCELLED'));
    db.prepare('UPDATE finances SET amount=0').run(); db.prepare("UPDATE orders SET status='客户取消'").run(); check(); assert.equal(rows('commission_adjustments').length, 0);
  });
  group('10 舍入为0不记；累计小变化跨一分后才记，始终等于当前实收按原比例算出的合计', () => {
    order('ROUND'); const finance = receipt('ROUND', 10000); check();
    db.prepare('UPDATE finances SET amount=9999.99 WHERE id=?').run(finance); check(); assert.equal(changes('ROUND').length, 0);
    db.prepare('UPDATE finances SET amount=9999.89 WHERE id=?').run(finance); check(); assertChange('ROUND', 0, -1, '扣回');
    assert.equal(balance('ROUND'), commissionCents(999989, 500));
    db.prepare('UPDATE finances SET amount=9999.90 WHERE id=?').run(finance); check(); assertChange('ROUND', 1, 1, '补回');
    assert.equal(balance('ROUND'), commissionCents(999990, 500));
    db.prepare('UPDATE finances SET amount=9999.91 WHERE id=?').run(finance); check(); assert.equal(changes('ROUND').length, 2);
  });
  group('12 全部原业务表和原始返佣不变，新表初始化幂等且不改任何旧表约束', () => {
    const schema = db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const before = allSnapshot(), ensure = require('../src/lib/commission-adjustment-schema.ts').ensureCommissionAdjustmentSchema;
    ensure(db); ensure(db); assert.deepEqual(allSnapshot(), before);
    assert.deepEqual(db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all(), schema);
    order('SOURCES'); receipt('SOURCES', 10000); check();
    for (const [month, status] of [['2026-12', '草稿'], ['2027-01', '打回'], ['2027-02', '待确认'], ['2027-03', '已确认'], ['2027-04', '已发放']]) {
      db.prepare('INSERT INTO payslips(employee_id,month,commission,status) VALUES (?,?,123,?)').run(employee, month, status);
    }
    db.prepare("INSERT INTO agent_rebates(order_id,agent_account_id,rebate_cents) VALUES ('SOURCES','fixture-agent',300000)").run();
    db.prepare("UPDATE finances SET amount=6000 WHERE order_id='SOURCES'").run(); check(); assert.equal(balance('SOURCES'), 30000);
    for(const p of rows('payslips')) assert.equal(p.commission,['草稿','打回'].includes(p.status)?0:123);
  });
  group('计入发现月份按曼谷跨年边界；当前总价降低重算，恢复后不超过成交实收；异币种/未核对/支出不计', () => {
    order('TIME'); receipt('TIME', 10000); check();
    db.prepare("UPDATE orders SET total_amount=6000 WHERE id='TIME'").run(); check(Date.parse('2026-12-31T16:59:59Z'));
    assertChange('TIME', 0, -20000, '扣回', { month: '2026-12', created_at: '2026-12-31T16:59:59.000Z' });
    db.prepare("UPDATE orders SET total_amount=9000 WHERE id='TIME'").run(); check(Date.parse('2026-12-31T17:00:00Z'));
    assertChange('TIME', 1, 15000, '补回', { month: '2027-01' });
    db.prepare("UPDATE finances SET status='未到账' WHERE order_id='TIME'").run();
    receipt('TIME', 10000, { currency: 'THB' }); receipt('TIME', 10000, { status: '待核对' }); receipt('TIME', 10000, { type: 'expense' });
    receipt('TIME', 10000, { at: '2027-01-01 00:00:00' }); check(Date.parse('2026-12-31T17:00:01Z')); assert.equal(balance('TIME'), 0);
    check(Date.parse('2027-01-02T00:00:00Z')); assert.equal(balance('TIME'), 45000);
    db.prepare("UPDATE orders SET total_amount=0 WHERE id='TIME'").run(); check(); assert.equal(balance('TIME'), 0);
  });
  group('写变动或审计失败整体回滚，包括同次新成交；失败后重试只记一次', () => {
    order('ROLLBACK'); receipt('ROLLBACK', 10000); check();
    db.prepare("UPDATE finances SET amount=6000 WHERE order_id='ROLLBACK'").run();
    order('NEW'); receipt('NEW', 10000);
    for (const trigger of [
      "CREATE TEMP TRIGGER fail_adjustment BEFORE INSERT ON commission_adjustments BEGIN SELECT RAISE(ABORT,'fixture ledger failure'); END",
      "CREATE TEMP TRIGGER fail_adjustment BEFORE INSERT ON audit_logs WHEN NEW.action='自动扣回返佣' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END",
    ]) {
      db.exec(trigger); const before = allSnapshot();
      try { assert.throws(() => check(), /fixture ledger failure|返佣操作记录保存失败/); assert.deepEqual(allSnapshot(), before); }
      finally { db.exec('DROP TRIGGER fail_adjustment'); }
    }
    check(); check(); assert.equal(changes('ROLLBACK').length, 1); assert(original('NEW'));
  });
  group('缺失/损坏源数据不猜测，修复后再算；网站非已付款仍按0', () => {
    order('INVALID'); const finance = receipt('INVALID', 10000); check();
    const report = console.error; console.error = () => {};
    try { db.prepare("UPDATE finances SET amount=6000,created_at='invalid' WHERE id=?").run(finance); check(); assert.equal(changes('INVALID').length, 0); }
    finally { console.error = report; }
    db.prepare('UPDATE finances SET created_at=? WHERE id=?').run(at, finance); check(); assertChange('INVALID', 0, -20000, '扣回');
    website('INVALID-WEB'); check();
    db.prepare("UPDATE sync_orders SET financial_json='{' WHERE source_order_no='SRC-INVALID-WEB'").run(); check(); assert.equal(changes('INVALID-WEB').length, 0);
    db.prepare("UPDATE sync_orders SET financial_json='{\"billingStatus\":\"unpaid\"}' WHERE source_order_no='SRC-INVALID-WEB'").run(); check(); assert.equal(balance('INVALID-WEB'), 0);
  });
  group('删除订单：原始500全额扣回-500、合计0，重复检查不新增', () => {
    const id = 'DELETED-WITH-RECEIPTS';
    order(id); receipt(id, 10000); check();
    const frozen = original(id); assert.equal(frozen.commission_cents, 50000);
    db.prepare('DELETE FROM finances WHERE order_id=?').run(id);
    db.prepare('DELETE FROM orders WHERE id=?').run(id);
    check(); assertChange(id, 0, -50000, '扣回', { received_cents: 0 }); assert.equal(balance(id), 0);
    const log = db.prepare("SELECT * FROM audit_logs WHERE action='自动扣回返佣' AND target_id=?").get(id);
    assert(log); assert.equal(log.target_type, 'commission'); assert.equal(log.actor, '检查管理员');
    const frozenChanges = changes(id), frozenLogs = rows('audit_logs');
    check(); check(); assert.deepEqual(changes(id), frozenChanges); assert.deepEqual(rows('audit_logs'), frozenLogs);
    assert.deepEqual(original(id), frozen);
  });
  group('真实事务改号：500返佣不误扣；原始返佣、成交观察、负责人快照和已有扣回补回全部改成新编号', () => {
    for (const withHistory of [false, true]) {
      const oldId = withHistory ? 'RENUMBER-OLD-HISTORY' : 'RENUMBER-OLD-CLEAN';
      const newId = withHistory ? 'NEW-HISTORY-202612' : 'NEW-CLEAN-202612';
      order(oldId); const finance = receipt(oldId, 10000); check();
      if (withHistory) {
        db.prepare('UPDATE finances SET amount=6000 WHERE id=?').run(finance); check();
        db.prepare('UPDATE finances SET amount=10000 WHERE id=?').run(finance); check();
        assertChange(oldId, 0, -20000, '扣回'); assertChange(oldId, 1, 20000, '补回');
      }
      assert.equal(balance(oldId), 50000);
      const tables = ['commission_records', 'commission_observations', 'commission_receipt_owners', 'commission_adjustments'];
      const before = Object.fromEntries(tables.map(t => [t, rows(t).filter(r => r.order_id === oldId)]));
      for (const t of tables) if (t !== 'commission_adjustments' || withHistory) assert(before[t].length > 0, t);
      db.transaction(() => renumberOrder(db, oldId, newId)).immediate();
      assert(!db.prepare('SELECT 1 FROM orders WHERE id=?').get(oldId));
      assert(db.prepare('SELECT 1 FROM orders WHERE id=?').get(newId));
      for (const t of tables) {
        assert.equal(rows(t).filter(r => r.order_id === oldId).length, 0, t);
        assert.deepEqual(rows(t).filter(r => r.order_id === newId), before[t].map(r => ({ ...r, order_id: newId })), t);
      }
      const renamed = allSnapshot(); check(); check(); assert.deepEqual(allSnapshot(), renamed);
      assert.equal(balance(newId), 50000); assert.equal(changes(newId).length, withHistory ? 2 : 0);
    }
  });
  group('真实改号后删除一笔4000到账收入：仅在新编号扣回-200，合计300，重复检查不新增', () => {
    const oldId = 'RECEIPT-OLD-ID', newId = 'NEW-RECEIPT-202612';
    order(oldId); receipt(oldId, 6000); const deleted = receipt(oldId, 4000); check();
    assert.equal(original(oldId).commission_cents, 50000);
    db.transaction(() => renumberOrder(db, oldId, newId)).immediate();
    check(); assert.equal(changes(newId).length, 0);
    db.prepare('DELETE FROM finances WHERE id=?').run(deleted); check();
    assertChange(newId, 0, -20000, '扣回', { order_id: newId, received_cents: 600000 }); assert.equal(balance(newId), 30000);
    assert.equal(changes(oldId).length, 0); assert(!original(oldId));
    const log = db.prepare("SELECT * FROM audit_logs WHERE action='自动扣回返佣' AND target_id=?").get(newId); assert(log);
    check(); assert.equal(changes(newId).length, 1);
  });

  // 真实管理员接口：所有拒绝请求逐表不变；三连点只记一次且审计不信任请求体。
  const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
  const route = require('../src/app/api/internal/commission-settings/check/route.ts'), audit = require('../src/app/api/audit-logs/route.ts');
  const tokens = {};
  for (const [role, id] of Object.entries({ admin, employee, client })) tokens[role] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  const request = (role, url = 'http://fixture/api/internal/commission-settings/check', method = 'POST') => new NextRequest(url, {
    method, headers: tokens[role] ? { Authorization: 'Bearer ' + tokens[role], 'Content-Type': 'application/json' } : {},
    ...(method === 'POST' ? { body: JSON.stringify({ actor: '伪造操作人' }) } : {}),
  });
  order('API'); const finance = receipt('API', 10000); check(); db.prepare('UPDATE finances SET amount=6000 WHERE id=?').run(finance);
  const beforeDenied = allSnapshot();
  for (const role of ['employee', 'client', 'anonymous']) {
    const response = await route.POST(request(role)); assert.equal(response.status, role === 'anonymous' ? 401 : 403); assert.deepEqual(Object.keys(await response.json()), ['error']); assert.deepEqual(allSnapshot(), beforeDenied);
  }
  const realNow = Date.now; Date.now = () => Date.parse('2026-12-31T17:00:00Z');
  try {
    for (let n = 0; n < 3; n++) {
      const source = sourceSnapshot(), base = original('API'), response = await route.POST(request('admin'));
      assert.equal(response.status, 200); assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.deepEqual(await response.json(), { commissions: 0, pending: 0 }); assert.deepEqual(sourceSnapshot(), source); assert.deepEqual(original('API'), base);
    }
    assert.equal(changes('API').length, 1); assertChange('API', 0, -20000, '扣回', { month: '2027-01' });
    assert(db.prepare("SELECT * FROM audit_logs WHERE action='自动扣回返佣'").all().every(l => l.actor === '检查管理员' && l.target_type === 'commission'));
    // 原操作人恰好也是该员工时，返佣变动审计仍不能泄露给员工。
    db.prepare('UPDATE finances SET amount=5000 WHERE id=?').run(finance); run(now, 'Ing');
    const response = await audit.GET(request('employee', 'http://fixture/api/audit-logs?target_type=commission', 'GET'));
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), []);
  } finally { Date.now = realNow; }
  groups++; console.log('PASS 08/11 真实API三连点一笔；员工403、客户403、未登录401；金额审计仅管理员，操作人来自认证');

  // 两个独立进程争抢同一个变化；再并发恢复，分别只追加一条。
  const { execFile } = require('node:child_process');
  const spawn = () => new Promise((resolve, reject) => execFile(process.execPath, [__filename, '--worker', process.env.DB_PATH, String(now)], { timeout: 30000 }, (error, out, stderr) => error ? reject(Error(stderr || String(error))) : resolve(out)));
  for (const amount of [4000, 10000]) {
    db.prepare('UPDATE finances SET amount=? WHERE id=?').run(amount, finance);
    const sources = sourceSnapshot(), bases = rows('commission_records'), previous = changes('API').length;
    await Promise.all([spawn(), spawn(), spawn()]);
    assert.equal(changes('API').length, previous + 1); assert.equal(balance('API'), amount * 5);
    assert.deepEqual(sourceSnapshot(), sources); assert.deepEqual(rows('commission_records'), bases);
  }
  groups++; console.log('PASS 08 并发三个独立进程扣回/补回，各只记一笔，全部原业务数据不变');
  assert.equal(db.pragma('quick_check', { simple: true }), 'ok'); db.close();
  console.log(`COMMISSION ADJUSTMENTS: ${groups} groups passed; isolated fixture ${fixture}`);
}
main().catch(error => { console.error(error); try { db.close(); } catch {} process.exitCode = 1; });
