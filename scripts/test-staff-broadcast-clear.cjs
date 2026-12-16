#!/usr/bin/env node
// 第32轮：全员通知有人处理后自动消掉。真路由 + 临时 SQLite（/tmp），不碰生产库、不联网。
// 覆盖提示词「验证」8 条 + 领取失败不消通知 + 客户资料通知按「资料审核通过或退回」消。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-staff-broadcast-');
const SECRET = 'staff-broadcast-sync-secret';
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'staff-broadcast-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: SECRET });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename; Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
process.chdir(fixture);
const db = require('../src/lib/db.ts').getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const { subServices } = require('../src/lib/constants.ts');
const syncOrders = require('../src/app/api/sync/orders/route.ts');
const syncDocs = require('../src/app/api/sync/documents/route.ts');
const cancelUnconfirmed = require('../src/app/api/sync/cancel-unconfirmed/route.ts');
const orderRoute = require('../src/app/api/orders/[id]/route.ts');
const confirmRoute = require('../src/app/api/orders/[id]/confirm/route.ts');
const docRoute = require('../src/app/api/orders/[id]/documents/route.ts');
const notifRoute = require('../src/app/api/notifications/route.ts');
const unreadRoute = require('../src/app/api/notifications/unread-count/route.ts');

const CLAIM = '待分类订单待领取', DOCS = '客户提交了资料';
const results = [];
const check = (name, fn) => { fn(); results.push(name); console.log('PASS', name); };

(async () => {
  // 只留本测试的人：三个在职员工 + 一个离职员工 + 一个客户账号
  db.prepare("UPDATE employees SET status='离职'").run();
  const add = (name, role, status = '在职') => db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name, role, status).lastInsertRowid;
  const ids = { 甲: add('测甲', 'employee'), 乙: add('测乙', 'employee'), 丙: add('测丙', 'admin'), 丁: add('测丁', 'employee', '离职'), 戊: add('测客户戊', 'client') };
  const tok = {};
  for (const k of ['甲', '乙', '丙']) tok[k] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(ids[k]));
  const headers = (who) => ({ 'content-type': 'application/json', authorization: `Bearer ${tok[who]}` });
  const total = () => db.prepare('SELECT COUNT(*) n FROM notifications').get().n;
  const counts = [];
  const mark = () => { const n = total(); if (counts.length) assert(n >= counts[counts.length - 1], `通知总数不能减少：${counts[counts.length - 1]} → ${n}`); counts.push(n); };
  mark();

  const sync = async (no, sku) => {
    const r = await syncOrders.POST(new NextRequest('http://fixture.invalid/api/sync/orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ source: 'storefront', source_order_no: no, billing_revision: 1, ordered_at: '2026-12-16T00:00:00.000Z', currency: 'CNY', total_amount: 100, discount: 0,
        customer: { id: 'broadcast-buyer', name: '演练客户', email: 'buyer@example.invalid' }, lines: [{ line_no: 1, sku_code: sku, sku_name: '合成服务', quantity: 1, amount: 100 }] }) }));
    assert.equal(r.status, 200, await r.clone().text());
    return db.prepare('SELECT internal_order_id id FROM sync_inbox WHERE source_order_no=? ORDER BY line_no, copy_no LIMIT 1').get(no).id;
  };
  const patchOrder = (who, id, body) => orderRoute.PATCH(new NextRequest(`http://fixture.invalid/api/orders/${id}`, { method: 'PATCH', headers: headers(who), body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const confirm = async (id) => { const r = await confirmRoute.POST(new NextRequest(`http://fixture.invalid/api/orders/${id}/confirm`, { method: 'POST', headers: headers('丙') }), { params: Promise.resolve({ id }) }); assert.equal(r.status, 200, await r.clone().text()); };
  const unread = async (who) => (await (await unreadRoute.GET(new NextRequest('http://fixture.invalid/api/notifications/unread-count', { headers: headers(who) }))).json()).count;
  const rows = (title, rid) => db.prepare('SELECT * FROM notifications WHERE title=? AND related_id=? ORDER BY recipient, id').all(title, rid);
  const rowOf = (title, rid, who) => db.prepare('SELECT * FROM notifications WHERE title=? AND related_id=? AND recipient=? ORDER BY id').get(title, rid, `测${who}`);
  const target = db.prepare("SELECT id, name FROM business_types WHERE name <> '待分类' ORDER BY id").all().find(b => !(subServices[b.id] || []).length);
  assert(target, '要一条没有具体服务可选的业务线做改派目标');

  // 建单：U1 U2 同时到（第 3 条），U4 给第 2 条，U5 给「领取失败」，U3 给第 5 条（客户取消）；D1 是对上业务线的单，用来送资料
  const U1 = await sync('BC-U1', 'ZZZ-UNKNOWN-1'), U2 = await sync('BC-U2', 'ZZZ-UNKNOWN-2'), U3 = await sync('BC-U3', 'ZZZ-UNKNOWN-3');
  const U4 = await sync('BC-U4', 'ZZZ-UNKNOWN-4'), U5 = await sync('BC-U5', 'ZZZ-UNKNOWN-5'), D1 = await sync('BC-D1', 'COM-001');
  mark();
  // 其他种类的通知：请假、证书快到期、步骤超时（后两种和待分类提醒同一个 type/related_type，related_id 也是同一张单）
  db.prepare("INSERT INTO notifications(type,title,body,recipient,related_id,related_type) VALUES ('leave_requested','请假申请','测乙请假','测甲','1','leave')").run();
  for (const who of ['测甲', '测乙', '测丙']) {
    db.prepare("INSERT INTO notifications(type,title,body,recipient,related_id,related_type) VALUES ('','证书快到期','证书快到期了',?,?,'order')").run(who, U1);
    db.prepare("INSERT INTO notifications(type,title,body,recipient,related_id,related_type) VALUES ('','步骤超时','步骤超时了',?,?,'order')").run(who, D1);
  }
  const others = () => JSON.stringify(db.prepare("SELECT * FROM notifications WHERE title NOT IN (?,?) ORDER BY id").all(CLAIM, DOCS));
  const othersBefore = others();
  mark();

  check('每张待分类单三个在职员工各一条没读通知', () => {
    for (const u of [U1, U2, U3, U4, U5]) {
      const r = rows(CLAIM, u);
      assert.deepEqual(r.map(x => x.recipient), ['测丙', '测乙', '测甲'], u);
      assert(r.every(x => x.is_read === 0));
    }
  });
  check('第6条（发送）：离职员工和客户账号收不到', () => {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notifications WHERE recipient IN ('测丁','测客户戊')").get().n, 0);
  });

  // ── 领取失败（同一事务）：保存进度出错整笔回滚，通知不消 ──
  await confirm(U5);
  db.exec("CREATE TEMP TRIGGER fail_progress BEFORE INSERT ON sync_progress_outbox BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  const failed = await patchOrder('甲', U5, { business_type_id: target.id });
  db.exec('DROP TRIGGER fail_progress');
  check('领取失败：订单没领上，通知一条没消', () => {
    assert.equal(failed.status, 500);
    assert.equal(db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(U5).responsible_person, '');
    assert(rows(CLAIM, U5).every(x => x.is_read === 0 && !x.body.includes('已由')));
  });
  mark();

  // ── 第1、3条：甲改派领取 U1；U2 同时到但没人领 ──
  const bellBefore = { 甲: await unread('甲'), 乙: await unread('乙'), 丙: await unread('丙') };
  await confirm(U1);
  const claimed = await patchOrder('甲', U1, { business_type_id: target.id });
  assert.equal(claimed.status, 200, await claimed.clone().text());
  const bellAfter = { 甲: await unread('甲'), 乙: await unread('乙'), 丙: await unread('丙') };
  check('第1条：甲领了 U1，乙丙那条变已读，内容里有已由测甲领取；三人铃铛各减1', () => {
    assert.equal(db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(U1).responsible_person, '测甲');
    for (const who of ['乙', '丙', '甲']) {
      const r = rowOf(CLAIM, U1, who);
      assert.equal(r.is_read, 1, who);
      assert(r.body.includes('已由测甲领取'), r.body);
    }
    for (const who of ['甲', '乙', '丙']) assert.equal(bellAfter[who], bellBefore[who] - 1, `${who} 铃铛 ${bellBefore[who]} → ${bellAfter[who]}`);
  });
  check('第3条：只消了 U1，同时来的 U2 三条都还没读', () => {
    assert(rows(CLAIM, U2).every(x => x.is_read === 0 && !x.body.includes('已由')));
    assert.equal(rows(CLAIM, U2).length, 3);
  });
  mark();

  // ── 第2条：乙先点了已读，再由管理员丙填负责人=甲（「填负责人」这个领取入口） ──
  const yiRow = rowOf(CLAIM, U4, '乙');
  const r2 = await notifRoute.PATCH(new NextRequest('http://fixture.invalid/api/notifications', { method: 'PATCH', headers: headers('乙'), body: JSON.stringify({ id: yiRow.id }) }));
  assert.equal(r2.status, 200);
  const yiRead = rowOf(CLAIM, U4, '乙');
  assert.equal(yiRead.is_read, 1);
  const fill = await patchOrder('丙', U4, { responsible_person: '测甲' });
  assert.equal(fill.status, 200, await fill.clone().text());
  check('第2条：乙自己先点过已读的那条一个字没变（表里没有已读时间列，整行比对）', () => {
    assert.deepEqual(rowOf(CLAIM, U4, '乙'), yiRead);
    for (const who of ['甲', '丙']) { const r = rowOf(CLAIM, U4, who); assert.equal(r.is_read, 1); assert(r.body.includes('已由测甲领取'), r.body); }
  });
  mark();

  // ── 第4条：U1 领取后又被退回待分类（库里直接改回，系统里没有「退回」按钮），再被乙领一次 ──
  const unclassifiedBt = db.prepare("SELECT id FROM business_types WHERE name='待分类'").get().id;
  const u1Before = JSON.stringify(rows(CLAIM, U1)), totalBefore4 = total();
  db.prepare("UPDATE orders SET responsible_person='', business_type_id=?, sub_service_type='storefront-unclassified' WHERE id=?").run(unclassifiedBt, U1);
  const again = await patchOrder('丙', U1, { responsible_person: '测乙' });
  assert.equal(again.status, 200, await again.clone().text());
  check('第4条：退回待分类再领取，不重新发通知、已读不改回没读、不再追加', () => {
    assert.equal(JSON.stringify(rows(CLAIM, U1)), u1Before);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE title=? AND related_id=?').get(CLAIM, U1).n, 3);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM notifications WHERE title=?').get(CLAIM).n, 15);
    assert(total() >= totalBefore4);
  });
  mark();

  // ── 第5条：客户取消一张还没人领、还没确认的待分类单 ──
  const u3Before = JSON.stringify(rows(CLAIM, U3));
  const cancel = await cancelUnconfirmed.POST(new NextRequest('http://fixture.invalid/api/sync/cancel-unconfirmed', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ source_order_no: 'BC-U3', customer: { name: '演练客户' } }) }));
  assert.equal(cancel.status, 200, await cancel.clone().text());
  check('第5条：客户取消没人领的待分类单，待领取通知原样不动', () => {
    assert.equal(db.prepare('SELECT status FROM orders WHERE id=?').get(U3).status, '客户取消');
    assert.equal(JSON.stringify(rows(CLAIM, U3)), u3Before);
  });
  mark();

  // ── 客户提交了资料：两批，审核第一批的资料只消第一批的通知 ──
  await confirm(D1);
  const sendDocs = async (items) => {
    const r = await syncDocs.POST(new NextRequest('http://fixture.invalid/api/sync/documents', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ source_order_no: 'BC-D1', customer: { name: '演练客户' }, items }) }));
    assert.equal(r.status, 200, await r.clone().text());
  };
  await sendDocs([{ kind: 'submit', submission_id: 'bc-sub-1', name: '护照.txt', type: 'text', text: '护照号 X' }, { kind: 'submit', submission_id: 'bc-sub-2', name: '地址.txt', type: 'text', text: '地址 Y' }]);
  // 第一批挪到一分钟前，模拟第二批是后来另送的
  db.prepare("UPDATE notifications SET created_at=datetime(created_at,'-60 seconds') WHERE title=? AND related_id='BC-D1'").run(DOCS);
  db.prepare("UPDATE documents SET created_at=datetime(created_at,'-60 seconds') WHERE order_id=?").run(D1);
  await sendDocs([{ kind: 'submit', submission_id: 'bc-sub-3', name: '补充.txt', type: 'text', text: '补充 Z' }]);
  mark();
  const docRows = () => db.prepare("SELECT * FROM notifications WHERE title=? AND related_id='BC-D1' ORDER BY id").all(DOCS);
  check('客户资料：两批各三条没读通知，离职和客户账号没有', () => {
    const r = docRows();
    assert.equal(r.length, 6);
    assert(r.every(x => x.is_read === 0 && ['测甲', '测乙', '测丙'].includes(x.recipient)));
  });
  const firstDoc = db.prepare("SELECT d.id FROM documents d JOIN sync_documents sd ON sd.document_id=d.id WHERE sd.submission_id='bc-sub-1'").get().id;
  const review = (who, docId, status) => docRoute.PATCH(new NextRequest(`http://fixture.invalid/api/orders/${D1}/documents`, { method: 'PATCH', headers: headers(who), body: JSON.stringify({ document_id: docId, status }) }), { params: Promise.resolve({ id: D1 }) });
  const rv = await review('丙', firstDoc, '已审核');
  assert.equal(rv.status, 200, await rv.clone().text());
  check('客户资料：丙审核了第一批的资料，第一批三条变已读并写上已由测丙处理，第二批三条还没读', () => {
    const r = docRows();
    for (const x of r.slice(0, 3)) { assert.equal(x.is_read, 1); assert(x.body.includes('已由测丙处理'), x.body); }
    for (const x of r.slice(3)) { assert.equal(x.is_read, 0); assert(!x.body.includes('已由')); }
  });
  const thirdDoc = db.prepare("SELECT d.id FROM documents d JOIN sync_documents sd ON sd.document_id=d.id WHERE sd.submission_id='bc-sub-3'").get().id;
  const rv2 = await review('丙', thirdDoc, '已退回');
  assert.equal(rv2.status, 200, await rv2.clone().text());
  check('客户资料：退回第二批的资料也算处理，第二批变已读；第一批不重复追加', () => {
    const r = docRows();
    assert(r.every(x => x.is_read === 1));
    for (const x of r.slice(0, 3)) assert.equal(x.body.split('已由').length, 2, x.body);
  });
  mark();

  check('第6条：全程离职员工和客户账号一条这类通知都没有', () => {
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notifications WHERE recipient IN ('测丁','测客户戊') AND title IN (?,?)").get(CLAIM, DOCS).n, 0);
  });
  check('第7条：请假、证书快到期、步骤超时（含同一张单上的）一条没变', () => {
    // 期间新发的别种通知（客户站新订单、客户取消了订单、轮到你了）不算「已有的变了」：只比对开始时已有的那些行
    const before = JSON.parse(othersBefore), now = new Map(JSON.parse(others()).map(r => [r.id, r]));
    for (const r of before) assert.deepEqual(now.get(r.id), r, `${r.title} #${r.id}`);
  });
  check('第8条：每一步之后通知总条数都不减少', () => {
    mark();
    for (let i = 1; i < counts.length; i++) assert(counts[i] >= counts[i - 1]);
  });
  console.log(`ALL PASS (${results.length}) counts=${counts.join('→')}`);
  fs.rmSync(fixture, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
