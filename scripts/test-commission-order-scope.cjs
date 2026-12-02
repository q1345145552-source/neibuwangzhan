/* eslint-disable @typescript-eslint/no-require-imports -- Node 24、隔离 SQLite，直接调用只读路由。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-order-scope-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'order-scope-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const ordersRoute = require('../src/app/api/orders/route.ts'), employeesRoute = require('../src/app/api/employees/route.ts');
const { initialOrderQuickFilter, isMyOrder, activeOrderOwnerNames, needsOrderOwner, orderOwnerNames } = require('../src/lib/order-list-filters.ts');
const tokens = {}, names = { admin: '范围管理员', employee: '员工甲', other: '员工乙', ing: 'Ing', left: '范围离职', suspended: '范围停薪', probation: '范围试用', pending: '范围待离职', client: '范围客户' };
let groups = 0;
const pass = text => { groups++; console.log('PASS ' + text); };
const ids = rows => rows.map(row => row.id).sort();
const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()]);
async function call(route, actor, query = '') {
  const response = await route.GET(new NextRequest('http://fixture/api/' + (route === ordersRoute ? 'orders' : 'employees') + query, { headers: tokens[actor] ? { Authorization: 'Bearer ' + tokens[actor] } : {} }));
  return { status: response.status, body: await response.json() };
}
async function main() {
  for (const [key, name] of Object.entries(names)) {
    const role = key === 'admin' ? 'admin' : key === 'client' ? 'client' : 'employee';
    const status = ({ left: '离职', suspended: '停薪留职', probation: '试用期', pending: '待离职' })[key] || '在职';
    const id = Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name, role, status).lastInsertRowid);
    tokens[key] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  }
  const lines = db.prepare('SELECT id,name FROM business_types').all();
  const lineId = name => lines.find(line => line.name === name).id;
  const companyId = lineId('公司注册'), trademarkId = lineId('商标'), fdaId = lineId('FDA认证');
  let unclassifiedId = lines.find(line => line.name === '待分类')?.id;
  if (!unclassifiedId) unclassifiedId = Number(db.prepare("INSERT INTO business_types(name) VALUES ('待分类')").run().lastInsertRowid);
  const fixtures = [
    ['SCOPE-A', names.employee, '进行中', 100, 'CNY'],
    ['SCOPE-B', names.other, '待处理', 200, 'CNY'],
    ['SCOPE-MULTI', '员工甲/员工乙', '待处理', 300, 'THB'],
    ['SCOPE-ING', '  ing  ', '进行中', 400, 'THB'],
    ['SCOPE-DONE', names.employee, '已完成', 500, 'CNY'],
    ['SCOPE-CANCEL', names.employee, '客户取消', 600, 'CNY'],
    ['SCOPE-EMPTY', '', '待处理', 700, 'CNY'],
    ['SCOPE-NULL', null, '进行中', 800, 'CNY'],
    ['SCOPE-LEFT', names.left, '进行中', 900, 'CNY'],
    ['SCOPE-SUSPENDED', names.suspended, '进行中', 1000, 'CNY'],
    ['SCOPE-UNKNOWN', '范围不存在', '待处理', 1100, 'CNY'],
    ['SCOPE-GONE-MULTI', names.left + ' / 范围不存在，' + names.suspended, '进行中', 1200, 'CNY'],
    ['SCOPE-CLIENT', names.client, '进行中', 1300, 'CNY'],
    ['SCOPE-ADMIN', names.admin, '进行中', 1400, 'CNY'],
    ['SCOPE-ACTIVE-MULTI', names.left + '、 ' + names.employee, '进行中', 1500, 'CNY'],
    ['SCOPE-PROBATION', names.probation, '进行中', 1600, 'CNY'],
    ['SCOPE-PENDING', names.pending, '进行中', 1700, 'CNY'],
    ['SCOPE-UNOWNED-DONE', names.left, '已完成', 1800, 'CNY'],
    ['SCOPE-UNOWNED-CANCEL', '', '客户取消', 1900, 'CNY'],
  ];
  const insert = db.prepare('INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,responsible_person,status,total_amount,currency) VALUES (?,?,?,?,?,?,?,?)');
  for (const [id, owner, status, amount, currency] of fixtures) insert.run(id, '范围测试客户', companyId, 'company-reg', owner, status, amount, currency);
  insert.run('SCOPE-COMPANY-CHANGE', '范围测试客户', companyId, 'change', names.employee, '待处理', 50, 'CNY');
  for (const [id, line, sub] of [['SCOPE-TM', trademarkId, 'tm-reg'], ['SCOPE-FDA', fdaId, 'cosmetics']]) {
    insert.run(id + '-A', '范围测试客户', line, sub, names.employee, '进行中', 100, 'CNY');
    insert.run(id + '-B', '范围测试客户', line, sub, names.other, '待处理', 200, 'THB');
  }
  insert.run('SCOPE-CLAIM', '范围测试客户', unclassifiedId, 'storefront-unclassified', '', '待处理', 0, 'CNY');
  insert.run('SCOPE-CLAIM-OTHER', '范围测试客户', unclassifiedId, 'storefront-unclassified', names.other, '进行中', 0, 'CNY');
  const before = snapshot();
  const all = await call(ordersRoute, 'employee'); assert.equal(all.status, 200);
  // 老板 2026 年 12 月 2 日定：全部只包含本人可见的单，管理员仍有全量。
  const adminAll = (await call(ordersRoute, 'admin')).body;
  assert.deepEqual(ids(adminAll), ids(db.prepare('SELECT id FROM orders').all()));
  assert.deepEqual(ids(all.body), ids(adminAll.filter(o => orderOwnerNames(o.responsible_person).includes(names.employee.toLowerCase()) || o.sub_service_type === 'storefront-unclassified')));
  const otherAll = (await call(ordersRoute, 'other')).body;
  assert(otherAll.some(o => o.id === 'SCOPE-B')); assert(!all.body.some(o => o.id === 'SCOPE-B')); assert(!otherAll.some(o => o.id === 'SCOPE-A'));
  assert.equal(initialOrderQuickFilter(new URLSearchParams(), 'employee', false), 'mine');
  assert.deepEqual(ids(all.body.filter(order => isMyOrder(order, names.employee))), ['SCOPE-A', 'SCOPE-ACTIVE-MULTI', 'SCOPE-COMPANY-CHANGE', 'SCOPE-DONE', 'SCOPE-FDA-A', 'SCOPE-MULTI', 'SCOPE-TM-A'].sort());
  pass('01 员工默认mine；全部是可见的全部；管理员仍有全量');
  assert.equal(initialOrderQuickFilter(new URLSearchParams(), 'admin', false), 'all');
  assert.equal(initialOrderQuickFilter(new URLSearchParams(), 'client', false), 'all');
  pass('02 管理员默认全部，客户默认行为不变');
  for (const role of ['employee', 'admin']) {
    for (const quick of ['all', 'mine', 'blocked', 'overdue', 'unpaid']) assert.equal(initialOrderQuickFilter(new URLSearchParams({ quick }), role, false), quick);
    for (const query of ['status=进行中', 'biz=1', 'q=员工乙', 'q=', 'quick=invalid', 'status=all']) assert.equal(initialOrderQuickFilter(new URLSearchParams(query), role, false), 'all');
  }
  const inProgress = await call(ordersRoute, 'employee', '?status=' + encodeURIComponent('进行中'));
  assert.deepEqual(ids(inProgress.body), ids(all.body.filter(order => order.status === '进行中')));
  pass('03 URL 的快捷/状态/业务线/搜索筛选优先；quick=all 可恢复全部');
  const multi = all.body.find(order => order.id === 'SCOPE-MULTI');
  assert(isMyOrder(multi, names.employee)); assert(isMyOrder(multi, names.other));
  assert(isMyOrder((await call(ordersRoute, 'ing')).body.find(order => order.id === 'SCOPE-ING'), names.ing));
  for (const separator of ['/', '、', ',', '，']) {
    assert.deepEqual(orderOwnerNames(' 员工甲 ' + separator + ' ing '), ['员工甲', 'ing']);
    assert(isMyOrder({ responsible_person: ' 员工甲 ' + separator + ' ing ', status: '待处理' }, 'Ing'));
  }
  assert(!isMyOrder(multi, '员工')); assert(!isMyOrder(multi, '')); assert(!isMyOrder({ ...multi, status: '客户取消' }, names.employee));
  pass('04 多人、四种分隔符、首尾空白、大小写和取消单规则通过');
  const company = (await call(ordersRoute, 'employee', '?business_type_id=' + companyId)).body;
  const mine = company.filter(order => isMyOrder(order, names.employee));
  assert.equal(mine.length, 5); assert.equal(mine.filter(order => order.status === '进行中').length, 2); assert.equal(mine.filter(order => order.status === '已完成').length, 1); assert.equal(mine.filter(order => order.status === '待处理').length, 2);
  assert.equal(mine.filter(order => order.currency === 'CNY').reduce((sum, order) => sum + order.total_amount, 0), 2150);
  assert.equal(mine.filter(order => order.currency === 'THB').reduce((sum, order) => sum + order.total_amount, 0), 300);
  for (const line of [companyId, trademarkId, fdaId]) {
    const response = await call(ordersRoute, 'employee', '?business_type_id=' + line);
    assert.deepEqual(ids(response.body), ids(all.body.filter(order => order.business_type_id === line)));
    assert(response.body.filter(order => isMyOrder(order, names.employee)).length > 0);
  }
  assert.equal(company.filter(order => order.sub_service_type === 'change' && isMyOrder(order, names.employee)).length, 1);
  pass('05 公司注册/商标/FDA 范围过滤正确；公司统计数量、状态和双币金额正确，子服务不串单');
  const employees = await call(employeesRoute, 'admin'); assert.equal(employees.status, 200);
  const active = activeOrderOwnerNames(employees.body);
  const unowned = adminAll.filter(order => needsOrderOwner(order, active));
  const expectedUnowned = ['SCOPE-EMPTY', 'SCOPE-NULL', 'SCOPE-LEFT', 'SCOPE-SUSPENDED', 'SCOPE-UNKNOWN', 'SCOPE-GONE-MULTI', 'SCOPE-CLIENT', 'SCOPE-CLAIM'].sort();
  assert.deepEqual(ids(unowned), expectedUnowned);
  assert(active.has('ing')); assert(!needsOrderOwner({ responsible_person: 'ing / 不存在', status: '进行中' }, active));
  assert.equal(initialOrderQuickFilter(new URLSearchParams('quick=unowned'), 'admin', false), 'unowned');
  pass('06 管理员无人负责列表含空/离职/停薪/未知/仅客户，排除完成/取消/有任一有效负责人');
  assert.equal(initialOrderQuickFilter(new URLSearchParams('quick=unowned'), 'employee', false), 'all');
  assert.equal(initialOrderQuickFilter(new URLSearchParams('quick=unowned'), 'client', false), 'all');
  pass('07 非管理员不能通过 URL 激活管理员筛选（按钮另由真实 UI 验证）');
  assert.equal(initialOrderQuickFilter(new URLSearchParams(), 'employee', true), 'all');
  assert.equal(initialOrderQuickFilter(new URLSearchParams('quick=mine'), 'employee', true), 'mine');
  const claims = await call(ordersRoute, 'employee', '?business_type_id=' + unclassifiedId);
  assert.deepEqual(ids(claims.body), ['SCOPE-CLAIM', 'SCOPE-CLAIM-OTHER']);
  pass('08 待分类默认全部，未领取和他人负责的待分类单都可见');
  assert.equal((await call(ordersRoute, 'anonymous')).status, 401);
  const client = await call(ordersRoute, 'client'); assert.equal(client.status, 200); assert.equal(client.body.length, 0);
  assert.deepEqual(snapshot(), before, '全部只读验证后，整库所有表与原始逐行快照一致');
  pass('10 客户范围未变、员工范围按新规；只读筛选不改任何记录（含返佣、工资单）');
  fs.writeFileSync(path.join(fixture, 'ui-auth.json'), JSON.stringify({ tokens, names, companyId, trademarkId, fdaId, unclassifiedId, allIds: ids(all.body), adminAllIds: ids(adminAll), mineIds: ids(all.body.filter(order => isMyOrder(order, names.employee))), unownedIds: expectedUnowned }));
  console.log(`ORDER SCOPE: ${groups} groups passed; ${fixture}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
