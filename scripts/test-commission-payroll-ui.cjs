/* eslint-disable @typescript-eslint/no-require-imports -- Orca，本地生产页面及隔离合成数据。 */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca',port=3215,origin=`http://127.0.0.1:${port}`;
let page;
function command(args){const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=text=>browser('wait',['--text',text]);
function month(value){evaluate(`(()=>{const el=document.querySelector('main input[type=month]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);}
async function main(){
 const test=spawnSync(process.execPath,['scripts/test-commission-payroll.cjs'],{encoding:'utf8',timeout:60000});assert.equal(test.status,0,test.stdout+test.stderr);
 const fixture=test.stdout.match(/COMMISSION PAYROLL: \d+ groups passed; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))),db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
 const log=fs.openSync(path.join(fixture,'ui-server.log'),'w');
 const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'payroll-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
 try{
  for(let i=0;;i++){if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false))))break;if(i>100||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'ui-server.log'),'utf8'));await new Promise(r=>setTimeout(r,100));}
  page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
  evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens.admin)});location.href='/internal/payslips'`);wait('生成工资单');month('2026-12');wait('工资员工甲');
  const december=db.prepare("SELECT * FROM payslips WHERE employee_id=? AND month='2026-12'").get(auth.employee);
  assert.equal(evaluate(`document.querySelector('[data-payslip-id="${december.id}"]').cells[5].querySelectorAll('input').length`),0);
  assert.equal(evaluate(`document.querySelector('[data-payslip-id="${december.id}"]').cells[5].textContent.trim()`),december.commission.toFixed(2));
  evaluate(`Array.from(document.querySelector('[data-payslip-id="${december.id}"]').querySelectorAll('button')).find(b=>b.textContent==='详情').click()`);wait('返佣明细');
  assert(evaluate("document.querySelector('[aria-label=计算明细]').innerText.includes('PAY-CNY')&&document.querySelector('[aria-label=计算明细]').innerText.includes('汇率 4.8')"));
  console.log('UI PASS modern commission read-only; detail shows order/currency/rate/THB and saved commission.');
  browser('viewport',['--width','390','--height','844','--mobile']);assert(evaluate('document.documentElement.scrollWidth<=window.innerWidth'));console.log('Mobile detail screenshot: '+browser('screenshot').path);
  browser('goto',['--url',origin+'/internal/payslips']);wait('生成工资单');month('2026-11');wait('工资员工甲');
  const old=db.prepare("SELECT id FROM payslips WHERE employee_id=? AND month='2026-11'").get(auth.employee);
  assert.equal(evaluate(`document.querySelector('[data-payslip-id="${old.id}"]').cells[5].querySelector('input').value`),'678.9');
  console.log('UI PASS November manual commission input retained.');
  month('2027-01');wait('工资员工甲');const jan=db.prepare("SELECT * FROM payslips WHERE employee_id=? AND month='2027-01'").get(auth.employee);
  assert(jan.commission<0);assert.equal(evaluate(`document.querySelector('[data-payslip-id="${jan.id}"]').cells[5].textContent.trim()`),jan.commission.toFixed(2));
  month('2027-02');wait('工资员工乙');const feb=db.prepare("SELECT id FROM payslips WHERE employee_id=? AND month='2027-02'").get(auth.other);
  evaluate(`Array.from(document.querySelector('[data-payslip-id="${feb.id}"]').querySelectorAll('button')).find(b=>b.textContent==='详情').click()`);wait('待设汇率');
  console.log('UI PASS negative commission and locked pending-rate snapshot.');
  browser('goto',['--url',origin+'/internal/commissions']);wait('每笔明细');month('2026-12');wait('已进2026-12工资单');assert(evaluate("document.querySelector('section[aria-label=每笔明细]').innerText.includes('已进2026-12工资单')"));
  evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens.employee)});location.href='/internal'`);wait('我的工资单');
  const own=evaluate("fetch('/api/payslips?month=all',{headers:{Authorization:'Bearer '+localStorage.getItem('authToken')}}).then(r=>r.json())");assert(own.length);assert(own.every(p=>p.employee_id===auth.employee));
  browser('wait',['--selector',`[data-my-payslip-id="${december.id}"]`]);evaluate(`document.querySelector('[data-my-payslip-id="${december.id}"]').querySelector('button').click()`);wait('返佣明细');assert(evaluate("document.querySelector('[aria-label=计算明细]').innerText.includes('PAY-CNY')"));
  browser('viewport',['--width','1440','--height','1000']);console.log('Employee detail screenshot: '+browser('screenshot').path);
  console.log('COMMISSION PAYROLL UI: ALL PASS; '+fixture);
 }finally{if(page)command(['tab','close','--page',page]);server.kill('SIGTERM');db.close();fs.closeSync(log);}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
