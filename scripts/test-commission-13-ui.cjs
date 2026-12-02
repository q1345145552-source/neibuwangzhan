/* eslint-disable @typescript-eslint/no-require-imports -- Orca、本地生产构建和临时数据库；不访问线上。 */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca';
const port=Number(process.env.ORDER_ENTRY_TEST_PORT||3233),origin=`http://127.0.0.1:${port}`;
let page;
function command(args){const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const data=JSON.parse(r.stdout);assert(data.ok,r.stdout);return data.result;}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
async function main(){
 assert.equal(new URL(origin).hostname,"127.0.0.1");
 const result=spawnSync(process.execPath,['scripts/test-commission-13.cjs'],{encoding:'utf8',timeout:60000});assert.equal(result.status,0,result.stdout+result.stderr);
 const fixture=result.stdout.match(/COMMISSION 13: \d+ groups passed; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json')));
 const guard=path.join(fixture,'deny-network.cjs');fs.writeFileSync(guard,"global.fetch=async()=>{throw Error('NETWORK_DISABLED_ROUND13_UI')};\n");
 const log=fs.openSync(path.join(fixture,'server.log'),'w');
 const server=spawn(process.execPath,['--require',guard,'node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'round13-fixture',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:'',COMMERCE_PILOT_ENABLED:'1'},stdio:['ignore',log,log]});
 const login=(actor,url)=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens[actor])});location.href=${JSON.stringify(url)}`);
 const mainText=()=>evaluate("document.querySelector('main').textContent");
 try{
  for(let attempt=0;;attempt++){const ready=await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true)}).on('error',()=>resolve(false)));if(ready)break;if(attempt>100||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'server.log'),'utf8'));await new Promise(resolve=>setTimeout(resolve,100));}
  page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
  login('a','/messages');browser('wait',['--text',auth.names.b]);browser('snapshot',['--interactive']);
  evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes(${JSON.stringify(auth.names.b)}))?.click()`);
  browser('wait',['--text','PRIVATE-13']);browser('snapshot',['--interactive']);
  evaluate("Array.from(document.querySelectorAll('main button, main a, main [role=button]')).find(e=>e.textContent.includes('PRIVATE-13'))?.click()");
  page=command(['tab','list']).tabs.find(t=>t.url===origin+'/orders/PRIVATE-13').browserPageId;browser('snapshot',['--interactive']);
  browser('wait',['--text','没有权限查看这张单']);assert(mainText().includes('没有权限查看这张单'));
  console.log('UI PASS 07a 聊天里的乙单卡片点击后显示没有权限查看这张单');
  browser('goto',['--url',origin+'/notifications']);browser('wait',['--text','乙的订单第3步提醒']);browser('snapshot',['--interactive']);
  evaluate("Array.from(document.querySelectorAll('main button')).find(e=>e.textContent.includes('乙的订单第3步提醒'))?.click()");
  browser('wait',['--text','没有权限查看这张单']);assert(mainText().includes('没有权限查看这张单'));
  console.log('UI PASS 07b 消息中心订单通知点击后显示同一无权限文案');
  browser('goto',['--url',origin+'/orders/HANDLED-13']);browser('wait',['--text','无权查看金额']);let text=mainText();assert(text.includes(auth.names.client));assert(text.includes('HANDLED-13步骤3'));assert(!text.includes('2,468.37'));
  console.log('UI PASS 09 第3步经办人可见客户和步骤，金额隐藏');
  browser('goto',['--url',origin+'/documents']);browser('wait',['--text','MINE-13文件']);text=mainText();assert(!text.includes('PRIVATE-13文件'));assert(text.includes('HANDLED-13文件'));
  console.log('UI PASS 03 文档管理页无乙的文件，保留甲和经办文件');
  browser('goto',['--url',origin+'/customers/'+auth.customer]);browser('wait',['--text',auth.names.client]);browser('wait',['--text','580.23']);text=mainText();assert(!text.includes('2,468.37'));assert(!text.includes('8,642.19'));
  console.log('UI PASS 04 客户详情金额580.23，仅算负责人和收款人订单');
  fs.writeFileSync(path.join(fixture,'round13-screenshot.json'),JSON.stringify(browser('screenshot')));
  console.log('COMMISSION 13 UI: ALL PASS; '+fixture);
 }finally{try{for(const tab of command(['tab','list']).tabs.filter(t=>t.url.startsWith(origin+'/')))command(['tab','close','--page',tab.browserPageId]);}finally{server.kill('SIGTERM');fs.closeSync(log);}}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
