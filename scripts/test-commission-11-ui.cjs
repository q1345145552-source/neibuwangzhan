/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + Orca，仅本地生产构建与合成数据。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.ORDER_ACCESS_TEST_PORT || 3221), origin = `http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr); const data = JSON.parse(r.stdout); assert(data.ok, r.stdout); return data.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait = selector => browser('wait', ['--selector', selector]);
async function main() {
  const fixtureRun = spawnSync(process.execPath, ['scripts/test-commission-11.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(fixtureRun.status, 0, fixtureRun.stdout + fixtureRun.stderr);
  const fixture = fixtureRun.stdout.match(/COMMISSION 11: \d+ groups passed; (\S+)/)[1];
  const auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json'))), db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  const guard = path.join(fixture, 'deny-network.cjs'); fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_ROUND11_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'round11-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log] });
  const login = (actor, id) => evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens[actor])});location.href=${JSON.stringify('/orders/' + id)}`);
  try {
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise(resolve => http.get(origin + '/login', r => { r.resume(); resolve(true); }).on('error', () => resolve(false)));
      if (ready) break; if (attempt > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId; browser('snapshot', ['--interactive']);
    login('a', auth.orderIds.mine); wait('main dl'); assert(evaluate("document.querySelector('main').textContent.includes('MINE')"));
    login('a', auth.orderIds.private); browser('wait', ['--text', '没有权限查看这张单']);
    assert.equal(evaluate("document.querySelector('main').textContent.trim()"), '没有权限查看这张单返回订单列表');
    assert.equal(evaluate("document.querySelectorAll('main dl,main table,main input,main textarea').length"), 0);
    fs.writeFileSync(path.join(fixture, 'denied-screenshot.json'), JSON.stringify(browser('screenshot')));
    console.log('UI PASS 02：从有权详情切到无关订单，只显示「没有权限查看这张单」和返回按钮，无订单内容。');
    browser('reload'); browser('wait', ['--text', '没有权限查看这张单']);
    const denied = evaluate(`fetch('/api/orders/PRIVATE',{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(async r=>({status:r.status,body:await r.json()}))`);
    assert.deepEqual(denied, { status: 403, body: { error: '没有权限查看这张单' } });
    console.log('UI PASS 02补充：刷新仍无权，浏览器真实HTTP接口403且没有订单字段。');
    login('a', auth.orderIds.handled); wait('main dl'); assert(evaluate("document.querySelector('main').textContent.includes('HANDLED')"));
    console.log('UI PASS 03：已完成第3步的经办人仍能打开订单。');
    login('admin', auth.orderIds.private); wait('main dl'); assert(evaluate("document.querySelector('main').textContent.includes('PRIVATE')"));
    console.log('UI PASS 08：管理员仍能打开同一张订单。');
    console.log('COMMISSION 11 UI: ALL PASS; ' + fixture);
  } finally {
    try { if (page) command(['tab', 'close', '--page', page]); } finally { server.kill('SIGTERM'); db.close(); fs.closeSync(log); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
