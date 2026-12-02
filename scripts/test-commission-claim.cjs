/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 即时转译、真实路由与隔离 SQLite。 */
// 第09轮：领取时自动归属；不联网、不读业务库，双进程验证竞争领取。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const { fork } = require('node:child_process');
const worker = process.argv[2] === '--worker';
const root = path.resolve(__dirname, '..'), fixture = worker ? process.argv[3] : fs.mkdtempSync('/tmp/xt-commission-claim-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'claim-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const { getDb, getOrderStepsWithDocs } = require('../src/lib/db.ts'), db = getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const detail = require('../src/app/api/orders/[id]/route.ts');
const tokens = {}, names = { a: '领取员工甲', b: '领取员工乙', admin: '领取管理员', client: '领取客户' }, ids = {};
const target = { business_type_id: 1, sub_service_type: 'company-reg' };
const row = id => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
const rows = table => db.prepare('SELECT * FROM "' + table + '" ORDER BY rowid').all();
const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => [name, rows(name)]);
const autoLogs = id => db.prepare("SELECT * FROM audit_logs WHERE target_id=? AND detail LIKE '%领取时自动设负责人%' ORDER BY id").all(id);
async function call(id, actor = 'a', body = target, beforeBody) {
  const req = new NextRequest('http://fixture/api/orders/' + id, { method: 'PATCH', headers: { Authorization: 'Bearer ' + (tokens[actor] || ''), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (beforeBody) { const json = req.json.bind(req); req.json = async () => { await beforeBody(); return json(); }; }
  const response = await detail.PATCH(req, { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}
if (worker) {
  tokens[process.argv[4]] = process.argv[5];
  call(process.argv[6], process.argv[4], target, async () => {
    process.send({ ready: true });
    await new Promise(resolve => process.once('message', resolve));
  }).then(result => { db.close(); process.send({ result }, () => process.exit(0)); }).catch(error => { console.error(error); process.exit(1); });
} else {
  let groups = 0;
  const pass = label => { groups++; console.log('PASS ' + label); };
  function order(id, owner = '', options = {}) {
    db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,responsible_person,total_amount,currency,status,source_system) VALUES (?,'领取隔离客户',?,'storefront-unclassified',?,100,'CNY',?,'storefront')").run(id, unclassified, owner, options.status || '待处理');
    const steps = getOrderStepsWithDocs(unclassified, 'storefront-unclassified');
    for (const [i, s] of steps.entries()) {
      db.prepare('INSERT INTO order_steps(order_id,step_name,step_order,status,assignee,template_version_id,public_name) VALUES (?,?,?,?,?,?,?)').run(id, s.name, i + 1, i === 0 ? '已完成' : '待处理', s.assignee, s.template_version_id ?? null, s.public_name ?? null);
    }
    db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,internal_order_id,payload) VALUES (?,?,1,?,'{}')").run(id, 'SRC-' + id, id);
    db.prepare("INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload,updated_at) VALUES (?,'claim-fixture','storefront','CNY',1,10000,0,10000,'{}','{\"billingStatus\":\"unpaid\"}','{}','2026-12-02T00:00:00Z')").run('SRC-' + id);
    return id;
  }
  let unclassified;
  async function denied(id, actor, body, status, pattern) {
    const before = snapshot(), result = await call(id, actor, body);
    assert.equal(result.status, status, JSON.stringify(result)); assert.match(result.body.error, pattern);
    assert.deepEqual(snapshot(), before, '失败后所有表逐行不变，包含负责人、步骤、进度和审计');
  }
  async function race(id) {
    const children = ['a', 'b'].map(actor => {
      const child = fork(__filename, ['--worker', fixture, actor, tokens[actor], id], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      let output = ''; child.stdout.on('data', d => { output += d; }); child.stderr.on('data', d => { output += d; });
      const ready = new Promise((resolve, reject) => {
        child.on('message', m => { if (m.ready) resolve(); });
        child.on('error', reject); child.on('exit', code => { if (code) reject(Error(output)); });
      });
      const done = new Promise((resolve, reject) => {
        let result;
        child.on('message', m => { if (m.result) result = m.result; });
        child.on('error', reject); child.on('exit', code => code === 0 && result ? resolve({ actor, ...result }) : reject(Error(output)));
      });
      return { child, ready, done };
    });
    const timer = setTimeout(() => children.forEach(c => c.child.kill('SIGKILL')), 30000);
    try {
      // 两个进程均已读取同一个改派前的订单，随后同时释放请求体屏障。
      await Promise.all(children.map(c => c.ready)); children.forEach(c => c.child.send('go'));
      return await Promise.all(children.map(c => c.done));
    } finally { clearTimeout(timer); children.forEach(c => { if (c.child.exitCode === null) c.child.kill(); }); }
  }
  async function main() {
    for (const [actor, name] of Object.entries(names)) {
      const role = actor === 'admin' ? 'admin' : actor === 'client' ? 'client' : 'employee';
      ids[actor] = Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name, role).lastInsertRowid);
      tokens[actor] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(ids[actor]));
    }
    unclassified = db.prepare("SELECT id FROM business_types WHERE name='待分类'").get()?.id;
    if (!unclassified) unclassified = Number(db.prepare("INSERT INTO business_types(name) VALUES ('待分类')").run().lastInsertRowid);
    const legacy = Array.from({ length: 10 }, (_, i) => {
      const id = order('CLAIM-LEGACY-' + i, i % 2 ? null : '');
      db.prepare("UPDATE orders SET business_type_id=1,sub_service_type='company-reg' WHERE id=?").run(id);
      db.prepare('DELETE FROM order_steps WHERE order_id=?').run(id);
      for (const [i, step] of getOrderStepsWithDocs(1, 'company-reg').entries()) db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,status) VALUES (?,?,?,'待处理')").run(id, step.name, i + 1);
      return id;
    });
    const legacyBefore = legacy.map(row);
    const protectedTables = ['commission_records', 'commission_adjustments', 'commission_manual_entries', 'commission_assigned_adjustments', 'payslips', 'agent_rebates'];
    const protectedBefore = protectedTables.map(rows);
    for (const [i, owner] of ['', null, ' \t '].entries()) {
      const id = order('CLAIM-A-' + i, owner), beforeSteps = rows('order_steps').filter(s => s.order_id === id);
      const plan = beforeSteps[0], claim = beforeSteps[1], deliver = beforeSteps[2];
      db.prepare("INSERT INTO step_notes(step_id,order_id,content,created_by) VALUES (?,?,'保留方案备注',?),(?,?,'保留交付备注',?)").run(plan.id, id, names.b, deliver.id, id, names.b);
      const r = await call(id, 'a', { ...target, responsible_person: owner });
      assert.equal(r.status, 200, JSON.stringify(r)); assert.equal(row(id).responsible_person, names.a);
      assert.equal(r.body.reassign_message, '改派成功，这张单的负责人是' + names.a);
      const after = rows('order_steps').filter(s => s.order_id === id);
      assert.deepEqual(after.map(s => s.step_name), [plan.step_name, claim.step_name, ...getOrderStepsWithDocs(1, 'company-reg').slice(1).map(s => s.name)]);
      assert.deepEqual(after[0], plan); assert.equal(after[1].status, '已完成');
      assert.deepEqual(db.prepare('SELECT step_id,content FROM step_notes WHERE order_id=? ORDER BY id').all(id), [{ step_id: plan.id, content: '保留方案备注' }, { step_id: claim.id, content: '保留交付备注' }]);
    }
    pass('01 空字符串、NULL、空白负责人：甲领取到公司注册后归甲；成功提示写甲；流程替换与原备注保留');
    for (const [i, owner] of [names.b, '  Ing  ', '员工甲 / 员工乙'].entries()) {
      const id = order('CLAIM-OWNED-' + i, owner), r = await call(id, 'a', { ...target, responsible_person: owner });
      assert.equal(r.status, 200); assert.equal(row(id).responsible_person, owner); assert.equal(r.body.reassign_message, '改派成功，这张单的负责人是' + owner); assert.equal(autoLogs(id).length, 0);
    }
    pass('02 原负责人乙以及旧格式姓名原样保留，提示显示实际负责人');
    for (const [i, owner] of ['', null, ' \t ', names.b].entries()) {
      const id = order('CLAIM-ADMIN-' + i, owner), r = await call(id, 'admin', { ...target, responsible_person: owner, actor: names.a });
      const expected = owner?.trim() ? owner : names.admin;
      assert.equal(r.status, 200); assert.equal(row(id).responsible_person, expected);
      assert.equal(r.body.reassign_message, '改派成功，这张单的负责人是' + expected);
    }
    pass('03 管理员带原负责人领取：空字符串、NULL、空白归管理员；已有乙仍归乙');
    for (const [i, owner] of ['', names.b].entries()) {
      const id = order('CLAIM-ADMIN-SELECT-' + i, owner), r = await call(id, 'admin', { ...target, responsible_person: names.a, actor: names.b });
      assert.equal(r.status, 200, JSON.stringify(r)); assert.equal(row(id).responsible_person, names.a);
      assert.equal(r.body.reassign_message, '改派成功，这张单的负责人是' + names.a);
      assert.equal(autoLogs(id).length, 0, '手选负责人不产生自动归属记录');
      const logs = db.prepare("SELECT * FROM audit_logs WHERE target_id=? AND field_name='responsible_person'").all(id);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].actor, names.admin); assert.equal(logs[0].action, '待分类改派');
      assert.equal(logs[0].old_value, owner); assert.equal(logs[0].new_value, names.a);
      assert(logs[0].detail.includes(`responsible_person: ${owner || '（空）'} → ${names.a}`));
      pass(i === 0 ? '10 管理员改派空负责人单并选甲：归甲、提示甲，审计记录空→甲且操作人为管理员' : '11 管理员改派乙的单并选甲：乙改为甲、提示甲，审计记录乙→甲');
    }
    await denied(order('CLAIM-EMPLOYEE-SELECT'), 'a', { ...target, responsible_person: names.b }, 403, /^只有管理员能修改负责人$/);
    pass('12 员工甲改派空单并带负责人乙：403及准确提示；整库快照一致，业务线、步骤、负责人均未改变');
    await denied(order('CLAIM-MISSING-SUB'), 'a', { business_type_id: 1, sub_service_type: '' }, 400, /先选具体服务/);
    await denied(order('CLAIM-CANCELLED', '', { status: '客户取消' }), 'a', target, 409, /已取消/);
    // 老板 2026 年 12 月 2 日定：被甲领走以后，无关乙直接403，不再暴露业务状态。
    await denied('CLAIM-A-0', 'b', { business_type_id: 2, sub_service_type: 'tm-reg' }, 403, /没有权限查看这张单/);
    const started = order('CLAIM-STARTED'); db.prepare("UPDATE order_steps SET status='进行中' WHERE order_id=? AND step_name='办理并交付'").run(started);
    await denied(started, 'a', target, 409, /已经开始办/);
    const missing = order('CLAIM-MISSING-STEP'); db.prepare('DELETE FROM order_steps WHERE order_id=? AND step_order=2').run(missing);
    await denied(missing, 'a', target, 409, /找不到/);
    const unconfirmed = order('CLAIM-UNCONFIRMED'); db.prepare("UPDATE order_steps SET status='待处理' WHERE order_id=?").run(unconfirmed);
    await denied(unconfirmed, 'a', target, 409, /先点「确认订单」/);
    const broken = order('CLAIM-ROLLBACK');
    db.exec("CREATE TRIGGER claim_fail_queue BEFORE INSERT ON sync_progress_outbox WHEN NEW.inbox_id='CLAIM-ROLLBACK' BEGIN SELECT RAISE(ABORT,'CLAIM_TEST_FAILURE'); END");
    try { await denied(broken, 'a', target, 500, /保存失败/); } finally { db.exec('DROP TRIGGER claim_fail_queue'); }
    pass('04 缺子服务、已改派、取消、交付开始、缺步骤、未确认、进度入队失败均不改变任何数据，自动归属和日志回滚');
    for (let i = 0; i < 3; i++) {
      const id = order('CLAIM-RACE-' + i), results = await race(id);
      assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
      const winner = results.find(r => r.status === 200);
      assert.equal(row(id).responsible_person, names[winner.actor]); assert.equal(winner.body.reassign_message, '改派成功，这张单的负责人是' + names[winner.actor]);
      assert.equal(autoLogs(id).length, 1); assert.equal(autoLogs(id)[0].actor, names[winner.actor]);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE target_id=? AND action='待分类改派'").get(id).n, 1);
    }
    const fresh = order('CLAIM-FRESH');
    const freshResult = await call(fresh, 'a', target, () => db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run(names.b, fresh));
    assert.equal(freshResult.status, 200); assert.equal(row(fresh).responsible_person, names.b); assert.equal(autoLogs(fresh).length, 0);
    pass('05 双独立进程同时读到待分类单，3轮均只一人成功且归成功者；事务前刚分配给乙也不会覆盖');
    for (const [id, actor] of [['CLAIM-A-0', 'a'], ['CLAIM-ADMIN-0', 'admin']]) {
      const logs = autoLogs(id); assert.equal(logs.length, 1);
      assert.equal(logs[0].actor, names[actor]); assert.equal(logs[0].action, '修改订单'); assert.equal(logs[0].field_name, 'responsible_person');
      assert.equal(logs[0].old_value, ''); assert.equal(logs[0].new_value, names[actor]); assert.match(logs[0].detail, /领取时自动设负责人.*responsible_person/); assert(logs[0].detail.includes(names[actor]));
    }
    pass('06 自动归属操作记录包含领取原因、登录操作人、负责人字段及前后姓名；保留返佣保护所需标记');
    await denied(legacy[0], 'a', { business_type_id: 2, sub_service_type: 'tm-reg' }, 403, /没有权限查看这张单/);
    await denied(legacy[0], 'admin', { business_type_id: 2, sub_service_type: 'tm-reg' }, 409, /建单后不能改/);
    assert.deepEqual(legacy.map(row), legacyBefore);
    assert.deepEqual(protectedTables.map(rows), protectedBefore);
    pass('07 10张已经改派的空/NULL负责人历史单逐列不变；改派不触碰返佣、工资、代理表');
    const guard = order('CLAIM-PERMISSION');
    await denied(guard, 'a', { ...target, responsible_person: names.b }, 403, /只有管理员/);
    await denied(guard, 'client', target, 403, /仅员工/);
    await denied(guard, 'anonymous', target, 401, /未登录/);
    await denied(guard, 'a', { responsible_person: names.a }, 403, /只有管理员/);
    const normal = await call(guard, 'a', { description: '普通编辑不领取' });
    assert.equal(normal.status, 200); assert.equal(row(guard).responsible_person, ''); assert.equal(normal.body.reassign_message, undefined); assert.equal(autoLogs(guard).length, 0);
    pass('09 权限不放宽：员工手改负责人被拒，客户/未登录被拒；普通编辑空单不自动归属');
    const { runCommissionCheck } = require('../src/lib/commissions.ts');
    db.prepare("INSERT INTO commission_rates(business_type_id,sub_service_key,rate_units) VALUES (1,'company-reg',500)").run();
    const deal = order('CLAIM-DEAL'); assert.equal((await call(deal)).status, 200);
    const beforeDeal = rows('payslips');
    assert.deepEqual(runCommissionCheck(Date.parse('2026-12-09T00:00:00Z')), { commissions: 0, pending: 0 });
    db.prepare("UPDATE sync_orders SET financial_json='{\"billingStatus\":\"paid\"}',updated_at='2026-12-10T00:00:00Z' WHERE source_order_no=?").run('SRC-' + deal);
    assert.deepEqual(runCommissionCheck(Date.parse('2026-12-10T01:00:00Z')), { commissions: 1, pending: 0 });
    const commission = db.prepare('SELECT * FROM commission_records WHERE order_id=?').get(deal);
    assert.equal(commission.employee_id, ids.a); assert.equal(commission.employee_name, names.a); assert.equal(commission.responsible_person, names.a); assert.equal(commission.received_cents, 10000); assert.equal(commission.commission_cents, 500); assert.equal(commission.status, '返佣');
    assert.deepEqual(runCommissionCheck(Date.parse('2026-12-10T02:00:00Z')), { commissions: 0, pending: 0 });
    assert.deepEqual(rows('payslips'), beforeDeal); assert.deepEqual(legacy.map(row), legacyBefore);
    pass('08 领取时未付不记返佣，之后网站单付清100元按5%返佣500分给甲，重复检查不重复记');
    // 页面回归使用相同合成库，运行前另建待领取单。
    for (const [id, owner] of [['CLAIM-UI-EMPTY', ''], ['CLAIM-UI-OWNED', names.b], ['CLAIM-UI-ADMIN', '']]) order(id, owner);
    fs.writeFileSync(path.join(fixture, 'ui-auth.json'), JSON.stringify({ tokens, names, ids, unclassified }));
    db.close(); console.log(`COMMISSION CLAIM: ${groups} groups passed; ${fixture}`);
  }
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
