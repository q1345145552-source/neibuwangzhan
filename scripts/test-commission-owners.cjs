/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 即时转译、真实路由与隔离 SQLite。 */
// 老板 2026 年 12 月 2 日定：员工建单归自己，只有管理员能修改负责人，且不能清空。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-commission-owners-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'owners-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const orders = require('../src/app/api/orders/route.ts'), detail = require('../src/app/api/orders/[id]/route.ts');
const tokens = {}, names = { admin: '归属管理员', employee: '员工甲', other: '员工乙', client: '归属客户', left: '离职员工', suspended: '停薪员工', probation: '试用员工', pending: '待离职员工' }, ids = {};
const ownerOf = id => db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(id).responsible_person;
const orderOf = id => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()]);
async function call(method, actor, body, id) {
  const response = await (id ? detail : orders)[method](new NextRequest('http://fixture/api/orders' + (id ? '/' + id : ''), { method, headers: { ...(tokens[actor] ? { Authorization: 'Bearer ' + tokens[actor] } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}
const createBody = owner => ({ customer_name: '归属隔离客户', business_type_id: 1, sub_service_type: 'company-reg', description: '原描述', total_amount: 100, ...(owner === undefined ? {} : { responsible_person: owner }) });
let groups = 0;
function pass(text) { groups++; console.log('PASS ' + text); }
async function denied(method, actor, body, id, status, message) {
  const before = snapshot(), r = await call(method, actor, body, id);
  assert.equal(r.status, status, JSON.stringify(r)); if (message) assert.equal(r.body.error, message);
  assert.deepEqual(snapshot(), before, '拒绝请求后所有表逐行不变（含步骤、客户、操作记录）');
}
async function main() {
  for (const [key, name] of Object.entries(names)) {
    const role = key === 'admin' ? 'admin' : key === 'client' ? 'client' : 'employee';
    const status = ({ left: '离职', suspended: '停薪留职', probation: '试用期', pending: '待离职' })[key] || '在职';
    ids[key] = Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name, role, status).lastInsertRowid);
    tokens[key] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(ids[key]));
  }
  db.prepare("INSERT INTO customers(company_name,status) VALUES ('归属隔离客户','已合作')").run();
  const legacyIds = ['LEGACY-EMPTY', 'LEGACY-NULL', 'LEGACY-LEFT', 'LEGACY-MULTI', 'LEGACY-SPACE'];
  for (const [i, owner] of ['', null, names.left, '员工甲 / 员工乙', '  Ing  '].entries()) db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,description) VALUES (?,'归属隔离客户',1,?,'旧描述')").run(legacyIds[i], owner);
  const legacyBefore = legacyIds.map(orderOf);
  const protectedTables = ['commission_records', 'commission_adjustments', 'commission_manual_entries', 'commission_assigned_adjustments', 'payslips', 'agent_rebates'];
  const protectedBefore = protectedTables.map(t => db.prepare('SELECT * FROM ' + t).all());
  const created = await call('POST', 'employee', createBody()); assert.equal(created.status, 201); assert.equal(ownerOf(created.body.id), names.employee);
  pass('01 员工不传负责人建单，负责人自动是自己');
  for (const owner of [names.other, names.admin, names.client, '', null, '   ']) {
    const r = await call('POST', 'employee', createBody(owner)); assert.equal(r.status, 201); assert.equal(ownerOf(r.body.id), names.employee);
  }
  pass('02 员工伪造别人、客户、空值均按本人保存');
  const target = await call('POST', 'admin', createBody(names.other)); assert.equal(target.status, 201); const id = target.body.id;
  for (const key of ['admin', 'employee', 'probation', 'pending']) { const r = await call('POST', 'admin', createBody(names[key])); assert.equal(r.status, 201); assert.equal(ownerOf(r.body.id), names[key]); }
  for (const owner of [undefined, '', null, '   ']) await denied('POST', 'admin', createBody(owner), undefined, 400, '请选择负责人');
  for (const owner of [names.left, names.suspended, names.client, '没有这个人']) await denied('POST', 'admin', createBody(owner), undefined, 400, '负责人只能选在职员工或管理员');
  pass('03 管理员可选在岗员工/管理员；漏填、清空及不在岗/客户均被拒');
  // 老板 2026 年 12 月 2 日定：无关员工不能编辑；后续负责人编辑测试给甲一个经办步骤。
  await denied('PATCH', 'employee', { description: '无关员工改描述' }, id, 403, '没有权限查看这张单');
  db.prepare('UPDATE order_steps SET assignee=? WHERE order_id=? AND step_order=3').run(names.employee, id);
  let r = await call('PATCH', 'employee', { description: '员工改描述' }, id); assert.equal(r.status, 200); assert.equal(ownerOf(id), names.other); assert.equal(orderOf(id).description, '员工改描述');
  pass('04 无关员工403；作为经办人可编辑描述，负责人不变');
  for (const owner of [names.employee, '', null, '   ', names.admin, '第三个人', names.other + ' ', names.other.toUpperCase() + 'x']) {
    await denied('PATCH', 'employee', { responsible_person: owner, description: '不能写入', total_amount: 999, customer_name: '也不能建客户', new_customer: true, cancel: true, cancel_reason: '恶意' }, id, 403, '只有管理员能修改负责人');
  }
  pass('05 员工改为自己、空、别人均403，整库逐表快照不变');
  r = await call('PATCH', 'employee', { responsible_person: names.other, description: '带原值保存成功' }, id); assert.equal(r.status, 200); assert.equal(ownerOf(id), names.other);
  const unchangedLog = db.prepare('SELECT * FROM audit_logs WHERE target_id=? ORDER BY id DESC LIMIT 1').get(id); assert(!unchangedLog.detail.includes('responsible_person'), '未改负责人不产生改负责人标记，避免误触发返佣保护');
  pass('06 原负责人随表单保存成功，未写负责人列/变更标记');
  r = await call('PATCH', 'admin', { responsible_person: names.employee, description: '管理员修改' }, id); assert.equal(r.status, 200); assert.equal(ownerOf(id), names.employee);
  const log = db.prepare("SELECT * FROM audit_logs WHERE target_id=? AND action='修改订单' ORDER BY id DESC LIMIT 1").get(id);
  assert.equal(log.actor, names.admin); assert.equal(log.old_value, names.other); assert.equal(log.new_value, names.employee); assert.equal(log.field_name, 'responsible_person');
  for (const text of ['responsible_person', names.other, names.employee]) assert(log.detail.includes(text));
  for (const owner of ['', null, ' \t ']) await denied('PATCH', 'admin', { responsible_person: owner, description: '不许保存' }, id, 400, '请选择负责人');
  pass('07 管理员改负责人成功，审计含前后姓名；清空请求整单不变');
  assert.deepEqual(legacyIds.map(orderOf), legacyBefore, '上述操作从未重写任何历史订单');
  for (const actor of ['employee', 'admin']) for (const old of legacyBefore) {
    if (actor === 'employee' && !String(old.responsible_person || '').includes(names.employee)) {
      await denied('PATCH', actor, { description: '不应写入' }, old.id, 403, '没有权限查看这张单');
      continue;
    }
    r = await call('PATCH', actor, { responsible_person: old.responsible_person, description: '只改历史单描述' }, old.id); assert.equal(r.status, 200); assert.equal(ownerOf(old.id), old.responsible_person);
    r = await call('PATCH', actor, { description: '省略负责人保存' }, old.id); assert.equal(r.status, 200); assert.equal(ownerOf(old.id), old.responsible_person);
  }
  pass('08 历史空/null/离职/多人/空格姓名不变；无关员工403，有关员工和管理员可保存');
  await denied('POST', 'client', createBody(names.employee), undefined, 403);
  await denied('PATCH', 'client', { responsible_person: names.client, description: '客户不许改' }, id, 403);
  await denied('POST', 'anonymous', createBody(names.employee), undefined, 401);
  await denied('PATCH', 'anonymous', { responsible_person: names.employee }, id, 401);
  assert.deepEqual(protectedTables.map(t => db.prepare('SELECT * FROM ' + t).all()), protectedBefore);
  pass('09 客户/匿名无权建内部订单或修改；返佣、工资、代理表不变');
  fs.writeFileSync(path.join(fixture, 'ui-auth.json'), JSON.stringify({ tokens, names, ids, orderId: id }));
  console.log(`COMMISSION OWNERS: ${groups} groups passed; ${fixture}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
