/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 + Orca，仅使用隔离库和127.0.0.1生产服务。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const cli = process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca';
const port = Number(process.env.COMMISSION_OVERVIEW_TEST_PORT || 3214), origin = `http://127.0.0.1:${port}`;
const longOrderIds = ['ORD20261012131646712055', 'ORD-MRINAVZY-4PQI'];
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
// 用较矮的截图视口避开 Orca 超出原生窗口高度时的重影；宽度保持验收值。
function saveFullPage(file) {
  const size = evaluate('({width:innerWidth,height:innerHeight})');
  browser('viewport',['--width',String(size.width),'--height','600']);
  evaluate('window.scrollTo(0,0);new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  fs.copyFileSync(browser('full-screenshot').path,file);
  browser('viewport',['--width',String(size.width),'--height',String(size.height)]);
  evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
}
async function main() {
  const fixtureResult = spawnSync(process.execPath, ['scripts/test-commission-overview.cjs'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(fixtureResult.status, 0, fixtureResult.stdout + fixtureResult.stderr);
  const fixture = fixtureResult.stdout.match(/isolated fixture (\S+)/)[1], auth = JSON.parse(fs.readFileSync(path.join(fixture, 'ui-auth.json'), 'utf8'));
  const db = require('better-sqlite3')(path.join(fixture, 'fixture.db'));
  db.prepare("UPDATE orders SET customer_name='浏览器隔离客户名称很长时应省略并悬停显示全文' WHERE id='CNY'").run();
  db.prepare("UPDATE commission_records SET sub_service_name='浏览器隔离子服务名称很长时应省略并悬停显示全文' WHERE order_id='CNY'").run();
  // 留两条专用于浏览器的待处理，不修改任何真实数据。
  const sample = db.prepare("SELECT * FROM commission_records WHERE order_id='ROLLBACK'").get();
  for (const id of ['UI-ASSIGN', 'UI-DECLINE', ...longOrderIds, ...Array.from({length: 6}, (_, i) => 'UI-COMPACT-' + i)]) {
    db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?,'浏览器隔离客户',1,'',10000,'CNY','进行中')").run(id);
    db.prepare(`INSERT INTO commission_records(order_id,employee_id,employee_name,responsible_person,business_type_id,business_type_name,sub_service_key,sub_service_name,currency,received_cents,rate_units,commission_cents,deal_at,month,status,reason,created_at)
      VALUES (?,NULL,'','',1,?,'','','CNY',1000000,NULL,NULL,?,'2026-12','待处理','负责人为空',?)`).run(id, sample.business_type_name, sample.deal_at, sample.created_at);
  }
  // 仅用于表格排版的隔离夹具：两种长编号同时覆盖待指定、流水和人工核对三张表。
  // 不模拟业务状态流转；实际指定/核对流程仍由下方独立场景验证。
  for (const id of longOrderIds) {
    const original = db.prepare('SELECT id FROM commission_records WHERE order_id=?').get(id).id;
    const requestKey = 'ui-long-order-' + id;
    db.prepare("INSERT INTO commission_manual_operations VALUES (?,'layout-fixture','总览管理员','长编号排版夹具','2026-12-02T00:00:00Z')").run(requestKey);
    db.prepare(`INSERT INTO commission_manual_entries(original_commission_id,order_id,target_key,request_key,employee_id,employee_name,currency,received_cents,rate_units,commission_cents,record_type,month,created_at)
      VALUES (?,?,'layout-fixture',?,?,?,'CNY',1000000,500,50000,'指定返佣','2026-12','2026-12-02T00:00:00Z')`).run(original,id,requestKey,auth.employee.id,auth.employee.name);
    const other = db.prepare("SELECT id,name FROM employees WHERE name='返佣员工乙'").get();
    db.prepare(`INSERT INTO commission_manual_entries(original_commission_id,order_id,target_key,request_key,employee_id,employee_name,currency,received_cents,rate_units,commission_cents,record_type,month,created_at)
      VALUES (?,?,'layout-fixture',?,?,?,'CNY',1000000,500,10000,'手动调整','2026-12','2026-12-02T00:00:00Z')`).run(original,id,requestKey,other.id,other.name);
    db.prepare(`INSERT INTO commission_receipt_reviews(order_id,sequence,currency,previous_received_cents,received_cents,rate_units,suggested_cents,reason,created_at)
      VALUES (?,1,'CNY',1000000,600000,500,-20000,'浏览器长编号人工核对：原来实收发生变化，请结合双方返佣合计核实后填写完整原因并标记已处理。','2026-12-02T00:00:00Z')`).run(id);
  }
  const linkedRecord = db.prepare("SELECT id FROM commission_records WHERE order_id='THB'").get();
  const payslip = db.prepare("INSERT INTO payslips(employee_id,month,status) VALUES (?,'2026-12','待确认')").run(auth.employee.id).lastInsertRowid;
  db.prepare("INSERT INTO commission_payslip_links VALUES (?,?, '2026-12','2026-12',48000,50000,'2026-12-02T00:00:00Z')").run('r:' + linkedRecord.id, payslip);
  const guard = path.join(fixture, 'deny-network.cjs'); fs.writeFileSync(guard, "global.fetch=async()=>{throw Error('NETWORK_DISABLED_ROUND15_UI')};\n");
  const log = fs.openSync(path.join(fixture, 'ui-server.log'), 'w');
  const server = spawn(process.execPath, ['--require', guard, 'node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)], { env: { ...process.env, DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, JWT_SECRET: 'overview-fixture-only', NODE_ENV: 'production', ALLOW_EMPTY_DB: '1', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' }, stdio: ['ignore', log, log] });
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
    setMonth('2026-12'); wait('本月汇率 1 元人民币'); console.log('UI month and summary loaded');
    assert(evaluate("document.querySelector('section[aria-label=关键数字]').innerText.includes('4.8')"));
    setMonth('2027-01'); wait('本月汇率未设置');
    assert(evaluate("document.querySelector('section[aria-label=关键数字]').innerText.includes('待设汇率')"));
    assert(evaluate("Array.from(document.querySelectorAll('section[aria-label=每笔明细] tbody tr')).some(r=>r.cells[4].textContent==='待设汇率'&&r.cells[4].querySelector('span').className.includes('bg-[var(--warning)]'))"));
    assert(evaluate("!!Array.from(document.querySelectorAll('main a')).find(a=>a.textContent==='去设置'&&a.getAttribute('href')==='/internal/commission-settings')"));

    // 跨月流水包含返佣/扣回/补回/手动调整，逐一检查实际语义色和负数。
    const labelCheck = evaluate(`(()=>{
      const rows=Array.from(document.querySelectorAll('section[aria-label=每笔明细] tbody tr'));
      const types=rows.map(r=>r.cells[2].textContent);
      const color=name=>{const e=document.createElement('span');e.style.color='var(--'+name+')';document.body.append(e);const c=getComputedStyle(e).color;e.remove();return c};
      return {types,ok:rows.every(r=>{
        const tone=r.cells[2].textContent==='扣回'?'destructive':r.cells[2].textContent==='手动调整'?'muted':'success';
        const status=r.cells[4].textContent,statusTone=status.startsWith('已进')?'success':status==='待设汇率'?'warning':'muted';
        const amount=r.cells[3];
        return getComputedStyle(r.cells[2].firstElementChild).backgroundColor===color(tone)&&getComputedStyle(r.cells[4].firstElementChild).backgroundColor===color(statusTone)&&getComputedStyle(amount).textAlign==='right'&&(!amount.textContent.startsWith('-')||getComputedStyle(amount).color===color('destructive'));
      })};
    })()`);
    assert(labelCheck.ok);for(const type of ['返佣','扣回','补回','手动调整'])assert(labelCheck.types.includes(type),type);
    console.log('UI round15 PASS: all four ledger types, missing-rate status and negative amount actual computed colors');
    if(process.argv.includes('--labels-only')){
      browser('reload');wait('每月汇总');browser('viewport',['--width','1440','--height','900']);setMonth('2026-12');
      evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      browser('viewport',['--width','1440','--height','900']);
      fs.copyFileSync(browser('screenshot').path,'/tmp/commission-15-1440.png');
      saveFullPage('/tmp/commission-15-fix2-1440-full.png');
      browser('viewport',['--width','900','--height','1000']);
      evaluate("document.querySelector('[aria-label=每笔明细表格]').scrollLeft=0;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
      assert(evaluate("!!document.querySelector('[aria-label=每笔明细表格]').parentElement.querySelector('[data-scroll-hint=right]')"));
      saveFullPage('/tmp/commission-15-fix2-900-full.png');
      evaluate("document.querySelector('[aria-label=每笔明细表格]').scrollLeft=10000;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
      assert(!evaluate("!!document.querySelector('[aria-label=每笔明细表格]').parentElement.querySelector('[data-scroll-hint=right]')"));
      fs.copyFileSync(browser('full-screenshot').path,'/tmp/commission-15-fix2-900-end-full.png');
      browser('viewport',['--width','390','--height','844','--mobile']);evaluate('window.scrollTo(0,0)');
      fs.copyFileSync(browser('screenshot').path,'/tmp/commission-15-390.png');
      console.log('COMMISSION OVERVIEW LABELS: ALL PASS; '+fixture);return;
    }

    // 第15轮：与客户管理的真实标题样式比较，桌面操作在标题右侧。
    browser('viewport', ['--width', '1440', '--height', '1000']);
    const titleStyle = () => evaluate("(()=>{const s=getComputedStyle(document.querySelector('main h1'));return [s.fontFamily,s.fontSize,s.fontWeight,s.letterSpacing]})()");
    const commissionsTitle = titleStyle();
    browser('goto', ['--url', origin + '/customers']); wait('客户管理'); assert.deepEqual(titleStyle(), commissionsTitle);
    browser('goto', ['--url', origin + '/internal/commissions']); wait('每月汇总'); browser('viewport', ['--width', '1440', '--height', '1000']); setMonth('2026-12');
    assert(evaluate("(()=>{const h=document.querySelector('main header'),t=h.querySelector('h1').getBoundingClientRect(),b=Array.from(h.querySelectorAll('button')).find(b=>b.textContent==='立即检查成交').getBoundingClientRect();return b.left>t.right&&Math.abs(b.top-t.top)<15})()"));
    assert(evaluate("Array.from(document.querySelectorAll('main header button')).find(b=>b.textContent==='立即检查成交').className.includes('border-border bg-background')"));
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('main > div section[aria-label]')).map(e=>e.getAttribute('aria-label'))"), ['关键数字', '待处理', '每月汇总', '每笔明细']);
    function checkMetrics() {
      const result = evaluate(`fetch('/api/internal/commissions?month='+document.querySelector('main input[type=month]').value+(document.querySelector('main header select').value?'&employeeId='+document.querySelector('main header select').value:''),{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.json())`);
      const sum = field => result.summary.reduce((n, r) => n + r[field], 0);
      const format = cents => (cents/100).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
      for (const [key, value] of [['cny',sum('cny_cents')],['thb',sum('thb_cents')]]) {
        assert.equal(evaluate(`document.querySelector('[data-metric=${key}]').textContent`),format(value));
        const currency=key.toUpperCase(); assert.equal(value,result.details.filter(d=>d.currency===currency).reduce((n,d)=>n+d.commission_cents,0));
      }
      const converted = result.summary.reduce((n,r)=>n+r.converted_thb_cents+r.thb_cents,0);
      const expected=result.exchange_rate_units===null?'待设汇率':format(converted);
      assert.equal(evaluate("document.querySelector('[data-metric=payable]').textContent"),expected);
      assert.equal(evaluate("document.querySelector('section[aria-label=每月汇总] tfoot td:last-child').textContent"),expected+(result.exchange_rate_units===null?'':' THB'));
      assert.equal(evaluate("parseInt(document.querySelector('[data-metric=pending]').textContent)"),result.pending.length+result.manualReviews.length);
      for(const label of ['要你指定给谁','要你人工核对']) assert(evaluate(`document.querySelector('section[aria-label=待处理]').innerText.includes(${JSON.stringify(label+'（'+(label==='要你指定给谁'?result.pending.length:result.manualReviews.length)+'）')})`));
      return result;
    }
    const ledger = checkMetrics();
    console.log('UI key metrics: '+JSON.stringify({cny:ledger.summary.reduce((n,r)=>n+r.cny_cents,0)/100,thb:ledger.summary.reduce((n,r)=>n+r.thb_cents,0)/100,payable:ledger.summary.reduce((n,r)=>n+r.converted_thb_cents+r.thb_cents,0)/100,pending:ledger.pending.length+ledger.manualReviews.length}));
    evaluate("document.querySelector('[data-metric=pending] button').click()");
    assert(evaluate("document.activeElement===document.querySelector('section[aria-label=待处理]')&&document.activeElement.getBoundingClientRect().top<30"));
    evaluate('window.scrollTo(0,0)');
    assert(!evaluate("Array.from(document.querySelectorAll('main [role=status]')).some(e=>e.textContent.includes('本月汇率未设置'))"));
    assert(evaluate("Array.from(document.querySelectorAll('section[aria-label=待处理] tbody tr')).every(r=>r.getBoundingClientRect().height<65)"));
    assert(evaluate("Array.from(document.querySelectorAll('section[aria-label=待处理] tbody tr')).filter(r=>r.getBoundingClientRect().bottom<=innerHeight).length>=6"));
    // 真实按人筛选后数字仍与接口一致，待处理跨所有人。
    browser('select', ['--element', ref('按人筛选', 'combobox'), '--value', String(auth.employee.id)]); wait('每月汇总'); checkMetrics();
    browser('select', ['--element', ref('按人筛选', 'combobox'), '--value', '']); wait('每月汇总');
    // 四组表格逐一真实移动鼠标，检查固定表头和内容格在普通/悬停时的实际颜色。
    for(const label of ['要你指定给谁表格','要你人工核对表格','每人汇总表格','每笔明细表格']){
      const selector=`[aria-label="${label}"]`;
      assert(evaluate(`(()=>{const c=document.querySelector(${JSON.stringify(selector)}),h=c.querySelector('thead tr');return getComputedStyle(h.cells[0]).position==='sticky'&&getComputedStyle(h.cells[0]).backgroundColor===getComputedStyle(h.cells[1]).backgroundColor})()`),'header background '+label);
      evaluate(`document.querySelector(${JSON.stringify(selector)}).querySelector('tbody tr').scrollIntoView({block:'center'})`);
      browser('mouse',['move','--x','1','--y','1']);
      const normal=evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).querySelector('tbody tr');return {row:getComputedStyle(r).backgroundColor,first:getComputedStyle(r.cells[0]).backgroundColor}})()`);
      assert.equal(normal.first,normal.row,'normal background '+label);
      const point=evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).querySelector('tbody tr').cells[1].getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
      browser('mouse',['move','--x',String(point.x),'--y',String(point.y)]);
      const hover=evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).querySelector('tbody tr');return {hover:r.matches(':hover'),row:getComputedStyle(r).backgroundColor,first:getComputedStyle(r.cells[0]).backgroundColor}})()`);
      assert(hover.hover,'real hover '+label);assert.equal(hover.first,hover.row,'hover background '+label);assert.notEqual(hover.row,normal.row,'hover changes color '+label);
    }
    console.log('UI fix PASS: all four sticky headers match; real mouse hover changes row and sticky cell together');
    evaluate('window.scrollTo(0,0)');browser('mouse',['move','--x','1','--y','1']);
    for (const width of [1440,1280,1024,900,390]) {
      browser('viewport',['--width',String(width),'--height',width===390?'844':'1000',...(width===390?['--mobile']:[])]);
      assert(evaluate('document.documentElement.scrollWidth<=innerWidth'), 'page overflow '+width);
      assert(evaluate("(()=>{const c=document.querySelector('section[aria-label=每笔明细] table').parentElement,t=c.querySelector('table');c.scrollLeft=t.scrollWidth;const last=t.querySelector('thead th:last-child').getBoundingClientRect(),first=t.querySelector('tbody td').getBoundingClientRect(),box=c.getBoundingClientRect();return Math.abs(first.left-box.left)<2&&last.right<=box.right+2&&t.querySelectorAll('thead th').length===12})()"),'table scroll/sticky '+width);
      assert.equal(evaluate("(()=>{const c=document.querySelector('[aria-label=每笔明细表格]');return c.scrollWidth>c.clientWidth})()"),width<1280,'overflow '+width);
      evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert(!evaluate("!!document.querySelector('[aria-label=每笔明细表格]').parentElement.querySelector('[data-scroll-hint=right]')"),'no hint at end '+width);
      evaluate("document.querySelector('[aria-label=每笔明细表格]').scrollLeft=0;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
      assert.equal(evaluate("!!document.querySelector('[aria-label=每笔明细表格]').parentElement.querySelector('[data-scroll-hint=right]')"),width<1280,'hint after reset/resize '+width);
      assert(evaluate("Array.from(document.querySelectorAll('section[aria-label=每笔明细] tbody tr')).every(r=>[3,9,10].every(i=>getComputedStyle(r.cells[i]).textAlign==='right'))"));
      // 三张表均完整显示两个真实长度的编号；检查文字实际范围，不能仅断言textContent。
      for (const label of ['要你指定给谁表格','要你人工核对表格','每笔明细表格']) {
        assert(evaluate(`(()=>{
          const c=document.querySelector('[aria-label="'+${JSON.stringify(label)}+'"]'),box=c.getBoundingClientRect();
          return ${JSON.stringify(longOrderIds)}.every(id=>{
            const links=Array.from(c.querySelectorAll('tbody td:first-child a')).filter(a=>a.textContent===id);
            return links.length>0&&links.every(a=>{
              const style=getComputedStyle(a),range=document.createRange();range.selectNodeContents(a);
              const cell=a.closest('td').getBoundingClientRect();
              return style.fontFamily.includes('mono')&&style.fontSize==='12px'&&style.textOverflow!=='ellipsis'&&a.scrollWidth<=a.clientWidth+1&&
                (()=>{const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');ctx.font=style.font;return a.clientWidth>=ctx.measureText('0'.repeat(23)).width})()&&
                Array.from(range.getClientRects()).every(r=>r.left>=cell.left-1&&r.right<=cell.right+1&&r.left>=box.left-1&&r.right<=box.right+1);
            });
          });
        })()`),'complete long order IDs '+label+' '+width);
      }
      const reviewLayout=evaluate(`(()=>{
        const c=document.querySelector('[aria-label=要你人工核对表格]'),box=c.getBoundingClientRect();
        return {headers:Array.from(c.querySelectorAll('thead th')).map(e=>e.textContent),
          overflow:c.scrollWidth>c.clientWidth,hint:!!c.parentElement.querySelector('[data-scroll-hint=right]'),
          firstThree:Array.from(c.querySelectorAll('tr')).every(r=>Array.from(r.cells).slice(0,3).every(cell=>{const b=cell.getBoundingClientRect();return b.left>=box.left-1&&b.right<=box.right+1})),
          allColumns:Array.from(c.querySelectorAll('tr')).every(r=>Array.from(r.cells).every(cell=>{const b=cell.getBoundingClientRect();return b.left>=box.left-1&&b.right<=box.right+1})),
          buttonFits:Array.from(c.querySelectorAll('tbody button')).every(b=>{const r=b.getBoundingClientRect(),cell=b.closest('td').getBoundingClientRect();return r.left>=cell.left&&r.right<=cell.right&&r.right<=box.right}),
          balances:Array.from(c.querySelectorAll('tbody tr')).every(r=>Array.from(r.cells[3].children).every((e,i,a)=>getComputedStyle(e).display==='block'&&(i===0||e.getBoundingClientRect().top>=a[i-1].getBoundingClientRect().bottom))),
          reasons:Array.from(c.querySelectorAll('tbody tr')).every(r=>{const e=r.cells[7].firstElementChild;return e.title===e.textContent&&getComputedStyle(e).textOverflow==='ellipsis'}),
          longReason:Array.from(c.querySelectorAll('tbody tr')).some(r=>{const e=r.cells[7].firstElementChild;return e.title.includes('浏览器长编号')&&e.scrollWidth>e.clientWidth})};
      })()`);
      assert.deepEqual(reviewLayout.headers,['订单号','建议变动','已处理','每人合计','原来实收','现在实收','客户','原因']);
      assert(reviewLayout.balances&&reviewLayout.reasons&&reviewLayout.longReason,'one balance per line, reason truncation and full hover title '+width);
      if(width===1440)assert(reviewLayout.allColumns&&!reviewLayout.overflow&&!reviewLayout.hint&&reviewLayout.buttonFits,'whole manual review table fits 1440');
      if(width===900){
        assert(reviewLayout.firstThree&&reviewLayout.buttonFits&&reviewLayout.overflow&&reviewLayout.hint,'manual review first three and right fade at 900');
        const reviewHint=evaluate("(()=>{const e=document.querySelector('[aria-label=要你人工核对表格]').parentElement.querySelector('[data-scroll-hint=right]'),s=getComputedStyle(e);return s.backgroundImage.includes('linear-gradient')&&s.pointerEvents==='none'})()");assert(reviewHint);
        evaluate("document.querySelector('[aria-label=要你人工核对表格]').scrollLeft=10000;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert(!evaluate("!!document.querySelector('[aria-label=要你人工核对表格]').parentElement.querySelector('[data-scroll-hint=right]')"),'review hint hidden at end');
        evaluate("document.querySelector('[aria-label=要你人工核对表格]').scrollLeft=0;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert(evaluate("!!document.querySelector('[aria-label=要你人工核对表格]').parentElement.querySelector('[data-scroll-hint=right]')"),'review hint returns at start');
      }
      if(width===900){
        assert.deepEqual(evaluate("Array.from(document.querySelectorAll('section[aria-label=每笔明细] thead th')).map(e=>e.textContent)"),['订单号','拿返佣的人','类型','返佣金额','工资单状态','调整','客户','业务线 · 子服务','币种','实收','比例','成交时间（曼谷）']);
        assert(evaluate("(()=>{const c=document.querySelector('[aria-label=每笔明细表格]'),box=c.getBoundingClientRect();return Array.from(c.querySelectorAll('tr')).every(r=>Array.from(r.cells).slice(0,6).every(cell=>{const b=cell.getBoundingClientRect();return b.left>=box.left-1&&b.right<=box.right+1}))})()"),'first six columns visible at 900');
        assert(evaluate("Array.from(document.querySelectorAll('[aria-label=每笔明细表格] tbody tr')).every(r=>[2,4].every(i=>r.cells[i].firstElementChild.getBoundingClientRect().right<=r.cells[i].getBoundingClientRect().right))"),'badges fit their columns');
        assert(evaluate("(()=>{const s=getComputedStyle(document.querySelector('[aria-label=每笔明细表格]').parentElement.querySelector('[data-scroll-hint=right]'));return s.backgroundImage.includes('linear-gradient')&&s.pointerEvents==='none'})()"));
        saveFullPage('/tmp/commission-15-fix2-900-full.png');
        evaluate("document.querySelector('[aria-label=每笔明细表格]').scrollLeft=10000;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert(!evaluate("!!document.querySelector('[aria-label=每笔明细表格]').parentElement.querySelector('[data-scroll-hint=right]')"));
        fs.copyFileSync(browser('full-screenshot').path,'/tmp/commission-15-fix2-900-end-full.png');
      }
      if(width===1440){
        assert(evaluate("(()=>{const h=document.querySelector('[aria-label=每笔明细表格] thead tr');return [7,11].every(i=>getComputedStyle(h.cells[i]).whiteSpace==='normal')})()"),'reference headers wrap');
        assert(evaluate("(()=>{const c=document.querySelector('[aria-label=每笔明细表格]');return Array.from(c.querySelectorAll('td:nth-child(7) span,td:nth-child(8) span')).every(e=>e.title===e.textContent&&getComputedStyle(e).textOverflow==='ellipsis')})()"));
        assert(evaluate("(()=>{const r=Array.from(document.querySelectorAll('[aria-label=每笔明细表格] tbody tr')).find(r=>r.cells[0].textContent==='CNY');return [6,7].every(i=>{const e=r.cells[i].firstElementChild;return e.scrollWidth>e.clientWidth&&e.title.includes('浏览器隔离')})})()"),'long customer/service clipped with full title');
        saveFullPage('/tmp/commission-15-fix2-1440-full.png');
      }
      if(width===390){
        assert.equal(evaluate("getComputedStyle(document.querySelector('section[aria-label=关键数字] dl')).gridTemplateColumns.split(' ').length"),2);
        assert(evaluate("document.querySelector('main header input').getBoundingClientRect().top>document.querySelector('main h1').getBoundingClientRect().bottom"));
      }
    }
    console.log('UI fix2 PASS: both long IDs fully visible in all three tables at 1440/1280/1024/900/390; manual review column order, per-person lines, full reason title, 1440 complete fit, 900 first three and fade toggle');
    // 类型和状态的每种语义色来自系统变量，负数带负号且右对齐。
    for(const [index,d] of ledger.details.entries()){
      const prefix=`document.querySelectorAll('section[aria-label=每笔明细] tbody tr')[${index}]`;
      const tone=d.record_type==='扣回'?'destructive':d.record_type==='手动调整'?'muted':'success';
      assert(evaluate(`(()=>{const s=${prefix}.cells[2].querySelector('span'),p=document.createElement('span');p.style.color='var(--${tone})';document.body.append(p);const ok=getComputedStyle(s).backgroundColor===getComputedStyle(p).color;p.remove();return ok})()`),d.record_type);
      const statusTone=d.payroll_status.startsWith('已进')?'success':d.payroll_status==='待设汇率'?'warning':'muted';
      assert(evaluate(`${prefix}.cells[4].querySelector('span').className.includes('bg-[var(--${statusTone})]')`));
      if(d.commission_cents<0)assert(evaluate(`${prefix}.cells[3].textContent.startsWith('-')&&${prefix}.cells[3].className.includes('text-[var(--destructive)]')`));
    }
    browser('viewport',['--width','1440','--height','1000']);
    evaluate("document.querySelectorAll('main [role=region]').forEach(e=>e.scrollLeft=0);window.scrollTo(0,0)");
    browser('viewport',['--width','1440','--height','900']);
    fs.copyFileSync(browser('screenshot').path,'/tmp/commission-15-1440.png');
    browser('viewport',['--width','390','--height','844','--mobile']); evaluate('window.scrollTo(0,0)');
    fs.copyFileSync(browser('screenshot').path,'/tmp/commission-15-390.png');
    fs.copyFileSync(browser('full-screenshot').path,'/tmp/commission-15-390-full.png');
    console.log('UI round15 PASS: desktop/client title parity, four metrics, grouping/compact rows, filters, 1440/1280 no overflow; 1024/900/390 scroll and sticky; 900 first six visible and edge hint toggles, type/status/negative colors; /tmp/commission-15-1440.png; /tmp/commission-15-390.png');
    browser('viewport',['--width','1440','--height','1000']);
    // 四类操作均是居中模态框，取消和真正的Escape均关闭且无写入。
    const openRowAction = (section,id,button=0) => evaluate(`Array.from(document.querySelectorAll('section[aria-label=${section}] tbody tr')).find(tr=>tr.querySelector('a').textContent===${JSON.stringify(id)}).querySelectorAll('button')[${button}].click()`);
    function assertModal(){assert(evaluate("(()=>{const d=document.querySelector('dialog'),r=d.getBoundingClientRect();return d.open&&d.matches(':modal')&&Math.abs(r.left+r.width/2-innerWidth/2)<2&&Math.abs(r.top+r.height/2-innerHeight/2)<2&&getComputedStyle(d,'::backdrop').backgroundColor!=='rgba(0, 0, 0, 0)'})()"));}
    const counts=()=>db.prepare('SELECT COUNT(*) AS n FROM commission_manual_operations').get().n;
    for(const [section,id,button] of [['待处理','UI-ASSIGN',0],['待处理','UI-DECLINE',1],['每笔明细','CNY',0],['待处理',ledger.manualReviews[0].order_id,0]]){
      const before=counts();openRowAction(section,id,button); assertModal(); click('取消'); assert(!evaluate('!!document.querySelector("dialog")'));
      openRowAction(section,id,button);assertModal();browser('keypress',['--key','Escape']);assert(!evaluate('!!document.querySelector("dialog")'));assert.equal(counts(),before);
    }
    // 已处理仍必填原因，处理后只追加核对结果，不改返佣账本。
    const review=ledger.manualReviews[0],beforeLedger=db.prepare('SELECT * FROM commission_records ORDER BY id').all();
    openRowAction('待处理',review.order_id);click('确认');assert(evaluate("document.querySelector('dialog textarea').validity.valueMissing"));
    fill('原因（必填）','浏览器人工核对完成');click('确认');wait('已标记处理完成。');
    assert.equal(db.prepare('SELECT reason FROM commission_receipt_review_resolutions WHERE review_id=?').get(review.id).reason,'浏览器人工核对完成');assert.deepEqual(db.prepare('SELECT * FROM commission_records ORDER BY id').all(),beforeLedger);
    console.log('UI round15 PASS: assign/decline/adjust/resolve dialogs, cancel, Escape, native validation and append-only resolve');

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
    // 改给别人仍保留原记录，以一负一正两笔手动调整转移归属。
    openRowAction('每笔明细','CNY');
    browser('select',['--element',ref('调整方式','combobox'),'--value','transfer']);
    browser('select',['--element',ref('拿返佣的人','combobox'),'--value',String(auth.employee.id)]);
    fill('原因（必填）','浏览器转移归属');click('确认');wait('还是原来的人，不需要调整');
    const other=db.prepare("SELECT id FROM employees WHERE name='返佣员工乙'").get().id;
    browser('select',['--element',ref('拿返佣的人','combobox'),'--value',String(other)]);click('确认');wait('已保存，计入当前月份');
    const transfer=db.prepare("SELECT employee_id,commission_cents FROM commission_manual_entries WHERE order_id='CNY' ORDER BY id DESC LIMIT 2").all();
    assert.deepEqual(transfer.map(r=>r.commission_cents).sort((a,b)=>a-b),[-35000,35000]);
    assert.equal(db.prepare("SELECT commission_cents FROM commission_records WHERE order_id='CNY'").get().commission_cents,50000);
    console.log('UI round15 PASS: transfer same-person validation and two append-only entries');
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
    // 真实点击订单号，仍进入订单详情。
    browser('viewport',['--width','1440','--height','1000']);
    browser('click',['--element',ref('CNY','link')]);browser('wait',['--url','/orders/CNY']);
    browser('goto',['--url',origin+'/internal/commissions']);wait('每月汇总');
    // 空待处理文案（仅清理隔离夹具的未处理状态，不触碰实际数据库）。
    db.prepare("INSERT OR IGNORE INTO commission_manual_operations SELECT 'empty-fixture-'||id,'fixture','总览管理员','隔离空状态','2026-12-03T00:00:00Z' FROM commission_records WHERE status='待处理'").run();
    db.prepare("INSERT OR IGNORE INTO commission_manual_operations SELECT 'empty-review-'||id,'fixture','总览管理员','隔离空状态','2026-12-03T00:00:00Z' FROM commission_receipt_reviews").run();
    db.prepare("INSERT OR IGNORE INTO commission_pending_resolutions SELECT order_id,'不返','empty-fixture-'||id,'隔离空状态','总览管理员','2026-12-03T00:00:00Z' FROM commission_records WHERE status='待处理'").run();
    db.prepare("INSERT OR IGNORE INTO commission_receipt_review_resolutions SELECT id,'empty-review-'||id,'隔离空状态','总览管理员','2026-12-03T00:00:00Z' FROM commission_receipt_reviews").run();
    browser('reload'); wait('没有待处理的单'); assert.equal(evaluate("document.querySelector('[data-metric=pending]').textContent"),'0');
    console.log('UI round15 PASS: no pending empty state');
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
