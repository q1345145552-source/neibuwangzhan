/* eslint-disable @typescript-eslint/no-require-imports -- Orca，仅本地生产服务及临时数据库，需先 next build。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const {spawn,spawnSync} = require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3244, origin=`http://127.0.0.1:${port}`;
let page;
function command(args) {
  const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});
  assert.equal(r.status,0,r.stdout+r.stderr); const out=JSON.parse(r.stdout); assert(out.ok,r.stdout); return out.result;
}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const reveal=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`);
const click=selector=>{ reveal(selector); return browser('click',['--selector',selector]); };
const fill=(selector,value)=>{ reveal(selector); return browser('fill',['--selector',selector,'--value',value]); };
const select=(selector,value)=>{ reveal(selector); return browser('select',['--selector',selector,'--value',value]); };
const login=token=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href='/recurring-tasks'`);
function noOverflow(width) { assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'),`页面横向溢出 ${width}`); }
async function main() {
  const fixtureTest=spawnSync(process.execPath,['scripts/test-recurring-tasks.cjs'],{encoding:'utf8',timeout:60000});
  assert.equal(fixtureTest.status,0,fixtureTest.stdout+fixtureTest.stderr);
  const fixture=fixtureTest.stdout.match(/RECURRING TASKS: ALL PASS; (\S+)/)[1];
  const auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))), db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
  const log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
  const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'recurring-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
  try {
    for(let i=0;;i++) {
      if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false)))) break;
      if(i>150||server.exitCode!==null) throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));
      await new Promise(r=>setTimeout(r,100));
    }
    page=command(['tab','create','--url',origin+'/login']).browserPageId; browser('snapshot',['--interactive']);
    login(auth.tokens.boss); wait('[data-new-recurring]:not(:disabled)'); browser('snapshot',['--interactive']);
    const nav=evaluate("Array.from(document.querySelectorAll('aside a')).map(a=>a.getAttribute('href'))");
    assert.equal(nav.indexOf('/todos')+1,nav.indexOf('/recurring-tasks')); assert.equal(evaluate("document.querySelector('h1').textContent"),'固定任务');
    for (const width of [1440,390]) {
      browser('viewport',['--width',String(width),'--height','850',...(width===390?['--mobile']:[])]);
      click('[data-new-recurring]'); wait('form');
      fill('#task-content',`UI-${width} 回复客户消息`); fill('#task-thai','ตอบข้อความลูกค้า');
      click(`[data-employee-id="${auth.ids.a}"]`); click(`[data-employee-id="${auth.ids.c}"]`);
      noOverflow(width); const formScreenshot=path.join(fixture,`form-${width}.png`); fs.copyFileSync(browser('screenshot').path,formScreenshot);
      click('form button[type="submit"]'); browser('wait',['--text','已保存']); wait('[data-new-recurring]:not(:disabled)');
      const row=db.prepare('SELECT * FROM recurring_tasks WHERE content=?').get(`UI-${width} 回复客户消息`); assert(row); assert.equal(row.thai_content,'ตอบข้อความลูกค้า'); assert.equal(row.frequency,'workday');
      assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE target_type='recurring_task' AND target_id=? AND actor='测试管理员'").get(String(row.id)).n,1);
      const selector=width===390?`[data-mobile-task-id="${row.id}"]`:`[data-task-id="${row.id}"]`;
      assert(evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText.includes('员工甲')&&document.querySelector(${JSON.stringify(selector)}).innerText.includes('每个工作日')`));
      click(selector+' [data-action="edit"]'); wait('form');
      fill('#task-content',`UI-${width} 每周报告`); select('#task-frequency','weekly');
      // 周几与人员采用不同 fieldset；频率控件之后的 fieldset 只有六个周几。
      assert.equal(evaluate("document.querySelectorAll('form fieldset fieldset:last-of-type input[type=checkbox]').length"),6);
      click('form fieldset fieldset:last-of-type label:nth-child(1) input'); click('form fieldset fieldset:last-of-type label:nth-child(4) input');
      click('form button[type="submit"]'); browser('wait',['--text','已保存']); wait('[data-new-recurring]:not(:disabled)');
      assert.equal(db.prepare('SELECT frequency FROM recurring_tasks WHERE id=?').get(row.id).frequency,'weekly');
      assert.equal(db.prepare('SELECT weekdays FROM recurring_tasks WHERE id=?').get(row.id).weekdays,'[1,4]');
      click(selector+' [data-action="toggle"]'); browser('wait',['--text','已停用，从明天起']); wait('[data-new-recurring]:not(:disabled)');
      assert.equal(db.prepare('SELECT enabled FROM recurring_tasks WHERE id=?').get(row.id).enabled,0);
      click(selector+' [data-action="toggle"]'); browser('wait',['--text','已启用，从今天起']); wait('[data-new-recurring]:not(:disabled)');
      assert.equal(db.prepare('SELECT enabled FROM recurring_tasks WHERE id=?').get(row.id).enabled,1);
      click(selector+' [data-action="edit"]'); select('#task-frequency','monthly'); fill('#task-month-day','31');
      click('form button[type="submit"]'); browser('wait',['--text','已保存']); wait('[data-new-recurring]:not(:disabled)');
      assert.equal(db.prepare('SELECT month_day FROM recurring_tasks WHERE id=?').get(row.id).month_day,31);
      noOverflow(width);
      const screenshot=path.join(fixture,`list-${width}.png`); fs.copyFileSync(browser('full-screenshot').path,screenshot);
      console.log(`UI PASS 01/06/07/13: ${width} 新建/修改三频率/启停/菜单顺序/无横向滚动；${screenshot}；${formScreenshot}`);
    }
    click('[data-new-recurring]'); fill('#task-content',' '.repeat(4)); click('form button[type="submit"]'); browser('wait',['--text','不能只有空格']);
    fill('#task-content','测试无人员'); click('form button[type="submit"]'); browser('wait',['--text','请至少选择一位']);
    click(`[data-employee-id="${auth.ids.a}"]`); select('#task-frequency','weekly'); click('form button[type="submit"]'); browser('wait',['--text','每周至少选择一天']);
    select('#task-frequency','monthly'); fill('#task-month-day','1.5'); click('form button[type="submit"]'); browser('wait',['--text','1 到 31 的整数']);
    click('[data-cancel-recurring]');
    for (const who of ['a','client']) {
      login(auth.tokens[who]); browser('wait',['--text','没有权限，只有管理员可以使用固定任务']);
      assert.equal(evaluate("document.querySelectorAll('aside a[href=\"/recurring-tasks\"]').length"),0);
      assert.equal(evaluate("document.querySelectorAll('[data-recurring-tasks] form').length"),0);
      for(const method of ['GET','POST','PATCH']) assert.equal(evaluate(`fetch('/api/recurring-tasks',{method:${JSON.stringify(method)},headers:{Authorization:'Bearer '+localStorage.getItem('authToken'),'Content-Type':'application/json'},...(${JSON.stringify(method)}==='GET'?{}:{body:'{}'})}).then(r=>r.status)`),403);
    }
    evaluate("localStorage.removeItem('authToken');location.href='/recurring-tasks'"); browser('wait',['--url','/login']);
    assert.equal(evaluate("fetch('/api/recurring-tasks').then(r=>r.status)"),401);
    console.log('UI PASS 08/10：员工与客户无菜单、直接打开页面拒绝、接口403；匿名跳转登录/401；表单四类边界提示正确');
    console.log('RECURRING TASKS UI: ALL PASS; '+fixture);
  } finally {
    if(page) command(['tab','close','--page',page]); server.kill('SIGTERM'); db.close(); fs.closeSync(log);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
