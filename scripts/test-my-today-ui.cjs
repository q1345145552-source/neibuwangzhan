/* eslint-disable @typescript-eslint/no-require-imports -- Orca；仅本地生产服务及临时数据库。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const {spawn,spawnSync} = require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3229, origin=`http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});
  assert.equal(r.status,0,r.stdout+r.stderr); const out=JSON.parse(r.stdout); assert(out.ok,r.stdout); return out.result;
}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const login=token=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href='/my-today'`);
const summaryKeys=['overdue','must_do','followed','other_steps','certificates'];
function checkZeroOverdue() {
  assert.equal(evaluate("document.querySelector('[data-summary-link=overdue] [data-summary-number]').textContent"),'0');
  assert(evaluate("document.querySelector('[data-summary-link=overdue]').getAttribute('aria-disabled')==='true'&&!document.querySelector('[data-summary-link=overdue]').hasAttribute('href')&&parseFloat(getComputedStyle(document.querySelector('[data-summary-link=overdue]')).opacity)<1"),'零超时淡色且不可点击');
  assert.equal(evaluate("document.querySelectorAll('[data-section=overdue]').length"),0);
}
function checkSummaryScroll(key, exists=true) {
  const position=evaluate(`(() => {
    window.scrollTo(0,0);
    const target=document.querySelector('[data-section=${key}]');
    const expected=target?Math.min(document.documentElement.scrollHeight-window.innerHeight,target.getBoundingClientRect().top-24):0;
    document.querySelector('[data-summary-link=${key}]')?.click();
    const section=document.querySelector('[data-section=${key}]');
    return {scroll:window.scrollY,top:section?.getBoundingClientRect().top,expected,path:location.pathname};
  })()`);
  assert.equal(position.path,'/my-today');
  if(exists) { assert(position.scroll>0,key); assert(Math.abs(position.scroll-position.expected)<=1,`${key} 滚到目标（受页面底部限制）：${JSON.stringify(position)}`); assert(position.top>=23&&position.top<700,key); }
  else assert.equal(position.scroll,0,`${key} 缺失时安全保持当前位置`);
}
async function main() {
  const fixtureTest=spawnSync(process.execPath,['scripts/test-my-today.cjs'],{encoding:'utf8',timeout:60000});
  assert.equal(fixtureTest.status,0,fixtureTest.stdout+fixtureTest.stderr);
  const fixture=fixtureTest.stdout.match(/MY TODAY: \d+ groups passed; (\S+)/)[1];
  const auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))), db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
  const log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
  const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'my-today-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
  try {
    for(let i=0;;i++) {
      if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false)))) break;
      if(i>150||server.exitCode!==null) throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));
      await new Promise(r=>setTimeout(r,100));
    }
    page=command(['tab','create','--url',origin+'/login']).browserPageId; browser('snapshot',['--interactive']);
    login(auth.tokens.a); wait('[data-section="certificates"]'); browser('snapshot',['--interactive']);
    assert.equal(evaluate("document.querySelector('h1').textContent"),'งานวันนี้ของฉัน / 我的今日');
    assert.equal(evaluate("document.querySelector('[data-my-today] time').textContent"),auth.expected.today);
    const keys=['overdue','must_do','followed','other_steps','certificates'];
    for(const key of keys) assert.equal(evaluate(`document.querySelectorAll('[data-section="${key}"] [data-item]').length`),auth.expected[key].length,key);
    const text=evaluate("document.querySelector('[data-my-today]').innerText");
    for(const word of ['ต้องตามงาน / 去催','老板紧急待办','老板普通待办','甲的问题','CERT-A-CERT',`${auth.expected.other_steps.find(s=>s.order_id==='A-IDLE').idle_days} วันไม่คืบหน้า / 天没动`]) assert(text.includes(word),word);
    for(const secret of ['987654321','876543219','765432198','B-PRIVATE','乙私密待办']) assert(!text.includes(secret),secret);
    assert.equal(evaluate("document.querySelectorAll('[data-my-today] input,[data-my-today] select,[data-my-today] textarea').length"),0);
    assert.equal(evaluate("document.querySelectorAll('[data-my-today] button').length"),1,'仅刷新按钮');
    const nav=evaluate("Array.from(document.querySelectorAll('aside a')).map(a=>a.getAttribute('href'))");
    assert.equal(nav.indexOf('/my-today')+1,nav.indexOf('/todos'),'菜单位于我的待办上面');
    assert(evaluate("Array.from(document.querySelectorAll('[data-item] a')).every(a=>a.getAttribute('href')&&!a.querySelector('button,input'))"));
    console.log('UI PASS 01/05/06/10：五块、日期、件数、菜单顺序、双语、跳转、去重、无金额及完成按钮。');
    const late=auth.expected.overdue[0];
    const detail=evaluate("document.querySelector('[data-section=overdue] [data-detail]').textContent");
    for(const part of [`ดำเนินการแล้ว ${late.elapsed_days} วันทำการ / 已办 ${late.elapsed_days} 工作日`,`กำหนด ${late.expected_days} วัน / 设定 ${late.expected_days} 天`,`เกินกำหนด ${late.elapsed_days-late.expected_days} วัน / 超 ${late.elapsed_days-late.expected_days} 天`]) assert(detail.includes(part),part);
    assert(evaluate("(() => {const number=document.querySelector('[data-summary-link=overdue] [data-summary-number]'),row=document.querySelector('[data-section=overdue] [data-item] a'),days=document.querySelector('[data-overdue-days]');return getComputedStyle(number).color===getComputedStyle(row).borderLeftColor&&getComputedStyle(number).color===getComputedStyle(days).color&&parseFloat(getComputedStyle(row).borderLeftWidth)===3&&getComputedStyle(number).color!==getComputedStyle(document.querySelector('[data-summary-link=must_do] [data-summary-number]')).color;})()"),'超时数字、竖线、超出天数同为警告色');
    assert(evaluate("Array.from(document.querySelectorAll('[data-item] a')).every(a=>a.closest('[data-section]').dataset.section==='must_do'?a.querySelector('[data-row-action]'):a.querySelector('[data-row-arrow]'))"),'必做项有去向文字，其余每条右侧有箭头');
    assert(evaluate("(() => {const badge=document.querySelector('[data-section=other_steps] [data-item] span.rounded');return !!badge&&getComputedStyle(badge).backgroundColor!==getComputedStyle(document.querySelector('[data-section=overdue] a')).borderLeftColor&&getComputedStyle(badge).color===getComputedStyle(document.querySelector('[data-section=followed] [data-item] span.rounded')).color;})()"),'闲置标记使用较轻的提醒色，饱和徽章用白字');
    for(const width of [390,1440]) {
      browser('viewport',['--width',String(width),'--height','700',...(width<768?['--mobile']:[])]);
      evaluate('window.scrollTo(0,0)');
      const boxes=evaluate("Array.from(document.querySelectorAll('[data-summary-link]')).map(a=>({top:a.getBoundingClientRect().top,width:a.getBoundingClientRect().width,client:a.clientWidth,scroll:a.scrollWidth}))");
      assert.equal(boxes.length,5); assert(boxes.every(b=>b.width>0&&b.scroll<=b.client&&Math.abs(b.top-boxes[0].top)<1),'五个数字块同行，块内不溢出');
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'),`横向溢出 ${width}`);
      assert(evaluate("Array.from(document.querySelectorAll('[data-item] a')).every(a=>a.getBoundingClientRect().height>=44&&a.scrollWidth<=a.clientWidth)"),'点击区域及文字不溢出');
      assert(evaluate("Array.from(document.querySelectorAll('[data-item] a span')).every(e=>getComputedStyle(e).textOverflow!=='ellipsis'&&getComputedStyle(e).webkitLineClamp==='none')"),'内容不截断');
      const screenshot=path.join(fixture,`top-${width}.png`); fs.copyFileSync(browser('screenshot').path,screenshot);
      console.log(`UI PASS 14 / 修复1-2：${width} 五数字块同行、超时警告色/竖线、已办 ${late.elapsed_days} / 设定 ${late.expected_days} / 超 ${late.elapsed_days-late.expected_days} 双语、每条箭头、无横向滚动/截断、点击高度至少 44；顶部截图 ${screenshot}`);
      for(const key of summaryKeys) checkSummaryScroll(key);
      evaluate("document.querySelector('[data-section=certificates]').scrollIntoView({block:'center'})");
      console.log(`底部截图 ${width}: ${browser('screenshot').path}`);
      evaluate('window.scrollTo(0,0)');
    }
    console.log('UI PASS 修复1-4：390/1440 下五个数字块分别滚到对应块，底部受可滚动距离限制时目标仍可见。');
    for(const key of keys) {
      const selector=`[data-section=${key}] [data-item] a`;
      evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`);
      browser('mouse',['move','--x','1','--y','1']);
      const normal=evaluate(`(() => {const a=document.querySelector(${JSON.stringify(selector)}),r=a.getBoundingClientRect();return {color:getComputedStyle(a).backgroundColor,x:Math.round(r.right-12),y:Math.round(r.top+r.height/2)};})()`);
      browser('mouse',['move','--x',String(normal.x),'--y',String(normal.y)]);
      const hover=evaluate(`(() => {const a=document.querySelector(${JSON.stringify(selector)});return {hover:a.matches(':hover'),color:getComputedStyle(a).backgroundColor};})()`);
      assert(hover.hover,`${key} 真实鼠标悬停`); assert.notEqual(hover.color,normal.color,`${key} 整行底色改变`);
    }
    console.log('UI PASS 修复1-4/5：五块逐块真实鼠标悬停，整行底色改变；闲置标记为提醒色，饱和徽章用白字。');
    // 放入非常长的名称/无空格文本，验证自然换行且不丢文字。
    db.prepare("UPDATE orders SET customer_name=? WHERE id='A-IDLE'").run('ลูกค้าชื่อยาว'.repeat(20)+'超长客户名称'.repeat(20));
    browser('reload'); wait('[data-section="certificates"]'); browser('viewport',['--width','390','--height','700','--mobile']);
    assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'));
    assert(evaluate("document.querySelector('[data-section=other_steps]').innerText.includes('超长客户名称'.repeat(20))"));
    console.log('UI PASS 14 extra：超长客户名完整换行，无横向溢出。');
    // 原数据状态改变后，用本页刷新按钮重新聚合。
    db.prepare("UPDATE todos SET status='已完成' WHERE id=?").run(auth.urgent);
    db.prepare("INSERT INTO work_reports(employee_name,report_date,completed_items,status) VALUES ('员工甲',?,'[\"完成\"]','已提交')").run(auth.expected.today);
    db.prepare("INSERT INTO attendance(employee_name,date,check_in) VALUES ('员工甲',?,datetime('now'))").run(auth.expected.today);
    evaluate("Array.from(document.querySelectorAll('[data-my-today] button')).find(b=>b.innerText.includes('刷新')).click()");
    browser('wait',['--text','确认工资单']); wait('[data-section="certificates"]');
    assert.equal(evaluate(`document.querySelectorAll('[data-item="todo:${auth.urgent}"]').length`),0);
    assert.equal(evaluate("document.querySelectorAll('[data-item=report],[data-item=attendance]').length"),0);
    assert.equal(evaluate("document.querySelector('[data-section=must_do] [data-count]').innerText"),'2');
    assert.equal(evaluate("document.querySelector('[data-section=followed] [data-count]').innerText"),'2');
    console.log('UI PASS 02：刷新后三条消失，件数随之变为 2/2。');
    db.prepare("UPDATE order_steps SET status='已完成',completed_at=datetime('now') WHERE id=?").run(auth.late);
    browser('reload'); wait('[data-section="other_steps"]');
    assert.equal(evaluate("document.querySelectorAll('[data-section=overdue]').length"),0);
    checkZeroOverdue(); checkSummaryScroll('overdue',false);
    assert.equal(evaluate(`document.querySelectorAll('[data-section=other_steps] [data-item="step:${auth.next}"]').length`),1);
    console.log('UI PASS 03：完成后超时块隐藏，下一步出现在其他步骤。');
    login(auth.tokens.b); wait('[data-section="certificates"]');
    assert(!evaluate("document.querySelector('[data-my-today]').innerText").includes('老板普通待办'));
    assert.equal(evaluate(`fetch('/api/my-today?employee_id=${auth.ids.a}&name='+encodeURIComponent('员工甲'),{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.json()).then(d=>d.overdue[0].order_id)`),'B-PRIVATE');
    console.log('UI PASS 04：乙看不到甲，浏览器伪造目标仍返回乙。');
    login(auth.tokens.empty); wait('[data-empty]');
    assert.equal(evaluate("document.querySelector('[data-empty]').textContent"),'วันนี้ไม่มีงานค้าง / 今天没有欠着的事');
    assert.equal(evaluate("document.querySelectorAll('[data-section]').length"),0);
    assert.equal(evaluate("document.querySelectorAll('[data-summary-link]').length"),0); for(const key of summaryKeys) checkSummaryScroll(key,false);
    console.log('UI PASS 修复1-3/4：零超时显示淡色 0 且不可点击；全空时仅空态卡片，五个目标均缺失时安全。');
    console.log('UI PASS 09：空态文案正确，五块全部隐藏。');
    login(auth.tokens.boss); wait('[data-my-today] [data-summary]'); assert.equal(evaluate("document.querySelectorAll('[data-item]').length"),auth.expected.must_do.filter(x=>['attendance','report'].includes(x.kind)).length);
    console.log('UI PASS 13：管理员页面正常，只列自己的日常欠项。');
    login(auth.tokens.client); browser('wait',['--text','ไม่มีสิทธิ์เข้าถึง / 没有权限']);
    assert.equal(evaluate("document.querySelectorAll('aside a[href=\"/my-today\"]').length"),0);
    assert.equal(evaluate("fetch('/api/my-today',{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.status)"),403);
    evaluate("localStorage.removeItem('authToken');location.href='/my-today'"); browser('wait',['--url','/login']);
    assert.equal(evaluate("fetch('/api/my-today').then(r=>r.status)"),401);
    console.log('UI PASS 05：客户无菜单、页面拒绝及接口 403；匿名跳转登录、接口 401。');
    console.log('MY TODAY UI: ALL PASS; '+fixture);
  } finally {
    if(page) command(['tab','close','--page',page]); server.kill('SIGTERM'); db.close(); fs.closeSync(log);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
