/* eslint-disable @typescript-eslint/no-require-imports -- 第41轮 尾款没收齐提醒：Node 24、隔离临时 SQLite、真实路由；禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-receivables-41-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'round41-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, f) => m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, f);
const resolve = Module._resolveFilename;
Module._resolveFilename = function (id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };

const db = require('../src/lib/db.ts').getDb();
const { bossReceivableReminders, legacyReceivables, RECEIVABLE_REMIND_FROM, RECEIVABLE_REMIND_DAYS } = require('../src/lib/receivables.ts');
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const stepsRoute = require('../src/app/api/orders/[id]/steps/route.ts');
const orderRoute = require('../src/app/api/orders/[id]/route.ts');
const financesRoute = require('../src/app/api/orders/[id]/finances/route.ts');
const verifyRoute = require('../src/app/api/orders/[id]/finances/verify/route.ts');
const receivablesRoute = require('../src/app/api/finances/receivables/route.ts');
const allFinancesRoute = require('../src/app/api/finances/route.ts');
const bossRoute = require('../src/app/api/boss-today/route.ts');

const RealDate = Date, bkk = s => new RealDate(s + '+07:00');
const frozen = at => { global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [at.getTime()])); } static now() { return at.getTime(); } }; };
const thaw = () => { global.Date = RealDate; };
const pass = (n, text) => console.log(`PASS ${n}: ${text}`);
const failures = [];

const req = (url, token, method = 'GET', body) => new NextRequest('http://fixture' + url, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
const json = async r => ({ status: r.status, body: await r.json() });
const withId = id => ({ params: Promise.resolve({ id }) });

(async () => {
  assert.equal(RECEIVABLE_REMIND_FROM, '2026-12-20'); assert.equal(RECEIVABLE_REMIND_DAYS, 7);
  db.prepare("UPDATE employees SET status='离职'").run();
  const person = (name, role = 'employee') => { const id = Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name, role).lastInsertRowid); return db.prepare('SELECT * FROM employees WHERE id=?').get(id); };
  const boss = person('老板41', 'admin'), jia = person('甲41'), yi = person('乙41'), client = person('客户41', 'client');
  const tokens = {}; const sign = async () => { for (const [k, p] of Object.entries({ boss, jia, yi, client })) tokens[k] = await signToken(p); };
  await sign();
  const bt = db.prepare('SELECT id FROM business_types WHERE id<>1 ORDER BY id LIMIT 1').get().id;

  // 造单：两步，负责人默认甲；status 直接写成「已完成」的，就是“上线前就已完成”的老数据（没有完成时间记录）
  const order = (id, { total = 1000, currency = 'CNY', status = '进行中', owner = '甲41' } = {}) => {
    db.prepare('INSERT INTO orders(id,customer_name,business_type_id,responsible_person,status,total_amount,currency,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, '客户' + id, bt, owner, status, total, currency, '2026-11-01T01:00:00.000Z', '2026-11-01T01:00:00.000Z');
    const stepStatus = status === '已完成' ? '已完成' : '进行中';
    for (const n of [1, 2]) db.prepare('INSERT INTO order_steps(order_id,step_name,step_order,status,assignee) VALUES (?,?,?,?,?)').run(id, '办理' + n, n, stepStatus, '甲41');
    return id;
  };
  const steps = id => db.prepare('SELECT id FROM order_steps WHERE order_id=? ORDER BY step_order').all(id).map(r => r.id);
  // 真实入口：员工在订单步骤里点完成，订单按步骤自动变已完成
  const complete = async id => { for (const s of steps(id)) { const r = await json(await stepsRoute.PATCH(req(`/api/orders/${id}/steps`, tokens.boss, 'PATCH', { step_id: s, status: '已完成' }), withId(id))); assert.equal(r.status, 200, JSON.stringify(r.body)); } assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(id).status, '已完成'); };
  const completedAt = id => db.prepare('SELECT completed_at FROM order_completions WHERE order_id=?').get(id)?.completed_at ?? null;
  const setCompleted = (id, utcIso) => db.prepare('UPDATE order_completions SET completed_at=? WHERE order_id=?').run(utcIso, id);
  // 收款走现有接口：员工录入（一律待核对），老板核对
  const income = async (id, amount, currency = 'CNY', token = tokens.jia) => { const r = await json(await financesRoute.POST(req(`/api/orders/${id}/finances`, token, 'POST', { type: 'income', amount, currency, description: '测试收款' }), withId(id))); assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.status, '待核对'); return r.body.id; };
  const verify = async (id, financeId) => { const r = await json(await verifyRoute.POST(req(`/api/orders/${id}/finances/verify`, tokens.boss, 'POST', { finance_id: financeId, action: 'arrived' }), withId(id))); assert.equal(r.status, 200, JSON.stringify(r.body)); };
  const bossApi = async (at, who = 'boss') => { frozen(at); try { await sign(); return await json(await bossRoute.GET(req('/api/boss-today', tokens[who]))); } finally { thaw(); await sign(); } };
  const legacyApi = async (token = tokens.boss) => json(await receivablesRoute.GET(req('/api/finances/receivables', token)));
  const mark = async (body, token = tokens.boss) => json(await receivablesRoute.POST(req('/api/finances/receivables', token, 'POST', body)));
  const ids = list => list.map(o => o.order_id).sort();

  // ---------- 入口：完成时间由触发器在状态变成已完成时写下 ----------
  const T = order('T-ENTRY');
  assert.equal(completedAt(T), null);
  const before = RealDate.now(); await complete(T); const stamp = completedAt(T);
  assert(stamp && Math.abs(Date.parse(stamp) - before) < 60000, '步骤接口完成订单后应记下完成时间 ' + stamp);
  setCompleted(T, '2026-12-01T00:00:00.000Z');
  db.prepare("UPDATE orders SET updated_at='x' WHERE id=?").run(T); assert.equal(completedAt(T), '2026-12-01T00:00:00.000Z', '已完成→已完成不应刷新完成时间');
  let r = await json(await orderRoute.PATCH(req(`/api/orders/${T}`, tokens.boss, 'PATCH', { cancel: true, cancel_reason: '测试取消' }), withId(T)));
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(completedAt(T), '2026-12-01T00:00:00.000Z');
  r = await json(await orderRoute.PATCH(req(`/api/orders/${T}`, tokens.boss, 'PATCH', { restore: true }), withId(T)));
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(T).status, '已完成');
  assert.notEqual(completedAt(T), '2026-12-01T00:00:00.000Z', '订单接口「恢复」按步骤算回已完成，也要记下新的完成时间');
  setCompleted(T, '2026-12-10T00:00:00.000Z'); // 后面的场景不依赖真实钟点：固定成上线前完成
  pass('0', '完成时间入口：步骤接口点完最后一步、订单接口「恢复」算回已完成，都由触发器记下；已完成→已完成不刷新');

  // ---------- 场景数据 ----------
  // 新订单：完成时间放在 2026-12-21 10:00（曼谷）
  const NEW_AT = '2026-12-21T03:00:00.000Z';
  const N1 = order('N1', { total: 1000 }); await complete(N1); setCompleted(N1, NEW_AT); await verify(N1, await income(N1, 300));
  const N2 = order('N2', { total: 1000 }); await complete(N2); setCompleted(N2, NEW_AT);
  const n2a = await income(N2, 600), n2b = await income(N2, 400); await verify(N2, n2a);
  const N3 = order('N3', { total: 5000, currency: 'THB' }); await complete(N3); setCompleted(N3, NEW_AT); await verify(N3, await income(N3, 1000, 'CNY'));
  const NPAID = order('N-PAID', { total: 800 }); await complete(NPAID); setCompleted(NPAID, NEW_AT); await verify(NPAID, await income(NPAID, 800));
  // 曼谷 12-20 零点前后一秒：12-19 23:59:59 完成的算老单，12-20 00:00:00 完成的算新单
  const EDGE_OLD = order('EDGE-OLD', { total: 100 }); await complete(EDGE_OLD); setCompleted(EDGE_OLD, '2026-12-19T16:59:59.999Z');
  const EDGE_NEW = order('EDGE-NEW', { total: 100 }); await complete(EDGE_NEW); setCompleted(EDGE_NEW, '2026-12-19T17:00:00.000Z');
  // 客户取消、金额为 0
  const NCANCEL = order('N-CANCEL', { total: 1000 }); await complete(NCANCEL); setCompleted(NCANCEL, NEW_AT);
  r = await json(await orderRoute.PATCH(req(`/api/orders/${NCANCEL}`, tokens.boss, 'PATCH', { cancel: true, cancel_reason: '客户不要了' }), withId(NCANCEL))); assert.equal(r.status, 200);
  const NZERO = order('N-ZERO', { total: 0 }); await complete(NZERO); setCompleted(NZERO, NEW_AT);
  const OCANCEL = order('O-CANCEL', { total: 1000, status: '客户取消' });
  const OZERO = order('O-ZERO', { total: 0, status: '已完成' });
  const ONULL = order('O-NULL', { status: '已完成' }); db.prepare('UPDATE orders SET total_amount=NULL WHERE id=?').run(ONULL);
  // 老订单（上线前就已完成，没有完成时间记录）
  const O1 = order('O1', { total: 1000, status: '已完成' }); await verify(O1, await income(O1, 250.5));
  const O2 = order('O2', { total: 20000, currency: 'THB', status: '已完成', owner: '乙41' }); await income(O2, 5000, 'THB');
  const O3 = order('O3', { total: 3000, currency: 'THB', status: '已完成' }); await verify(O3, await income(O3, 600, 'CNY'));
  const O4 = order('O4', { total: 99.99, status: '已完成', owner: '乙41' });
  const OPAID = order('O-PAID', { total: 500, status: '已完成' }); await verify(OPAID, await income(OPAID, 200)); await verify(OPAID, await income(OPAID, 300));
  // 商城单（钱看商城账单）：新、老都不管；直接写库造（商城收款不走内部收款接口）
  const CNEW = order('C-NEW', { total: 900 }); await complete(CNEW); setCompleted(CNEW, NEW_AT); db.prepare("UPDATE orders SET source_system='commerce' WHERE id=?").run(CNEW);
  const COLD = order('C-OLD', { total: 900, status: '已完成' }); db.prepare("UPDATE orders SET source_system='commerce' WHERE id=?").run(COLD);
  // 客户站来的单：客户站账单 paid 算收齐，unpaid 照常按内部收款算
  const site = (id, source, billingStatus) => {
    db.prepare("UPDATE orders SET source_system='storefront' WHERE id=?").run(id);
    db.prepare("INSERT OR IGNORE INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload) VALUES (?,?,?,?,1,0,0,0,'{}',?,'{}')")
      .run(source, 'cust-41', 'storefront', 'CNY', JSON.stringify({ billingStatus }));
    db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,copy_no,internal_order_id,payload) VALUES (?,?,1,1,?,'{}')").run('inbox-' + id, source, id);
  };
  const SNEW_PAID = order('S-NEW-PAID', { total: 700 }); await complete(SNEW_PAID); setCompleted(SNEW_PAID, NEW_AT); site(SNEW_PAID, 'ORD2026-41-A', 'paid');
  const SOLD_PAID = order('S-OLD-PAID', { total: 700, status: '已完成' }); site(SOLD_PAID, 'ORD2026-41-B', 'paid');
  const SNEW_UNPAID = order('S-NEW-UNPAID', { total: 700 }); await complete(SNEW_UNPAID); setCompleted(SNEW_UNPAID, NEW_AT); site(SNEW_UNPAID, 'ORD2026-41-C', 'unpaid');
  const snapshot = () => JSON.stringify(['orders', 'order_steps', 'finances', 'order_completions'].map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));

  const DAY6 = bkk('2026-12-27T12:00:00'), DAY7 = bkk('2026-12-28T00:00:01'), LATER = bkk('2027-02-01T12:00:00');
  const NEW_SET = ['N1', 'N2', 'N3', 'S-NEW-UNPAID'];

  // ---------- 1 ----------
  try {
    const frozenBefore = snapshot();
    let boss6 = await bossApi(DAY6); assert.equal(boss6.status, 200);
    assert.deepEqual(ids(boss6.body.unpaid_orders), ['EDGE-NEW'], '第 6 天老板今日不该有 N1–N3（EDGE-NEW 是 12-20 完成的，这天正好第 7 天）');
    assert.deepEqual(ids(bossReceivableReminders(db, DAY6)), ['EDGE-NEW']);
    const boss7 = await bossApi(DAY7); assert.equal(boss7.status, 200);
    assert.deepEqual(ids(boss7.body.unpaid_orders), ['EDGE-NEW', ...NEW_SET].sort(), JSON.stringify(ids(boss7.body.unpaid_orders)));
    const n1 = boss7.body.unpaid_orders.find(o => o.order_id === 'N1');
    assert.deepEqual([n1.customer_name, n1.currency, n1.total_cents, n1.received_cents, n1.missing_cents, n1.days_completed, n1.href], ['客户N1', 'CNY', 100000, 30000, 70000, 7, '/orders/N1']);
    // 曼谷 12-20 零点完成的 = 新单（12-27 满 7 天出现）；前一秒完成的 = 老单
    assert(ids(bossReceivableReminders(db, bkk('2026-12-27T00:00:00'))).includes('EDGE-NEW'));
    assert(!ids(bossReceivableReminders(db, bkk('2026-12-26T23:59:59'))).includes('EDGE-NEW'));
    assert(!ids(bossReceivableReminders(db, LATER)).includes('EDGE-OLD'));
    assert(ids((await legacyApi()).body.items).includes('EDGE-OLD') && !ids((await legacyApi()).body.items).includes('EDGE-NEW'));
    // 收齐的新单不出现；只读不改任何记录
    assert(!ids(bossReceivableReminders(db, LATER)).includes('N-PAID'));
    assert.equal(snapshot(), frozenBefore, '老板今日、清单都只读');
    pass('1', `新订单 N1（应收 ¥1000，已核对 ¥300）完成第 6 天老板今日没有；第 7 天出现：应收 100000 分、已收 30000 分、还差 70000 分、完成 7 天，链接 /orders/N1；曼谷 12-20 零点完成算新单、前一秒算老单；收齐的不出现；查看不改任何记录`);
  } catch (e) { failures.push(['1', e]); }

  // ---------- 2 ----------
  try {
    let n2 = bossReceivableReminders(db, DAY7).find(o => o.order_id === 'N2');
    assert(n2, '一笔已核对一笔待核对、合计够数：仍算没收齐');
    assert.deepEqual([n2.received_cents, n2.waiting_cents, n2.missing_cents], [60000, 40000, 40000]);
    await verify(N2, n2b);
    assert(!ids(bossReceivableReminders(db, DAY7)).includes('N2'), '第二笔核对后应消失');
    assert(!ids((await bossApi(DAY7)).body.unpaid_orders).includes('N2'));
    pass('2', 'N2 收两笔：¥600 已核对、¥400 待核对 → 仍在老板今日（已收 600、待核对 400、还差 400）；核对第二笔后消失');
  } catch (e) { failures.push(['2', e]); }

  // ---------- 3 ----------
  try {
    const n3 = bossReceivableReminders(db, DAY7).find(o => o.order_id === 'N3');
    assert(n3 && n3.currency === 'THB' && n3.received_cents === 0 && n3.missing_cents === 500000 && n3.currency_mismatch === true && n3.other_currency_cents.CNY === 100000, JSON.stringify(n3));
    const o3 = (await legacyApi()).body.items.find(o => o.order_id === 'O3');
    assert(o3 && o3.received_cents === 0 && o3.missing_cents === 300000 && o3.currency_mismatch === true, JSON.stringify(o3));
    assert.equal((await legacyApi()).body.items.find(o => o.order_id === 'O1').currency_mismatch, false);
    pass('3', '泰铢订单收了人民币（已核对）：不算已收（已收 0，还差全额），清单和老板今日都标 currency_mismatch（页面显示「币种不一致，要人工看」）');
  } catch (e) { failures.push(['3', e]); }

  // ---------- 4 ----------
  try {
    const excluded = ['N-CANCEL', 'N-ZERO', 'O-CANCEL', 'O-ZERO', 'O-NULL', 'C-NEW', 'C-OLD', 'S-NEW-PAID', 'S-OLD-PAID'];
    const everywhere = [...ids(bossReceivableReminders(db, LATER)), ...ids((await bossApi(LATER)).body.unpaid_orders), ...ids((await legacyApi()).body.items), ...ids((await legacyApi(tokens.jia)).body.items)];
    for (const id of excluded) assert(!everywhere.includes(id), id + ' 不该出现');
    // 和订单列表「办完没收齐」同一份客户站账单数据：列表接口给出的 client_billing 与这里一致
    const listRoute = require('../src/app/api/orders/route.ts');
    const list = (await json(await listRoute.GET(req('/api/orders', tokens.boss)))).body;
    assert.deepEqual(['S-NEW-PAID', 'S-OLD-PAID', 'S-NEW-UNPAID'].map(id => list.find(o => o.id === id).payment.client_billing), ['paid', 'paid', 'unpaid']);
    assert(ids(bossReceivableReminders(db, LATER)).includes('S-NEW-UNPAID'), '客户站账单没付的照常提醒');
    pass('4', '客户取消（新、老）、总金额 0、总金额没填的订单、商城单（新、老）、客户站账单已付的单（新、老）：老板今日、清单（管理员/员工）都没有；客户站账单未付的照常算');
  } catch (e) { failures.push(['4', e]); }

  // ---------- 5 ----------
  try {
    const legacy = (await legacyApi()).body;
    assert.deepEqual(ids(legacy.items), ['EDGE-OLD', 'O1', 'O2', 'O3', 'O4', 'T-ENTRY'].sort(), JSON.stringify(ids(legacy.items)));
    for (const at of [DAY7, LATER]) { const b = ids((await bossApi(at)).body.unpaid_orders); for (const id of ['O1', 'O2', 'O3', 'O4', 'EDGE-OLD']) assert(!b.includes(id), id); }
    for (const id of NEW_SET) assert(!ids(legacy.items).includes(id));
    assert.equal(legacy.items.find(o => o.order_id === 'O1').completed_at, null);
    pass('5', `上线前完成、没收齐的 O1–O4（以及 12-19 完成的边界单）只在「待核对收款」清单：${ids(legacy.items).join('、')}；任何时候老板今日都没有；新单不进清单；收齐的老单 O-PAID 也不在`);
  } catch (e) { failures.push(['5', e]); }

  // ---------- 6 ----------
  try {
    const marksBefore = db.prepare('SELECT COUNT(*) n FROM receivable_settlements').get().n;
    for (const reason of [undefined, '', '   ']) { const m = await mark({ order_id: 'O4', kind: '不用再收', reason }); assert.equal(m.status, 400, JSON.stringify(m.body)); assert.match(m.body.error, /原因/); }
    assert.equal((await mark({ order_id: 'O4', kind: '已收齐', reason: '员工乙自己说收了' }, tokens.yi)).status, 403);
    assert.equal((await mark({ order_id: 'O4', kind: '已收齐', reason: 'x' }, tokens.jia)).status, 403);
    assert.equal((await mark({ order_id: 'O4', kind: '已收齐', reason: 'x' }, tokens.client)).status, 403);
    assert.equal((await mark({ order_id: 'O4', kind: '已收齐', reason: 'x' }, null)).status, 401);
    assert.equal((await mark({ order_id: 'N1', kind: '已收齐', reason: '新单不该在这标' })).status, 409);
    assert.equal((await mark({ order_id: 'O4', kind: '乱写', reason: 'x' })).status, 400);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM receivable_settlements').get().n, marksBefore, '被拒绝的都没写记录');
    assert(ids((await legacyApi()).body.items).includes('O4'));
    const ok = await mark({ order_id: 'O4', kind: '不用再收', reason: '  老板同意免掉这 99.99  ', actor_name: '伪造的人' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.order_id, ok.body.kind, ok.body.reason, ok.body.actor_name], ['O4', '不用再收', '老板同意免掉这 99.99', '老板41']);
    const after = (await legacyApi()).body;
    assert(!ids(after.items).includes('O4'), '标记后从清单消失');
    const rec = after.settlements.find(s => s.order_id === 'O4');
    assert(rec && rec.reason === '老板同意免掉这 99.99' && rec.actor_name === '老板41' && rec.kind === '不用再收' && rec.created_at, JSON.stringify(rec));
    const row = db.prepare("SELECT * FROM receivable_settlements WHERE order_id='O4'").get(); assert.equal(row.actor_id, boss.id);
    assert.equal((await mark({ order_id: 'O4', kind: '已收齐', reason: '再标一次' })).status, 409, '标记过的不能再标');
    assert.throws(() => db.prepare("UPDATE receivable_settlements SET reason='改掉' WHERE order_id='O4'").run(), /不能修改/);
    assert.throws(() => db.prepare("DELETE FROM receivable_settlements WHERE order_id='O4'").run(), /不能删除/);
    assert.throws(() => db.prepare("INSERT INTO receivable_settlements(order_id,kind,reason,actor_name) VALUES ('O1','已收齐','  ','直接写库')").run(), /CHECK/);
    pass('6', '管理员不写原因（空、全空格）→ 400 不写记录；写了原因 → 201，O4 从清单消失，记录里能看到 谁（老板41，不信请求体）、什么时候、原因；记录改/删被库拒绝；普通员工、客户 403，未登录 401；新单、已标过的 409');
  } catch (e) { failures.push(['6', e]); }

  // ---------- 7 ----------
  try {
    const s = (await legacyApi()).body.summary;
    // 剩下 EDGE-OLD ¥100、O1 ¥1000-250.5、T-ENTRY ¥1000（CNY）；O2 ฿20000（待核对 5000 不算）、O3 ฿3000（THB）
    assert.deepEqual(s, { total: 5, missing_cents: { CNY: 10000 + 74950 + 100000, THB: 2000000 + 300000 }, count: { CNY: 3, THB: 2 }, currency_mismatch: 1 });
    pass('7', `清单顶部：共 ${s.total} 张；人民币还差 ¥${s.missing_cents.CNY / 100}（${s.count.CNY} 张）、泰铢还差 ฿${s.missing_cents.THB / 100}（${s.count.THB} 张），分开算不混加；币种不一致 ${s.currency_mismatch} 张`);
  } catch (e) { failures.push(['7', e]); }

  // ---------- 8 ----------
  try {
    assert.equal((await bossApi(DAY7, 'jia')).status, 403); assert.equal((await bossApi(DAY7, 'client')).status, 403);
    assert.equal((await json(await bossRoute.GET(req('/api/boss-today', null)))).status, 401);
    // 清单权限跟费用管理（GET /api/finances）一样：员工只看能看钱的单（负责人或录过收款的），客户 403
    const jiaList = await legacyApi(tokens.jia), yiList = await legacyApi(tokens.yi);
    assert.equal(jiaList.status, 200); assert.equal(yiList.status, 200);
    const visibleOrders = async token => new Set((await json(await allFinancesRoute.GET(req('/api/finances', token)))).body.map(f => f.order_id));
    // O2 的负责人是乙，但收款是甲录的：按「能看钱」规则甲（收款人）也能看
    assert.deepEqual(ids(jiaList.body.items), ['EDGE-OLD', 'O1', 'O2', 'O3', 'T-ENTRY']);
    assert.deepEqual(ids(yiList.body.items), ['O2']);
    const jiaFin = await visibleOrders(tokens.jia), yiFin = await visibleOrders(tokens.yi);
    for (const o of jiaList.body.items) if (!['EDGE-OLD', 'T-ENTRY'].includes(o.order_id)) assert(jiaFin.has(o.order_id), o.order_id);
    for (const o of yiList.body.items) assert(yiFin.has(o.order_id));
    assert(!yiFin.has('O1') && !yiFin.has('O3'));
    assert.deepEqual(yiList.body.settlements.map(x => x.order_id), ['O4'], '乙是 O4 的负责人，能看到 O4 的标记记录');
    assert.deepEqual(jiaList.body.settlements, [], '甲看不到别人单上的标记记录');
    assert.equal((await legacyApi(tokens.client)).status, 403); assert.equal((await legacyApi(null)).status, 401);
    pass('8', '普通员工、客户打开老板今日接口 403（未登录 401），看不到提醒；清单按费用管理的权限：甲只看到自己负责或自己录过收款的 EDGE-OLD/O1/O2/O3/T-ENTRY，乙只看到自己负责的 O2（和 O4 的标记记录），客户 403');
  } catch (e) { failures.push(['8', e]); }

  if (failures.length) { for (const [n, e] of failures) console.error(`FAIL ${n}:`, e); process.exitCode = 1; return; }
  console.log('ROUND 41 RECEIVABLES: ALL PASS; ' + fixture);
})().catch(e => { console.error(e); process.exitCode = 1; });
