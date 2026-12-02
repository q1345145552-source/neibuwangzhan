/* eslint-disable @typescript-eslint/no-require-imports -- Orca；仅本地生产服务及临时数据库。 */
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3216, origin=`http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});
  assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;
}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=text=>browser('wait',['--text',text]);
function login(token) { evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href='/internal/my-commissions'`); }
async function main() {
  const fixtureTest=spawnSync(process.execPath,['scripts/test-commission-mine.cjs'],{encoding:'utf8',timeout:60000});assert.equal(fixtureTest.status,0,fixtureTest.stdout+fixtureTest.stderr);
  const fixture=fixtureTest.stdout.match(/COMMISSION MINE: \d+ groups passed; (\S+)/)[1];
  const auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))), db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
  const longId='LONG-'+('ORDER-'.repeat(20));
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?, ?,1,'MineAlpha',12345,'CNY','进行中')").run(longId,'ลูกค้าทดสอบชื่อยาว'.repeat(20));
  const log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
  const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'mine-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
  try {
    for(let i=0;;i++) {
      if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false))))break;
      if(i>100||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));
      await new Promise(r=>setTimeout(r,100));
    }
    page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
    login(auth.tokens.employee);wait('ค่าคอมมิชชั่นของฉัน');browser('wait',['--selector','[data-estimate-order="PARTIAL"]']);
    evaluate("document.querySelectorAll('[data-month-group]').forEach(d=>{d.open=true})");
    const mainText=evaluate("document.querySelector('main').innerText").replace(/\s+/g,' ');
    for(const text of ['ปิดการขายแล้ว / 已成交','ค่าคอมมิชชั่นที่คาดว่าจะได้รับ / 预计返佣','รวมในสลิปเงินเดือนแล้ว / 已进工资单','รอรวมในสลิปเงินเดือน / 待进工资单','รอกำหนดอัตราแลกเปลี่ยน / 待设汇率','ยังเก็บเงินไม่ครบ / 还没收齐款','เก็บแล้ว / 已收','-200.00','เรียกคืน / 扣回','คืนค่าคอมมิชชั่น / 补回','ปรับด้วยตนเอง / 手动调整'])assert(mainText.includes(text),text);
    for(const secret of ['绝密员工乙','私密管理员','OTHER-SECRET','OTHER-FORECAST'])assert(!mainText.includes(secret),secret);
    assert.equal(evaluate("document.querySelector('[data-my-commissions]').querySelectorAll('input,select,textarea,button,a').length"),0,'页面完全只读');
    const partial=evaluate("document.querySelector('[data-estimate-order=PARTIAL]').innerText");assert(partial.includes('10,000.00'));assert(partial.includes('6,000.00'));assert(partial.includes('500.00'));
    for(const id of ['ZERO','UNSET'])assert.equal(evaluate(`document.querySelector('[data-estimate-order="${id}"] [data-estimated-amount]').textContent`),'ยังไม่ได้กำหนดสัดส่วน / 未设比例');
    for(const id of ['CANCELLED','PAID-NOT-CHECKED','WEB-PAID','OWN-CNY'])assert.equal(evaluate(`document.querySelectorAll('[data-estimate-order="${id}"]').length`),0);
    const data=evaluate("fetch('/api/internal/my-commissions?employeeId='+"+auth.ids.other+",{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.json())");
    for(const month of data.months)for(const row of month.entries){const text=evaluate(`document.querySelector('[data-ledger-key="${row.key}"]').innerText`);assert(text.includes((row.commission_cents/100).toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})));}
    console.log('UI PASS 01–06、08–09：真实页面双语、只读、隔离、预计、逐笔金额与状态。');
    for(const width of [320,390,768,1440]) {
      browser('viewport',['--width',String(width),'--height','900',...(width<768?['--mobile']:[])]);
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'),`横向溢出 ${width}`);
      if(width===390)console.log('Mobile screenshot: '+browser('screenshot').path);
    }
    console.log('UI PASS 11：320 / 390 / 768 / 1440 宽度含超长订单号和客户名，无横向滚动。');
    db.prepare('UPDATE commission_participants SET enabled=0 WHERE employee_id=?').run(auth.ids.employee);
    browser('reload');wait('คุณยังไม่ได้เข้าร่วมระบบค่าคอมมิชชั่น กรุณาติดต่อหัวหน้า / 你还没有参与返佣，请联系老板');
    assert.equal(evaluate("document.querySelector('main').innerText.trim()"),'คุณยังไม่ได้เข้าร่วมระบบค่าคอมมิชชั่น กรุณาติดต่อหัวหน้า / 你还没有参与返佣，请联系老板');
    assert(evaluate("(()=>{const s=getComputedStyle(document.querySelector('[data-commission-disabled]'));return s.display==='flex'&&s.alignItems==='center'&&s.justifyContent==='center'&&s.textAlign==='center'})()"),'关闭提示居中');
    db.prepare('UPDATE commission_participants SET enabled=1 WHERE employee_id=?').run(auth.ids.employee);
    browser('reload');browser('wait',['--selector','[data-estimate-order="PARTIAL"]']);
    console.log('UI PASS 07：关闭只显示一句提示，重开恢复。');
    login(auth.tokens.empty);wait('ยังไม่มีรายการ / 暂无记录');assert.equal(evaluate("document.querySelector('[data-my-commissions]').querySelectorAll('article').length"),0);
    assert.equal(evaluate("document.querySelector('[data-my-commissions]').innerText.split('ยังไม่มีรายการ / 暂无记录').length-1"),2);
    assert(evaluate("Array.from(document.querySelectorAll('[data-my-commissions] section p')).filter(e=>e.textContent==='ยังไม่มีรายการ / 暂无记录').every(e=>getComputedStyle(e).textAlign==='center')"));
    console.log('UI PASS 10：无返佣员工两块为空。');
    login(auth.tokens.admin);wait('ยังไม่มีรายการ / 暂无记录');assert.equal(evaluate("document.querySelectorAll('[data-my-commissions] article').length"),0);
    login(auth.tokens.client);wait('ไม่มีสิทธิ์เข้าถึง / 没有权限');assert.equal(evaluate("document.querySelectorAll('a[href=\"/internal/my-commissions\"]').length"),0);
    evaluate("localStorage.removeItem('authToken');location.href='/internal/my-commissions'");browser('wait',['--url','/login']);
    console.log('UI PASS 02–03：管理员只看自己；客户页面拒绝且无菜单；匿名跳转登录。');
    console.log('COMMISSION MINE UI: ALL PASS; '+fixture);
  } finally {
    if(page)command(['tab','close','--page',page]);server.kill('SIGTERM');db.close();fs.closeSync(log);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
