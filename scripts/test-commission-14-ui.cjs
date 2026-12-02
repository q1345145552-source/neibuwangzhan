/* eslint-disable @typescript-eslint/no-require-imports -- Orca、本地生产服务和临时数据库，不访问线上。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.COMMISSION14_TEST_PORT || 3234), origin = `http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr); const data = JSON.parse(r.stdout); assert(data.ok, r.stdout); return data.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(origin + url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } }, r => {
      let data = ''; r.on('data', part => { data += part; }); r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(data) }));
    }); req.on('error', reject); req.end(JSON.stringify(body));
  });
}
async function main() {
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  const result = spawnSync(process.execPath, ['scripts/test-commission-14.cjs'], { encoding: 'utf8', timeout: 60000 }); assert.equal(result.status, 0, result.stdout + result.stderr);
  const fixture = result.stdout.match(/COMMISSION 14: \d+ groups passed; (\S+)/)[1], auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json')));
  const env = { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'round14-fixture', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' };
  const db = require('better-sqlite3')(env.DB_PATH), longId = 'LONG14-' + 'ORDER-'.repeat(20);
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?,?,1,?,12345,'CNY','进行中')").run(longId, 'ลูกค้าชื่อยาว很长的客户名'.repeat(20), auth.names.a);
  db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_by,created_at) VALUES (?,'income',0.29,'CNY','待核对',?,'2026-12-01 01:00:00')").run(longId, 'ผู้บันทึก录入人'.repeat(30));
  const guard = path.join(fixture, 'deny-network.cjs'); fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_ROUND14_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env, stdio: ['ignore', log, log] });
  const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
  const estimate = id => `[data-estimate-order="${id}"]`;
  const open = selector => {
    evaluate(`document.querySelector(${JSON.stringify(selector + ' summary')}).click()`);
    assert(evaluate(`document.querySelector(${JSON.stringify(selector + ' details')}).open`));
  };
  try {
    for (let i = 0;; i++) {
      if (await new Promise(resolve => http.get(origin + '/login', r => { r.resume(); resolve(true); }).on('error', () => resolve(false)))) break;
      if (i > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId; browser('snapshot', ['--interactive']);
    evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens.a)});location.href='/internal/my-commissions'`);
    browser('wait', ['--selector', estimate('PARTIAL14')]); browser('snapshot', ['--interactive']);
    browser('viewport', ['--width', '390', '--height', '844', '--mobile']);
    const selector = estimate('PARTIAL14');
    assert.equal(evaluate(`document.querySelector('${selector} details').open`), false);
    assert(text(selector).includes('มีรายการรอหัวหน้าตรวจสอบ / 有收款等老板核对'));
    open(selector);
    const partial = text(selector);
    for (const value of ['6,000.00', '4,000.00', 'หยวน / 人民币 · CNY', 'รอตรวจสอบ / 待核对', 'ได้รับเงินแล้ว / 已到账', '2026-12-01 08:00', '2026-12-01 10:00', '2026-12-02 08:00', auth.names.a, 'ยังไม่ได้ตรวจสอบ / 尚未核对']) assert(partial.includes(value), value);
    assert.equal(evaluate(`document.querySelectorAll('${selector} [data-receipt-id]').length`), 2);
    evaluate(`document.querySelector('${selector}').scrollIntoView({block:'start'})`);
    fs.writeFileSync(path.join(fixture, 'mobile-screenshot.json'), JSON.stringify(browser('screenshot')));
    console.log('UI PASS 01 手机预计展开显示两笔金额/币种/录入人/状态/曼谷录入及核对时间');
    for (const [id, state] of [['NONE14', 'ยังไม่มีการบันทึกการชำระเงิน / 还没录收款'], ['SHORT14', 'ตรวจสอบแล้วแต่ยังเก็บเงินไม่ครบ / 已核对但还没收齐']]) assert(text(estimate(id)).includes(state));
    open(estimate('REJECT14')); assert(text(estimate('REJECT14')).includes('ยังไม่ได้รับเงิน / 未到账'));
    const webSelector = estimate('WEB14'); assert(text(webSelector).includes('ลูกค้ายังไม่ได้ชำระเงินในระบบ / 网站单客户还没付款')); open(webSelector);
    for (const v of ['ยอดบิลก่อนส่วนลด / 账单金额', 'ส่วนลด / 折扣', '10,000.00', '1,500.00', '8,500.00', 'ยังไม่ได้ชำระเงิน / 未付款', 'บาท / 泰铢 · THB']) assert(text(webSelector).includes(v), v);
    console.log('UI PASS 03–05 无收款、核对未齐、未到账、网站账单折扣及未付款状态全部泰中双语');
    evaluate("document.querySelectorAll('[data-payment-details]').forEach(d=>{d.open=true})");
    assert.equal(evaluate("document.querySelector('[data-my-commissions]').querySelectorAll('input,select,textarea,button,a').length"), 0, '只有原生展开收起，无编辑操作');
    for (const width of [320, 390, 768, 1440]) {
      browser('viewport', ['--width', String(width), '--height', '900', ...(width < 768 ? ['--mobile'] : [])]);
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'), `展开横向溢出 ${width}`);
      evaluate(`document.querySelector('${selector} summary').click()`); assert(!evaluate(`document.querySelector('${selector} details').open`));
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'), `收起横向溢出 ${width}`);
      open(selector);
    }
    // 原生summary支持键盘收起和展开。
    evaluate(`document.querySelector('${selector} summary').focus()`); browser('keypress', ['--key', 'Enter']);
    assert(!evaluate(`document.querySelector('${selector} details').open`)); browser('keypress', ['--key', 'Enter']); assert(evaluate(`document.querySelector('${selector} details').open`));
    console.log('UI PASS 07 320/390/768/1440宽度含超长客户名、订单号、录入人；全部展开无横向滚动，键盘展开收起正常');
    const denied = await post('/api/orders/PARTIAL14/finances/verify', auth.tokens.a, { finance_id: auth.receipts.PARTIAL14[1], action: 'arrived' }); assert.equal(denied.status, 403);
    const verified = await post('/api/orders/PARTIAL14/finances/verify', auth.tokens.admin, { finance_id: auth.receipts.PARTIAL14[1], action: 'arrived' }); assert.equal(verified.status, 200);
    browser('reload'); browser('wait', ['--selector', '[data-ledger-key]']);
    assert.equal(evaluate(`document.querySelectorAll('${selector}').length`), 0);
    evaluate("document.querySelectorAll('[data-month-group]').forEach(d=>{d.open=true})");
    const closedSelector = evaluate("JSON.stringify(Array.from(document.querySelectorAll('[data-ledger-key]')).find(e=>e.textContent.includes('PARTIAL14')).getAttribute('data-ledger-key'))");
    const closed = `[data-ledger-key=${closedSelector}]`; open(closed);
    assert(text(closed + ' [data-deal-at]').includes('2026-12-01 10:00')); assert(text(closed).includes('取收齐款那笔收款的录入时间'));
    assert.equal(evaluate(`document.querySelectorAll('${closed} [data-deal-receipt]').length`), 1);
    assert(text(closed + ' [data-deal-receipt]').includes('本笔录入时间对应成交时间'));
    assert.equal(evaluate(`Array.from(document.querySelectorAll('${closed} [data-receipt-id]')).filter(e=>e.textContent.includes('ได้รับเงินแล้ว / 已到账')).length`), 2);
    console.log('UI PASS 02 老板真实核对后刷新进入已成交；两笔都已到账，第二笔标出录入时间对应成交时间');
    const other = evaluate("fetch('/api/internal/my-commissions?order_id=OTHER14',{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(async r=>({status:r.status,body:await r.json()}))"); assert.equal(other.status, 403);
    assert(!text('[data-my-commissions]').includes('OTHER14'));
    console.log('UI PASS 06 页面看不到乙的付款；浏览器直接接口查询乙单403；员工核对403');
    console.log('COMMISSION 14 UI: ALL PASS; ' + fixture);
  } finally {
    try { if (page) command(['tab', 'close', '--page', page]); } finally { server.kill('SIGTERM'); db.close(); fs.closeSync(log); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
