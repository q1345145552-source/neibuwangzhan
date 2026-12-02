/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 即时转译、真实路由、隔离临时库。 */
// 老板 2026 年 12 月 2 日定：订单只给负责人、收款人、任意步骤经办人和管理员看；待领取单例外。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-commission-11-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'round11-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
require.extensions['.ts'] = (m, file) => m._compile(compile(fs.readFileSync(file, 'utf8')), file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
let networkCalls = 0;
global.fetch = async () => { networkCalls++; throw Error('NETWORK_DISABLED_ROUND11'); };
const { getDb, getOrderStepsWithDocs } = require('../src/lib/db.ts'), db = getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const { canViewOrder, ORDER_ACCESS_ERROR } = require('../src/lib/order-access.ts');
const { publicOrder } = require('../src/lib/client-view.ts');
const { getClientCustomerNames, customerNameFilter } = require('../src/lib/client-scope.ts');
const orders = require('../src/app/api/orders/route.ts'), detail = require('../src/app/api/orders/[id]/route.ts');
const steps = require('../src/app/api/orders/[id]/steps/route.ts');
const tokens = {}, ids = {}, names = { a: '订单员工甲', b: '订单员工乙', admin: '订单管理员', client: '订单客户', ing: 'Ing', ann: 'Ann' };
const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid').all()]);
let groups = 0;
const pass = text => { groups++; console.log('PASS ' + text); };
function order(id, owner = names.b, options = {}) {
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,status,responsible_person,total_amount,currency,source_system,description) VALUES (?,?,?, ?,?,?,100,'CNY',?,'受保护描述')")
    .run(id, options.customer || names.client, options.business || 1, options.sub || 'company-reg', options.status || '进行中', owner, options.source || '');
  for (let i = 1; i <= 4; i++) db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,status,assignee) VALUES (?,?,?, ?,?)").run(id, '步骤' + i, i, i < 3 ? '已完成' : '进行中', i === 3 ? options.assignee || '' : '');
  return id;
}
const stepId = (id, n = 3) => db.prepare('SELECT id FROM order_steps WHERE order_id=? AND step_order=?').get(id, n).id;
async function call(route, method, actor, id, body, extra = {}, query = '') {
  const r = await route[method](new NextRequest('http://fixture/api/orders' + (id ? '/' + id : '') + query, { method, headers: { Authorization: 'Bearer ' + tokens[actor], 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { params: Promise.resolve({ id, stepId: String(stepId('PRIVATE')), rid: '1', ...extra }) });
  return { status: r.status, body: await r.json() };
}
const list = async (actor = 'a', query = '') => (await call(orders, 'GET', actor, '', undefined, {}, query)).body;
const visible = async id => (await list()).some(o => o.id === id);
function loadBaseline(file, label) {
  if (!file) return null;
  const filename = path.join(root, 'src/app/api/orders', 'round11-baseline-' + label + '.ts'), m = new Module(filename);
  m.filename = filename; m.paths = Module._nodeModulePaths(path.dirname(filename)); m._compile(compile(fs.readFileSync(file, 'utf8')), filename); return m.exports;
}
async function main() {
  for (const [key, name] of Object.entries(names)) {
    ids[key] = Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,\'在职\',0)').run(name, key === 'admin' ? 'admin' : key === 'client' ? 'client' : 'employee').lastInsertRowid);
    tokens[key] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(ids[key]));
  }
  const privateId = order('PRIVATE'), mine = order('MINE', names.a);
  assert(await visible(mine)); assert.equal((await call(detail, 'GET', 'a', mine)).status, 200);
  assert.equal((await call(steps, 'PATCH', 'a', mine, { step_id: stepId(mine), status: '已完成' })).status, 200);
  pass('01 负责人能在列表看到、打开详情、办步骤');

  const hiddenStep = stepId(privateId), doc = Number(db.prepare("INSERT INTO documents(order_id,name,file_type,file_url) VALUES (?,'秘密文件','pdf','/uploads/private.pdf')").run(privateId).lastInsertRowid);
  const stepDoc = Number(db.prepare("INSERT INTO step_documents(step_id,order_id,document_name) VALUES (?,?,'秘密步骤文件')").run(hiddenStep, privateId).lastInsertRowid);
  const note = Number(db.prepare("INSERT INTO step_notes(step_id,order_id,content,created_by) VALUES (?,?,'秘密备注',?)").run(hiddenStep, privateId, names.b).lastInsertRowid);
  const cert = Number(db.prepare("INSERT INTO certificates(order_id,certificate_number) VALUES (?,'秘密证书')").run(privateId).lastInsertRowid);
  const finance = Number(db.prepare("INSERT INTO finances(order_id,type,amount,status,created_by) VALUES (?,'income',100,'待核对',?)").run(privateId, names.b).lastInsertRowid);
  assert.equal(await visible(privateId), false);
  const blocked = await call(detail, 'GET', 'a', privateId); assert.equal(blocked.status, 403); assert.deepEqual(blocked.body, { error: ORDER_ACCESS_ERROR });
  pass('02 无关订单列表不可见，详情403且只有错误文案');

  const handled = order('HANDLED', names.b, { assignee: '  ' + names.b + ' / ' + names.a + '  ' });
  assert(await visible(handled)); assert.equal((await call(detail, 'GET', 'a', handled)).status, 200);
  assert.equal((await call(steps, 'PATCH', 'a', handled, { step_id: stepId(handled), status: '已完成' })).status, 200);
  assert(await visible(handled)); assert.equal((await call(detail, 'GET', 'a', handled)).status, 200);
  const skipped = order('SKIPPED', names.b, { assignee: names.a }); db.prepare("UPDATE order_steps SET status='已跳过' WHERE id=?").run(stepId(skipped)); assert(await visible(skipped));
  pass('03 第3步多人经办人可办理；已完成、已跳过后仍能看');

  for (const status of ['待核对', 'paid', '未到账', 'cancelled']) {
    const id = order('RECEIPT-' + status);
    db.prepare("INSERT INTO finances(order_id,type,amount,status,created_by) VALUES (?,'income',1,?,?)").run(id, status, '  ' + names.a + '  ');
    assert(await visible(id)); assert.equal((await call(detail, 'GET', 'a', id)).status, 200);
  }
  const expense = order('EXPENSE'); db.prepare("INSERT INTO finances(order_id,type,amount,status,created_by) VALUES (?,'expense',1,'paid',?)").run(expense, names.a); assert.equal(await visible(expense), false);
  pass('04 录过任意状态收入都能看，只有支出不算收款人');

  for (const sep of ['/', '、', ',', '，']) assert(await visible(order('MULTI-' + sep, ' ' + names.b + sep + ' ' + names.a + ' ')));
  order('CASE', ' \ting  '); assert((await list('ing')).some(o => o.id === 'CASE'));
  order('ANNA', 'Anna'); order('ANN', 'Bob / ann'); const ann = await list('ann'); assert(!ann.some(o => o.id === 'ANNA')); assert(ann.some(o => o.id === 'ANN'));
  const handlerCase = order('HANDLER-CASE', names.b, { assignee: '乙， ing  ' }); assert.equal((await call(detail, 'GET', 'ing', handlerCase)).status, 200);
  pass('05 多分隔符、大小写、首尾空白可匹配；Ann不匹配Anna');

  const un = db.prepare("SELECT id FROM business_types WHERE name='待分类'").get().id;
  const claim = order('CLAIM', '', { sub: 'storefront-unclassified', source: 'storefront', business: un });
  db.prepare('DELETE FROM order_steps WHERE order_id=?').run(claim);
  for (const [i, s] of getOrderStepsWithDocs(un, 'storefront-unclassified').entries()) db.prepare('INSERT INTO order_steps(order_id,step_name,step_order,status,assignee) VALUES (?,?,?,?,?)').run(claim, s.name, i + 1, i === 0 ? '已完成' : '待处理', '');
  for (const actor of ['a', 'b', 'ing', 'ann']) assert((await list(actor, '?business_type_id=' + un)).some(o => o.id === claim));
  const claimed = await call(detail, 'PATCH', 'b', claim, { business_type_id: 1, sub_service_type: 'company-reg' }); assert.equal(claimed.status, 200, JSON.stringify(claimed));
  assert.equal(db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(claim).responsible_person, names.b);
  assert.equal(await visible(claim), false); assert.equal((await call(detail, 'GET', 'a', claim)).status, 403);
  assert((await list('b')).some(o => o.id === claim));
  pass('06 待分类所有员工可见可领取；乙领取后无关甲不可见');

  for (const owner of ['', null, ' \t ']) { const id = order('EMPTY-' + String(owner), owner); assert.equal(await visible(id), false); assert.equal((await call(detail, 'GET', 'a', id)).status, 403); assert.equal((await call(detail, 'GET', 'admin', id)).status, 200); }
  pass('07 非待分类空负责人普通员工不可见，管理员可见');

  const baselineOrders = loadBaseline(process.env.ORDER_ACCESS_BASELINE_ORDERS, 'orders');
  const baselineDetail = loadBaseline(process.env.ORDER_ACCESS_BASELINE_DETAIL, 'detail');
  for (const actor of ['admin', 'client']) {
    if (baselineOrders) assert.deepEqual(await list(actor), (await call(baselineOrders, 'GET', actor, '')).body);
    if (baselineDetail) for (const id of [mine, privateId, claim]) assert.deepEqual(await call(detail, 'GET', actor, id), await call(baselineDetail, 'GET', actor, id));
  }
  assert.equal((await list('admin')).length, db.prepare('SELECT COUNT(*) n FROM orders').get().n);
  const customerScope = customerNameFilter(getClientCustomerNames(ids.client, names.client).names);
  assert.deepEqual(await list('client'), db.prepare(`SELECT o.* FROM orders o WHERE ${customerScope.clause} ORDER BY created_at DESC`).all(...customerScope.params).map(publicOrder));
  pass('08 管理员/客户列表和详情' + (baselineOrders && baselineDetail ? '与开工前真实源码逐字段一致' : '范围和客户脱敏规则不变（可传入开工前源码逐字段比较）'));

  const body = { step_id: hiddenStep, document_id: stepDoc, note_id: note, cert_id: cert, finance_id: finance, status: '已完成', content: '越权备注', responsible_person: names.a, description: '越权修改', name: '越权文件', file_url: '/uploads/attack.pdf', amount: 999, type: 'income', document_name: '越权步骤文件', certificate_number: '越权证书', action: 'arrived', decision: 'approve', request_id: 1 };
  const routeRoot = path.join(root, 'src/app/api/orders/[id]'); let methods = 0, mutations = 0;
  function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : e.name === 'route.ts' ? [path.join(dir, e.name)] : []); }
  const untouched = snapshot(), beforeNetwork = networkCalls;
  for (const file of walk(routeRoot)) {
    const route = require(file);
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
      if (!route[method]) continue;
      const payload = method === 'GET' ? undefined : { ...body, document_id: file.includes('mark-uploaded') ? stepDoc : doc };
      const r = await call(route, method, 'a', privateId, payload);
      assert.equal(r.status, 403, path.relative(root, file) + ' ' + method + ' ' + JSON.stringify(r));
      assert.deepEqual(Object.keys(r.body), ['error']);
      if (method !== 'GET') { mutations++; assert.deepEqual(snapshot(), untouched, file + ' ' + method + ' 拒绝后整库不变'); }
      methods++;
    }
  }
  assert.equal(networkCalls, beforeNetwork, '越权请求不能触发向外推送/下载');
  for (const id of [privateId, 'DOES-NOT-EXIST']) { const r = await call(detail, 'GET', 'a', id); assert.equal(r.status, 403); assert.deepEqual(r.body, { error: ORDER_ACCESS_ERROR }); }
  pass(`09 全部20个路由/${methods}个方法403、无订单字段；${mutations}个写方法整库逐表逐行不变；未触发联网`);

  // 可见订单的确认/资料审核会联动同源副本，不能借此修改另一张不可见订单。
  const sibling = order('SIBLING-VISIBLE', names.a, { source: 'storefront' });
  const siblingHidden = order('SIBLING-HIDDEN', names.b, { source: 'storefront' });
  for (const [i, id] of [sibling, siblingHidden].entries()) db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,copy_no,internal_order_id,payload) VALUES (?,'SHARED-SOURCE',?,1,?,'{}')").run('INBOX-' + id, i + 1, id);
  const sharedBefore = snapshot();
  const confirm = await call(require('../src/app/api/orders/[id]/confirm/route.ts'), 'POST', 'a', sibling, {});
  assert.equal(confirm.status, 403); assert.deepEqual(confirm.body, { error: ORDER_ACCESS_ERROR }); assert.deepEqual(snapshot(), sharedBefore);
  const docsRoute = require('../src/app/api/orders/[id]/documents/route.ts');
  const docIds = [sibling, siblingHidden].map(id => Number(db.prepare("INSERT INTO documents(order_id,name,status) VALUES (?,'同源资料','待审核')").run(id).lastInsertRowid));
  for (const [i, id] of [sibling, siblingHidden].entries()) db.prepare("INSERT INTO sync_documents(source_order_no,submission_id,internal_order_id,document_id) VALUES ('SHARED-SOURCE','SUBMISSION',?,?)").run(id, docIds[i]);
  const docsBefore = snapshot();
  const review = await call(docsRoute, 'PATCH', 'a', sibling, { document_id: docIds[0], status: '已审核' });
  assert.equal(review.status, 403); assert.deepEqual(review.body, { error: ORDER_ACCESS_ERROR }); assert.deepEqual(snapshot(), docsBefore);
  console.log('PASS 09补充 可见单不能联动确认/审核不可见同源单，整库不变');


  const allA = await list(), byLine = await list('a', '?business_type_id=1'); assert.deepEqual(byLine, allA.filter(o => o.business_type_id === 1));
  const expectedStats = rows => ({ total: rows.length, ongoing: rows.filter(o => o.status === '进行中').length, done: rows.filter(o => o.status === '已完成').length });
  assert.deepEqual(expectedStats(byLine), expectedStats(allA.filter(o => o.business_type_id === 1)));
  assert(!byLine.some(o => o.id === privateId));
  pass('10 各业务线共用接口只返回可见订单，统计输入随范围过滤');

  // 整个接口（含鉴权/摘要/序列化）同样返回300张单：负责人/收款人/经办人各100张，另造300张不可见单。
  db.transaction(() => { for (let i = 0; i < 600; i++) {
    const id = order('PERF-' + i, i < 100 ? names.a : names.b, { business: i < 300 ? 2 : 3, sub: 'tm-reg', assignee: i >= 200 && i < 300 ? names.a : '' });
    if (i >= 100 && i < 200) db.prepare("INSERT INTO finances(order_id,type,amount,status,created_by) VALUES (?,'income',1,'待核对',?)").run(id, names.a);
  } })();
  const perfQuery = '?business_type_id=2'; assert.equal((await list('a', perfQuery)).length, 300);
  // 可选的真实开工前接口；未提供时管理员相同摘要路径作基准。混合交替采样，取中位数防止首次编译/抖动。
  const base = baselineOrders || orders, baseActor = baselineOrders ? 'a' : 'admin';
  assert.equal((await call(base, 'GET', baseActor, '', undefined, {}, perfQuery)).body.length, 300, '前后均返回同样300张订单');
  for (let i = 0; i < 6; i++) { await call(base, 'GET', baseActor, '', undefined, {}, perfQuery); await list('a', perfQuery); }
  const times = [[], []];
  for (let i = 0; i < 32; i++) for (const which of i % 2 ? [1, 0] : [0, 1]) {
    const start = performance.now(); await call(which ? orders : base, 'GET', which ? 'a' : baseActor, '', undefined, {}, perfQuery); times[which].push(performance.now() - start);
  }
  const median = values => values.sort((a,b) => a-b)[Math.floor(values.length / 2)];
  const before = median(times[0]), after = median(times[1]); assert(after <= before * 2, `${before.toFixed(2)}ms → ${after.toFixed(2)}ms`);
  // SQL次数不随订单数增长：同一接口1张和300张查询次数相等。
  const prepare = db.prepare; let queries = 0; db.prepare = function(...args) { queries++; return prepare.apply(this, args); };
  await list('a', '?business_type_id=1'); const smallQueries = queries; queries = 0; await list('a', perfQuery); const largeQueries = queries; db.prepare = prepare;
  assert.equal(largeQueries, smallQueries);
  pass(`11 300可见+300不可见单：列表中位耗时 ${before.toFixed(2)}ms → ${after.toFixed(2)}ms（${(after / before).toFixed(2)}倍），每次${largeQueries}条SQL，与小列表相同`);

  for (const key of ['a', 'b', 'admin', 'client']) {
    const auth = db.prepare('SELECT * FROM employees WHERE id=?').get(ids[key]);
    assert.equal(canViewOrder(db, auth, privateId), key !== 'a');
  }
  fs.writeFileSync(path.join(fixture, 'ui-auth.json'), JSON.stringify({ tokens, ids, names, orderIds: { mine, private: privateId, handled, claim } }));
  console.log(`COMMISSION 11: ${groups} groups passed; ${fixture}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
