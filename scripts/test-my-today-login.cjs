/* eslint-disable @typescript-eslint/no-require-imports -- 本地 Orca UI 回归；只使用新建的临时测试库。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const bcrypt = require('bcryptjs');

const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = 34000 + process.pid % 1000;
const origin = `http://127.0.0.1:${port}`;
const password = 'Round20-Test-Only!';
let page;

function command(args, input) {
  const result = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', input, timeout: 30000, maxBuffer: 5e6 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const output = JSON.parse(result.stdout);
  assert(output.ok, result.stdout);
  return output.result;
}
const browser = (name, args = [], input) => command([name, '--page', page, ...args], input);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait = selector => browser('wait', ['--selector', selector]);
const pathname = () => evaluate('location.pathname');
const goto = pathname => browser('goto', ['--url', origin + pathname]);

function fill(selector, value) {
  browser('fill', ['--element', selector, '--value-stdin'], value);
}
function submitLogin(email, value = password, remember = false) {
  fill('#email', email);
  fill('#password', value);
  if (remember) browser('click', ['--element', '[role="checkbox"]']);
  browser('click', ['--element', 'button[type="submit"]']);
}
function resetLogin() {
  evaluate("sessionStorage.clear();localStorage.clear();location.href='/login';void 0");
  wait('#email');
}

async function main() {
  // 复用现有合成数据，不读取或复制业务库；该脚本也会先验证「我的今日」接口。
  const fixtureResult = spawnSync(process.execPath, ['scripts/test-my-today.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(fixtureResult.status, 0, fixtureResult.stdout + fixtureResult.stderr);
  const fixture = fixtureResult.stdout.match(/MY TODAY: \d+ groups passed; (\S+)/)[1];
  const auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json')));
  const db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  const emails = {};
  for (const key of ['a', 'boss', 'client', 'empty']) {
    emails[key] = `round20-${key}@example.test`;
    db.prepare('UPDATE employees SET email=?,password=?,must_change_password=? WHERE id=?')
      .run(emails[key], bcrypt.hashSync(key === 'empty' ? '123456' : password, 10), key === 'empty' ? 1 : 0, auth.ids[key]);
  }
  const ordersBefore = JSON.stringify(db.prepare('SELECT * FROM orders ORDER BY id').all());
  const logPath = path.join(fixture, 'round20-ui-server.log');
  const log = fs.openSync(logPath, 'w');
  const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    env: { ...process.env, NODE_ENV: 'production', DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture,
      JWT_SECRET: 'my-today-fixture-only', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' },
    stdio: ['ignore', log, log],
  });
  try {
    for (let attempts = 0; ; attempts++) {
      const ready = await new Promise(resolve => http.get(origin + '/login', response => { response.resume(); resolve(response.statusCode === 200); }).on('error', () => resolve(false)));
      if (ready) break;
      if (attempts > 150 || server.exitCode !== null) throw Error(fs.readFileSync(logPath, 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', origin + '/login']).browserPageId;
    browser('viewport', ['--width', '1440', '--height', '900']);
    browser('snapshot', ['--interactive']);
    wait('#email');

    submitLogin(emails.a);
    wait('[data-my-today]');
    assert.equal(pathname(), '/my-today');
    assert(evaluate("!!sessionStorage.getItem('authToken')&&!localStorage.getItem('authToken')"));
    console.log('PASS 1：员工正确密码登录进入 /my-today（当前会话）。');

    goto('/login'); wait('[data-my-today]');
    assert.equal(pathname(), '/my-today');
    console.log('PASS 4a：已登录员工打开登录页进入 /my-today（当前会话）。');

    // 沿用现有 UI 脚本的 DOM 点击方式，实际触发菜单链接的导航事件。
    evaluate('document.querySelector(\'aside a[href="/"]\').click();void 0');
    wait('main h1');
    assert.equal(pathname(), '/');
    browser('reload'); wait('main h1');
    assert.equal(pathname(), '/');
    assert.equal(evaluate("document.querySelectorAll('[data-my-today]').length"), 0);
    console.log('PASS 7：点击仪表盘菜单和刷新均停在 /，未被弹回。');

    goto('/orders/A-LATE'); wait('main h1');
    assert.equal(pathname(), '/orders/A-LATE');
    assert.equal(evaluate("document.querySelector('main h1').textContent"), 'A-LATE');
    browser('reload'); wait('main h1');
    assert.equal(pathname(), '/orders/A-LATE');
    console.log('PASS 8：地址栏直达订单并刷新，仍显示 A-LATE 订单。');

    resetLogin(); submitLogin(emails.a, password, true); wait('[data-my-today]');
    assert(evaluate("!!localStorage.getItem('authToken')&&!sessionStorage.getItem('authToken')"));
    goto('/login'); wait('[data-my-today]'); assert.equal(pathname(), '/my-today');
    console.log('PASS 1/4b：勾选记住我登录、再打开登录页均进入 /my-today。');

    for (const [key, number] of [['boss', 2], ['client', 3]]) {
      resetLogin(); submitLogin(emails[key]); wait('main h1'); assert.equal(pathname(), '/');
      goto('/login'); wait('main h1'); assert.equal(pathname(), '/');
      if (key === 'client') {
        assert.equal(evaluate('document.querySelectorAll(\'aside a[href="/my-today"]\').length'), 0);
        goto('/my-today'); browser('wait', ['--text', 'ไม่มีสิทธิ์เข้าถึง / 没有权限']);
        assert.equal(evaluate("document.querySelectorAll('[data-my-today]').length"), 0);
        assert.equal(evaluate("fetch('/api/my-today',{headers:{Authorization:'Bearer '+sessionStorage.getItem('authToken')}}).then(r=>r.status)"), 403);
      }
      console.log(`PASS ${number}：${key === 'boss' ? '管理员' : '客户'}登录及已登录打开登录页均进入原入口 /。${key === 'client' ? '无我的今日菜单，直接访问无权限，接口 403。' : ''}`);
    }

    resetLogin(); submitLogin(emails.a, 'Wrong-Password!');
    browser('wait', ['--text', '邮箱或密码错误']);
    assert.equal(pathname(), '/login');
    assert.equal(evaluate("document.querySelector('#login-error').textContent"), '邮箱或密码错误');
    assert(evaluate("!sessionStorage.getItem('authToken')&&!localStorage.getItem('authToken')"));
    console.log('PASS 5：错误密码留在登录页，原提示「邮箱或密码错误」，不保存凭证。');

    resetLogin(); submitLogin(emails.empty, '123456'); wait('#newPwd');
    assert.equal(pathname(), '/login');
    assert(evaluate("!sessionStorage.getItem('authToken')&&!localStorage.getItem('authToken')"));
    assert.equal(evaluate(`fetch('/api/my-today',{headers:{Authorization:'Bearer '+${JSON.stringify(auth.tokens.empty)}}}).then(r=>r.status)`), 401);
    fill('#newPwd', password); fill('#confirmPwd', password);
    browser('click', ['--element', 'button[type="submit"]']);
    wait('#email'); browser('wait', ['--text', '密码已修改，请使用新密码重新登录']);
    assert.equal(pathname(), '/login');
    submitLogin(emails.empty); wait('[data-my-today]'); assert.equal(pathname(), '/my-today');
    console.log('PASS 6：先强制改密，受限账号不能读业务接口；改密后沿用重新登录流程，再进入 /my-today。');

    // 活动会话优先于另一存储中遗留的用户信息。
    evaluate("localStorage.setItem('authToken','stale');localStorage.setItem('currentUser',JSON.stringify({role:'client'}));void 0");
    goto('/login'); wait('[data-my-today]'); assert.equal(pathname(), '/my-today');
    console.log('PASS extra：按活动 token 选取同一存储的角色，旧缓存不干扰员工默认去向。');
    assert.equal(JSON.stringify(db.prepare('SELECT * FROM orders ORDER BY id').all()), ordersBefore);
    console.log('ALL PASS：8 条验收及记住我/缓存边界；合成订单逐列快照不变。测试证据：' + fixture);
  } finally {
    if (page) command(['tab', 'close', '--page', page]);
    server.kill('SIGTERM');
    db.close();
    fs.closeSync(log);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
