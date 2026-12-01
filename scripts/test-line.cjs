#!/usr/bin/env node
// LINE 绑定与推送：真实路由 + 隔离 SQLite fixture；LINE API 全部被拦截，不联网、不碰生产库。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-line-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'line-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename; Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };

// 拦截 LINE API：记录每次调用；lineFail>0 时返回 500
const calls = []; let lineFail = 0;
global.fetch = async (url, init) => {
  if (!String(url).startsWith('https://api.line.me/')) throw Error('NETWORK_DISABLED ' + url);
  calls.push({ path: String(url).split('/').pop(), auth: init.headers.Authorization, body: JSON.parse(init.body) });
  if (lineFail > 0) { lineFail--; return new Response('boom', { status: 500 }); }
  return new Response('{}', { status: 200 });
};

const db = require('../src/lib/db.ts').getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const line = require('../src/lib/line.ts'), push = require('../src/lib/line-push.ts');
const routes = { webhook: require('../src/app/api/external/line/webhook/route.ts'), me: require('../src/app/api/line/me/route.ts'), settings: require('../src/app/api/line/settings/route.ts'), todos: require('../src/app/api/todos/route.ts') };
let groups = 0; const check = async (name, fn) => { await fn(); groups++; console.log('PASS ' + name); };
const at = (date, hhmm) => Date.parse(`${date}T${hhmm}:00+07:00`);       // 曼谷时间 -> 时间戳
const WED = '2026-11-25', SUN = '2026-11-29';

(async () => {
  db.prepare("UPDATE employees SET status='离职'").run();
  const add = (name, role) => Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,\'在职\',0)').run(name, role).lastInsertRowid);
  const ids = { boss: add('线老板', 'admin'), a: add('员工A', 'employee'), b: add('员工B', 'employee'), c: add('员工C', 'employee') };
  const tok = {}; for (const k of Object.keys(ids)) tok[k] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(ids[k]));
  const call = async (route, method, who, body) => {
    const r = await routes[route][method](new NextRequest('http://fixture/api/x', { method, headers: { ...(who ? { Authorization: 'Bearer ' + tok[who] } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: r.status, body: await r.json() };
  };
  const SECRET = 'fixture-channel-secret';
  const hook = async (events, secret = SECRET) => {
    const raw = JSON.stringify({ events });
    const sig = crypto.createHmac('sha256', secret).update(raw).digest('base64');
    const r = await routes.webhook.POST(new NextRequest('http://fixture/api/external/line/webhook', { method: 'POST', headers: { 'x-line-signature': sig, 'Content-Type': 'application/json' }, body: raw }));
    return r.status;
  };
  const msg = (userId, text) => ({ type: 'message', replyToken: 'rt-' + userId, source: { type: 'user', userId }, message: { type: 'text', text } });
  const pushesTo = userId => calls.filter(c => c.path === 'push' && c.body.to === userId);

  await check('未开通前：员工拿不到绑定码，settings 仅管理员，密钥不回传', async () => {
    assert.equal((await call('me', 'GET', 'a')).body.available, false);
    assert.equal((await call('me', 'POST', 'a')).status, 409);
    assert.equal((await call('settings', 'GET', 'a')).status, 403);
    assert.equal((await call('settings', 'PATCH', 'a', { enabled: true })).status, 403);
    assert.equal((await call('settings', 'PATCH', 'boss', { app_url: 'http://x' })).status, 400, '系统网址必须 https');
    assert.equal((await call('settings', 'PATCH', 'boss', { channel_secret: SECRET, access_token: 'fixture-token-1234', oa_id: '@xtest', enabled: true })).status, 200);
    const g = (await call('settings', 'GET', 'boss')).body;
    assert.equal(g.ready, true); assert.equal(g.token_masked, '****1234'); assert.equal(g.webhook_url, 'https://xiangtai.store/api/external/line/webhook');
    assert(!JSON.stringify(g).includes(SECRET) && !JSON.stringify(g).includes('fixture-token-1234'), '不回传明文密钥');
    assert.equal((await call('settings', 'PATCH', 'boss', { channel_secret: '  ', access_token: '' , oa_id: '@xtest'})).status, 200);
    assert.equal(line.lineConfig(db).secret, SECRET, '留空不覆盖');
  });

  await check('webhook：验签；绑定码绑定并回复；其他消息不回复；过期/错误码；取消好友解绑', async () => {
    assert.equal(await hook([msg('U-a', 'hello')], 'wrong-secret'), 401);
    const codeA = (await call('me', 'POST', 'a')).body.code; assert.match(codeA, line.BIND_CODE_RE);
    const before = calls.length;
    assert.equal(await hook([msg('U-a', '你好在吗'), { type: 'follow', replyToken: 'x', source: { type: 'user', userId: 'U-x' } }]), 200);
    assert.equal(calls.length, before, '普通消息、加好友都不回复（可能是客户）');
    assert.equal(await hook([msg('U-a', codeA.toLowerCase())]), 200);
    assert.equal(calls.at(-1).path, 'reply'); assert.match(calls.at(-1).body.messages[0].text, /绑定成功/);
    assert.equal((await call('me', 'GET', 'a')).body.bound, true);
    assert.equal(await hook([msg('U-z', codeA)]), 200); assert.match(calls.at(-1).body.messages[0].text, /已过期/, '用过的码不能再用');
    const codeB = (await call('me', 'POST', 'b')).body.code;
    db.prepare("UPDATE line_bind_codes SET expires_at=datetime('now','-1 minute') WHERE code=?").run(codeB);
    await hook([msg('U-b', codeB)]); assert.equal((await call('me', 'GET', 'b')).body.bound, false, '过期码无效');
    await hook([msg('U-b', (await call('me', 'POST', 'b')).body.code)]); assert.equal((await call('me', 'GET', 'b')).body.bound, true);
    await hook([msg('U-boss', (await call('me', 'POST', 'boss')).body.code)]);
    await hook([msg('U-c', (await call('me', 'POST', 'c')).body.code)]);
    await hook([{ type: 'unfollow', source: { type: 'user', userId: 'U-c' } }]);
    assert.equal((await call('me', 'GET', 'c')).body.bound, false, '取消好友即解绑');
    // 同一个 LINE 号换绑给另一个员工：旧的绑定被替换
    await hook([msg('U-c', (await call('me', 'POST', 'c')).body.code)]);
    assert.equal((await call('me', 'DELETE', 'c')).status, 200); assert.equal((await call('me', 'GET', 'c')).body.bound, false);
  });

  // 业务数据：A 有一个 10 天没动的步骤 + 一条待办；B 什么都没有；C 未绑定
  const bt = db.prepare('SELECT id FROM business_types LIMIT 1').get().id;
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,status,created_at,updated_at) VALUES ('L-1','客户甲',?,'进行中',datetime('now','-10 days'),datetime('now','-10 days'))").run(bt);
  db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,status,assignee,started_at,created_at) VALUES ('L-1','收集资料',1,'进行中','员工A',datetime('now','-10 days'),datetime('now','-10 days'))").run();
  db.prepare("INSERT INTO todos(content,assignee,status,created_by,created_at) VALUES ('给客户回电话','员工A','未完成','线老板',datetime('now','-2 days'))").run();

  await check('早上 08:30（工作日）：老板早报 + 有事的员工早报；没事的不推；同一天不重复；08:29 和周日不推', async () => {
    calls.length = 0;
    await push.runLineTick(db, at(WED, '08:29')); assert.equal(calls.filter(c => c.path === 'push').length, 0);
    await push.runLineTick(db, at(WED, '08:31'));
    assert.equal(pushesTo('U-boss').length, 1); assert.match(pushesTo('U-boss')[0].body.messages[0].text, /老板今日[\s\S]*卡住的事：1 件[\s\S]*xiangtai\.store\/boss-today/);
    const a = pushesTo('U-a'); assert.equal(a.length, 1);
    assert.match(a[0].body.messages[0].text, /员工A[\s\S]*⚠️[\s\S]*收集资料（10 วัน\/天）[\s\S]*给客户回电话/);
    assert.equal(pushesTo('U-b').length, 0, 'B 没事不推');
    assert.equal(a[0].auth, 'Bearer fixture-token-1234');
    await push.runLineTick(db, at(WED, '09:15')); assert.equal(calls.filter(c => c.path === 'push').length, 2, '同一天不重复');
    calls.length = 0;
    await push.runLineTick(db, at(SUN, '08:31')); assert.equal(calls.length, 0, '周日不推');
    await push.runLineTick(db, at('2026-11-26', '12:30')); assert.equal(calls.length, 0, '错过早上时间窗不补发');
  });

  await check('17:30 下班提醒：没交日报/没打卡的推；都做了的不推；请假的不推', async () => {
    calls.length = 0;
    db.prepare("INSERT INTO attendance(employee_name,date,check_in,type) VALUES ('员工B',?,'2026-11-25 01:00:00','正常')").run(WED);
    db.prepare("INSERT INTO work_reports(employee_name,report_date,completed_items,summary,status,submitted_at,created_at) VALUES ('员工B',?,'[\"x\"]','x','已提交',datetime('now'),datetime('now'))").run(WED);
    await push.runLineTick(db, at(WED, '17:31'));
    assert.equal(pushesTo('U-b').length, 0, 'B 都做了');
    assert.match(pushesTo('U-a')[0].body.messages[0].text, /还没打卡[\s\S]*还没交今天的日报[\s\S]*\/work-reports/);
    assert.equal(pushesTo('U-boss').length, 0, '老板不收下班提醒');
    calls.length = 0;
    db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status) VALUES ('员工A','事假','2026-11-26','2026-11-26','已通过')").run();
    await push.runLineTick(db, at('2026-11-26', '17:31')); assert.equal(pushesTo('U-a').length, 0, '请假当天不推');
  });

  await check('派活即时通知：老板派的推；首次开启不补推历史；系统派的、自己派给自己的不推', async () => {
    calls.length = 0;
    assert.equal((await call('todos', 'POST', 'boss', { content: '今天把报价发给客户', assignee: '员工A' })).status, 201);
    await push.runLineTick(db, at(WED, '14:00'));
    const p = pushesTo('U-a'); assert.equal(p.length, 1); assert.match(p[0].body.messages[0].text, /线老板 给你派了待办：\n今天把报价发给客户[\s\S]*\/todos\?todo=\d+/);
    await push.runLineTick(db, at(WED, '14:01')); assert.equal(pushesTo('U-a').length, 1, '不重复');
    // 系统派的补交日报待办：不推
    const t = Number(db.prepare("INSERT INTO todos(content,assignee,status,created_by,source_type,source_id) VALUES ('补交日报','员工A','未完成','系统','work_report','2026-11-24')").run().lastInsertRowid);
    db.prepare("INSERT INTO notifications(type,title,body,recipient,related_id,related_type) VALUES ('待办指派','你有新待办','x','员工A',?,'todo')").run(String(t));
    await push.runLineTick(db, at(WED, '14:02')); assert.equal(pushesTo('U-a').length, 1);
    // 老板给自己建的待办：不推给自己
    assert.equal((await call('todos', 'POST', 'boss', { content: '老板自己的事', assignee: '线老板' })).status, 201);
    await push.runLineTick(db, at(WED, '14:02')); assert.equal(pushesTo('U-boss').length, 0, '自己派给自己不推');
    // 关掉推送期间派的活，重新打开后不补推
    await call('settings', 'PATCH', 'boss', { enabled: false });
    await call('todos', 'POST', 'boss', { content: '关掉期间派的', assignee: '员工A' });
    await push.runLineTick(db, at(WED, '14:03'));
    await call('settings', 'PATCH', 'boss', { enabled: true });
    await push.runLineTick(db, at(WED, '14:04')); assert.equal(pushesTo('U-a').length, 1, '关闭期间的不补推');
  });

  await check('失败：记日志、下一分钟重试、一天最多 3 次；关闭后完全不发；测试消息', async () => {
    calls.length = 0; lineFail = 10;
    const D = '2026-11-27';
    for (const m of ['08:31', '08:32', '08:33', '08:34', '08:35']) await push.runLineTick(db, at(D, m));
    assert.equal(pushesTo('U-a').length, 3, '最多试 3 次');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM line_push_log WHERE ok=0 AND kind='line_staff_morning'").get().n, 3);
    const g = (await call('settings', 'GET', 'boss')).body; assert(g.month.failed >= 3); assert.match(g.last_error.error, /HTTP 500/);
    lineFail = 0; calls.length = 0;
    await call('settings', 'PATCH', 'boss', { enabled: false });
    await push.runLineTick(db, at('2026-11-28', '08:31')); assert.equal(calls.length, 0, '关闭后不发');
    assert.equal((await call('settings', 'POST', 'boss', { action: 'test' })).status, 200);
    assert.match(pushesTo('U-boss')[0].body.messages[0].text, /测试消息/);
    assert.equal((await call('settings', 'POST', 'a', { action: 'test' })).status, 403);
  });

  await check('消息内容：没事时老板也收到“没事”，员工没事返回 null；长列表截断', async () => {
    assert.equal(push.employeeMorningText('X', [], [], 'https://h'), null);
    assert.equal(push.employeeEveningText('X', false, false, 'https://h'), null);
    const many = Array.from({ length: 9 }, (_, i) => ({ content: '待办' + i, days: 1 }));
    const text = push.employeeMorningText('X', [], many, 'https://h');
    assert.match(text, /未完成待办：9/); assert.match(text, /还有 4 条/); assert(!text.includes('待办8'));
  });

  console.log(`LINE: ${groups} groups passed; isolated fixture ${fixture}`);
})().catch(e => { console.error(e); process.exit(1); });
