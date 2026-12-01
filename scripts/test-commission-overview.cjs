/* eslint-disable @typescript-eslint/no-require-imports -- Node 24，隔离 SQLite + 真实鉴权和接口，禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const worker = ['--worker', '--check-worker'].includes(process.argv[2]);
const fixture = worker ? path.dirname(process.argv[3]) : fs.mkdtempSync('/tmp/xt-commission-overview-');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, { DB_PATH: worker ? process.argv[3] : path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'overview-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb();
const { runCommissionCheck: check } = require('../src/lib/commissions.ts');
const { mutateCommission, readCommissionOverview: overview } = require('../src/lib/commission-overview.ts');
const now = Date.parse('2026-12-31T17:00:00Z');
if (worker) { if (process.argv[2] === '--check-worker') check(now); else mutateCommission(JSON.parse(process.argv[4]), '总览管理员', now); db.close(); process.exit(0); }
const { GET, POST } = require('../src/app/api/internal/commissions/route.ts');
const exportRoute = require('../src/app/api/internal/commissions/export/route.ts');
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server'), XLSX = require('xlsx');
const add = (name, role = 'employee', status = '在职') => Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name, role, status).lastInsertRowid);
const admin = add('总览管理员', 'admin'), employee = add('返佣员工甲'), other = add('返佣员工乙'), disabled = add('关闭员工'), left = add('离职员工', 'employee', '离职'), client = add('返佣客户', 'client');
db.prepare('INSERT INTO commission_participants VALUES (?,0)').run(disabled);
db.prepare("INSERT INTO commission_rates VALUES (1,'',500)").run();
const order = (id, currency = 'CNY', owner = '返佣员工甲', received = 10000) => {
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status,source_system) VALUES (?,'总览隔离客户',1,?,10000,?,'进行中','')").run(id, owner, currency);
  db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES (?,'income',?,?,'paid','2026-12-01 02:00:00','2026-12-01 02:00:00')").run(id, received, currency);
};
for (const [id, cur, owner] of [['CNY', 'CNY', '返佣员工甲'], ['THB', 'THB', '返佣员工甲'], ['TRANSFER', 'CNY', '返佣员工甲'], ['PENDING', 'CNY', ''], ['DECLINE', 'THB', ''], ['RACE', 'CNY', ''], ['ROLLBACK', 'CNY', '']]) order(id, cur, owner);
check(Date.parse('2026-12-02T00:00:00Z'));
const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
const rows = t => db.prepare('SELECT * FROM "' + t + '" ORDER BY rowid').all();
const frozen = Object.fromEntries(tables().filter(t => !['audit_logs', 'commission_manual_operations', 'commission_manual_entries', 'commission_pending_resolutions', 'commission_assigned_adjustments'].includes(t)).map(t => [t, rows(t)]));
const snapshot = () => Object.fromEntries(tables().map(t => [t, rows(t)]));
const unchanged = () => { for (const [t, r] of Object.entries(frozen)) assert.deepEqual(rows(t), r, t + '不可改'); };
const original = id => db.prepare('SELECT * FROM commission_records WHERE order_id=?').get(id);
let seq = 0, groups = 0; const key = () => 'overview-request-' + String(++seq).padStart(8, '0');
const tokens = {};
function req(role, method = 'GET', body, query = '') { return new NextRequest('http://fixture/api/internal/commissions' + query, { method, headers: { ...(tokens[role] ? { Authorization: 'Bearer ' + tokens[role] } : {}), 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }); }
async function post(body, status = 200, role = 'admin') {
  const before = status === 200 ? null : snapshot();
  const r = await POST(req(role, 'POST', body)); const value = await r.json(); assert.equal(r.status, status, JSON.stringify(value));
  if (before) assert.deepEqual(snapshot(), before, '拒绝请求必须全库不变'); return value;
}
async function group(label, fn) { await fn(); groups++; console.log('PASS ' + label); }
async function main() {
  for (const [role, id] of Object.entries({ admin, employee, client })) tokens[role] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  const realNow = Date.now; Date.now = () => now;
  try {
    await group('01 管理员默认曼谷当前月份2027-01，汇总/明细/跨月待处理三块', async () => {
      const r = await GET(req('admin')); assert.equal(r.status, 200); assert.equal(r.headers.get('Cache-Control'), 'no-store');
      const d = await r.json(); assert.equal(d.month, '2027-01'); assert(Array.isArray(d.summary)); assert(Array.isArray(d.details)); assert.equal(d.pending.length, 4);
      const source = fs.readFileSync(path.join(root, 'src/app/(app)/internal/commissions/page.tsx'), 'utf8');
      for (const text of ['立即检查成交', '每月汇总', '每笔明细', '待处理', '没有权限', 'employee_name', 'commission_cents', 'toThaiTime', '/orders/']) assert(source.includes(text));
      assert(!fs.readFileSync(path.join(root, 'src/app/(app)/internal/commission-settings/page.tsx'), 'utf8').includes('立即检查成交'));
    });
    await group('02/14 员工、客户、匿名读写/导出/检查全部拒绝；所有数据不变', async () => {
      const before = snapshot();
      for (const role of ['employee', 'client', 'anonymous']) {
        for (const route of [GET, exportRoute.GET, require('../src/app/api/internal/commission-settings/check/route.ts').POST]) assert.equal((await route(req(role))).status, role === 'anonymous' ? 401 : 403);
        for (const kind of ['assign', 'decline', 'amount', 'transfer']) await post({ kind, actor: '伪造老板', requestKey: key() }, role === 'anonymous' ? 401 : 403, role);
      }
      assert.deepEqual(snapshot(), before);
    });
    await group('03/05 人民币和泰铢各500，逐人逐币种合计与明细完全一致；按人筛选两边一起变化', async () => {
      const d = overview('2026-12'); assert.equal(d.details.length, 3);
      for (const s of d.summary) for (const [cur, field] of [['CNY', 'cny_cents'], ['THB', 'thb_cents']]) assert.equal(s[field], d.details.filter(r => r.employee_id === s.employee_id && r.currency === cur).reduce((a, r) => a + r.commission_cents, 0));
      assert.equal(d.summary[0].cny_cents, 100000); assert.equal(d.summary[0].thb_cents, 50000);
      const r = await GET(req('admin', 'GET', undefined, '?month=2026-12&employeeId=' + other)); const empty = await r.json(); assert.deepEqual(empty.summary, []); assert.deepEqual(empty.details, []); assert.equal(empty.pending.length, 4);
      for (const q of ['?month=2026-13', '?month=0000-01', '?employeeId=x']) assert.equal((await GET(req('admin', 'GET', undefined, q))).status, 400);
    });
    await group('04 缺汇率返回null；设置后立即返回月汇率，CNY整数换算正确', async () => {
      assert.equal(overview('2026-12').exchange_rate_units, null);
      require('../src/lib/commission-settings.ts').saveCommissionExchange('总览管理员', '2026-12', 48000);
      assert.equal(overview('2026-12').exchange_rate_units, 48000); assert.equal(overview('2026-12').summary[0].converted_thb_cents, 480000);
      frozen.commission_monthly_rates = rows('commission_monthly_rates');
    });
    await group('07 关闭/离职/客户不可指定；负数/超100/三位小数/空比例全部拒绝', async () => {
      const d = overview('2026-12'); assert(d.participants.some(p => p.id === employee)); for (const id of [disabled, left, client, admin]) assert(!d.participants.some(p => p.id === id));
      for (const employeeId of [disabled, left, client, admin]) await post({ kind: 'assign', pendingId: original('PENDING').id, employeeId, rate: '5', requestKey: key() }, 400);
      for (const rate of ['-1', '100.01', '1.111', '', ' ', '1e1', null, '0']) await post({ kind: 'assign', pendingId: original('PENDING').id, employeeId: employee, rate, requestKey: key() }, 400);
    });
    await group('06 指定5%得到500，原待处理不变，计入当前月，重复请求只一笔', async () => {
      const p = original('PENDING'), body = { kind: 'assign', pendingId: p.id, employeeId: employee, rate: '5', requestKey: key(), actor: '伪造人' };
      await post(body); assert.equal((await post(body)).repeated, true); assert.deepEqual(original('PENDING'), p);
      assert(!overview('2026-12').pending.some(r => r.id === p.id));
      const d = overview('2027-01').details.find(r => r.order_id === 'PENDING'); assert.equal(d.record_type, '返佣'); assert.equal(d.commission_cents, 50000); assert.equal(d.rate_units, 500); assert.equal(d.employee_id, employee);
      await post({ ...body, requestKey: key() }, 409);
    });
    await group('08 确认不返必须原因，确认以后检查仍不再出现', async () => {
      const body = { kind: 'decline', pendingId: original('DECLINE').id, reason: '', requestKey: key() };
      await post(body, 400); await post({ ...body, reason: '   ' }, 400);
      await post({ ...body, reason: '老板确认不返' }); check(now); assert(!overview('2027-01').pending.some(r => r.order_id === 'DECLINE'));
    });
    await group('09 500改450只加-50；原因/金额文字/空格拒绝；再次450改400只加-50', async () => {
      const target = overview('2026-12').details.find(d => d.order_id === 'CNY');
      const body = { kind: 'amount', targetKey: target.key, version: 0, amount: '450', reason: '核对金额', requestKey: key() };
      for (const [amount, reason] of [['450', ''], ['450', '  '], ['文字', '原因'], [' ', '原因'], ['', '原因'], ['1e2', '原因']]) await post({ ...body, amount, reason, requestKey: key() }, 400);
      await post(body); assert.equal(original('CNY').commission_cents, 50000);
      assert.equal(overview('2027-01').details.filter(d => d.order_id === 'CNY').reduce((s, r) => s + r.commission_cents, 0), -5000);
      const next = overview('2026-12').details.find(d => d.key === target.key); assert.equal(next.effective_cents, 45000);
      await post({ ...body, amount: '400', version: next.version, requestKey: key() }); assert.equal(overview('2026-12').details.find(d => d.key === target.key).effective_cents, 40000);
      await post({ ...body, amount: '300', requestKey: key() }, 409);
    });
    await group('10 改给自己不需要调整；改给乙产生甲-500/乙+500；后续改金额只算差额', async () => {
      const target = overview('2026-12').details.find(d => d.order_id === 'TRANSFER'), body = { kind: 'transfer', targetKey: target.key, version: 0, employeeId: employee, reason: '更正归属', requestKey: key() };
      const bad = await post(body, 400); assert(bad.error.includes('不需要调整'));
      await post({ ...body, employeeId: other });
      const entries = overview('2027-01').details.filter(d => d.order_id === 'TRANSFER'); assert.equal(entries.length, 2); assert.equal(entries.find(r => r.employee_id === employee).commission_cents, -50000); assert.equal(entries.find(r => r.employee_id === other).commission_cents, 50000);
      const next = overview('2026-12').details.find(d => d.key === target.key); assert.equal(next.effective_employee_id, other);
      await post({ kind: 'amount', targetKey: next.key, version: next.version, amount: '450', reason: '归属调整后更正金额', requestKey: key() });
      assert.equal(overview('2027-01').details.filter(d => d.order_id === 'TRANSFER' && d.employee_id === other).reduce((a, d) => a + d.commission_cents, 0), 45000);
    });
    await group('11 每笔能读调整历史：认证操作人、曼谷跨月时间、原因、正负金额和人员', async () => {
      const d = overview('2026-12').details.find(r => r.order_id === 'CNY'); assert.equal(d.history.length, 2);
      for (const h of d.history) { assert.equal(h.actor, '总览管理员'); assert.equal(h.reason, '核对金额'); assert.equal(h.commission_cents, -5000); assert.equal(h.employee_id, employee); assert.equal(h.created_at, '2026-12-31T17:00:00.000Z'); }
      for (const row of overview('2027-01').details.filter(r => r.record_type === '手动调整')) assert(row.history.length > 0);
      const audit = require('../src/app/api/audit-logs/route.ts'); assert.deepEqual(await (await audit.GET(req('employee', 'GET', undefined, '?target_type=commission'))).json(), []);
    });
    await group('12 连点、并发独立进程只记一次；同key不同内容409，审计和流水失败整体回滚', async () => {
      const target = overview('2026-12').details.find(d => d.order_id === 'THB');
      const body = { kind: 'amount', targetKey: target.key, version: 0, amount: '450', reason: '并发金额更正', requestKey: key() };
      await Promise.all([post(body), post(body), post(body)]);
      assert.equal(overview('2027-01').details.filter(d => d.order_id === 'THB').length, 1); await post({ ...body, amount: '400' }, 409);
      const concurrent = { kind: 'assign', pendingId: original('RACE').id, employeeId: employee, rate: '5', requestKey: key() };
      const cp = require('node:child_process'); const spawn = () => new Promise((res, rej) => cp.execFile(process.execPath, [__filename, '--worker', process.env.DB_PATH, JSON.stringify(concurrent)], { timeout: 30000 }, e => e ? rej(e) : res()));
      await Promise.all([spawn(), spawn(), spawn()]); assert.equal(overview('2027-01').details.filter(d => d.order_id === 'RACE').length, 1);
      for (const trigger of ["CREATE TEMP TRIGGER fail_manual BEFORE INSERT ON commission_manual_entries BEGIN SELECT RAISE(ABORT,'fixture ledger failure'); END", "CREATE TEMP TRIGGER fail_manual BEFORE INSERT ON audit_logs WHEN NEW.target_type='commission' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END"]) {
        db.exec(trigger); const body = { kind: 'assign', pendingId: original('ROLLBACK').id, employeeId: employee, rate: '5', requestKey: key() }; const previous = console.error; console.error = () => {};
        try { await post(body, 500); } finally { console.error = previous; db.exec('DROP TRIGGER fail_manual'); }
      }
    });
    await group('13 Excel两张表，月份、过滤、原币种汇总、所有明细/历史与API一致', async () => {
      for (const employeeId of [undefined, employee, other]) {
        const query = '?month=2027-01' + (employeeId ? '&employeeId=' + employeeId : ''), d = overview('2027-01', employeeId);
        const r = await exportRoute.GET(req('admin', 'GET', undefined, query)); assert.equal(r.status, 200); assert(r.headers.get('Content-Disposition').includes('2027-01.xlsx'));
        const bytes = Buffer.from(await r.arrayBuffer()), wb = XLSX.read(bytes, { type: 'buffer' }); assert.deepEqual(wb.SheetNames, ['汇总', '明细']);
        const summary = XLSX.utils.sheet_to_json(wb.Sheets['汇总'], { header: 1 }), detail = XLSX.utils.sheet_to_json(wb.Sheets['明细'], { header: 1 }); assert.equal(summary[0][1], d.month); assert.equal(detail.length, d.details.length + 1);
        for (let i = 0; i < d.summary.length; i++) assert.deepEqual(summary[i + 2].slice(0, 4), [d.summary[i].employee_name, d.summary[i].count, d.summary[i].cny_cents / 100, d.summary[i].thb_cents / 100]);
        for (let i = 0; i < d.details.length; i++) { assert.equal(detail[i + 1][0], d.details[i].order_id); assert.equal(detail[i + 1][8], d.details[i].commission_cents / 100); assert.equal(detail[i + 1][10], d.details[i].record_type); }
        fs.writeFileSync(path.join(fixture, 'commissions.xlsx'), bytes);
      }
    });
    await group('15 新表重复初始化幂等，原返佣/扣回/观察和全部订单收款工资代理数据不变', async () => {
      unchanged(); const before = snapshot(); const ensure = require('../src/lib/commission-overview-schema.ts').ensureCommissionOverviewSchema; ensure(db); ensure(db); assert.deepEqual(snapshot(), before); assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
    });
    await group('补充：指定返佣后取消/退款自动扣回、恢复自动补回，原指定和原待处理不变', async () => {
      const assigned = rows('commission_manual_entries').find(r => r.record_type === '指定返佣' && r.order_id === 'PENDING'), base = original('PENDING');
      db.prepare("UPDATE finances SET amount=6000 WHERE order_id='PENDING'").run(); check(now); check(now);
      let changes = rows('commission_assigned_adjustments').filter(r => r.order_id === 'PENDING'); assert.equal(changes.length, 1); assert.equal(changes[0].commission_cents, -20000);
      db.prepare("UPDATE finances SET amount=10000 WHERE order_id='PENDING'").run(); check(now); assert.equal(rows('commission_assigned_adjustments').filter(r => r.order_id === 'PENDING')[1].commission_cents, 20000);
      db.prepare("UPDATE orders SET status='客户取消' WHERE id='PENDING'").run(); check(now); check(now); changes = rows('commission_assigned_adjustments').filter(r => r.order_id === 'PENDING'); assert.equal(changes.length, 3); assert.equal(changes[2].commission_cents, -50000);
      assert.deepEqual(db.prepare('SELECT * FROM commission_manual_entries WHERE id=?').get(assigned.id), assigned); assert.deepEqual(original('PENDING'), base);
      // 自动扣回本身也能手动调整，原扣回不变；使用当前月份追加差额。
      const target = overview('2027-01').details.find(r => r.key === 's:' + changes[2].id);
      await post({ kind: 'amount', targetKey: target.key, version: 0, amount: '-450', reason: '调整扣回', requestKey: key() });
      assert.equal(overview('2027-01').details.find(r => r.key === target.key).effective_cents, -45000);
      // 自动核对不覆盖手动差额；不重复新增扣回。
      check(now); assert.deepEqual(rows('commission_assigned_adjustments').filter(r => r.order_id === 'PENDING'), changes);
    });
    const reviews = id => overview('2027-01', other).manualReviews.filter(r => r.order_id === id);
    const orderDetails = id => ['2026-12', '2027-01'].flatMap(m => overview(m).details).filter(r => r.order_id === id);
    const balance = (id, person) => orderDetails(id).filter(r => r.employee_id === person).reduce((sum, r) => sum + r.commission_cents, 0);
    const automatic = () => [rows('commission_adjustments'), rows('commission_assigned_adjustments')];
    function splitOrder(id, owner = '返佣员工甲') {
      order(id, 'CNY', owner, 6000);
      db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES (?,'income',4000,'CNY','paid','2026-12-01 03:00:00','2026-12-01 03:00:00')").run(id);
      check(now);
    }
    function target(id) { return orderDetails(id).find(r => r.record_type === '返佣'); }
    let firstReview, nextReview;
    await group('修复1：500改给乙后删除4000，不自动扣回；人工核对-200，甲0乙500，重复检查仅一条', async () => {
      splitOrder('REVIEW-TRANSFER');
      const t = target('REVIEW-TRANSFER');
      await post({ kind: 'transfer', targetKey: t.key, version: t.version, employeeId: other, reason: '改给乙', requestKey: key() });
      const before = automatic(), originalRows = rows('commission_records');
      db.prepare("DELETE FROM finances WHERE order_id='REVIEW-TRANSFER' AND amount=4000").run();
      check(now); check(now); check(now);
      assert.deepEqual(automatic(), before); assert.deepEqual(rows('commission_records'), originalRows);
      assert.equal(reviews('REVIEW-TRANSFER').length, 1); firstReview = reviews('REVIEW-TRANSFER')[0];
      assert.equal(firstReview.previous_received_cents, 1000000); assert.equal(firstReview.received_cents, 600000);
      assert.equal(firstReview.suggested_cents, -20000); assert.equal(firstReview.customer_name, '总览隔离客户');
      assert.equal(firstReview.reason, '这单手动调整过，实收变了，请手动处理');
      assert.deepEqual(firstReview.balances.map(b => [b.employee_id, b.commission_cents]), [[employee, 0], [other, 50000]]);
      const api = await (await GET(req('admin', 'GET', undefined, '?month=2026-12&employeeId=' + other))).json();
      assert.deepEqual(api.manualReviews.find(r => r.id === firstReview.id), firstReview);
    });
    await group('修复2：乙手调-200后填原因已处理，甲0乙300；重复检查/重复提交均不重现', async () => {
      const t = target('REVIEW-TRANSFER');
      await post({ kind: 'amount', targetKey: t.key, version: t.version, amount: '300', reason: '乙扣回200', requestKey: key() });
      assert.equal(reviews('REVIEW-TRANSFER')[0].balances.find(b => b.employee_id === other).commission_cents, 30000);
      const body = { kind: 'resolve-review', reviewId: firstReview.id, reason: '已从乙扣回200', actor: '伪造操作人', requestKey: key() };
      await post(body); const saved = snapshot(); await post(body); assert.deepEqual(snapshot(), saved);
      await post({ ...body, requestKey: key() }, 409);
      check(now); check(now); assert.equal(reviews('REVIEW-TRANSFER').length, 0);
      assert.equal(balance('REVIEW-TRANSFER', employee), 0); assert.equal(balance('REVIEW-TRANSFER', other), 30000);
      const resolution = rows('commission_receipt_review_resolutions').find(r => r.review_id === firstReview.id);
      assert.equal(resolution.actor, '总览管理员'); assert.equal(resolution.reason, body.reason);
      assert(rows('audit_logs').some(r => r.target_type === 'commission' && r.target_id === 'REVIEW-TRANSFER' && r.actor === '总览管理员' && r.detail === body.reason));
    });
    await group('修复3：补付4000时独立三进程检查，只新增一条+200，之前已处理的记录保留', async () => {
      db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES ('REVIEW-TRANSFER','income',4000,'CNY','paid','2026-12-31 16:00:00','2026-12-31 16:00:00')").run();
      const before = automatic(), cp = require('node:child_process');
      const spawn = () => new Promise((resolve, reject) => cp.execFile(process.execPath, [__filename, '--check-worker', process.env.DB_PATH], { timeout: 30000 }, e => e ? reject(e) : resolve()));
      await Promise.all([spawn(), spawn(), spawn()]); check(now);
      assert.deepEqual(automatic(), before); assert.equal(reviews('REVIEW-TRANSFER').length, 1);
      nextReview = reviews('REVIEW-TRANSFER')[0]; assert.notEqual(nextReview.id, firstReview.id);
      assert.equal(nextReview.previous_received_cents, 600000); assert.equal(nextReview.received_cents, 1000000); assert.equal(nextReview.suggested_cents, 20000);
      assert.equal(rows('commission_receipt_reviews').filter(r => r.order_id === 'REVIEW-TRANSFER').length, 2);
    });
    await group('修复4：500调450后取消，不自动扣回；建议-500，账本仍450', async () => {
      splitOrder('REVIEW-AMOUNT'); const t = target('REVIEW-AMOUNT');
      await post({ kind: 'amount', targetKey: t.key, version: t.version, amount: '450', reason: '改成450', requestKey: key() });
      const before = automatic(); db.prepare("UPDATE orders SET status='客户取消' WHERE id='REVIEW-AMOUNT'").run();
      check(now); check(now); assert.deepEqual(automatic(), before);
      assert.equal(reviews('REVIEW-AMOUNT').length, 1); assert.equal(reviews('REVIEW-AMOUNT')[0].suggested_cents, -50000);
      assert.equal(balance('REVIEW-AMOUNT', employee), 45000);
    });
    await group('修复5：已处理必填原因、员工/客户/匿名拒绝；审计失败回滚；可直接处理且员工看不到记录', async () => {
      const body = { kind: 'resolve-review', reviewId: nextReview.id, requestKey: key() };
      for (const reason of [undefined, '', '   ', '\n\t']) await post({ ...body, reason }, 400);
      for (const role of ['employee', 'client', 'anonymous']) await post({ ...body, reason: '无权处理' }, role === 'anonymous' ? 401 : 403, role);
      db.exec("CREATE TEMP TRIGGER fail_review BEFORE INSERT ON audit_logs WHEN NEW.target_type='commission' BEGIN SELECT RAISE(ABORT,'fixture review audit failure'); END");
      const previous = console.error; console.error = () => {};
      try { await post({ ...body, reason: '无需变动' }, 500); } finally { console.error = previous; db.exec('DROP TRIGGER fail_review'); }
      const ledgerBefore = orderDetails('REVIEW-TRANSFER'); await post({ ...body, reason: '无需变动' });
      assert.deepEqual(orderDetails('REVIEW-TRANSFER'), ledgerBefore); check(now); check(now); assert.equal(reviews('REVIEW-TRANSFER').length, 0);
      const audit = require('../src/app/api/audit-logs/route.ts');
      assert.deepEqual(await (await audit.GET(req('employee', 'GET', undefined, '?target_type=commission'))).json(), []);
      // 回到之前出现过的6000也必须是一次新的变化。
      db.prepare("DELETE FROM finances WHERE order_id='REVIEW-TRANSFER' AND amount=4000").run(); check(now); check(now);
      assert.equal(reviews('REVIEW-TRANSFER').length, 1); assert.equal(reviews('REVIEW-TRANSFER')[0].suggested_cents, -20000);
      assert.notEqual(reviews('REVIEW-TRANSFER')[0].id, firstReview.id);
    });
    await group('修复6：未手调订单删除4000，仍自动扣回-200、合计300且无人工核对', async () => {
      splitOrder('REVIEW-AUTO'); db.prepare("DELETE FROM finances WHERE order_id='REVIEW-AUTO' AND amount=4000").run();
      check(now); check(now); const changes = rows('commission_adjustments').filter(r => r.order_id === 'REVIEW-AUTO');
      assert.equal(changes.length, 1); assert.equal(changes[0].commission_cents, -20000);
      assert.equal(balance('REVIEW-AUTO', employee), 30000); assert.equal(reviews('REVIEW-AUTO').length, 0);
    });
    await group('修复补充：指定返佣的扣回曾手调，恢复付款改走人工；连续变化均一条，新增表初始化不改旧行', async () => {
      const before = automatic(); db.prepare("UPDATE orders SET status='进行中' WHERE id='PENDING'").run();
      check(now); check(now); assert.deepEqual(automatic(), before);
      assert.equal(reviews('PENDING').length, 1); assert.equal(reviews('PENDING')[0].previous_received_cents, 0); assert.equal(reviews('PENDING')[0].suggested_cents, 50000);
      db.prepare("UPDATE finances SET amount=6000 WHERE order_id='PENDING'").run(); check(now); check(now);
      assert.equal(reviews('PENDING').length, 2); assert.equal(reviews('PENDING')[1].suggested_cents, -20000);
      const saved = snapshot(), schema = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
      const ensure = require('../src/lib/commission-receipt-review-schema.ts').ensureCommissionReceiptReviewSchema; ensure(db); ensure(db);
      assert.deepEqual(snapshot(), saved); assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all(), schema);
      assert.equal(db.pragma('quick_check', { simple: true }), 'ok');
    });
    fs.writeFileSync(path.join(fixture, 'ui-auth.json'), JSON.stringify({ tokens, admin: db.prepare('SELECT id,name,role,must_change_password FROM employees WHERE id=?').get(admin), employee: db.prepare('SELECT id,name,role,must_change_password FROM employees WHERE id=?').get(employee), client: db.prepare('SELECT id,name,role,must_change_password FROM employees WHERE id=?').get(client) }));
  } finally { Date.now = realNow; }
  console.log(`COMMISSION OVERVIEW: ${groups} groups passed; isolated fixture ${fixture}`); db.close();
}
main().catch(e => { console.error(e); try { db.close(); } catch {} process.exitCode = 1; });
