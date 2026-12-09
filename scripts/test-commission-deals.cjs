/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 即时转译，真实 SQLite/鉴权/路由，完全隔离。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), vm = require('node:vm'), ts = require('typescript');
const child = process.argv[2] === '--worker';
const fixture = child ? path.dirname(process.argv[3]) : fs.mkdtempSync('/tmp/xt-commission-deals-');
const root = path.resolve(__dirname, '..');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'commission-deals-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
require.extensions['.ts'] = (m, file) => m._compile(compile(fs.readFileSync(file, 'utf8')), file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb();
const { runCommissionCheck: run, commissionCents } = require('../src/lib/commissions.ts');
const now = Date.parse('2026-12-02T04:00:00Z'), first = '2026-12-01 01:00:00', second = '2026-12-01T02:00:00Z';
if (child) { const result = run(Number(process.argv[4])); db.close(); console.log(JSON.stringify(result)); process.exit(0); }
const add = (name, role = 'employee', status = '在职') => Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name, role, status).lastInsertRowid);
const ing = db.prepare("SELECT id FROM employees WHERE name='Ing'").get().id;
db.prepare('UPDATE employees SET must_change_password=0 WHERE id=?').run(ing);
const other = add('另一员工'), admin = add('返佣管理员', 'admin'), client = add('返佣客户', 'client');
const left = add('离职员工', 'employee', '离职'), suspended = add('停薪员工', 'employee', '停薪留职'), off = add('关闭员工');
db.prepare('INSERT INTO commission_participants(employee_id,enabled) VALUES (?,0)').run(off);
db.prepare("INSERT INTO commission_rates(business_type_id,sub_service_key,rate_units) VALUES (1,'',500)").run();
const sub = require('../src/lib/commission-settings.ts').commissionSubServices({ id: 1, name: '公司注册' })[0].key;
function order(id, options = {}) {
  const o = { total: 10000, owner: 'Ing', currency: 'CNY', status: '进行中', source: '', sub: '', line: 1, ...options };
  db.prepare('INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,responsible_person,total_amount,currency,status,source_system) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, '隔离客户', o.line, o.sub, o.owner, o.total, o.currency, o.status, o.source);
  return id;
}
function receipt(id, amount, options = {}) {
  // 老板于 2026-12-02 改定：成交时间按录入时间；两种时间分别指定，避免依赖测试运行日期。
  const r = { status: 'paid', currency: 'CNY', type: 'income', at: second, ...options };
  const createdAt = options.createdAt ?? (r.at || second);
  return Number(db.prepare('INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at,verify_by) VALUES (?,?,?,?,?,?,?,?)').run(id, r.type, amount, r.currency, r.status, createdAt, r.at, '返佣管理员').lastInsertRowid);
}
function website(id, paid = true, options = {}) {
  order(id, { source: 'storefront', total: 123, ...options });
  db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,internal_order_id,payload) VALUES (?,?,1,?,'{}')").run(id, 'SRC-' + id, id);
  db.prepare("INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload,updated_at) VALUES (?,'fixture','storefront',?,1,900000,50000,850000,'{}',?,'{}',?)")
    .run('SRC-' + id, options.currency || 'CNY', JSON.stringify({ billingStatus: paid ? 'paid' : 'unpaid' }), options.updatedAt || new Date(now).toISOString());
}
const entry = id => db.prepare('SELECT * FROM commission_records WHERE order_id=?').get(id);
const seen = id => db.prepare('SELECT * FROM commission_observations WHERE order_id=?').get(id);
const sourceTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'commission_%' AND name != 'audit_logs'").all().map(r => r.name);
const snapshot = () => Object.fromEntries(sourceTables.map(t => [t, db.prepare('SELECT * FROM "' + t.replaceAll('"', '""') + '" ORDER BY rowid').all()]));
function check(at = now, actor) { const before = snapshot(); const result = run(at, actor); assert.deepEqual(snapshot(), before, '检查只能读取全部原业务表'); return result; }
let groups = 0;
function group(name, fn) {
  const rollback = Symbol();
  try { db.transaction(() => { fn(); throw rollback; }).immediate(); } catch (e) { if (e !== rollback) throw e; }
  groups++; console.log('PASS ' + name);
}
async function main() {
  group('01 分两笔 6000+4000：未付清不记；付清后 10000 / 5% / 500，成交时间和曼谷月份正确', () => {
    order('T01'); receipt('T01', 6000, { at: first }); assert.deepEqual(check(), { commissions: 0, pending: 0 });
    receipt('T01', 4000); assert.deepEqual(check(), { commissions: 1, pending: 0 });
    const row = entry('T01'); assert.equal(row.received_cents, 1000000); assert.equal(row.rate_units, 500); assert.equal(row.commission_cents, 50000);
    assert.equal(row.currency, 'CNY'); assert.equal(row.employee_id, ing); assert.equal(row.employee_name, 'Ing');
    assert.equal(row.deal_at, '2026-12-01T02:00:00.000Z'); assert.equal(row.month, '2026-12'); assert.equal(row.record_type, '返佣'); assert.equal(row.created_at, new Date(now).toISOString());
    assert.equal(row.business_type_id, 1); assert.equal(row.business_type_name, '公司注册');
  });
  group('02 待核对、未到账、支出均不参与；订单 0/负数不成交', () => {
    for (const status of ['待核对', '未到账', 'pending']) { order('T02-' + status); receipt('T02-' + status, 20000, { status }); }
    order('T02-expense'); receipt('T02-expense', 20000, { type: 'expense' });
    for (const total of [0, -1]) { order('T02-' + total, { total }); receipt('T02-' + total, 10000); }
    assert.deepEqual(check(), { commissions: 0, pending: 0 });
  });
  group('03 老板2026年12月2日改规则：12000超收封顶10000；按录入时间排序，首次够数的一笔为成交时间', () => {
    order('T03'); receipt('T03', 6000, { createdAt: '2026-12-01T03:00:00+00:00', at: first }); receipt('T03', 6000, { createdAt: first, at: '2026-12-02 03:00:00' }); receipt('T03', 10, { createdAt: '2026-12-01 04:00:00', at: second });
    check(); assert.equal(entry('T03').received_cents, 1000000); assert.equal(entry('T03').commission_cents, 50000); assert.equal(entry('T03').deal_at, '2026-12-01T03:00:00.000Z');
  });
  group('04 泰铢单人民币到账进入待处理；同币种已经付清但另有异币种到账也待处理；未到账异币种不拦截', () => {
    order('T04', { currency: 'THB' }); receipt('T04', 10000); check(); assert.equal(entry('T04').status, '待处理'); assert(entry('T04').reason.includes('收款币种和订单不同')); assert.equal(entry('T04').deal_at, null);
    order('T04-mixed'); receipt('T04-mixed', 10000); receipt('T04-mixed', 100, { currency: 'THB' }); check(); assert.equal(entry('T04-mixed').status, '待处理');
    order('T04-pending'); receipt('T04-pending', 10000); receipt('T04-pending', 100, { currency: 'THB', status: '待核对' }); check(); assert.equal(entry('T04-pending').status, '返佣');
  });
  group('05 网站已付款：9000-500=8500；成交时间为首次检查时间；未付款不记且以后付清可记', () => {
    website('T05'); website('T05-unpaid', false); check(); const row = entry('T05'); assert.equal(row.received_cents, 850000); assert.equal(row.commission_cents, 42500); assert.equal(row.deal_at, new Date(now).toISOString());
    assert(!entry('T05-unpaid')); assert(!seen('T05-unpaid')); check(now + 3600000); assert.deepEqual(entry('T05'), row);
    db.prepare('UPDATE sync_orders SET financial_json=? WHERE source_order_no=?').run('{"billingStatus":"paid"}', 'SRC-T05-unpaid');
    check(now + 3600000); assert.equal(entry('T05-unpaid').deal_at, new Date(now + 3600000).toISOString());
    website('T05-thb', true, { currency: 'THB' }); check(); assert.equal(entry('T05-thb').currency, 'THB');
  });
  group('06 子服务 8% 覆盖业务线 5%；NULL 继承；0 和未设比例分别跳过/待处理', () => {
    db.prepare('INSERT INTO commission_rates VALUES (1,?,800)').run(sub); order('T06-8', { sub }); receipt('T06-8', 10000); check(); assert.equal(entry('T06-8').commission_cents, 80000); assert(entry('T06-8').sub_service_name); assert.equal(entry('T06-8').sub_service_key, sub);
    db.prepare('UPDATE commission_rates SET rate_units=NULL WHERE sub_service_key=?').run(sub); order('T06-inherit', { sub }); receipt('T06-inherit', 10000); check(); assert.equal(entry('T06-inherit').rate_units, 500);
    db.prepare('UPDATE commission_rates SET rate_units=0 WHERE sub_service_key=?').run(sub); order('T06-zero', { sub, owner: '' }); receipt('T06-zero', 10000, { currency: 'THB' }); assert.deepEqual(check(), { commissions: 0, pending: 0 }); assert(!entry('T06-zero'));
    db.prepare('UPDATE commission_rates SET rate_units=0').run(); order('T06-parent-zero'); receipt('T06-parent-zero', 10000); check(); assert(!entry('T06-parent-zero'));
    db.prepare('UPDATE commission_rates SET rate_units=NULL').run(); order('T06-unset', { sub }); receipt('T06-unset', 10000); check(); assert.equal(entry('T06-unset').status, '待处理'); assert(entry('T06-unset').reason.includes('还没设比例')); assert.equal(entry('T06-unset').rate_units, null);
  });
  group('07 空、查无此人、离职、停薪、开关关、多人各一条待处理且原因明确；在职/试用/待离职可返', () => {
    const cases = [['', '负责人为空'], ['无此人', '找不到'], ['离职员工', '已离职'], ['停薪员工', '已停薪留职'], ['关闭员工', '开关是关的'], ['返佣管理员', '开关是关的']];
    for (const separator of ['/', '、', ',', '，']) cases.push(['Ing' + separator + '另一员工', '不止一个人']);
    for (const [index, [owner, reason]] of cases.entries()) { const id = order('T07-' + index, { owner }); receipt(id, 10000); check(); assert.equal(entry(id).status, '待处理'); assert(entry(id).reason.includes(reason)); }
    for (const status of ['试用期', '待离职']) { const name = '可返' + status; const id = add(name, 'employee', status); order('T07-' + status, { owner: name }); receipt('T07-' + status, 10000); check(); assert.equal(entry('T07-' + status).employee_id, id); }
    db.prepare('INSERT INTO commission_participants VALUES (?,1)').run(admin); order('T07-admin', { owner: '返佣管理员' }); receipt('T07-admin', 10000); check(); assert.equal(entry('T07-admin').employee_id, admin);
    assert(left && suspended);
  });
  group('08 ing 匹配 Ing；到款后检查前换负责人，仍记给成交那一刻的 Ing', () => {
    order('T08', { owner: ' ing ' }); const finance = receipt('T08', 10000, { status: '待核对', at: '' });
    db.prepare('UPDATE finances SET status=\'paid\',verify_at=? WHERE id=?').run(second, finance);
    db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('另一员工', 'T08'); check(); assert.equal(entry('T08').employee_id, ing); assert.equal(entry('T08').employee_name, 'Ing');
    db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('无此人', 'T08'); const frozen = entry('T08'); check(); assert.deepEqual(entry('T08'), frozen);
    order('T08-two'); receipt('T08-two', 6000, { at: first }); db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('另一员工', 'T08-two'); receipt('T08-two', 4000); check(); assert.equal(entry('T08-two').employee_id, other);
  });
  const ownerChangedReason = '成交后订单负责人可能被修改过，请确认返佣对象';
  const legacyCases = [
    ['修复01 无快照、成交后无修改记录：返佣给当前负责人', null, false],
    ['修复02 无快照、成交后修改订单含 responsible_person：待处理且新原因准确', ['修改订单', 'responsible_person = ?', '2026-12-01 03:00:00'], true],
    ['修复03 无快照、仅成交前修改负责人：正常返佣', ['修改订单', 'responsible_person = ?', '2026-12-01T01:30:00Z'], false],
    ['修复04 无快照、成交后待分类改派：待处理', ['待分类改派', '{}', '2026-12-01T10:00:00+07:00'], true],
    ['修复05 无快照、成交后仅修改描述：正常返佣', ['修改订单', 'description = ?', '2026-12-01 03:00:00'], false],
  ];
  for (const [index, [name, log, pending]] of legacyCases.entries()) group(name, () => {
    const id = 'FIX-OWNER-' + index;
    order(id); receipt(id, 6000, { at: first }); receipt(id, 4000);
    // 直接删除快照，模拟安装模块前已经到账的收入；当前负责人明确设为另一员工。
    db.prepare('DELETE FROM commission_receipt_owners WHERE order_id=?').run(id);
    db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('另一员工', id);
    if (log) db.prepare("INSERT INTO audit_logs(actor,action,target_type,target_id,detail,created_at) VALUES ('返佣管理员',?,'order',?,?,?)").run(log[0], id, log[1], log[2]);
    assert.deepEqual(check(), pending ? { commissions: 0, pending: 1 } : { commissions: 1, pending: 0 });
    const row = entry(id);
    assert.equal(row.status, pending ? '待处理' : '返佣'); assert.equal(row.reason, pending ? ownerChangedReason : '');
    assert.equal(row.employee_id, pending ? null : other); assert.equal(row.employee_name, pending ? '' : '另一员工');
    assert.equal(row.deal_at, '2026-12-01T02:00:00.000Z'); assert.equal(row.month, '2026-12');
    if (!pending) assert.equal(row.commission_cents, 50000);
    assert.deepEqual(check(), { commissions: 0, pending: 0 }); assert.deepEqual(entry(id), row);
  });
  group('修复06 网站已付款、账单更新于10月15日：永久不返佣、无返佣或待处理，重复检查不变', () => {
    website('FIX-WEB-OLD', true, { updatedAt: '2026-10-15 00:00:00', owner: '' });
    assert.deepEqual(check(), { commissions: 0, pending: 0 }); assert(!entry('FIX-WEB-OLD'));
    const observation = seen('FIX-WEB-OLD');
    assert.equal(observation.outcome, '不返佣'); assert.equal(observation.reason, '成交时间早于返佣启用时间');
    db.prepare('UPDATE sync_orders SET updated_at=? WHERE source_order_no=?').run(new Date(now).toISOString(), 'SRC-FIX-WEB-OLD');
    assert.deepEqual(check(now + 3600000), { commissions: 0, pending: 0 });
    assert.deepEqual(seen('FIX-WEB-OLD'), observation); assert(!entry('FIX-WEB-OLD'));
  });
  group('修复07 网站已付款、账单更新于12月2日：正常返佣，成交时间和月份取首次检查', () => {
    website('FIX-WEB-NEW', true, { updatedAt: '2026-12-02T00:00:00Z' });
    const checked = Date.parse('2026-12-31T17:01:00Z');
    assert.deepEqual(check(checked), { commissions: 1, pending: 0 });
    const row = entry('FIX-WEB-NEW');
    assert.equal(row.status, '返佣'); assert.equal(row.employee_id, ing); assert.equal(row.commission_cents, 42500);
    assert.equal(row.deal_at, new Date(checked).toISOString()); assert.equal(row.month, '2027-01');
    assert.deepEqual(check(checked + 3600000), { commissions: 0, pending: 0 }); assert.deepEqual(entry('FIX-WEB-NEW'), row);
  });
  group('修复边界：网站账单曼谷12月1日零点前排除，零点及之后按检查时间返佣', () => {
    for (const [index, at, accepted] of [
      [0, '2026-11-30 16:59:59', false], [1, '2026-11-30T17:00:00Z', true],
      [2, '2026-12-01T00:00:00+07:00', true], [3, '2026-11-30 17:00:01', true],
    ]) {
      const id = 'FIX-WEB-EDGE-' + index; website(id, true, { updatedAt: at });
      assert.deepEqual(check(), { commissions: accepted ? 1 : 0, pending: 0 });
      assert.equal(seen(id).outcome, accepted ? '返佣' : '不返佣');
      assert.equal(Boolean(entry(id)), accepted); if (accepted) assert.equal(entry(id).deal_at, new Date(now).toISOString());
    }
  });
  group('09 取消不算；曼谷11月30日23点排除、12月1日00:00和00:01纳入；跨月按曼谷', () => {
    order('T09-cancel', { status: '客户取消' }); receipt('T09-cancel', 10000); website('T09-web-cancel', true, { status: '客户取消' });
    for (const [key, at, accepted] of [['old', '2026-11-30 16:00:00', false], ['edge', '2026-11-30T17:00:00Z', true], ['new', '2026-11-30 17:01:00', true]]) {
      order('T09-' + key, { owner: accepted ? 'Ing' : '' }); receipt('T09-' + key, 10000, { at }); check(); assert.equal(Boolean(entry('T09-' + key)), accepted); if (accepted) assert.equal(entry('T09-' + key).month, '2026-12');
    }
    assert(!entry('T09-cancel')); assert(!entry('T09-web-cancel')); assert(!seen('T09-cancel'));
    order('T09-month'); receipt('T09-month', 10000, { at: '2026-12-31T17:01:00Z' }); check(Date.parse('2027-01-01T01:00:00Z')); assert.equal(entry('T09-month').month, '2027-01');
    db.prepare('UPDATE finances SET verify_at=? WHERE order_id=?').run(second, 'T09-old'); check(); assert(!entry('T09-old'), '旧成交永远排除');
    order('T09-old-partial'); receipt('T09-old-partial', 100, { currency: 'THB', at: '2026-11-30 16:00:00' });
    check(); assert(!seen('T09-old-partial'), '旧异币种部分收款不能被当成旧成交永久排除');
    receipt('T09-old-partial', 10000); check(); assert.equal(entry('T09-old-partial').status, '待处理');
  });
  group('10 连续三次检查返佣/待处理均只有一条；待处理原因和旧返佣在源数据/比例改动后不重写', () => {
    order('T10'); receipt('T10', 10000); order('T10-pending', { owner: '' }); receipt('T10-pending', 10000);
    assert.deepEqual(check(), { commissions: 1, pending: 1 }); const frozen = [entry('T10'), entry('T10-pending')];
    assert.deepEqual(check(), { commissions: 0, pending: 0 }); assert.deepEqual(check(), { commissions: 0, pending: 0 });
    db.prepare('UPDATE commission_rates SET rate_units=800').run(); db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run('Ing', 'T10-pending');
    db.prepare('UPDATE finances SET amount=1 WHERE order_id=?').run('T10'); check(); assert.deepEqual([entry('T10'), entry('T10-pending')], frozen);
  });
  group('11 挂代理返点照常按实收 10000*5%=500，代理返点不扣除', () => {
    order('T11'); receipt('T11', 10000); db.prepare("INSERT INTO agent_rebates(order_id,agent_account_id,rebate_cents) VALUES ('T11','fixture-agent',300000)").run();
    check(); assert.equal(entry('T11').commission_cents, 50000);
  });
  group('13 所有检查逐表快照确认原数据不变；新建表可重复执行，无订单新增列或回填', () => {
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'commission_%' ORDER BY name").all(), before = snapshot();
    const { ensureCommissionSchema } = require('../src/lib/commission-schema.ts'); ensureCommissionSchema(db); ensureCommissionSchema(db);
    assert.deepEqual(snapshot(), before); assert.deepEqual(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'commission_%' ORDER BY name").all(), schema);
    order('T13'); receipt('T13', 10000); check();
  });
  group('14 分整数四舍五入：3333.33*3%=100.00；0.01*5%=0.00 无返佣无待处理；半分进一分', () => {
    db.prepare('UPDATE commission_rates SET rate_units=300').run(); order('T14', { total: 3333.33 }); receipt('T14', 3333.33); check(); assert.equal(entry('T14').commission_cents, 10000);
    db.prepare('UPDATE commission_rates SET rate_units=500').run(); order('T14-tiny', { total: 0.01, owner: '' }); receipt('T14-tiny', 0.01); assert.deepEqual(check(), { commissions: 0, pending: 0 }); assert(!entry('T14-tiny'));
    assert.equal(commissionCents(10, 500), 1); assert.equal(commissionCents(333333, 300), 10000); assert.equal(commissionCents(99999999999999, 10000), 99999999999999);
    db.prepare('UPDATE commission_rates SET rate_units=10000').run(); check(); assert(!entry('T14-tiny'), '首次已成交但舍入为0的单以后不重算');
  });
  group('额外：返佣或审计写入失败整体回滚，网站首次时间不被错误冻结，重试成功', () => {
    website('TX'); db.exec("CREATE TEMP TRIGGER fail_commission BEFORE INSERT ON audit_logs WHEN NEW.target_type='commission' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END");
    try { assert.throws(() => check(), /返佣操作记录保存失败/); assert(!entry('TX')); assert(!seen('TX')); } finally { db.exec('DROP TRIGGER fail_commission'); }
    check(now + 1000); assert.equal(entry('TX').deal_at, new Date(now + 1000).toISOString());
  });
  group('额外：同一小时任务一起运行，成交检查失败不阻断订单提醒或日报，下一小时重试', () => {
    const calls = [], timers = []; let fail = true;
    const context = vm.createContext({ exports: {}, require: id => {
      if (id === '@/lib/db') return { getDb: () => ({ prepare: () => ({ all: () => { calls.push('orders'); return []; } }) }) };
      if (id === '@/lib/time') return { bangkokToday: () => '2026-12-01' };
      if (id === '@/lib/step-escalation') return { currentStepEscalations: () => [] };
      if (id === '@/lib/step-overdue') return { currentStepTimings: () => [] };
      if (id === '@/lib/commissions') return { runCommissionCheck: at => { calls.push(['commission', at]); if (fail) { fail = false; throw Error('fixture commission failure'); } } };
      if (id === '@/lib/work-report-sync') return { runDailyWorkReportTodos: () => calls.push('reports') };
      if (id === '@/lib/work-report-policy') return { workReportTodoSchedule: () => ({ due: true, date: '2026-12-01' }) };
      if (id === '@/lib/line-push') return { runLineTick: async () => {} }; // 合并 LINE 提醒后的同一定时任务依赖；LINE 有独立测试 test-line.cjs
      throw Error('Unexpected worker dependency: ' + id);
    }, Date, Map, Set, console: { error() {} }, setInterval: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; } });
    vm.runInContext(compile(fs.readFileSync(path.join(root, 'src/lib/order-reminders.ts'), 'utf8')), context);
    const w = context.exports; w.ensureReminderWorker(); w.ensureReminderWorker(); assert.equal(timers.length, 1); assert.equal(timers[0].ms, 60000);
    w.runReminderTick(now); w.runReminderTick(now + 60000); w.runReminderTick(now + 3600000);
    assert.deepEqual(calls, ['orders', ['commission', now], 'reports', 'orders', ['commission', now + 3600000]]);
  });
  const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
  const route = require('../src/app/api/internal/commission-settings/check/route.ts'), audit = require('../src/app/api/audit-logs/route.ts');
  const tokens = {};
  for (const [role, id] of Object.entries({ admin, employee: ing, client })) tokens[role] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  const request = (role, url = 'http://fixture/api/internal/commission-settings/check', method = 'POST') => new NextRequest(url, { method, headers: tokens[role] ? { Authorization: 'Bearer ' + tokens[role] } : {} });
  const allBefore = snapshot(), ledgerBefore = db.prepare('SELECT * FROM commission_records').all(), auditBefore = db.prepare('SELECT * FROM audit_logs').all();
  for (const role of ['employee', 'client', 'anonymous']) {
    const response = await route.POST(request(role)); assert.equal(response.status, role === 'anonymous' ? 401 : 403); assert.deepEqual(Object.keys(await response.json()), ['error']);
  }
  assert.deepEqual(snapshot(), allBefore); assert.deepEqual(db.prepare('SELECT * FROM commission_records').all(), ledgerBefore); assert.deepEqual(db.prepare('SELECT * FROM audit_logs').all(), auditBefore);
  order('T12-api'); receipt('T12-api', 10000); order('T12-pending', { owner: '' }); receipt('T12-pending', 10000);
  const realNow = Date.now; Date.now = () => now;
  try {
    for (let n = 0; n < 3; n++) { const before = snapshot(), response = await route.POST(request('admin')); assert.equal(response.status, 200); assert.deepEqual(await response.json(), n ? { commissions: 0, pending: 0 } : { commissions: 1, pending: 1 }); assert.deepEqual(snapshot(), before); }
    const logs = db.prepare("SELECT * FROM audit_logs WHERE target_type='commission'").all(); assert(logs.every(l => l.actor === '返佣管理员'));
    // 即使操作人名字相同，员工也看不到任何返佣金额审计。
    run(now, 'Ing'); db.prepare("INSERT INTO audit_logs(actor,action,target_type,target_id,detail) VALUES ('Ing','测试','commission','secret','保密金额')").run();
    const response = await audit.GET(request('employee', 'http://fixture/api/audit-logs?target_type=commission', 'GET')); assert.equal(response.status, 200); assert.deepEqual(await response.json(), []);
  } finally { Date.now = realNow; }
  groups++; console.log('PASS 12 真实 API：管理员统计正确/三连点去重，员工403/客户403/未登录401，无越权写入，返佣审计仅管理员可读');
  order('T10-concurrent'); receipt('T10-concurrent', 10000); order('T10-concurrent-pending', { owner: '' }); receipt('T10-concurrent-pending', 10000); website('T10-concurrent-web');
  const beforeConcurrent = snapshot();
  const { execFile } = require('node:child_process');
  const spawn = at => new Promise((resolve, reject) => execFile(process.execPath, [__filename, '--worker', process.env.DB_PATH, String(at)], { timeout: 30000 }, (error, out, stderr) => error ? reject(Error(stderr || String(error))) : resolve(JSON.parse(out.trim().split('\n').at(-1)))));
  const results = await Promise.all([spawn(now), spawn(now + 1)]);
  assert.equal(results.reduce((s, r) => s + r.commissions, 0), 2); assert.equal(results.reduce((s, r) => s + r.pending, 0), 1); assert.deepEqual(snapshot(), beforeConcurrent);
  for (const id of ['T10-concurrent', 'T10-concurrent-pending', 'T10-concurrent-web']) assert.equal(db.prepare('SELECT count(*) n FROM commission_records WHERE order_id=?').get(id).n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM commission_records').get().n, 5);
  groups++; console.log('PASS 10 并发：两个独立进程同时扫描，只新增2笔返佣+1笔待处理，每单唯一，全部原表不变');
  assert.equal(db.pragma('quick_check', { simple: true }), 'ok'); db.close();
  console.log(`COMMISSION DEALS: ${groups} groups passed; isolated fixture ${fixture}`);
}
main().catch(error => { console.error(error); try { db.close(); } catch {} process.exitCode = 1; });
