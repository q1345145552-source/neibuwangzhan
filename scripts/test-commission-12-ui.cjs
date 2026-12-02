/* eslint-disable @typescript-eslint/no-require-imports -- Orca、本地生产构建、合成账单服务；不访问线上。 */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca';
const port=Number(process.env.ORDER_MONEY_TEST_PORT||3222),origin=`http://127.0.0.1:${port}`;
let page;
function command(args){const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const data=JSON.parse(r.stdout);assert(data.ok,r.stdout);return data.result;}
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
async function main(){
 const result=spawnSync(process.execPath,['scripts/test-commission-12.cjs'],{encoding:'utf8',timeout:60000});assert.equal(result.status,0,result.stdout+result.stderr);
 const fixture=result.stdout.match(/COMMISSION 12: \d+ groups passed; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json')));
 const db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
 // 仅测试库：保持第三步待处理状态，以便界面验收客户与步骤显示。
 db.prepare("UPDATE order_steps SET status='进行中',completed_at=NULL WHERE order_id='HANDLED' AND step_order=3").run();
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
 const remoteOrigin=`http://127.0.0.1:${port+1}`;
 const remoteScript=path.join(fixture,'local-payment-server.cjs');
 fs.writeFileSync(remoteScript,`const http=require('node:http');const data=${JSON.stringify(auth.paymentData)};const png=Buffer.from(${JSON.stringify(png.toString('base64'))},'base64');http.createServer((req,res)=>{if(req.url.startsWith('/api/sync/payment/receipts/')){res.writeHead(200,{'content-type':'image/png'});res.end(png)}else if(req.url.startsWith('/api/sync/payment?')){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(data))}else{res.writeHead(404,{'content-type':'application/json'});res.end('{"error":"fixture only"}')}}).listen(${port+1},'127.0.0.1');`);
 const remote=spawn(process.execPath,[remoteScript],{stdio:'ignore'});
 for(let attempt=0;;attempt++){const ready=await new Promise(resolve=>http.get(remoteOrigin,r=>{r.resume();resolve(true)}).on('error',()=>resolve(false)));if(ready)break;if(attempt>50)throw Error('本地合成账单服务启动失败');await new Promise(resolve=>setTimeout(resolve,100));}
 const guard=path.join(fixture,'deny-network.cjs');fs.writeFileSync(guard,`const originalFetch=global.fetch;global.fetch=(url,init)=>{if(new URL(String(url)).origin!==${JSON.stringify(remoteOrigin)})throw Error('NETWORK_DISABLED_ROUND12_UI');return originalFetch(url,init)};\n`);
 const log=fs.openSync(path.join(fixture,'server.log'),'w');
 const server=spawn(process.execPath,['--require',guard,'node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'round12-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:remoteOrigin,SYNC_SECRET:'fixture-only'},stdio:['ignore',log,log]});
 const login=(actor,url)=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(auth.tokens[actor])});location.href=${JSON.stringify(url)}`);
 const mainText=()=>evaluate("document.querySelector('main').textContent");
 const api=(url,method='GET',body)=>evaluate(`fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},headers:{Authorization:'Bearer '+localStorage.getItem('authToken'),'Content-Type':'application/json'},${body===undefined?'':`body:JSON.stringify(${JSON.stringify(body)}),`}}).then(async r=>({status:r.status,body:await r.json()}))`);
 try{
  for(let attempt=0;;attempt++){const ready=await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true)}).on('error',()=>resolve(false)));if(ready)break;if(attempt>100||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'server.log'),'utf8'));await new Promise(resolve=>setTimeout(resolve,100));}
  page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
  login('a','/orders/HANDLED');wait('main dl');browser('wait',['--text','金额和收款只有负责人、收款人和管理员能看']);
  let text=mainText();assert(text.includes(auth.names.client));assert(text.includes('第3步'));assert(text.includes('无权查看金额'));assert(!text.includes('9,876.54'));assert(!text.includes('客户传的付款水单'));assert(!text.includes('暂无费用记录'));assert(!text.includes('收款：还没记收入'));
  const resources=evaluate("performance.getEntriesByType('resource').map(x=>x.name)");assert(!resources.some(url=>/\/api\/orders\/HANDLED\/(finances|payment)(\/|$|\?)/.test(url)));
  fs.writeFileSync(path.join(fixture,'handler-screenshot.json'),JSON.stringify(browser('screenshot')));
  console.log('UI PASS 01 经办人详情保留客户/步骤、隐藏金额和收款/账单整区，不发finances/payment请求');
  for(const url of ['/api/orders/HANDLED/finances','/api/orders/HANDLED/payment','/api/orders/HANDLED/payment/receipts/receipt-12'])assert.equal(api(url).status,403);
  login('a','/orders?quick=all');wait('main table');const rows=evaluate("Array.from(document.querySelectorAll('main tbody tr')).map(x=>x.textContent)");assert(rows.find(row=>row.includes('WEB-HANDLED')).includes('无权查看金额'));assert(rows.find(row=>row.includes('WEB-CLAIM')).includes('无权查看金额'));
  console.log('UI PASS 02 经办人列表/未领取待分类金额显示无权；浏览器直调收款、账单、截图均403');
  login('a','/orders/MINE');wait('main dl');browser('wait',['--text','录入时间：']);text=mainText();for(const label of ['录入人：','核对时间：','待核对','已到账','未到账'])assert(text.includes(label),label);assert(!text.includes('确认收款'));
  login('b','/orders/HANDLED');wait('main dl');browser('wait',['--text','INVOICE-12']);text=mainText();for(const label of ['9,876.54','折扣 123.45','已确认收款','客户传的付款水单'])assert(text.includes(label),label);assert(!evaluate("Array.from(document.querySelectorAll('main button')).some(b=>b.textContent.includes('确认收款'))"));browser('wait',['--selector','main img[alt="客户付款.png"]']);
  assert.equal(api('/api/orders/HANDLED/payment/confirm','POST',{}).status,403);assert.equal(api('/api/orders/HANDLED/finances/verify','POST',{finance_id:1,action:'arrived'}).status,403);
  console.log('UI PASS 04 负责人看到逐笔状态和时间，网站账单金额/折扣/已付/截图；没有确认按钮，直调确认/核对403');
  login('a','/orders/RECEIVER');wait('main dl');browser('wait',['--text','录入时间：']);text=mainText();assert(text.includes('฿432.1'));assert(text.includes(auth.names.b));assert(text.includes('核对时间：'));
  console.log('UI PASS 05 收款人可见订单金额和别人录入的收款');
  login('a','/finance');wait('main table');let records=api('/api/finances').body;assert(records.every(row=>!['HANDLED','PRIVATE','CLAIM','EXPENSE'].includes(row.order_id)));text=mainText();assert(!text.includes('HANDLED'));assert(!text.includes('PRIVATE'));assert.equal(api('/api/finances/pending-verify-count').body.count,auth.count);
  console.log('UI PASS 06 费用管理界面与接口不出现仅经办订单的收款，员工角标按可看金额订单计数');
  login('a','/company-registration');wait('main table');browser('snapshot',['--interactive']);
  // 所有金额来自已脱敏的订单列表；全部页统计不混入经办/待领取订单。
  evaluate("Array.from(document.querySelectorAll('main [aria-label=订单范围] button')).find(b=>b.textContent.trim()==='全部')?.click()");browser('wait',['--text','无权查看金额']);text=mainText();assert(!text.includes('9,876.54'));assert(!text.includes('55,555.55'));assert(!text.includes('NaN'));
  console.log('UI PASS 07 业务线全部范围保留经办订单，金额统计排除受限订单且无NaN');
  login('admin','/orders/HANDLED');wait('main dl');browser('wait',['--text','INVOICE-12']);text=mainText();assert(!text.includes('无权查看金额'));assert.equal(api('/api/orders/HANDLED/payment').body.can_confirm,true);
  console.log('UI PASS 08 管理员保留订单金额和账单权限');
  console.log('COMMISSION 12 UI: ALL PASS; '+fixture);
 }finally{try{if(page)command(['tab','close','--page',page]);}finally{server.kill('SIGTERM');remote.kill('SIGTERM');db.close();fs.closeSync(log);}}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
