/* eslint-disable @typescript-eslint/no-require-imports -- Orca、隔离库、本地生产服务。 */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca',port=3232,origin=`http://127.0.0.1:${port}`;
let page;
const command=args=>{const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;};
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const login=(token,url)=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href=${JSON.stringify(url)}`);
(async()=>{
 const setup=spawnSync(process.execPath,['scripts/test-boss-today-22.cjs'],{encoding:'utf8',timeout:60000});assert.equal(setup.status,0,setup.stdout+setup.stderr);
 const fixture=setup.stdout.match(/ROUND 22: ALL PASS; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))),db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
 const log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
 const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'round22-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
 try {
  for(let i=0;;i++){if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false))))break;if(i>150||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));await new Promise(r=>setTimeout(r,100));}
  page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
  login(auth.tokens.boss,'/boss-today');wait('[data-staff-today]');
  assert.equal(evaluate("document.querySelector('main section h2').textContent"),'超时没人管');
  const topLinks=evaluate("Array.from(document.querySelector('main section').querySelectorAll('a')).map(a=>({href:a.getAttribute('href'),text:a.innerText}))");
  assert.deepEqual(topLinks.map(x=>x.href),['/orders/UI-NOBODY','/orders/A']);assert.match(topLinks[0].text,/没人接手/);assert.match(topLinks[1].text,/客户A.*办理A[\s\S]*甲[\s\S]*已超时 .*工作日.*工作日没动/);
  assert.equal(evaluate("document.querySelector('[data-staff-today] li').dataset.employeeId"),String(auth.ids.a));
  assert.equal(evaluate(`document.querySelector('[data-employee-id="${auth.ids.a}"] [data-staff-count=escalated]').textContent`),'1');
  assert.match(evaluate("document.querySelector('[data-staff-today] header').innerText"),/3 人有欠/);
  assert(evaluate(`getComputedStyle(document.querySelector('[data-employee-id="${auth.ids.a}"] [data-staff-count=escalated]')).color===getComputedStyle(document.querySelector('main section h2')).color`));
  assert.deepEqual(evaluate("Array.from(document.querySelectorAll('main section')).map(s=>Number(s.querySelector('header > span, h2 > span')?.textContent)).filter(Boolean)"),[1,2,3,4,5,6,7,8,9,10]);
  for(const width of [390,1440]){browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'));console.log('SCREEN boss '+width+' '+JSON.stringify(browser('screenshot')));}
  evaluate("document.querySelector('a[href=\"/orders/A\"]').click()");browser('wait',['--url','/orders/A']);assert.equal(evaluate('location.pathname'),'/orders/A');
  login(auth.tokens.a,'/my-today');wait('[data-escalation-notice]');
  assert.equal(evaluate("document.querySelector('[data-escalation-notice]').textContent"),'หัวหน้าเห็นแล้ว / 老板已经看到');
  const escalationLabel='เกินกำหนดไม่มีคนดูแล / 超时没人管';
  assert.equal(evaluate("document.querySelector('[data-section=overdue] span.rounded').textContent"),escalationLabel);
  for(const width of [390,1440]){
   browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);
   const layout=evaluate("(() => {const badge=document.querySelector('[data-section=overdue] span.rounded'),row=badge.closest('a');return {label:badge.textContent,viewport:window.innerWidth,scroll:document.documentElement.scrollWidth,rowClient:row.clientWidth,rowScroll:row.scrollWidth,badgeClient:badge.clientWidth,badgeScroll:badge.scrollWidth};})()");
   assert.equal(layout.label,escalationLabel);assert.equal(layout.viewport,width);assert(layout.scroll<=width,JSON.stringify(layout));assert(layout.rowScroll<=layout.rowClient,JSON.stringify(layout));assert(layout.badgeScroll<=layout.badgeClient,JSON.stringify(layout));
   const screenshot=path.join(fixture,`mine-${width}.png`);fs.copyFileSync(browser('screenshot').path,screenshot);
   console.log('SCREEN mine '+width+' '+screenshot+' '+JSON.stringify(layout));
  }
  // 备注经真实接口提交，刷新两个页面立即移除升级状态。
  const added=await fetch(origin+`/api/orders/A/steps/${auth.step}/notes`,{method:'POST',headers:{Authorization:'Bearer '+auth.tokens.a,'Content-Type':'application/json'},body:JSON.stringify({content:'界面验收：已跟进'})});assert.equal(added.status,201);
  browser('reload');wait('[data-section=overdue]');assert.equal(evaluate("document.querySelectorAll('[data-escalation-notice]').length"),0);
  login(auth.tokens.boss,'/boss-today');wait('[data-staff-today]');assert(!evaluate("document.querySelector('main section').innerText").includes('客户A'));
  // 清除最后一条升级（仅合成库增加备注），验证整个块隐藏及无欠状态。
  const nobodyStep=db.prepare("SELECT id FROM order_steps WHERE order_id='UI-NOBODY'").get().id;
  const addedNobody=await fetch(origin+`/api/orders/UI-NOBODY/steps/${nobodyStep}/notes`,{method:'POST',headers:{Authorization:'Bearer '+auth.tokens.boss,'Content-Type':'application/json'},body:JSON.stringify({content:'老板已安排接手'})});assert.equal(addedNobody.status,201);
  browser('reload');wait('[data-staff-today]');assert.equal(evaluate("document.querySelector('main section h2').textContent"),'等你拍板');
  assert.deepEqual(evaluate("Array.from(document.querySelectorAll('main section')).map(s=>Number(s.querySelector('header > span, h2 > span')?.textContent)).filter(Boolean)"),[1,2,3,4,5,6,7,8,9]);
  login(auth.tokens.b,'/boss-today');browser('wait',['--text','这个页面只给老板看。']);assert.equal(evaluate("document.querySelectorAll('main section').length"),0);
  console.log('UI PASS 1/3/4/7/9：红色块置顶、完整字段、按超时长短排序、无人接手、红色员工数字优先、双语提示、真实订单跳转、备注后消失、无升级整块隐藏、员工无权；390/1440 无横滚。');
  console.log('ROUND 22 UI: ALL PASS; '+fixture);
 } finally {if(page)command(['tab','close','--page',page]);server.kill('SIGTERM');db.close();fs.closeSync(log);}
})().catch(error=>{console.error(error);process.exitCode=1;});
