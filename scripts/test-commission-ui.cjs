/* eslint-disable @typescript-eslint/no-require-imports -- 使用 Node 24 + Orca 对隔离的本地生产构建验收。 */
// 先 next build，再运行本脚本；不使用现有数据库，不连接外部网站。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { createHarness } = require('./test-commission-settings.cjs');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.COMMISSION_TEST_PORT || 3212), origin = `http://127.0.0.1:${port}`;
let page, refs = {}, tree = '', h;
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const output = JSON.parse(r.stdout); assert(output.ok, r.stdout); return output.result;
}
function browser(name, args = []) { return command([name, '--page', page, ...args]); }
function evaluate(expression) {
  const value = browser('eval', ['--expression', `(async () => JSON.stringify({value: await eval(${JSON.stringify(expression)})}))()`]).result;
  return JSON.parse(value).value;
}
function snapshot() { const r = browser('snapshot'); refs = r.refs; tree = r.snapshot; }
function ref(name, role) { const entry = Object.entries(refs).find(([, value]) => value.name === name && value.role === role); assert(entry, `${role}: ${name}`); return '@' + entry[0]; }
function fill(name, value) { browser('fill', ['--element', ref(name, 'textbox'), '--value', value]); }
function click(name, role = 'button') {
  const result = browser('click', ['--element', ref(name, role)]);
  for (const line of result.effects?.page?.lines || []) {
    const match = line.match(/- (textbox|button|switch) "([^"]*)" \[[^\]]*ref=(e\d+)/);
    if (match) refs[match[3]] = { role: match[1], name: match[2] };
  }
  tree += '\n' + (result.effects?.page?.lines || []).join('\n');
  return result;
}
function wait(selector) { browser('wait', ['--selector', selector]); }
function reload() { browser('reload'); wait('input[aria-label="公司注册返佣比例"]'); snapshot(); }
function rateValue(name) { return evaluate(`document.querySelector(${JSON.stringify(`input[aria-label="${name}返佣比例"]`)}).value`); }
function saveRate(name, value) {
  fill(name + '返佣比例', value);
  const after = tree.slice(tree.indexOf(`textbox "${name}返佣比例"`));
  const button = after.match(/button "保存" \[ref=(e\d+)\]/); assert(button, name);
  browser('click', ['--element', '@' + button[1]]);
  return evaluate(`document.querySelector(${JSON.stringify(`input[aria-label="${name}返佣比例"]`)}).closest('tr').innerText`);
}
function settingTables() { return ['commission_rates', 'commission_monthly_rates', 'commission_participants', 'audit_logs'].map(table => h.db.prepare(`SELECT * FROM ${table}`).all()); }
async function main() {
  h = await createHarness();
  const log = fs.openSync(path.join(h.fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, NODE_ENV: 'production' }, stdio: ['ignore', log, log] });
  try {
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise(resolve => { http.get(origin + '/login', response => { response.resume(); resolve(true); }).on('error', () => resolve(false)); });
      if (ready) break;
      if (attempt > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(h.fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId;
    function login(actor) {
      evaluate(`localStorage.setItem('authToken', ${JSON.stringify(h.tokens[actor])}); location.href='/internal/commission-settings'`);
      if (actor === 'admin') wait('input[aria-label="公司注册返佣比例"]');
      else browser('wait', ['--text', '没有权限']);
      snapshot();
    }
    login('admin');
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('main h2')).map(e=>e.textContent)"), ['返佣比例', '每月汇率', '参与返佣']);
    assert(evaluate("!!document.querySelector('nav a[href=\"/internal/commission-settings\"]')"));
    assert.equal(evaluate("Array.from(document.querySelectorAll('main tr')).find(r=>r.querySelector('input[aria-label=\"清关返佣比例\"]')).querySelectorAll('th button').length"), 0);
    console.log('UI PASS 01/03: admin sees three sections and internal menu; no expansion on lines without children.');
    for (const value of ['5', '2.55', '0', '']) {
      const row = saveRate('公司注册', value); assert(row.includes(value === '' ? '未设置' : value === '0' ? '不返佣' : value + '%'));
      reload(); assert.equal(rateValue('公司注册'), value);
    }
    saveRate('公司注册', '5');
    for (const value of ['-1', '100.01', '2.555', '文字', '   ']) {
      const before = settingTables(); assert(saveRate('公司注册', value).includes('比例要填 0 到 100 之间的数字，最多两位小数')); assert.deepEqual(settingTables(), before);
    }
    reload(); assert.equal(rateValue('公司注册'), '5');
    console.log('UI PASS 04/05/06: refreshed 5/2.55/0/blank, exact statuses and invalid input messages.');
    // 第04轮按钮移到总览；继续验证第02轮的真实成交检查、重复检查和失败重试。
    assert(!evaluate("Array.from(document.querySelectorAll('main button')).some(b=>b.textContent==='立即检查成交')"));
    browser('goto', ['--url', origin + '/internal/commissions']); browser('wait', ['--text', '每月汇总']); snapshot();
    const paidAt = new Date(Date.now() - 1000).toISOString();
    for (const [id, owner] of [['UI-DEAL', '返佣员工'], ['UI-PENDING', '']]) {
      h.db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?,'界面隔离客户',1,?,10000,'CNY','进行中')").run(id, owner);
      h.db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,verify_at) VALUES (?,'income',10000,'CNY','paid',?)").run(id, paidAt);
    }
    const originals = () => ['orders', 'finances', 'payslips', 'agent_rebates'].map(t => h.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
    const originalData = originals();
    for (let attempt = 0; attempt < 3; attempt++) {
      click('立即检查成交');
      browser('wait', ['--text', attempt ? '检查完成：新记 0 笔返佣，0 笔待处理' : '检查完成：新记 1 笔返佣，1 笔待处理']);
      snapshot(); assert.deepEqual(originals(), originalData);
    }
    const earned = h.db.prepare("SELECT * FROM commission_records WHERE order_id='UI-DEAL'").get();
    assert.equal(earned.received_cents, 1000000); assert.equal(earned.commission_cents, 50000); assert.equal(earned.employee_name, '返佣员工');
    assert.equal(h.db.prepare("SELECT count(*) n FROM commission_records WHERE order_id IN ('UI-DEAL','UI-PENDING')").get().n, 2);
    evaluate("window.__commissionFetch = window.fetch; window.fetch = (url, options) => String(url).endsWith('/commission-settings/check') ? Promise.resolve(new Response(JSON.stringify({error:'检查失败，请重试'}),{status:500,headers:{'Content-Type':'application/json'}})) : window.__commissionFetch(url, options)");
    click('立即检查成交'); browser('wait', ['--text', '检查失败，请重试']); snapshot();
    evaluate('window.fetch = window.__commissionFetch; delete window.__commissionFetch');
    click('立即检查成交'); browser('wait', ['--text', '检查完成：新记 0 笔返佣，0 笔待处理']); snapshot();
    assert.deepEqual(originals(), originalData);
    console.log('UI ROUND02 PASS: actual check button, 1 commission/1 pending, three clicks dedup, error/retry, original business rows unchanged.');
    browser('goto', ['--url', origin + '/internal/commission-settings']); reload();
    click('展开公司注册子服务');
    const child = evaluate("document.querySelector('main table tbody tr:nth-child(2) input').getAttribute('aria-label').replace(/返佣比例$/, '')");
    saveRate(child, '8'); reload(); click('展开公司注册子服务');
    assert.equal(rateValue(child), '8'); assert.equal(rateValue('公司注册'), '5');
    assert(saveRate(child, '').includes('用业务线比例 5')); reload(); click('展开公司注册子服务');
    assert.equal(rateValue(child), ''); assert(evaluate("document.querySelector('main').innerText").includes('用业务线比例 5'));
    console.log('UI PASS 07: refreshed child 8, parent 5, cleared child inherits 5.');
    // 月份是原生 DateTime 控件，使用原生 setter 派发 input 事件驱动 React。
    const setMonth = month => evaluate(`(() => { const input=document.getElementById('commission-month'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(month)}); input.dispatchEvent(new Event('input',{bubbles:true})); return input.value; })()`);
    setMonth('2026-12');
    for (const value of ['4.8', '4.85']) { fill('1 元人民币 =', value); click('保存汇率'); reload(); assert.deepEqual(evaluate("Array.from(document.querySelector('[aria-labelledby=commission-exchange-title] tbody').rows).map(r=>[r.cells[0].textContent,r.cells[1].textContent])"), [['2026-12', value]]); setMonth('2026-12'); }
    for (const value of ['0', '-1', '文字', '1000.0001', '4.12345']) {
      const before = settingTables(); fill('1 元人民币 =', value); click('保存汇率'); assert(evaluate("document.querySelector('[aria-labelledby=commission-exchange-title]').innerText").includes('汇率要填大于 0、不超过 1000 的数字，最多四位小数')); assert.deepEqual(settingTables(), before);
    }
    setMonth(''); fill('1 元人民币 =', '4.8'); click('保存汇率'); assert(evaluate("document.querySelector('[aria-labelledby=commission-exchange-title]').innerText").includes('请选择有效月份'));
    console.log('UI PASS 08/09: refreshed monthly upsert 4.8 -> 4.85 and exact invalid-rate/month messages.');
    const checked = name => evaluate(`document.querySelector('[role=switch][aria-label="${name}参与返佣"]').getAttribute('aria-checked')`);
    assert.equal(checked('返佣员工'), 'true'); assert.equal(checked('返佣管理员'), 'false');
    assert(!tree.includes('返佣离职参与返佣')); assert(!tree.includes('返佣停薪参与返佣'));
    for (const value of ['false', 'true']) { click('返佣员工参与返佣', 'switch'); reload(); assert.equal(checked('返佣员工'), value); }
    h.add('新返佣员工', 'employee'); h.add('新返佣管理员', 'admin'); reload(); assert.equal(checked('新返佣员工'), 'true'); assert.equal(checked('新返佣管理员'), 'false');
    const beforeLogs = h.db.prepare('SELECT COUNT(*) n FROM audit_logs').get().n;
    saveRate('公司注册', '5'); saveRate('公司注册', '5');
    assert.equal(h.db.prepare('SELECT COUNT(*) n FROM audit_logs').get().n, beforeLogs + 2);
    assert.equal(h.db.prepare("SELECT COUNT(*) n FROM commission_rates WHERE business_type_id=1 AND sub_service_key=''").get().n, 1);
    const logs = h.db.prepare("SELECT * FROM audit_logs WHERE target_type='commission_setting' ORDER BY id").all();
    assert(logs.every(log => log.actor === '返佣管理员' && log.created_at && log.detail && log.field_name && log.old_value && log.new_value));
    console.log('UI PASS 10/11/12/13: persisted toggles, new-account defaults/status filter, duplicate save records twice, full audit fields.');
    browser('goto', ['--url', origin + '/internal/commission-settings']); wait('input[aria-label="公司注册返佣比例"]'); browser('viewport', ['--width', '1440', '--height', '1000']);
    assert.equal(evaluate('window.innerWidth'), 1440);
    console.log('UI desktop screenshot: ' + browser('full-screenshot').path);
    browser('viewport', ['--width', '390', '--height', '844', '--mobile']);
    assert(evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
    console.log('UI mobile screenshot: ' + browser('screenshot').path);
    for (const actor of ['employee', 'client']) {
      login(actor); assert(!evaluate("!!document.querySelector('nav a[href=\"/internal/commission-settings\"]')"));
      assert.equal(evaluate("document.querySelectorAll('main input').length"), 0);
      assert(!evaluate("Array.from(document.querySelectorAll('main button')).some(b=>b.textContent==='立即检查成交')"));
      assert.equal(evaluate("fetch('/api/internal/commission-settings/check',{method:'POST',headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.status)"), 403);
      const before = settingTables();
      const result = evaluate("fetch('/api/internal/commission-settings',{method:'POST',headers:{Authorization:'Bearer '+localStorage.getItem('authToken'),'Content-Type':'application/json'},body:JSON.stringify({kind:'rate',businessTypeId:1,subServiceKey:'',value:'99'})}).then(async r=>({status:r.status,body:await r.json()}))");
      assert.equal(result.status, 403); assert.deepEqual(settingTables(), before);
    }
    evaluate("localStorage.removeItem('authToken'); location.href='/internal/commission-settings'"); browser('wait', ['--url', '/login']);
    const anonymous = evaluate("fetch('/api/internal/commission-settings').then(r=>r.status)"); assert.equal(anonymous, 401);
    assert.equal(evaluate("fetch('/api/internal/commission-settings/check',{method:'POST'}).then(r=>r.status)"), 401);
    console.log('UI PASS 02/03: actual employee/client page denied, menu absent, direct save 403 with no writes; anonymous redirected and API 401.');
    console.log('COMMISSION UI: ALL PASS; local production server + isolated fixture ' + h.fixture);
  } finally {
    if (page) command(['tab', 'close', '--page', page]);
    server.kill('SIGTERM'); h.db.close(); fs.closeSync(log);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
