/* eslint-disable @typescript-eslint/no-require-imports -- Orca、本地生产服务、隔离测试库；需先构建。 */
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3255, origin=`http://127.0.0.1:${port}`;
let page;
const command=args=>{const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;};
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const login=(token,url='/my-today')=>{evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href=${JSON.stringify(url)}`);wait('[data-my-today] time');browser('snapshot',['--interactive']);};
const click=selector=>evaluate(`(()=>{const button=document.querySelector(${JSON.stringify(selector)});button.scrollIntoView({block:'center'});button.click()})()`);
const count=()=>evaluate("Number(document.querySelector('[data-section=must_do] [data-count]').textContent)");
const summary=()=>evaluate("Number(document.querySelector('[data-summary-link=must_do] [data-summary-number]').textContent)");
const api=(token,url,method,body)=>evaluate(`fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},headers:{Authorization:'Bearer '+${JSON.stringify(token)},'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(body)})}).then(async r=>({status:r.status,body:await r.json()}))`);
const unchangedCards=()=>evaluate("Array.from(document.querySelectorAll('[data-section]')).filter(s=>s.dataset.section!=='must_do').map(s=>s.outerHTML)");

(async()=>{
  const setup=spawnSync(process.execPath,['scripts/test-recurring-tasks-25.cjs'],{encoding:'utf8',timeout:60000});assert.equal(setup.status,0,setup.stdout+setup.stderr);
  const fixture=setup.stdout.match(/RECURRING TASKS 25: ALL PASS; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json')));
  const db=require('better-sqlite3')(path.join(fixture,'fixture.db')),log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
  const server=spawn(process.execPath,['--require',path.join(fixture,'clock.cjs'),'node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'recurring-25-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
  try {
    for(let i=0;;i++) {
      if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true)}).on('error',()=>resolve(false))))break;
      if(i>150||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));
      await new Promise(r=>setTimeout(r,100));
    }
    page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
    login(auth.tokens.a);wait(`[data-recurring-done="${auth.main}"]`);
    assert.equal(count(),7);assert.equal(summary(),7);
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-section=must_do] [data-item]')).map(e=>e.dataset.item)"),auth.expected.must_do.map(t=>t.key));
    assert(evaluate(`document.querySelector('[data-item="recurring:${auth.main}"] [data-recurring-title]').textContent.startsWith('ตรวจข้อความลูกค้า / 检查客户消息')`));
    assert.equal(evaluate(`document.querySelector('[data-item="recurring:${auth.main}"] [data-detail]').textContent`),'ทุกวันทำการ / 每个工作日');
    assert(evaluate(`document.querySelector('[data-item="recurring:${auth.weekly}"] [data-recurring-title]').textContent==='每周核对'`));
    assert(evaluate(`document.querySelector('[data-item="recurring:${auth.weekly}"] [data-detail]').textContent.includes('每周')&&document.querySelector('[data-item="recurring:${auth.monthly}"] [data-detail]').textContent.includes('每月')`));
    assert(evaluate(`!!document.querySelector('[data-item="recurring:${auth.main}"] [data-required-icon] svg.lucide-repeat')`));
    for(const id of [auth.foreign,auth.disabled,auth.notToday])assert.equal(evaluate(`document.querySelectorAll('[data-item="recurring:${id}"]').length`),0);
    const otherCards=unchangedCards(),oldFour=evaluate("Array.from(document.querySelectorAll('[data-section=must_do] [data-item]')).filter(e=>!e.dataset.item.startsWith('recurring:')).map(e=>e.outerHTML)");
    console.log('UI PASS 01/05：顺序、泰语优先/空泰语、三频率双语、重复图标、卡片/顶部件数、排除不轮到任务');

    // 延迟一次请求，真实点击后检查处理中状态与防连点。
    evaluate("window.__realFetch=window.fetch;window.__doneRequests=0;window.fetch=async(...args)=>{if(args[0]==='/api/recurring-tasks/done'){window.__doneRequests++;await new Promise(resolve=>window.__releaseDone=resolve)}return window.__realFetch(...args)}");
    click(`[data-recurring-done="${auth.main}"]`);
    evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    assert(evaluate(`document.querySelector('[data-recurring-done="${auth.main}"]').disabled&&document.querySelector('[data-recurring-done="${auth.main}"]').getAttribute('aria-busy')==='true'`));
    assert(evaluate(`document.querySelector('[data-recurring-done="${auth.main}"]').textContent.includes('正在处理')`));
    evaluate(`document.querySelector('[data-recurring-done="${auth.main}"]').click();document.querySelector('[data-recurring-done="${auth.main}"]').click()`);
    assert.equal(evaluate('window.__doneRequests'),1);
    evaluate('window.fetch=window.__realFetch;window.__releaseDone()');wait(`[data-completed-task="${auth.main}"]`);
    assert.equal(count(),6);assert.equal(summary(),6);
    assert.equal(evaluate(`document.querySelectorAll('[data-item="recurring:${auth.main}"]').length`),0);
    assert(evaluate("document.querySelector('[data-recurring-completed]').textContent.includes('วันนี้ทำเสร็จแล้ว / 今天已做完')"));
    assert.equal(evaluate(`document.querySelector('[data-completed-task="${auth.main}"] time').textContent`),'12:34');
    assert.deepEqual(unchangedCards(),otherCards);
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-section=must_do] [data-item]')).filter(e=>!e.dataset.item.startsWith('recurring:')).map(e=>e.outerHTML)"),oldFour);
    browser('reload');wait(`[data-completed-task="${auth.main}"]`);assert.equal(count(),6);assert.equal(summary(),6);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM recurring_task_done WHERE task_id=? AND employee_id=? AND date=?').get(auth.main,auth.ids.a,auth.today).n,1);
    console.log('UI PASS 02/11/15：真实完成、处理中禁用/连点仅一请求、卡片/顶部减一、曼谷时间、刷新持久；原四行和其他卡片HTML不变');

    // 管理员查看：同样的未完成任务与回执，既无完成也无撤回按钮。
    login(auth.tokens.boss,`/my-today?employee_id=${auth.ids.a}`);wait(`[data-completed-task="${auth.main}"]`);
    assert.equal(evaluate("document.querySelectorAll('[data-recurring-done],[data-recurring-undo]').length"),0);
    assert(evaluate(`!!document.querySelector('[data-item="recurring:${auth.weekly}"]')`));
    for(const method of ['POST','DELETE'])assert.equal(api(auth.tokens.boss,'/api/recurring-tasks/done',method,{task_id:auth.main}).status,403);
    console.log('UI PASS 10：老板查看员工有待做和回执，无完成/撤回按钮，直接请求均403');
    login(auth.tokens.a);wait(`[data-recurring-undo="${auth.main}"]`);click(`[data-recurring-undo="${auth.main}"]`);wait(`[data-recurring-done="${auth.main}"]`);
    assert.equal(count(),7);assert.equal(summary(),7);assert.equal(evaluate("document.querySelectorAll('[data-recurring-completed]').length"),0);
    console.log('UI PASS 03：真实撤回回到必须做，两处件数加一，无回执时整行隐藏');

    const longContent='任务内容很长完整换行'.repeat(20),longThai='คำอธิบายภาษาไทย'.repeat(12);
    const edit=api(auth.tokens.boss,'/api/recurring-tasks','PATCH',{id:auth.main,action:'edit',content:longContent,thai_content:longThai,frequency:'workday',employee_ids:[auth.ids.a]});assert.equal(edit.status,200);
    browser('reload');wait(`[data-recurring-done="${auth.main}"]`);
    for(const width of [390,1440])for(const dark of [false,true]) {
      browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);
      evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      evaluate(`document.documentElement.classList.toggle('dark',${dark});document.querySelector('[data-item="recurring:${auth.main}"]').scrollIntoView({block:'center'})`);
      const geometry=evaluate(`(()=>{const row=document.querySelector('[data-item="recurring:${auth.main}"]'),title=row.querySelector('[data-recurring-title]'),button=row.querySelector('button'),detail=row.querySelector('[data-detail]'),r=row.getBoundingClientRect(),b=button.getBoundingClientRect(),t=title.getBoundingClientRect(),d=detail.getBoundingClientRect();return{innerWidth,overflow:document.documentElement.scrollWidth>innerWidth,rowOverflow:row.scrollWidth>row.clientWidth,height:b.height,top:b.top,detailBottom:d.bottom,right:b.right,rowRight:r.right,titleRight:t.right,titleText:title.textContent,buttonColor:getComputedStyle(button).color,background:getComputedStyle(button).backgroundColor,muted:getComputedStyle(detail).color,card:getComputedStyle(document.querySelector('[data-section=must_do]')).backgroundColor,ellipsis:getComputedStyle(title).textOverflow,clamp:getComputedStyle(title).webkitLineClamp}})()`);
      assert.equal(geometry.innerWidth,width);assert(!geometry.overflow&&!geometry.rowOverflow,JSON.stringify(geometry));
      assert.equal(geometry.titleText,longThai+' / '+longContent);assert.notEqual(geometry.ellipsis,'ellipsis');assert.equal(geometry.clamp,'none');
      if(width===390){assert(geometry.height>=44,JSON.stringify(geometry));assert(geometry.top>=geometry.detailBottom-1,JSON.stringify(geometry));}else{assert(geometry.right>geometry.titleRight,JSON.stringify(geometry));assert(geometry.rowRight-geometry.right<=12,JSON.stringify(geometry));}
      assert.notEqual(geometry.buttonColor,geometry.background);assert.notEqual(geometry.muted,geometry.card);
      const screenshot=path.join(fixture,`recurring-${width}-${dark?'dark':'light'}.png`);fs.copyFileSync(browser('screenshot').path,screenshot);
      console.log(`UI PASS 13/14：${width} ${dark?'深色':'浅色'} 完整换行/无横向溢出/按钮位置和触区/文本可区分；${screenshot}`);
    }
    click(`[data-recurring-done="${auth.main}"]`);wait(`[data-completed-task="${auth.main}"]`);
    assert(evaluate('document.documentElement.scrollWidth<=innerWidth'));
    assert(evaluate(`document.querySelector('[data-completed-task="${auth.main}"]').textContent.includes(${JSON.stringify(longContent)})`));
    console.log('UI PASS 13-completed：长标题在回执行也完整显示，无横向溢出');

    // 无任务员工保持原空态；随后只有一条任务完成时，仍保留0件卡片供撤回。
    login(auth.tokens.empty);wait('[data-empty-card]');assert.equal(evaluate("document.querySelectorAll('[data-recurring-completed],[data-section=must_do],[data-recurring-done]').length"),0);
    const solo=api(auth.tokens.boss,'/api/recurring-tasks','POST',{content:'唯一任务',thai_content:'งานเดียว',frequency:'workday',employee_ids:[auth.ids.empty],idempotency_key:'ui-solo25'});assert.equal(solo.status,200);
    browser('reload');wait(`[data-recurring-done="${solo.body.id}"]`);assert.equal(count(),1);
    click(`[data-recurring-done="${solo.body.id}"]`);wait(`[data-recurring-undo="${solo.body.id}"]`);assert.equal(count(),0);assert.equal(summary(),0);
    assert.equal(evaluate("document.querySelectorAll('[data-empty-card]').length"),0);
    browser('reload');wait(`[data-recurring-undo="${solo.body.id}"]`);click(`[data-recurring-undo="${solo.body.id}"]`);wait(`[data-recurring-done="${solo.body.id}"]`);assert.equal(count(),1);
    console.log('UI PASS 15/zero：无任务员工原空态；最后一条完成后0件卡片仍显示回执，刷新及撤回可用');
    console.log('RECURRING TASKS 25 UI: ALL PASS; '+fixture);
  }finally{
    if(page)command(['tab','close','--page',page]);server.kill('SIGTERM');db.close();fs.closeSync(log);
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
