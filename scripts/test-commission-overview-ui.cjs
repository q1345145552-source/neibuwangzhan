/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + Orca，仅使用隔离库和127.0.0.1生产服务。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.COMMISSION_OVERVIEW_TEST_PORT || 3214), origin = `http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr); const output = JSON.parse(r.stdout); assert(output.ok, r.stdout); return output.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
function evaluate(expression) {
  const value = browser('eval', ['--expression', `(async () => JSON.stringify({value: await eval(${JSON.stringify(expression)})}))()`]).result;
  return JSON.parse(value).value;
}
function ref(name, role) {
  const snapshot = browser('snapshot'), entry = Object.entries(snapshot.refs).find(([, value]) => value.name === name && value.role === role);
  assert(entry, `${role}: ${name}\n${snapshot.snapshot}`); return '@' + entry[0];
}
const click = name => browser('click', ['--element', ref(name, 'button')]);
const fill = (name, value) => browser('fill', ['--element', ref(name, 'textbox'), '--value', value]);
const wait = text => browser('wait', ['--text', text]);
function setMonth(value) {
  evaluate(`(()=>{const el=document.querySelector('main input[type=month]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true})()`);
  wait(value + ' 每月汇总');
}
async function main() {
  const fixtureResult = spawnSync(process.execPath, ['scripts/test-commission-overview.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(fixtureResult.status, 0, fixtureResult.stdout + fixtureResult.stderr);
  const fixture = fixtureResult.stdout.match(/isolated fixture (\S+)/)[1], auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json'), 'utf8'));
  const db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  // 留两条专用于浏览器的待处理，不修改任何真实数据。
  const sample = db.prepare("SELECT * FROM commission_records WHERE order_id='ROLLBACK'").get();
  for (const id of ['UI-ASSIGN', 'UI-DECLINE']) {
    db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?,'浏览器隔离客户',1,'',10000,'CNY','进行中')").run(id);
    db.prepare(`INSERT INTO commission_records(order_id,employee_id,employee_name,responsible_person,business_type_id,business_type_name,sub_service_key,sub_service_name,currency,received_cents,rate_units,commission_cents,deal_at,month,status,reason,created_at)
      VALUES (?,NULL,'','',1,?,'','','CNY',1000000,NULL,NULL,?,'2026-12','待处理','负责人为空',?)`).run(id, sample.business_type_name, sample.deal_at, sample.created_at);
  }
  const log = fs.openSync(path.join(fixture, 'ui-server.log'), 'w');
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'overview-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log] });
  try {
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise(resolve => http.get(origin + '/login', r => { r.resume(); resolve(true); }).on('error', () => resolve(false)));
      if (ready) break; if (attempt > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'ui-server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId;
    const login = actor => { evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens[actor])});location.href='/internal/commissions'`); wait(actor === 'admin' ? '每月汇总' : '没有权限'); };
    login('admin'); console.log('UI admin login passed');
    assert(evaluate("!!document.querySelector('nav a[href=\"/internal/commissions\"]')"));
    assert.equal(evaluate("document.querySelector('main input[type=month]').value"), evaluate("new Date(Date.now()+7*3600000).toISOString().slice(0,7)"));
    for (const text of ['每笔明细', '待处理', '立即检查成交']) assert(evaluate(`document.querySelector('main').innerText.includes(${JSON.stringify(text)})`));
    setMonth('2026-12'); wait('本月已设汇率'); console.log('UI month and summary loaded');
    assert(evaluate("document.querySelector('section[aria-label=每月汇总]').innerText.includes('4.8')"));
    setMonth('2027-01'); wait('本月汇率未设置');
    assert(evaluate("!!Array.from(document.querySelectorAll('main a')).find(a=>a.textContent==='去返佣设置页'&&a.getAttribute('href')==='/internal/commission-settings')"));
    // 对CNY原始返佣点调整，验证空原因和非法金额，确认差额50。
    setMonth('2026-12');
    evaluate("Array.from(document.querySelectorAll('section[aria-label=每笔明细] tbody tr')).find(tr=>tr.querySelector('a').textContent==='CNY').querySelector('button').click()"); wait('本笔当前归属');
    fill('调整后金额（原币种）', '350');
    click('确认'); assert.equal(evaluate("document.querySelector('section[aria-label=返佣处理] textarea').validity.valueMissing"), true);
    fill('原因（必填）', '浏览器更正金额'); fill('调整后金额（原币种）', '文字'); click('确认'); wait('金额必须是数字');
    fill('调整后金额（原币种）', '350'); click('确认'); wait('已保存，计入当前月份');
    assert.equal(db.prepare("SELECT commission_cents FROM commission_records WHERE order_id='CNY'").get().commission_cents, 50000);
    assert.equal(db.prepare("SELECT SUM(commission_cents) AS n FROM commission_manual_entries WHERE order_id='CNY'").get().n, -15000);
    evaluate("Array.from(document.querySelectorAll('section[aria-label=每笔明细] tbody tr')).find(tr=>tr.querySelector('a').textContent==='CNY').querySelector('summary').click()");
    assert(evaluate("document.querySelector('section[aria-label=每笔明细]').innerText.includes('浏览器更正金额')"));
    // 指定5%，下拉里没有关闭或离职员工。
    evaluate("Array.from(document.querySelectorAll('section[aria-label=待处理] tbody tr')).find(tr=>tr.querySelector('a').textContent==='UI-ASSIGN').querySelector('button').click()"); wait('拿返佣的人');
    const options = evaluate("Array.from(document.querySelectorAll('section[aria-label=返佣处理] select option')).map(o=>o.textContent)"); assert(!options.includes('关闭员工')); assert(!options.includes('离职员工'));
    browser('select', ['--element', ref('拿返佣的人', 'combobox'), '--value', String(auth.employee.id)]);
    fill('比例（%）', '5.555'); click('确认'); wait('最多两位小数');
    fill('比例（%）', '5'); click('确认'); wait('已保存，计入当前月份');
    assert.equal(db.prepare("SELECT commission_cents FROM commission_manual_entries WHERE order_id='UI-ASSIGN'").get().commission_cents, 50000);
    assert(!evaluate("Array.from(document.querySelectorAll('section[aria-label=待处理] tbody a')).some(a=>a.textContent==='UI-ASSIGN')"));
    evaluate("Array.from(document.querySelectorAll('section[aria-label=待处理] tbody tr')).find(tr=>tr.querySelector('a').textContent==='UI-DECLINE').querySelectorAll('button')[1].click()"); wait('确认不返');
    click('确认'); assert.equal(evaluate("document.querySelector('section[aria-label=返佣处理] textarea').validity.valueMissing"), true);
    fill('原因（必填）', '浏览器确认不返'); click('确认'); wait('已保存，计入当前月份');
    assert.equal(db.prepare("SELECT reason FROM commission_pending_resolutions WHERE order_id='UI-DECLINE'").get().reason, '浏览器确认不返');
    console.log('UI correction/history, assignment and refusal passed');
    // 真实下载由浏览器确认下载效果，内容一致性由接口测试逐格对照。
    const download = click('导出 Excel'); assert(download.effects?.downloads?.length, JSON.stringify(download));
    browser('viewport', ['--width', '1440', '--height', '1000']); console.log('Desktop screenshot: ' + browser('full-screenshot').path);
    browser('viewport', ['--width', '390', '--height', '844', '--mobile']);
    assert.equal(evaluate('window.innerWidth'), 390);
    assert(evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
    assert(evaluate("document.querySelector('section[aria-label=每笔明细]').getBoundingClientRect().width <= window.innerWidth"));
    assert(evaluate("document.querySelector('section[aria-label=每笔明细] table').scrollWidth > document.querySelector('section[aria-label=每笔明细] table').parentElement.clientWidth"));
    console.log('Mobile screenshot: ' + browser('screenshot').path);
    for (const role of ['employee', 'client']) {
      login(role); assert(!evaluate("!!document.querySelector('nav a[href=\"/internal/commissions\"]')"));
      assert.equal(evaluate("document.querySelectorAll('main input,main select,main textarea').length"), 0);
      assert.equal(evaluate("fetch('/api/internal/commissions',{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.status)"), 403);
    }
    console.log('COMMISSION OVERVIEW UI: ALL PASS; actual admin/employee/client, month/rate, append-only correction/history, assignment/refusal validation, Excel download and responsive layout; isolated fixture ' + fixture);
  } finally {
    if (page) command(['tab', 'close', '--page', page]);
    server.kill('SIGTERM'); db.close(); fs.closeSync(log);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
