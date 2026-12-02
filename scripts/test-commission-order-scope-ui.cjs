/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + Orca，仅本地生产构建和临时 SQLite。 */
// 老板 2026 年 12 月 2 日定：员工全部=可见的全部；管理员仍有全量。
// 先 next build，再运行；与测试数据脚本合起来覆盖第 10 轮的十条验收。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.ORDER_SCOPE_TEST_PORT || 3220), origin = `http://127.0.0.1:${port}`;
let page;
function command(args) {
  const result = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = JSON.parse(result.stdout); assert(out.ok, result.stdout); return out.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait = selector => browser('wait', ['--selector', selector]);
const group = label => `[role="group"][aria-label="${label}"]`;
function click(label, text) {
  const { refs } = browser('snapshot', ['--selector', group(label)]);
  // 页面上方也有「全部」子服务标签；范围切换在它后面，选本次快照中的最后一个同名按钮。
  const entry = Object.entries(refs).findLast(([, ref]) => ref.role === 'button' && (ref.name === text || ref.name.startsWith(text + ' ')));
  assert(entry, JSON.stringify(refs)); browser('click', ['--element', '@' + entry[0]]);
}
const selected = label => evaluate(`document.querySelector(${JSON.stringify(group(label) + ' button[aria-pressed="true"]')})?.textContent.trim()`);
const shownIds = () => evaluate(`Array.from(new Set(Array.from(document.querySelectorAll('main a[href^="/orders/SCOPE-"]'), a=>a.getAttribute('href').split('/').pop()))).sort()`);
const sort = values => [...values].sort();
const scopeText = () => evaluate(`document.querySelector(${JSON.stringify(group('订单范围'))}).nextElementSibling.textContent`);
function mobile(width) {
  browser('viewport', ['--width', String(width), '--height', '844', '--mobile']);
  // 切窄屏时原侧栏有 200ms 收起动画，等它真正退出屏幕后再模拟用户点击。
  evaluate("new Promise((resolve,reject)=>{const deadline=performance.now()+3000;function check(){if(document.querySelector('#sidebar-nav').getBoundingClientRect().right<=0)resolve(true);else if(performance.now()>deadline)reject(Error('手机菜单没有收起'));else requestAnimationFrame(check)}check()})");
}
function assertLayout(label) {
  const result = evaluate(`(()=>{const viewport=document.documentElement.clientWidth;return {width:innerWidth,viewport,scroll:document.documentElement.scrollWidth,overflow:Array.from(document.querySelectorAll('main *')).filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.right>viewport}).map(e=>({tag:e.tagName,class:e.className,width:e.getBoundingClientRect().width,right:e.getBoundingClientRect().right,text:e.textContent.slice(0,80)})).slice(0,20),buttons:Array.from(document.querySelectorAll(${JSON.stringify(group(label) + ' button')}),b=>{const r=b.getBoundingClientRect();return {text:b.textContent,left:r.left,right:r.right,height:r.height,disabled:b.disabled}})}})()`);
  assert(result.scroll <= result.viewport, JSON.stringify(result));
  for (const button of result.buttons) { assert(button.left >= 0 && button.right <= result.viewport, JSON.stringify(result)); assert(button.height >= 36, JSON.stringify(result)); }
  return result;
}
async function main() {
  const run = spawnSync(process.execPath, ['scripts/test-commission-order-scope.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const fixture = run.stdout.match(/ORDER SCOPE: \d+ groups passed; (\S+)/)[1];
  const auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json')));
  const db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  const snapshot = () => ['orders', 'commission_records', 'commission_adjustments', 'commission_manual_entries', 'commission_assigned_adjustments', 'payslips', 'agent_rebates'].map(table => [table, db.prepare('SELECT * FROM ' + table).all()]);
  const before = snapshot();
  const guard = path.join(fixture, 'deny-network.cjs'); fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_ORDER_SCOPE_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'order-scope-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log] });
  const navigate = (role, url, label = '快捷筛选') => {
    evaluate(`(()=>{localStorage.setItem('authToken',${JSON.stringify(auth.tokens[role])});location.href=${JSON.stringify(url)};return true})()`);
    wait(group(label));
    if (label === '快捷筛选') evaluate("new Promise((resolve,reject)=>{const until=performance.now()+5000;function check(){if(!document.querySelector('main').textContent.includes('加载中...'))resolve(true);else if(performance.now()>until)reject(Error('订单加载未完成'));else requestAnimationFrame(check)}check()})");
  };
  const companyOrders = db.prepare('SELECT * FROM orders WHERE business_type_id=?').all(auth.companyId);
  const companyAdminAll = sort(companyOrders.map(order => order.id));
  const companyAll = companyAdminAll.filter(id => auth.allIds.includes(id));
  const companyMine = ['SCOPE-A', 'SCOPE-ACTIVE-MULTI', 'SCOPE-COMPANY-CHANGE', 'SCOPE-DONE', 'SCOPE-MULTI'].sort();
  try {
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise(resolve => http.get(origin + '/login', response => { response.resume(); resolve(true); }).on('error', () => resolve(false)));
      if (ready) break;
      if (attempt > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId; browser('snapshot', ['--interactive']);
    navigate('employee', '/orders');
    assert(selected('快捷筛选').startsWith('我负责的')); assert.deepEqual(shownIds(), auth.mineIds);
    assert(!evaluate(`document.querySelector(${JSON.stringify(group('快捷筛选'))}).textContent.includes('没人负责或已离职')`));
    click('快捷筛选', '全部'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), auth.allIds);
    browser('reload'); wait('main table tbody tr'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), auth.allIds);
    // 从真实订单链接进入详情，再返回，保留显式 all。
    let refs = browser('snapshot', ['--selector', 'main']).refs;
    const orderRef = Object.entries(refs).find(([, ref]) => ref.role === 'link' && ref.name === 'SCOPE-A'); assert(orderRef);
    browser('click', ['--element', '@' + orderRef[0]]); wait('main dl'); browser('back'); wait('main table tbody tr');
    assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), auth.allIds);
    console.log('UI PASS 01/07：员工默认本人；全部可切换、刷新和详情返回保持全部；管理员筛选不可见。');
    navigate('admin', '/orders'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), auth.adminAllIds);
    console.log('UI PASS 02：管理员默认全部。');
    navigate('employee', '/orders?status=' + encodeURIComponent('进行中'));
    assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), sort(db.prepare("SELECT id FROM orders WHERE status='进行中'").all().map(order => order.id).filter(id => auth.allIds.includes(id))));
    navigate('employee', '/orders?biz=' + auth.fdaId); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), ['SCOPE-FDA-A']);
    navigate('employee', '/orders?q=SCOPE-B'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), []);
    navigate('employee', '/orders?quick=unpaid'); assert(selected('快捷筛选').startsWith('办完没收齐')); assert.deepEqual(shownIds(), ['SCOPE-DONE']);
    navigate('employee', '/orders?quick=all'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), auth.allIds);
    console.log('UI PASS 03：状态/业务线/搜索/其他快捷条件按 URL 显示，未叠加本人范围。');
    navigate('other', '/orders'); assert(shownIds().includes('SCOPE-MULTI'));
    navigate('ing', '/orders'); assert.deepEqual(shownIds(), ['SCOPE-ING']);
    console.log('UI PASS 04：多人订单甲乙都能看到；Ing 能看到 ing。');
    navigate('employee', '/company-registration', '订单范围'); assert.equal(selected('订单范围'), '我负责的'); assert.deepEqual(shownIds(), companyMine);
    let stats = scopeText(); assert(stats.includes('总计5单')); assert(stats.includes('进行中 2')); assert(stats.includes('已完成 1')); assert(stats.includes('待处理 2')); assert(stats.includes('¥2,150')); assert(stats.includes('฿300'));
    click('订单范围', '全部'); assert.deepEqual(shownIds(), companyAll); assert(scopeText().includes(`总计${companyAll.length}单`));
    // 子服务标签仍按自身范围统计。
    refs = browser('snapshot', ['--selector', 'main']).refs;
    const changeRef = Object.entries(refs).find(([, ref]) => ref.role === 'button' && ref.name === '公司变更'); assert(changeRef);
    browser('click', ['--element', '@' + changeRef[0]]); wait(group('订单范围')); assert.equal(selected('订单范围'), '我负责的'); assert.deepEqual(shownIds(), ['SCOPE-COMPANY-CHANGE']);
    navigate('admin', '/company-registration', '订单范围'); assert.equal(selected('订单范围'), '全部'); assert.deepEqual(shownIds(), companyAdminAll);
    const lineCases = [
      ['/trademark', ['SCOPE-TM-A'], ['SCOPE-TM-A', 'SCOPE-TM-B']],
      ['/fda-certification', ['SCOPE-FDA-A'], ['SCOPE-FDA-A', 'SCOPE-FDA-B']],
      ...['/tisi', '/dld', '/customs-clearance', '/address-certification', '/mall-store', '/work-visa', '/social-security', '/nbtc'].map(url => [url, [], []]),
    ];
    for (const [url, mine, all] of lineCases) {
      navigate('employee', url, '订单范围'); assert.equal(selected('订单范围'), '我负责的'); assert.deepEqual(shownIds(), mine);
      click('订单范围', '全部'); assert.equal(selected('订单范围'), '全部'); assert.deepEqual(shownIds(), all.filter(id => auth.allIds.includes(id)));
      navigate('admin', url, '订单范围'); assert.equal(selected('订单范围'), '全部'); assert.deepEqual(shownIds(), all);
    }
    console.log('UI PASS 05：公司注册统计/双币金额与范围同步，子服务正确；共 11 个共用业务线入口员工默认本人、管理员默认全部。');
    navigate('admin', '/orders'); wait(group('快捷筛选') + ' button:not([disabled])');
    click('快捷筛选', '没人负责或已离职'); assert.deepEqual(shownIds(), auth.unownedIds);
    navigate('employee', '/orders?quick=unowned'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), auth.allIds);
    console.log('UI PASS 06/07：管理员筛选结果逐单正确；员工即便输入 unowned URL 也无法激活该筛选。');
    navigate('employee', '/orders/unclassified'); assert.equal(selected('快捷筛选'), '全部'); assert.deepEqual(shownIds(), ['SCOPE-CLAIM', 'SCOPE-CLAIM-OTHER']);
    console.log('UI PASS 08：待分类默认全部待领取订单。');
    for (const width of [320, 390]) {
      navigate('admin', '/orders'); mobile(width);
      assertLayout('快捷筛选'); click('快捷筛选', '没人负责或已离职'); assert.deepEqual(shownIds(), auth.unownedIds); click('快捷筛选', '全部'); assert.deepEqual(shownIds(), auth.adminAllIds);
      fs.writeFileSync(path.join(fixture, `orders-${width}-screenshot.json`), JSON.stringify(browser('screenshot')));
      navigate('employee', '/company-registration', '订单范围'); mobile(width);
      assertLayout('订单范围'); click('订单范围', '全部'); assert.deepEqual(shownIds(), companyAll); click('订单范围', '我负责的'); assert.deepEqual(shownIds(), companyMine);
      fs.writeFileSync(path.join(fixture, `company-${width}-screenshot.json`), JSON.stringify(browser('screenshot')));
    }
    console.log('UI PASS 09：320px 和 390px 下筛选/切换均能点，按钮至少 36px，整页无横向滚动。');
    assert.deepEqual(snapshot(), before, 'UI 读取、切换、刷新及详情返回后原订单、返佣和工资单逐列不变');
    console.log('UI PASS 10：生产构建真实页面验证通过；订单/返佣/工资单/代理返点记录不变。');
    console.log('ORDER SCOPE UI: ALL PASS; ' + fixture);
  } finally {
    try { if (page) command(['tab', 'close', '--page', page]); } finally { server.kill('SIGTERM'); db.close(); fs.closeSync(log); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
