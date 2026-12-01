/* eslint-disable @typescript-eslint/no-require-imports -- 项目约定用 CJS 即时转译 TypeScript 运行隔离测试。 */
// 真实鉴权 + 真实路由 + /tmp 隔离 SQLite，禁止联网和接触现有数据库。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-commission-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'commission-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const route = require('../src/app/api/internal/commission-settings/route.ts');
const auditRoute = require('../src/app/api/audit-logs/route.ts');
const { ensureCommissionSettingsSchema } = require('../src/lib/commission-settings-schema.ts');
const { COMMISSION_PERCENT_ERROR, COMMISSION_EXCHANGE_ERROR, commissionRateLabel } = require('../src/lib/commission-settings-values.ts');
const add = (name, role, status = '在职') => Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name, role, status).lastInsertRowid);
async function createHarness() {
  const admin = add('返佣管理员', 'admin'), employee = add('返佣员工', 'employee'), client = add('返佣客户', 'client');
  const probation = add('返佣试用', 'employee', '试用期'), pending = add('返佣待离职', 'employee', '待离职'), left = add('返佣离职', 'employee', '离职'), suspended = add('返佣停薪', 'employee', '停薪留职');
  const tokens = {};
  for (const [key, id] of Object.entries({ admin, employee, client })) tokens[key] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  async function call(method, body, actor = 'admin') {
    const token = tokens[actor];
    const response = await route[method](new NextRequest('http://fixture/api/internal/commission-settings', { method, headers: token ? { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } : {}, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }));
    return { status: response.status, body: await response.json() };
  }
  return { db, fixture, tokens, call, add, ids: { admin, employee, client, probation, pending, left, suspended } };
}

async function main() {
  const h = await createHarness(), { call, ids } = h;
  // 快照所有已有表：本轮操作只能写三个新表，以及追加操作记录。
  const quote = name => '"' + name.replaceAll('"', '""') + '"';
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'commission_%' AND name != 'audit_logs'").all().map(t => t.name);
  const snapshot = () => Object.fromEntries(tables.map(table => [table, JSON.stringify(db.prepare(`SELECT * FROM ${quote(table)}`).all())]));
  const original = snapshot(), schemaBefore = db.prepare("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'commission_%' ORDER BY name").all();
  const auditBefore = db.prepare('SELECT * FROM audit_logs ORDER BY id').all();
  const settingsState = () => ['commission_rates', 'commission_monthly_rates', 'commission_participants', 'audit_logs'].map(table => db.prepare(`SELECT * FROM ${table}`).all());
  const rateBody = value => ({ kind: 'rate', businessTypeId: 1, subServiceKey: '', value });
  for (const actor of ['employee', 'client', 'anonymous']) {
    const before = settingsState();
    const get = await call('GET', undefined, actor);
    assert.equal(get.status, actor === 'anonymous' ? 401 : 403); assert.deepEqual(Object.keys(get.body), ['error']);
    for (const body of [rateBody('5'), { kind: 'exchange', month: '2026-12', value: '4.8' }, { kind: 'participant', employeeId: ids.employee, enabled: false }]) assert.equal((await call('POST', body, actor)).status, actor === 'anonymous' ? 401 : 403);
    assert.deepEqual(settingsState(), before);
  }
  console.log('PASS 02/03: employee, client, anonymous cannot read or save any settings; data/audit unchanged.');
  let data = (await call('GET')).body;
  assert.deepEqual(Object.keys(data).sort(), ['businessLines', 'monthlyRates', 'participants']);
  assert.equal(data.businessLines.length, db.prepare('SELECT COUNT(*) n FROM business_types').get().n);
  const line = () => data.businessLines.find(l => l.id === 1);
  const reload = async () => { data = (await call('GET')).body; };
  const expectedLogs = [];
  async function save(body) {
    const before = db.prepare('SELECT COUNT(*) n FROM audit_logs').get().n;
    assert.equal((await call('POST', body)).status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_logs').get().n, before + 1);
    const log = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 1').get();
    assert.equal(log.actor, '返佣管理员'); assert.equal(log.target_type, 'commission_setting'); assert(log.created_at); assert(log.field_name); assert(log.detail); assert(log.old_value !== undefined && log.new_value !== undefined);
    expectedLogs.push(log); await reload(); return log;
  }
  for (const [value, units] of [['5', 500], ['2.55', 255], ['0', 0], ['', null]]) {
    const log = await save({ ...rateBody(value), actor: '伪造人名' }); assert.equal(line().rate, units);
    assert.equal(log.new_value, units === null ? '未设置' : value + '%');
  }
  assert.equal(commissionRateLabel(0), '不返佣'); assert.equal(commissionRateLabel(null), '未设置');
  await save(rateBody('5'));
  for (const value of ['-1', '100.01', '2.555', '文字', '   ', ' 5 ', '1e1', true, {}, [], 'NaN', 'Infinity']) {
    const before = settingsState(), r = await call('POST', rateBody(value));
    assert.equal(r.status, 400); assert.equal(r.body.error, COMMISSION_PERCENT_ERROR); assert.deepEqual(settingsState(), before);
  }
  assert.equal((await call('POST', { ...rateBody('5'), value: undefined })).status, 400);
  console.log('PASS 01/04/05/06: all business lines, exact 5/2.55/0/blank persisted, invalid raw inputs rejected without writes.');
  const subKey = line().subServices[0].key;
  const subBody = value => ({ ...rateBody(value), subServiceKey: subKey });
  let log = await save(subBody('8')); assert.equal(log.old_value, '用业务线比例 5%'); assert.equal(log.new_value, '8%');
  assert.equal(line().rate, 500); assert.equal(line().subServices[0].rate, 800);
  log = await save(subBody('')); assert.equal(log.old_value, '8%'); assert.equal(log.new_value, '用业务线比例 5%');
  assert.equal(line().subServices[0].rate, null); assert.equal(commissionRateLabel(null, 500), '用业务线比例 5');
  assert.equal((await call('POST', { ...rateBody('5'), subServiceKey: 'not-a-service' })).status, 400);
  assert.equal((await call('POST', { ...rateBody('5'), businessTypeId: 999999 })).status, 400);
  assert(data.businessLines.find(l => l.name === '待分类').subServices.some(s => s.key === 'storefront-unclassified'));
  assert.equal(data.businessLines.find(l => l.name === '清关').subServices.length, 0);
  console.log('PASS 07: child override 8 -> inherited 5, parent untouched; service membership checked; no-child and unclassified catalogs correct.');
  const exchangeBody = value => ({ kind: 'exchange', month: '2026-12', value });
  await save(exchangeBody('4.8')); log = await save(exchangeBody('4.85'));
  assert.equal(log.old_value, '4.8'); assert.equal(log.new_value, '4.85');
  assert.deepEqual(data.monthlyRates, [{ month: '2026-12', rate: 48500 }]);
  for (const value of ['0', '-1', '文字', '1000.0001', '4.12345', ' ', '', null, true, '4e0']) {
    const before = settingsState(), r = await call('POST', exchangeBody(value));
    assert.equal(r.status, 400); assert.equal(r.body.error, COMMISSION_EXCHANGE_ERROR); assert.deepEqual(settingsState(), before);
  }
  for (const month of ['', null, '2026-13', '2026-00', '2026-1', '2026-12-01', '0000-01', ' 2026-12']) {
    const before = settingsState(); assert.equal((await call('POST', { ...exchangeBody('4.8'), month })).status, 400); assert.deepEqual(settingsState(), before);
  }
  await save({ ...exchangeBody('1000'), month: '2027-01' }); await save({ ...exchangeBody('0.0001'), month: '2026-01' });
  assert.deepEqual(data.monthlyRates.map(m => m.month), ['2027-01', '2026-12', '2026-01']);
  console.log('PASS 08/09: monthly upsert, descending order, exact four-decimal units, upper/lower boundaries and month validation.');
  const person = id => data.participants.find(p => p.id === id);
  assert.equal(person(ids.admin).enabled, false); assert.equal(person(ids.employee).enabled, true);
  assert(person(ids.probation) && person(ids.pending)); assert(!person(ids.client) && !person(ids.left) && !person(ids.suspended));
  for (const enabled of [false, true]) { log = await save({ kind: 'participant', employeeId: ids.employee, enabled }); assert.equal(person(ids.employee).enabled, enabled); assert.equal(log.new_value, enabled ? '开' : '关'); }
  await save({ kind: 'participant', employeeId: ids.admin, enabled: true }); assert.equal(person(ids.admin).enabled, true);
  for (const employeeId of [ids.client, ids.left, ids.suspended, 999999]) assert.equal((await call('POST', { kind: 'participant', employeeId, enabled: true })).status, 400);
  assert.equal((await call('POST', { kind: 'participant', employeeId: ids.employee, enabled: 'false' })).status, 400);
  console.log('PASS 10: employee/admin defaults, persisted off/on switches, active status filter.');
  const countBefore = db.prepare('SELECT COUNT(*) n FROM commission_rates').get().n;
  log = await save(rateBody('5')); assert.equal(log.old_value, '5%'); log = await save(rateBody('5')); assert.equal(log.new_value, '5%');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM commission_rates').get().n, countBefore);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM commission_rates WHERE business_type_id=1 AND sub_service_key=''").get().n, 1);
  const auditAfter = db.prepare('SELECT * FROM audit_logs ORDER BY id').all();
  assert.deepEqual(auditAfter.slice(0, auditBefore.length), auditBefore); assert.deepEqual(auditAfter.slice(auditBefore.length), expectedLogs);
  console.log('PASS 12/13: repeated save retains one setting and two logs; every save has authenticated actor, UTC time, item, old/new values.');
  // 用真实 SQLite trigger 模拟记录落库失败，设置和日志必须一同回滚。
  const beforeFailure = settingsState();
  db.exec("CREATE TEMP TRIGGER fail_commission_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END");
  assert.equal((await call('POST', rateBody('9'))).status, 500); db.exec('DROP TRIGGER fail_commission_audit');
  assert.deepEqual(settingsState(), beforeFailure);
  ensureCommissionSettingsSchema(db); ensureCommissionSettingsSchema(db);
  assert.deepEqual(snapshot(), original); assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'commission_%' ORDER BY name").all(), schemaBefore);
  console.log('PASS 14/scope: schema init repeatable, audit failure rolls back, all pre-existing tables/rows/schema unchanged (audit append only).');
  const newEmployee = add('新返佣员工', 'employee'), newAdmin = add('新返佣管理员', 'admin'); await reload();
  assert.equal(person(newEmployee).enabled, true); assert.equal(person(newAdmin).enabled, false);
  console.log('PASS 11: newly added employee is on; newly added admin is off, without changing employee creation flow.');
  // 现有操作记录接口也不能泄漏返佣设置，包括管理员与员工同名的情况。
  const sameNameId = add('返佣管理员', 'employee');
  const sameNameToken = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(sameNameId));
  for (const [token, expected] of [[h.tokens.admin, expectedLogs.length], [h.tokens.employee, 0], [sameNameToken, 0]]) {
    const response = await auditRoute.GET(new NextRequest('http://fixture/api/audit-logs?target_type=commission_setting&limit=500', { headers: { Authorization: 'Bearer ' + token } }));
    assert.equal(response.status, 200); assert.equal((await response.json()).length, expected);
  }
  console.log('PASS audit visibility: administrator can read all commission audit entries; employees, including a same-name account, cannot.');
  // 关闭并用新连接重读，排除只有进程内缓存的“持久化”。
  const dbPath = process.env.DB_PATH; db.close(); const fresh = new (require('better-sqlite3'))(dbPath, { readonly: true });
  assert.equal(fresh.prepare("SELECT rate_units FROM commission_rates WHERE business_type_id=1 AND sub_service_key=''").get().rate_units, 500);
  assert.equal(fresh.prepare("SELECT rate_units FROM commission_monthly_rates WHERE month='2026-12'").get().rate_units, 48500);
  assert.equal(fresh.prepare('SELECT enabled FROM commission_participants WHERE employee_id=?').get(ids.employee).enabled, 1); fresh.close();
  console.log('COMMISSION SETTINGS: ALL PASS; isolated fixture ' + fixture);
}
module.exports = { createHarness };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
