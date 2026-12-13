/* eslint-disable @typescript-eslint/no-require-imports -- Orca 浏览器验收，仅启动隔离库本地服务。 */
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3231, origin=`http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});
  assert.equal(r.status,0,r.stdout+r.stderr); const out=JSON.parse(r.stdout); assert(out.ok,r.stdout); return out.result;
}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const login=(token,url)=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href=${JSON.stringify(url)}`);
const navigate=url=>browser('goto',['--url',origin+url]);
const sections=()=>evaluate("Array.from(document.querySelectorAll('[data-my-today] [data-section]')).map(s=>({name:s.dataset.section,text:s.innerText,rows:Array.from(s.querySelectorAll('[data-item]')).map(r=>({key:r.dataset.item,href:r.querySelector('a').getAttribute('href')}))}))");

async function main() {
  const setup=spawnSync(process.execPath,['scripts/test-boss-today-staff.cjs'],{encoding:'utf8',timeout:60000});
  assert.equal(setup.status,0,setup.stdout+setup.stderr);
  const fixture=setup.stdout.match(/BOSS TODAY STAFF: ALL PASS; (\S+)/)[1], auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json')));
  const db=require('better-sqlite3')(path.join(fixture,'fixture.db')), log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
  const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'boss-today-staff-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
  const viewed='/my-today?employee_id='+auth.ids.a;
  try {
    for(let i=0;;i++) {
      if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false)))) break;
      if(i>150||server.exitCode!==null) throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));
      await new Promise(r=>setTimeout(r,100));
    }
    page=command(['tab','create','--url',origin+'/login']).browserPageId; browser('snapshot',['--interactive']);
    login(auth.tokens.a,'/my-today'); wait('[data-section=certificates]');
    const employeeSections=sections();
    assert.deepEqual(employeeSections.map(x=>x.name),['overdue','must_do','followed','other_steps','certificates']);
    login(auth.tokens.boss,'/boss-today'); wait('[data-staff-today] [data-employee-id]');
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-staff-today] [data-employee-id]')).map(r=>Number(r.dataset.employeeId))"),[auth.ids.a,auth.ids.b]);
    assert(evaluate(`document.querySelector('[data-employee-id="${auth.ids.b}"]').innerText.includes('没有欠着的事')`));
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('main h2')).map(h=>h.textContent)"),['超时没人管','等你拍板','卡住的事','谁欠着什么','固定任务没做','员工提的问题','员工办完了你派的事',evaluate("document.querySelector('#boss-today-8').textContent"),'9其他日报','10待办']);
    assert(evaluate(`getComputedStyle(document.querySelector('[data-employee-id="${auth.ids.a}"] [data-staff-count=overdue]')).color!==getComputedStyle(document.querySelector('[data-employee-id="${auth.ids.b}"] [data-staff-count=overdue]')).color`));
    for(const width of [390,1440]) {
      browser('viewport',['--width',String(width),'--height','844',...(width===390?['--mobile']:[])]);
      evaluate("document.querySelector('[data-staff-today]').scrollIntoView({block:'center'})");
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'),`老板页横向滚动 ${width}`);
      assert(evaluate("Array.from(document.querySelectorAll('[data-staff-today], [data-staff-today] a')).every(e=>e.scrollWidth<=e.clientWidth)"));
      console.log('SCREEN boss '+width+' '+JSON.stringify(browser('screenshot')));
    }
    evaluate(`document.querySelector('[data-employee-id="${auth.ids.a}"] a').click()`); wait('[data-viewing-employee]'); wait('[data-section=certificates]');
    assert.equal(evaluate("document.querySelector('[data-viewing-employee] p').textContent"),'正在看：甲的今日');
    assert.equal(evaluate("document.querySelector('[data-viewing-employee] a').textContent"),'返回老板今日');
    assert.deepEqual(sections(),employeeSections);
    for(const width of [390,1440]) {
      browser('viewport',['--width',String(width),'--height','844',...(width===390?['--mobile']:[])]); evaluate('window.scrollTo(0,0)');
      assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'),`员工查看页横向滚动 ${width}`);
      console.log('SCREEN viewed '+width+' '+JSON.stringify(browser('screenshot')));
    }
    console.log('UI PASS 1/2/10/11：甲乙列表、全零提示、警告色、区块插入位置、原有区块顺序、顶部说明；五块与甲登录逐条相同，390/1440 均无横滚。');
    const links=evaluate("Array.from(document.querySelectorAll('[data-item] a')).map(a=>a.getAttribute('href'))");
    assert(links.includes('/issues?open='+auth.issue));
    for(const href of [...new Set(links)]) {
      evaluate(`Array.from(document.querySelectorAll('[data-item] a')).find(a=>a.getAttribute('href')===${JSON.stringify(href)}).click()`);
      browser('wait',['--url',href]); assert.equal(evaluate('location.pathname+location.search'),href);
      navigate(viewed); wait('[data-section=certificates]');
    }
    evaluate("document.querySelector('[data-viewing-employee] a').click()"); wait('[data-staff-today]'); assert.equal(evaluate('location.pathname'),'/boss-today');
    console.log('UI PASS 4 links：订单、日报、待办、工单、证书对应订单均可实际点击进入；返回按钮回到老板今日。');
    navigate('/my-today?employee_id=99999999'); browser('wait',['--text','员工不存在']);
    navigate('/my-today?employee_id='+auth.ids.client); browser('wait',['--text','只能查看普通员工的今日']);
    navigate('/my-today?employee_id='+auth.ids.left); browser('wait',['--text','该员工不在岗，无法查看今日']);
    console.log('UI PASS 7：不存在、客户、离职编号页面均显示明确提示。');
    login(auth.tokens.b,viewed); wait('[data-empty]'); assert.equal(evaluate("document.querySelectorAll('[data-viewing-employee]').length"),0); assert.equal(sections().length,0);
    navigate('/boss-today'); browser('wait',['--text','这个页面只给老板看。']); assert.equal(evaluate("document.querySelectorAll('[data-staff-today]').length"),0);
    login(auth.tokens.client,viewed); browser('wait',['--text','没有权限']);
    navigate('/boss-today'); browser('wait',['--text','这个页面只给老板看。']);
    evaluate("localStorage.removeItem('authToken');location.href='/my-today?employee_id="+auth.ids.a+"'"); browser('wait',['--url','/login']);
    console.log('UI PASS 4/5/6：乙伪造地址只显示自己的空态，乙/客户老板页拒绝，客户员工今日拒绝，匿名跳转登录。');
    login(auth.tokens.boss,'/boss-today'); wait('[data-staff-today]');
    db.prepare("UPDATE employees SET status='离职' WHERE id IN (?,?)").run(auth.ids.a,auth.ids.b);
    browser('reload'); browser('wait',['--text','没有在岗员工']);
    db.prepare("UPDATE employees SET status='在职' WHERE id IN (?,?)").run(auth.ids.a,auth.ids.b);
    console.log('UI PASS 9：零在岗员工显示「没有在岗员工」。');
    navigate(viewed); wait('[data-section=certificates]');
    const before=Number(evaluate("document.querySelector('[data-summary-link=followed] [data-summary-number]').textContent"));
    const complete=await fetch(origin+'/api/todos/'+auth.todo,{method:'PATCH',headers:{Authorization:'Bearer '+auth.tokens.a,'Content-Type':'application/json'},body:JSON.stringify({status:'已完成'})}); assert.equal(complete.status,200);
    evaluate("Array.from(document.querySelectorAll('[data-my-today] button')).find(b=>b.textContent.includes('刷新')).click()"); wait('[data-section=certificates]');
    assert.equal(Number(evaluate("document.querySelector('[data-summary-link=followed] [data-summary-number]').textContent")),before-1);
    navigate('/boss-today'); wait('[data-staff-today]'); assert.equal(Number(evaluate(`document.querySelector('[data-employee-id="${auth.ids.a}"] [data-staff-count=followed]').textContent`)),before-1);
    console.log('UI PASS 3：甲通过待办接口完成后，员工查看页刷新及老板页汇总都同步少一件。');
    console.log('BOSS TODAY STAFF UI: ALL PASS; '+fixture);
  } finally {
    if(page) command(['tab','close','--page',page]); server.kill('SIGTERM'); db.close(); fs.closeSync(log);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
