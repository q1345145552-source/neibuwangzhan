/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + Orca，仅本地生产构建和临时数据库。 */
// 老板 2026 年 12 月 2 日定的负责人权限；先 next build，再运行本脚本。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.COMMISSION_OWNERS_TEST_PORT || 3218), origin = `http://127.0.0.1:${port}`;
let page, refs = {};
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr); const out = JSON.parse(r.stdout); assert(out.ok, r.stdout); return out.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait = selector => browser('wait', ['--selector', selector]);
function snapshot() { refs = browser('snapshot', ['--selector', 'main']).refs; }
function ref(name, role) { const found = Object.entries(refs).find(([, r]) => r.name === name && r.role === role); assert(found, `${role}: ${name}; ${JSON.stringify(refs)}`); return '@' + found[0]; }
function action(name, role, method, value) { return browser(method, ['--element', ref(name, role), ...(value === undefined ? [] : ['--value', value])]); }
function click(name) { return action(name, 'button', 'click'); }
function select(name, value) { return action(name, 'combobox', 'select', value); }
function fill(name, value, role = 'textbox') { return action(name, role, 'fill', value); }
async function main() {
  const fixtureRun = spawnSync(process.execPath, ['scripts/test-commission-owners.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(fixtureRun.status, 0, fixtureRun.stdout + fixtureRun.stderr);
  const fixture = fixtureRun.stdout.match(/COMMISSION OWNERS: \d+ groups passed; (\S+)/)[1];
  const auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json'))), db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  db.prepare('INSERT INTO storefront_accounts(account_id,group_name,login,created_by) VALUES (?,?,?,?)').run('synthetic-owner-account', '归属隔离客户', 'owners@test.invalid', auth.names.admin);
  db.prepare('UPDATE orders SET responsible_person=? WHERE id=?').run(auth.names.other, auth.orderId);
  const guard = path.join(fixture, 'deny-network.cjs');
  fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_OWNERS_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'owners-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log] });
  const login = (role, url) => { evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens[role])});location.href=${JSON.stringify(url)}`); };
  const row = id => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  try {
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise(resolve => http.get(origin + '/login', r => { r.resume(); resolve(true); }).on('error', () => resolve(false)));
      if (ready) break; if (attempt > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId; browser('snapshot', ['--interactive']);
    login('employee', '/orders/new'); wait('#responsible_person');
    assert.deepEqual(evaluate("({tag:document.querySelector('#responsible_person').tagName,text:document.querySelector('#responsible_person').textContent})"), { tag: 'P', text: auth.names.employee });
    wait('button[type="button"]'); browser('wait', ['--text', '归属隔离客户（owners@test.invalid）']); snapshot();
    click('归属隔离客户（owners@test.invalid）'); select('业务线', '1'); wait('#sub_service_type'); snapshot(); select('子类型', 'company-reg'); fill('金额（人民币）', '100', 'spinbutton');
    // 本地未配置业务系统，建好订单后会提示稍后重推；只在浏览器捕获提示，订单请求仍走真实接口。
    evaluate("window.__ownerAlerts=[];window.alert=message=>window.__ownerAlerts.push(message)"); click('提交订单'); browser('wait', ['--url', '/orders/ORD-']); wait('main dl');
    const employeeOrder = evaluate("location.pathname.split('/').pop()"); assert.equal(row(employeeOrder).responsible_person, auth.names.employee);
    console.log('UI PASS 01：员工建单显示本人纯文字，真实页面提交后负责人是本人。');
    login('admin', '/orders/new'); wait('select#responsible_person'); browser('wait', ['--text', '归属隔离客户（owners@test.invalid）']);
    assert.equal(evaluate("document.querySelector('#responsible_person').value"), auth.names.admin);
    const options = evaluate("Array.from(document.querySelector('#responsible_person').options,o=>o.value)");
    for (const key of ['admin', 'employee', 'other', 'probation', 'pending']) assert(options.includes(auth.names[key]));
    for (const key of ['left', 'suspended', 'client']) assert(!options.includes(auth.names[key]));
    snapshot(); click('归属隔离客户（owners@test.invalid）'); select('业务线', '1'); wait('#sub_service_type'); snapshot(); select('子类型', 'company-reg'); fill('金额（人民币）', '100', 'spinbutton'); select('负责人', '');
    const beforeCreate = db.prepare('SELECT COUNT(*) n FROM orders').get().n; click('提交订单'); browser('wait', ['--text', '请选择负责人']); assert.equal(db.prepare('SELECT COUNT(*) n FROM orders').get().n, beforeCreate);
    snapshot(); select('负责人', auth.names.other); evaluate("window.alert=()=>{}"); click('提交订单'); browser('wait', ['--url', '/orders/ORD-']); wait('main dl');
    const adminOrder = evaluate("location.pathname.split('/').pop()"); assert.equal(row(adminOrder).responsible_person, auth.names.other);
    console.log('UI PASS 03：管理员默认本人；名单正确；清空出现指定提示且未建单，选乙保存成功。');
    login('employee', '/orders/' + auth.orderId); wait('main dl'); snapshot(); click('编辑'); wait('[data-order-owner]');
    assert.equal(evaluate("document.querySelector('[data-order-owner]').textContent"), auth.names.other); assert.equal(evaluate("document.querySelectorAll('select[aria-label=负责人]').length"), 0);
    // 详情旧表单的描述没有 for/id，以真实 textarea 的原生 setter 触发 React 输入。
    evaluate("(()=>{const e=document.querySelector('main textarea[rows=\"2\"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,'页面员工修改描述');e.dispatchEvent(new Event('input',{bubbles:true}));})()");
    snapshot(); click('保存'); wait('main dl'); assert.equal(row(auth.orderId).description, '页面员工修改描述'); assert.equal(row(auth.orderId).responsible_person, auth.names.other);
    console.log('UI PASS 04/06：员工编辑乙的订单，负责人是文字；描述保存成功，负责人仍是乙。');
    login('admin', '/orders/' + auth.orderId); wait('main dl'); snapshot(); click('编辑'); wait('select[aria-label="负责人"]'); snapshot(); select('负责人', '');
    const beforeEdit = row(auth.orderId); click('保存'); browser('wait', ['--text', '请选择负责人']); assert.deepEqual(row(auth.orderId), beforeEdit);
    snapshot(); select('负责人', auth.names.employee); click('保存'); wait('main dl'); assert.equal(row(auth.orderId).responsible_person, auth.names.employee);
    const audit = db.prepare("SELECT * FROM audit_logs WHERE target_id=? AND field_name='responsible_person' ORDER BY id DESC LIMIT 1").get(auth.orderId); assert.equal(audit.old_value, auth.names.other); assert.equal(audit.new_value, auth.names.employee);
    console.log('UI PASS 07：管理员页面改乙为甲成功，操作记录有前后姓名；清空无法保存。');
    // 老板 2026 年 12 月 2 日定：历史无关订单员工不可见，管理员仍显示原姓名。
    login('admin', '/orders/LEGACY-LEFT'); wait('main dl'); snapshot(); click('编辑'); wait('select[aria-label=负责人]'); assert.equal(evaluate("document.querySelector('select[aria-label=负责人]').value"), auth.names.left);
    console.log('UI PASS 08：离职负责人的旧单仍显示原姓名。');
    console.log('COMMISSION OWNERS UI: ALL PASS; ' + fixture);
  } finally {
    try { if (page) command(['tab', 'close', '--page', page]); } finally { server.kill('SIGTERM'); db.close(); fs.closeSync(log); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
