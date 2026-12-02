/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + Orca，只访问本地生产构建与合成数据库。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.COMMISSION_CLAIM_TEST_PORT || 3219), origin = `http://127.0.0.1:${port}`;
let page, refs = {};
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 5e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr); const data = JSON.parse(r.stdout); assert(data.ok, r.stdout); return data.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait = selector => browser('wait', ['--selector', selector]);
function snapshot() { refs = browser('snapshot', ['--selector', 'main']).refs; }
function click(name) {
  const found = Object.entries(refs).find(([, r]) => r.name === name && r.role === 'button');
  assert(found, '找不到按钮 ' + name); browser('click', ['--element', '@' + found[0]]);
}
function selectOption(name, value) {
  const found = Object.entries(refs).find(([, r]) => r.role === 'combobox' && r.name === name);
  assert(found, '找不到选项 ' + value); browser('select', ['--element', '@' + found[0], '--value', value]);
}
async function main() {
  const fixtureRun = spawnSync(process.execPath, ['scripts/test-commission-claim.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(fixtureRun.status, 0, fixtureRun.stdout + fixtureRun.stderr);
  const fixture = fixtureRun.stdout.match(/COMMISSION CLAIM: \d+ groups passed; (\S+)/)[1];
  const auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json'))), db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  const guard = path.join(fixture, 'deny-network.cjs'); fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_CLAIM_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'claim-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log] });
  try {
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise(resolve => http.get(origin + '/login', r => { r.resume(); resolve(true); }).on('error', () => resolve(false)));
      if (ready) break; if (attempt > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId; browser('snapshot', ['--interactive']);
    for (const [id, actor, expected] of [['CLAIM-UI-EMPTY', 'a', auth.names.a], ['CLAIM-UI-OWNED', 'a', auth.names.b], ['CLAIM-UI-ADMIN', 'admin', auth.names.admin]]) {
      evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens[actor])});location.href=${JSON.stringify('/orders/' + id)}`);
      wait('main dl'); snapshot(); click('编辑'); wait('[data-order-owner],select[aria-label="负责人"]'); snapshot();
      if (actor === 'a') assert.equal(evaluate("document.querySelectorAll('select[aria-label=负责人]').length"), 0);
      selectOption('业务线', '1'); browser('wait', ['--text', '具体服务']); snapshot();
      if (id === 'CLAIM-UI-EMPTY') {
        click('保存'); browser('wait', ['--text', '改派到「公司注册」要先选具体服务']);
        assert.equal(db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(id).responsible_person, '');
        assert.equal(evaluate("document.querySelectorAll('[role=status]').length"), 0);
        snapshot();
      }
      selectOption('具体服务', 'company-reg');
      // 捕获并接受原有一次确认，真实保存请求不做替换。
      evaluate("window.__claimConfirms=[];window.confirm=message=>{window.__claimConfirms.push(message);return true}"); snapshot(); click('保存');
      // 老板 2026 年 12 月 2 日定：归乙的待分类单改派后，甲无其他关系时立刻失去查看权限。
      if (id === 'CLAIM-UI-OWNED') {
        browser('wait', ['--text', '没有权限查看这张单']);
        assert.equal(evaluate("document.querySelectorAll('main dl').length"), 0);
        assert.equal(db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(id).responsible_person, expected);
        assert.equal(evaluate('window.__claimConfirms.length'), 1);
        console.log('UI PASS CLAIM-UI-OWNED：改派仍保留乙负责人，甲立刻只看到无权限提示。');
        continue;
      }
      wait('[role="status"]'); browser('wait', ['--text', '这张单的负责人是' + expected]); wait('main dl');
      assert.equal(evaluate("document.querySelector('[role=status]').textContent"), '改派成功，这张单的负责人是' + expected);
      assert.equal(db.prepare('SELECT responsible_person FROM orders WHERE id=?').get(id).responsible_person, expected);
      assert.equal(evaluate('window.__claimConfirms.length'), 1); assert.match(evaluate('window.__claimConfirms[0]'), /改派只能做一次/);
      const owner = evaluate("Array.from(document.querySelectorAll('main dt')).find(e=>e.textContent==='负责人')?.nextElementSibling?.textContent"); assert.equal(owner, expected);
      console.log(`UI PASS ${id}：改派后页面负责人及成功提示均为${expected}，保留原确认步骤。`);
    }
    console.log('COMMISSION CLAIM UI: ALL PASS; ' + fixture);
  } finally {
    try { if (page) command(['tab', 'close', '--page', page]); } finally { server.kill('SIGTERM'); db.close(); fs.closeSync(log); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
