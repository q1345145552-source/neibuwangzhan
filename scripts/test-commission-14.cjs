/* eslint-disable @typescript-eslint/no-require-imports -- Node 24，真实路由，临时SQLite，禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-commission-14-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'round14-fixture', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
let network = 0; global.fetch = async () => { network++; throw Error('ROUND14_NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const route = require('../src/app/api/internal/my-commissions/route.ts');
const finances = require('../src/app/api/orders/[id]/finances/route.ts'), verify = require('../src/app/api/orders/[id]/finances/verify/route.ts');
const labels = require('../src/lib/my-commission-labels.ts');
const names = { a: '付款员工甲', b: '付款员工乙', admin: '付款老板', client: '付款客户' }, users = {}, tokens = {}, receipts = {};
const firstAt = '2026-12-01 01:00:00', secondAt = '2026-12-01T03:00:00Z';
const snapshot = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name}) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid').all()]));
const ledger = data => data.months.flatMap(m => m.entries);
const order = (id, owner = names.a, source = '') => db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status,source_system) VALUES (?,?,1,?,10000,'CNY','进行中',?)").run(id, '客户-' + id, owner, source);
function receipt(id, amount, status, at, creator = names.a, currency = 'CNY', type = 'income') {
  return Number(db.prepare(`INSERT INTO finances(order_id,type,amount,currency,status,created_by,created_at,verify_at,verify_by)
    VALUES (?,?,?,?,?,?,?, ?,?)`).run(id, type, amount, currency, status, creator, at, status === '待核对' ? null : '2026-12-02T01:00:00Z', status === '待核对' ? '' : names.admin).lastInsertRowid);
}
async function read(actor = 'a', query = '', status = 200) {
  const before = snapshot();
  const r = await route.GET(new NextRequest('http://fixture/api/internal/my-commissions' + query, { headers: tokens[actor] ? { Authorization: 'Bearer ' + tokens[actor] } : {} }));
  const body = await r.json(); assert.equal(r.status, status, JSON.stringify(body)); assert.match(r.headers.get('cache-control'), /no-store/);
  assert.equal(snapshot(), before, '付款查询逐表只读'); return body;
}
async function verifyReceipt(actor, orderId, financeId, action, status = 200) {
  const before = snapshot();
  const r = await verify.POST(new NextRequest('http://fixture/api/verify', { method: 'POST', headers: { Authorization: 'Bearer ' + tokens[actor], 'Content-Type': 'application/json' }, body: JSON.stringify({ finance_id: financeId, action, note: '客户未转账' }) }), { params: Promise.resolve({ id: orderId }) });
  assert.equal(r.status, status, await r.text()); if (status !== 200) assert.equal(snapshot(), before);
}
let groups = 0;
const pass = title => { groups++; console.log('PASS ' + title); };
async function main() {
  try {
    for (const [actor, name] of Object.entries(names)) {
      const id = Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name, actor === 'admin' ? 'admin' : actor === 'client' ? 'client' : 'employee').lastInsertRowid);
      users[actor] = db.prepare('SELECT * FROM employees WHERE id=?').get(id); tokens[actor] = await signToken(users[actor]);
    }
    db.prepare("INSERT INTO commission_rates VALUES (1,'',500)").run();
    db.prepare("INSERT INTO commission_monthly_rates VALUES ('2026-12',48000)").run();
    for (const id of ['PAID14', 'PARTIAL14']) {
      order(id); receipts[id] = [receipt(id, 6000, 'paid', firstAt), receipt(id, 4000, '待核对', secondAt)];
    }
    order('SAME-TIME14'); receipts.SAME = [receipt('SAME-TIME14', 6000, 'paid', secondAt), receipt('SAME-TIME14', 4000, 'paid', secondAt), receipt('SAME-TIME14', 100, 'paid', secondAt)];
    order('NONE14'); order('REJECT14'); receipts.REJECT14 = [receipt('REJECT14', 100, '待核对', firstAt)];
    order('SHORT14'); receipt('SHORT14', 6000, 'paid', firstAt);
    order('OTHER14', names.b); receipt('OTHER14', 4321.23, '待核对', firstAt, names.b);
    order('HANDLED14', names.b); receipt('HANDLED14', 7654.32, 'paid', firstAt, names.b);
    db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,assignee) VALUES ('HANDLED14','仅经办',1,?)").run(names.a);
    order('DETAIL14'); receipt('DETAIL14', 0.29, 'paid', firstAt);
    receipt('DETAIL14', 100, '未到账', secondAt); receipt('DETAIL14', 200, '待核对', secondAt, names.b, 'THB');
    receipt('DETAIL14', 9999, 'paid', secondAt, names.admin, 'CNY', 'expense');
    for (const [id, status] of [['WEB14', 'unpaid'], ['WEBPAID14', 'paid']]) {
      order(id, names.a, 'storefront');
      db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,internal_order_id,payload) VALUES (?,?,1,?,'{}')").run(id, 'SRC-' + id, id);
      db.prepare(`INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload)
        VALUES (?,'fixture','storefront','THB',1,1000000,150000,850000,'{}',?,'{}')`).run('SRC-' + id, JSON.stringify({ totalCents: 1000000, discountCents: 150000, billingStatus: status, secret: '不要返回网站原始财务JSON' }));
    }
    let data = await read(), partial = data.estimates.find(r => r.order_id === 'PAID14');
    assert.equal(partial.payment_state, 'pending'); assert.deepEqual([partial.received_cents, partial.estimated_cents], [600000, 50000]);
    assert.deepEqual(partial.payments.receipts.map(r => [r.id, r.amount_cents, r.currency, r.status, r.created_by, r.created_at, r.verify_at]), [
      [receipts.PAID14[0], 600000, 'CNY', 'paid', names.a, firstAt, '2026-12-02T01:00:00Z'],
      [receipts.PAID14[1], 400000, 'CNY', '待核对', names.a, secondAt, null],
    ]);
    assert.deepEqual(await read('a', '?order_id=PAID14'), partial.payments);
    pass('01 6000已到账+4000待核对，金额/币种/录入人/录入及核对时间逐项正确，状态为有收款等老板核对');
    await verifyReceipt('a', 'PAID14', receipts.PAID14[1], 'arrived', 403);
    await verifyReceipt('admin', 'PAID14', receipts.PAID14[1], 'arrived');
    // 不手动调用成交检查：必须由真实管理员核对接口触发，员工只做刷新读取。
    data = await read();
    assert(!data.estimates.some(r => r.order_id === 'PAID14'));
    const closed = ledger(data).find(r => r.order_id === 'PAID14'); assert(closed);
    assert.equal(closed.commission_cents, 50000); assert.equal(closed.payments.deal_at, '2026-12-01T03:00:00.000Z');
    assert.deepEqual(closed.payments.receipts.map(r => [r.status, r.matches_deal_time]), [['paid', false], ['paid', true]]);
    assert.equal(closed.payments.receipts[1].verify_at, db.prepare('SELECT verify_at FROM finances WHERE id=?').get(receipts.PAID14[1]).verify_at);
    assert.deepEqual(await read('a', '?order_id=PAID14'), closed.payments);
    assert.deepEqual(ledger(data).find(r => r.order_id === 'SAME-TIME14').payments.receipts.map(r => r.matches_deal_time), [false, true, false], '同一秒三笔收款仅标出首次收齐的第二笔');
    const original = db.prepare("SELECT * FROM commission_records WHERE order_id='PAID14'").all();
    await verifyReceipt('admin', 'PAID14', receipts.PAID14[1], 'arrived');
    assert.deepEqual(db.prepare("SELECT * FROM commission_records WHERE order_id='PAID14'").all(), original, '重复核对不重复生成或改动原返佣');
    pass('02 老板真实核对后仅刷新就进入已成交；成交时间对应第二笔录入时间；同秒定位准确，重复核对幂等，员工仍不能核对');
    await verifyReceipt('admin', 'REJECT14', receipts.REJECT14[0], 'not_arrived');
    data = await read();
    assert.equal(data.estimates.find(r => r.order_id === 'NONE14').payment_state, 'none');
    assert.equal(data.estimates.find(r => r.order_id === 'SHORT14').payment_state, 'partial');
    const rejected = data.estimates.find(r => r.order_id === 'REJECT14'); assert.equal(rejected.payment_state, 'partial'); assert.equal(rejected.payments.receipts[0].status, '未到账'); assert(rejected.payments.receipts[0].verify_at);
    const details = data.estimates.find(r => r.order_id === 'DETAIL14'); assert.equal(details.received_cents, 29); assert.equal(details.payments.receipts.length, 3);
    assert.deepEqual(details.payments.receipts.map(r => r.amount_cents), [29, 10000, 20000]); assert.equal(details.payment_state, 'pending');
    for (const r of details.payments.receipts) assert.deepEqual(Object.keys(r).sort(), ['id','currency','status','created_by','created_at','verify_at','amount_cents','matches_deal_time'].sort());
    pass('03 无收款/已核对未收齐/未到账/异币种/分币精度覆盖，只含收入且保留每笔真实币种');
    const web = data.estimates.find(r => r.order_id === 'WEB14'); assert.equal(web.payment_state, 'storefront_unpaid');
    assert.deepEqual(web.payments.bill, { currency: 'THB', total_cents: 1000000, discount_cents: 150000, net_cents: 850000, billing_status: 'unpaid' });
    assert.equal(web.total_cents, 850000); assert.equal(web.estimated_cents, 42500);
    const webPaid = ledger(data).find(r => r.order_id === 'WEBPAID14'); assert.equal(webPaid.payments.bill.billing_status, 'paid'); assert(webPaid.payments.deal_at);
    assert(!JSON.stringify(data).includes('不要返回网站原始财务JSON'));
    pass('04 网站未付款显示账单原价、折扣、折后应付及币种；已付网站单保留首次检查成交时间');
    const t = labels.myCommissionLabels;
    for (const v of Object.values(t)) assert(/[\u0e00-\u0e7f].*\/.*[\u4e00-\u9fff]/.test(v), v);
    assert.equal(t.noReceipts, 'ยังไม่มีการบันทึกการชำระเงิน / 还没录收款');
    assert.equal(t.pendingReceipts, 'มีรายการรอหัวหน้าตรวจสอบ / 有收款等老板核对');
    assert.equal(t.partialReceipts, 'ตรวจสอบแล้วแต่ยังเก็บเงินไม่ครบ / 已核对但还没收齐');
    assert.equal(t.storefrontUnpaid, 'ลูกค้ายังไม่ได้ชำระเงินในระบบ / 网站单客户还没付款');
    for (const [state, label] of [['none', t.noReceipts], ['pending', t.pendingReceipts], ['partial', t.partialReceipts], ['storefront_unpaid', t.storefrontUnpaid]]) assert.equal(labels.myCommissionPaymentState(state), label);
    for (const [status, label] of [['paid', t.arrived], ['待核对', t.pendingReceipt], ['未到账', t.notArrived], ['legacy', t.unknown]]) assert.equal(labels.myCommissionReceiptStatus(status), label);
    pass('05 全部文案泰语在前、中文在后，四句当前情况与指定原文一致');
    for (const id of ['OTHER14', 'HANDLED14', 'NOT-EXISTS']) await read('a', '?order_id=' + id, 403);
    await read('b', '?order_id=PAID14', 403); await read('client', '', 403); await read('anonymous', '', 401);
    for (const q of ['?employeeId=' + users.b.id, '?employee_id=' + users.b.id, '?id=' + users.b.id]) assert.deepEqual(await read('a', q), data);
    for (const id of ['OTHER14', 'HANDLED14']) {
      assert(!JSON.stringify(data).includes(id));
      const r = await finances.GET(new NextRequest('http://fixture/api/finances', { headers: { Authorization: 'Bearer ' + tokens.a } }), { params: Promise.resolve({ id }) }); assert.equal(r.status, 403);
    }
    // 仅改临时合成数据：已成交后换负责人时，旧员工保留本人的返佣，但不能再读取付款详情。
    db.prepare("UPDATE orders SET responsible_person=? WHERE id='PAID14'").run(names.b);
    assert(ledger(await read()).find(r => r.order_id === 'PAID14').payments, '旧员工仍是收款人时有钱权限');
    db.prepare("UPDATE finances SET created_by=? WHERE order_id='PAID14'").run(names.b);
    const moved = ledger(await read()).find(r => r.order_id === 'PAID14'); assert.equal(moved.commission_cents, closed.commission_cents); assert.equal(moved.payments, null);
    await read('a', '?order_id=PAID14', 403); await read('b', '?order_id=PAID14', 403);
    db.prepare("UPDATE orders SET responsible_person=? WHERE id='PAID14'").run(names.a);
    db.prepare("UPDATE finances SET created_by=? WHERE order_id='PAID14'").run(names.a);
    db.prepare('INSERT INTO commission_participants VALUES (?,0)').run(users.a.id); assert.deepEqual(await read(), { enabled: false }); await read('a', '?order_id=PAID14', 403);
    db.prepare('UPDATE commission_participants SET enabled=1 WHERE employee_id=?').run(users.a.id);
    assert.deepEqual(Object.keys(route), ['GET']);
    pass('06 甲乙隔离、逐单403、经办无钱权403、换负责人后付款不泄露、参与关闭不返回金额');
    assert.equal(network, 0); await read();
    fs.writeFileSync(path.join(fixture, 'ui-auth.json'), JSON.stringify({ tokens, users, names, receipts, firstAt, secondAt }));
    pass('08 所有付款读取逐表快照不变；原有返佣与工资单计算未改；全程禁止联网');
    console.log(`COMMISSION 14: ${groups} groups passed; ${fixture}`);
  } finally { db.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
