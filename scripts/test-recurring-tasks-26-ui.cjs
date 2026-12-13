/* eslint-disable @typescript-eslint/no-require-imports -- Orca、本地生产服务、隔离库和固定曼谷时间；需先构建。 */
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3266, origin=`http://127.0.0.1:${port}`;
let page;
const command=args=>{const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;};
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const click=selector=>{evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`);browser('click',['--selector',selector]);};
const login=(token,url)=>{evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href=${JSON.stringify(url)}`);};
const api=(token,url,method,body)=>evaluate(`fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},headers:{Authorization:'Bearer '+${JSON.stringify(token)},'Content-Type':'application/json'},${body===undefined?'':`body:JSON.stringify(${JSON.stringify(body)})`}}).then(async r=>({status:r.status,body:await r.json()}))`);
(async()=>{
 const setup=spawnSync(process.execPath,['scripts/test-recurring-tasks-26.cjs'],{encoding:'utf8',timeout:60000});assert.equal(setup.status,0,setup.stdout+setup.stderr);
 const fixture=setup.stdout.match(/RECURRING TASKS 26: ALL PASS; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))),db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
 const log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
 const server=spawn(process.execPath,['--require',path.join(fixture,'clock.cjs'),'node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'round26-fixture',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
 try{
  for(let i=0;;i++){if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true)}).on('error',()=>resolve(false))))break;if(i>150||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));await new Promise(r=>setTimeout(r,100));}
  page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
  login(auth.tokens.boss,'/boss-today');wait('[data-recurring-misses]');browser('snapshot',['--interactive']);
  assert.equal(evaluate("document.querySelector('[data-staff-today]').nextElementSibling.hasAttribute('data-recurring-misses')"),true);
  assert.equal(evaluate("document.querySelector('[data-recurring-misses] h2').textContent"),'固定任务没做');
  assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-recurring-miss-employee]')).map(e=>e.dataset.recurringMissEmployee)"),[String(auth.ids.b)]);
  assert(evaluate("document.querySelector('[data-recurring-misses]').textContent.includes('验收乙')&&document.querySelector('[data-recurring-misses]').textContent.includes('每日检查客户消息')"));
  const bossBefore=api(auth.tokens.boss,'/api/boss-today','GET').body,staffBefore=bossBefore.staff_today.find(e=>e.employee_id===auth.ids.b).must_do;
  console.log('UI PASS 1/3/5：新块紧跟谁欠着什么，只有昨天乙没做；今天必须做数字正确');
  login(auth.tokens.boss,'/recurring-tasks');wait('[data-task-today]');browser('snapshot',['--interactive']);
  for(const width of [390,1440]){
   browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);
   if(width===390)evaluate("new Promise(resolve=>{const check=()=>document.querySelector('#sidebar-nav').getBoundingClientRect().right<=1?resolve(true):requestAnimationFrame(check);check()})");
   const prefix=width===390?`[data-mobile-task-id="${auth.main}"]`:`[data-task-id="${auth.main}"]`;
   const status=evaluate(`document.querySelector('${prefix} [data-task-today]').textContent`);
   assert(status.includes('今天轮到 3 人，已做完 0 人')&&status.includes('还没做：验收甲、验收乙、验收丙')&&status.includes('最近 7 天没做：1 次'),status);
   click(prefix+' [data-task-history]');wait('[data-recurring-history]');
   const yesterday=evaluate(`document.querySelector('[data-history-date="${auth.yesterday}"]').textContent`);
   assert(yesterday.includes('已做完：验收甲（')&&yesterday.includes('12:00')&&yesterday.includes('没做：验收乙')&&!yesterday.includes('验收丙'),yesterday);
   assert(!evaluate(`document.querySelector('[data-history-date="${auth.today}"]').querySelector('[data-history-missed]')`));
   assert.equal(evaluate('innerWidth'),width);assert(evaluate('document.documentElement.scrollWidth<=innerWidth'));
   const shot=path.join(fixture,`round26-settings-${width}.png`);fs.copyFileSync(browser('full-screenshot').path,shot);console.log(`UI PASS 2/13 ${width}：今天人数、近7天、30天带时间记录正确，无横向滚动；${shot}`);
  }
  // 同一打开的设置页：另一员工会话完成后，轮询自动刷新，不刷新整页。
  const yesterdayBefore=evaluate(`document.querySelector('[data-history-date="${auth.yesterday}"]').outerHTML`);
  assert.equal(api(auth.tokens.b,'/api/recurring-tasks/done','POST',{task_id:auth.main}).status,200);
  browser('wait',['--text','今天轮到 3 人，已做完 1 人']);
  assert(!evaluate(`document.querySelector('[data-task-id="${auth.main}"] [data-task-today]').textContent.includes('还没做：验收甲、验收乙')`));
  assert.equal(evaluate(`document.querySelector('[data-history-date="${auth.yesterday}"]').outerHTML`),yesterdayBefore);
  login(auth.tokens.boss,'/boss-today');wait('[data-recurring-misses]');assert.equal(evaluate(`Number(document.querySelector('[data-employee-id="${auth.ids.b}"] [data-staff-count="must_do"]').textContent)`),staffBefore-1);
  const bossAfter=api(auth.tokens.boss,'/api/boss-today','GET').body;for(const key of Object.keys(bossBefore).filter(k=>!['generated_at','staff_today'].includes(k)))assert.deepEqual(bossAfter[key],bossBefore[key],key);
  console.log('UI PASS 4/13：另一会话做完后设置页自动更新，昨天HTML不变；老板今日原有聚合逐项不变、员工数字减1');
  for(const width of [390,1440]){
   browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);if(width===390)evaluate("new Promise(resolve=>{const check=()=>document.querySelector('#sidebar-nav').getBoundingClientRect().right<=1?resolve(true):requestAnimationFrame(check);check()})");assert(evaluate('document.documentElement.scrollWidth<=innerWidth'));
   const shot=path.join(fixture,`round26-boss-${width}.png`);fs.copyFileSync(browser('full-screenshot').path,shot);console.log(`UI PASS 13 ${width}：老板新块无横向滚动；${shot}`);
  }
  const headings=evaluate("Array.from(document.querySelectorAll('section > header > span:first-child,section > div > div > h2 > span:first-child,section > h2 > span:first-child')).map(e=>Number(e.textContent))");assert.deepEqual(headings,Array.from({length:9},(_,i)=>i+1));
  // 空态和离职历史均用本地fixture，回滚恢复。
  const versions=db.prepare('SELECT id,from_date FROM recurring_task_versions').all();db.prepare("UPDATE recurring_task_versions SET from_date='2026-11-26'").run();browser('reload');wait('[data-recurring-misses]');assert(evaluate("document.querySelector('[data-recurring-misses]').textContent.includes('上一个工作日都做了')"));
  for(const version of versions)db.prepare('UPDATE recurring_task_versions SET from_date=? WHERE id=?').run(version.from_date,version.id);
  const tables=['recurring_tasks','recurring_task_assignees','recurring_task_pauses','recurring_task_versions','recurring_task_done','recurring_task_done_events'],saved=tables.map(name=>[name,db.prepare('SELECT * FROM '+name).all()]);db.exec('DELETE FROM recurring_task_done_events;DELETE FROM recurring_task_done;DELETE FROM recurring_task_versions;DELETE FROM recurring_task_pauses;DELETE FROM recurring_task_assignees;DELETE FROM recurring_tasks');browser('reload');wait('[data-recurring-misses]');assert(evaluate("document.querySelector('[data-recurring-misses]').textContent.includes('还没有设固定任务')"));db.transaction(()=>{for(const [name,rows] of saved)for(const row of rows){const keys=Object.keys(row);db.prepare('INSERT INTO '+name+' ('+keys.join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')').run(...Object.values(row));}})();
  db.prepare("UPDATE employees SET status='离职',resignation_date='2026-11-25' WHERE id=?").run(auth.ids.b);browser('reload');wait('[data-recurring-misses]');assert.equal(evaluate(`document.querySelectorAll('[data-recurring-miss-employee="${auth.ids.b}"]').length`),0);
  login(auth.tokens.boss,'/recurring-tasks');wait('[data-task-today]');click(`[data-task-id="${auth.main}"] [data-task-history]`);wait('[data-recurring-history]');assert(evaluate(`document.querySelector('[data-history-date="${auth.yesterday}"]').textContent.includes('没做：验收乙')`));db.prepare("UPDATE employees SET status='在职',resignation_date='' WHERE id=?").run(auth.ids.b);
  console.log('UI PASS 9/10：离职不在老板名单但在职历史保留；两种空态正确，区块序号连续');
  for(const who of ['b','client'])for(const url of ['/boss-today','/recurring-tasks']){
   login(auth.tokens[who],url);browser('wait',['--text',url==='/boss-today'?'这个页面只给老板看':'没有权限，只有管理员可以使用固定任务']);assert.equal(evaluate("document.querySelectorAll('[data-recurring-misses],[data-recurring-history],[data-task-today]').length"),0);
  }
  evaluate("localStorage.removeItem('authToken');location.href='/boss-today'");browser('wait',['--url','/login']);
  for(const url of ['/api/boss-today','/api/recurring-tasks'])assert.equal(api('',url,'GET').status,401);
  console.log('UI PASS 6：员工/客户两个页面均拒绝，无记录DOM；匿名跳登录，接口401');
  console.log('RECURRING TASKS 26 UI: ALL PASS; '+fixture);
 }finally{try{if(page)command(['tab','close','--page',page]);}catch(e){console.error('清理浏览器标签失败：'+e.message);}finally{server.kill('SIGTERM');db.close();fs.closeSync(log);}}
})().catch(e=>{console.error(e);process.exitCode=1;});
