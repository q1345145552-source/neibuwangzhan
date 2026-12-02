/* eslint-disable @typescript-eslint/no-require-imports -- Node 24、Orca、本地临时数据库。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const baseline = process.env.COMMISSION17_BASELINE === '1', output = '/tmp/commission-round17-fix1', port = 3217;
const closedOrder = 'ORD20261012131646712055', estimatedOrder = 'ORD-MRINAVZY-4PQI';
let page;
function command(args) {
  const r = spawnSync(cli, [...args, '--json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 8e6 });
  assert.equal(r.status, 0, r.stdout + r.stderr); const value = JSON.parse(r.stdout); assert(value.ok, r.stdout); return value.result;
}
const browser = (name, args = []) => command([name, '--page', page, ...args]);
const evaluate = expression => JSON.parse(browser('eval', ['--expression', `(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const money = cents => (cents / 100).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const totals = rows => ['CNY', 'THB'].flatMap(currency => {
  const matching = rows.filter(r => r.currency === currency);
  return matching.length ? [money(matching.reduce((sum, r) => sum + r.commission_cents, 0)) + ' ' + currency] : [];
}).join(' · ') || '0.00';
async function main() {
  fs.mkdirSync(output, { recursive: true });
  const result = spawnSync(process.execPath, ['scripts/test-commission-mine.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const fixture = result.stdout.match(/COMMISSION MINE: \d+ groups passed; (\S+)/)[1];
  const auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json')));
  const db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  // Only isolated UI fixtures: keep the original scenarios and add real-length IDs.
  const insert = (table, row) => {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...Object.values(row));
  };
  for (const [id, source] of [[closedOrder, 'FEB-CNY'], [estimatedOrder, 'LOWERCASE-OWNER']]) {
    insert('orders', { ...db.prepare('SELECT * FROM orders WHERE id=?').get(source), id, customer_name: '客户-完整名称悬停可见-' + id });
    const receipt = { ...db.prepare("SELECT * FROM finances WHERE order_id=? AND type='income' LIMIT 1").get(source), order_id: id };
    delete receipt.id;
    insert('finances', receipt);
  }
  const record = { ...db.prepare("SELECT * FROM commission_records WHERE order_id='FEB-CNY'").get(), order_id: closedOrder };
  delete record.id;
  insert('commission_records', record);
  db.close();
  const guard = path.join(fixture, 'deny-network.cjs'); fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_ROUND17_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'mine-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log],
  });
  try {
    for (let i = 0;; i++) {
      if (await new Promise(resolve => http.get(`http://127.0.0.1:${port}/login`, r => { r.resume(); resolve(true); }).on('error', () => resolve(false)))) break;
      if (i > 100 || server.exitCode !== null) throw Error(fs.readFileSync(path.join(fixture, 'server.log'), 'utf8'));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    page = command(['tab', 'create', '--url', `http://127.0.0.1:${port}/login`]).browserPageId;
    browser('snapshot', ['--interactive']);
    evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens.employee)});location.href='/internal/my-commissions'`);
    browser('wait', ['--selector', '[data-estimate-order="PARTIAL"]']);
    const data = evaluate("fetch('/api/internal/my-commissions',{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.json())");
    const metrics = { rows: data.months.reduce((n, m) => n + m.entries.length, 0), estimates: data.estimates.length };
    for (const width of [390, 1440]) {
      browser('viewport', ['--width', String(width), '--height', '900', ...(width < 768 ? ['--mobile'] : [])]);
      evaluate('window.scrollTo(0,0)');
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'), `溢出 ${width}`);
      if (!baseline) {
        for (const id of [closedOrder, estimatedOrder]) {
          const rendered = evaluate(`(()=>{
            const el=Array.from(document.querySelectorAll('[data-order-number]')).find(e=>e.textContent===${JSON.stringify(id)});
            const style=getComputedStyle(el), box=el.getBoundingClientRect();
            const characters=Array.from(el.firstChild.textContent).every((_,i)=>{const range=document.createRange();range.setStart(el.firstChild,i);range.setEnd(el.firstChild,i+1);const r=range.getBoundingClientRect();return r.left>=box.left-1&&r.right<=box.right+1&&r.top>=box.top-1&&r.bottom<=box.bottom+1});
            return {text:el.textContent,whiteSpace:style.whiteSpace,overflow:style.overflow,textOverflow:style.textOverflow,fontSize:style.fontSize,fontFamily:style.fontFamily,characters,visible:el.checkVisibility()};
          })()`);
          assert.equal(rendered.text, id); assert.equal(rendered.whiteSpace, 'normal'); assert.equal(rendered.overflow, 'visible');
          assert.notEqual(rendered.textOverflow, 'ellipsis'); assert.equal(rendered.fontSize, '12px'); assert.match(rendered.fontFamily, /mono/i);
          assert(rendered.characters && rendered.visible, `${width} 订单号每个字符完整可见 ${id}`);
        }
        const badgeColors = evaluate(`Array.from(document.querySelectorAll('[data-tone]')).map(el=>{const probe=document.createElement('span');probe.style.color=el.dataset.tone==='neutral'?'var(--muted-foreground)':'var(--destructive-foreground)';document.body.append(probe);const expected=getComputedStyle(probe).color;probe.remove();return {tone:el.dataset.tone,color:getComputedStyle(el).color,expected,opacity:Array.from(el.querySelectorAll('span')).every(e=>getComputedStyle(e).opacity==='1')}})`);
        for (const badge of badgeColors) {
          assert.equal(badge.color, badge.expected, `${width} ${badge.tone} 前景色`);
          if (badge.tone !== 'neutral') assert(badge.opacity, `${width} 彩色标签双语均不透明白字`);
        }
        assert(evaluate("Array.from(document.querySelectorAll('[data-my-commissions] .truncate')).filter(el=>el.textContent.startsWith('客户-')).every(el=>el.title===el.textContent)"), '客户名悬停显示全文');
      }
      metrics[width] = evaluate("({height:document.documentElement.scrollHeight,contentHeight:document.querySelector('[data-my-commissions]').getBoundingClientRect().height,width:window.innerWidth})");
      const shot = browser('full-screenshot'); assert(shot.path, JSON.stringify(shot));
      const destination = path.join(output, `${baseline ? 'before' : 'after'}-${width}.png`); fs.copyFileSync(shot.path, destination); metrics[width].screenshot = destination;
      if (!baseline && width === 1440) assert.equal(evaluate("getComputedStyle(document.querySelector('[data-closed-table]')).display"), 'table');
    }
    if (!baseline) {
      assert.equal(evaluate("document.querySelector('h1').textContent"), 'ค่าคอมมิชชั่นของฉัน');
      assert.equal(evaluate("document.querySelector('h1 + p').textContent"), '我的返佣');
      const entries = data.months.flatMap(m => m.entries);
      const currentMonth = evaluate("new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit'}).format(new Date()).slice(0,7)");
      const expected = { month: totals(entries.filter(r => r.month === currentMonth)), waiting: totals(entries.filter(r => !r.payroll_status.startsWith('已进'))), estimated: totals(data.estimates.filter(r => r.estimated_cents !== null).map(r => ({ ...r, commission_cents: r.estimated_cents }))) };
      for (const [key, value] of Object.entries(expected)) assert.equal(evaluate(`document.querySelector('[data-summary="${key}"] [data-summary-amount]').textContent`), value, key);
      metrics.summaries = expected;
      assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-month-group]')).map(e=>e.open)"), data.months.map((_, i) => i === 0));
      for (const month of data.months) {
        assert.equal(evaluate(`document.querySelector('[data-month-total="${month.month}"]').textContent`), totals(month.entries));
        evaluate(`document.querySelector('[data-month-group="${month.month}"] > summary').click()`);
        assert.equal(evaluate(`document.querySelector('[data-month-group="${month.month}"]').open`), month !== data.months[0]);
      }
      evaluate("document.querySelector('[data-month-group] > summary').focus()");
      browser('keypress', ['--key', 'Enter']);
      assert(evaluate("document.querySelector('[data-month-group]').open"), '键盘展开月份');
      browser('keypress', ['--key', 'Enter']);
      assert(!evaluate("document.querySelector('[data-month-group]').open"), '键盘收起月份');
      evaluate("document.querySelectorAll('[data-month-group]').forEach(e=>{e.open=true})");
      browser('viewport', ['--width', '390', '--height', '900', '--mobile']);
      metrics.allMonthsHeight = evaluate('document.documentElement.scrollHeight');
      const allMonthsShot = browser('full-screenshot');
      fs.copyFileSync(allMonthsShot.path, path.join(output, 'after-390-all-months.png'));
      for (const row of entries) {
        assert.equal(evaluate(`document.querySelector('[data-ledger-key="${row.key}"] [data-commission-amount]').textContent`), money(row.commission_cents) + ' ' + row.currency);
        if (row.commission_cents < 0) assert(evaluate(`getComputedStyle(document.querySelector('[data-ledger-key="${row.key}"] [data-commission-amount]')).color===getComputedStyle(document.querySelector('[data-tone="destructive"]')).backgroundColor`));
        const statusTone = row.payroll_status.startsWith('已进') ? 'success' : row.payroll_status === '待设汇率' ? 'warning' : 'neutral';
        assert.equal(evaluate(`document.querySelector('[data-ledger-key="${row.key}"] [data-payroll-status]').dataset.tone`), statusTone);
        const typeTone = ({ '扣回': 'destructive', '补回': 'success', '手动调整': 'info' })[row.record_type] || 'neutral';
        assert.equal(evaluate(`document.querySelector('[data-ledger-key="${row.key}"] [data-record-type]').dataset.tone`), typeTone);
      }
      for (const row of data.estimates) {
        assert.equal(evaluate(`Number(document.querySelector('[data-estimate-order="${row.order_id}"] [role="progressbar"]').getAttribute('aria-valuenow'))`), Math.min(100, Math.max(0, row.received_cents / row.total_cents * 100)));
        assert.equal(evaluate(`document.querySelector('[data-estimate-order="${row.order_id}"] [data-payment-state]').dataset.tone`), ({ none: 'neutral', pending: 'warning', partial: 'info', storefront_unpaid: 'warning' })[row.payment_state]);
      }
      assert.equal(evaluate("document.querySelector('[data-estimate-order=PARTIAL] [role=progressbar]').getAttribute('aria-valuenow')"), '60');
      assert.equal(evaluate("document.querySelector('[data-estimate-order=PARTIAL] [data-progress-fill]').style.width"), '60%');
      for (const width of [320, 390, 768, 1440]) {
        browser('viewport', ['--width', String(width), '--height', '900', ...(width < 768 ? ['--mobile'] : [])]);
        evaluate("document.querySelectorAll('[data-payment-details]').forEach(e=>{e.open=true})");
        assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'), `全部展开溢出 ${width}`);
        assert(evaluate("Array.from(document.querySelectorAll('[data-order-number]')).every(el=>{const s=getComputedStyle(el);return el.checkVisibility()&&s.whiteSpace==='normal'&&s.textOverflow!=='ellipsis'&&el.scrollWidth<=el.clientWidth+1})"), `付款记录展开后所有订单号仍完整显示 ${width}`);
      }
      // 2026-12-03 改版前的生产构建：同一合成数据、390×900、付款默认收起。
      // 保留测量基线，使新机器上也能独立运行本测试。
      const beforePath = '/tmp/commission-round17/before-metrics.json';
      const before = fs.existsSync(beforePath) ? JSON.parse(fs.readFileSync(beforePath)) : { rows: 11, estimates: 7, 390: { height: 9344 } };
      assert.equal(before.rows + 1, metrics.rows); assert.equal(before.estimates + 1, metrics.estimates);
      assert(metrics[390].height < before[390].height / 2, '默认页面高度缩短超过一半');
      assert(metrics.allMonthsHeight < before[390].height / 2, '全部月份展开也缩短超过一半');
      metrics.reduction = (1 - metrics[390].height / before[390].height) * 100;
      console.log('PASS 两个真实长度订单号390/1440逐字可见、等宽12px可换行、客户名悬停全文、彩色标签双语白字/浅底深字；标题、三项分币种汇总、月份默认与折叠、组总计、全部金额/标签颜色、60%进度、四种情况颜色、四种宽度全展开无溢出、默认高度减少超过50%');
    }
    fs.writeFileSync(path.join(output, `${baseline ? 'before' : 'after'}-metrics.json`), JSON.stringify(metrics, null, 2));
    console.log(JSON.stringify(metrics, null, 2));
    console.log('COMMISSION 17 UI: ALL PASS');
  } finally {
    try { if (page) command(['tab', 'close', '--page', page]); } finally { server.kill('SIGTERM'); fs.closeSync(log); }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
