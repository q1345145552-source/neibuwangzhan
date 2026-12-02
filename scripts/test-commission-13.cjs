/* eslint-disable @typescript-eslint/no-require-imports -- Node 24，真实路由，临时SQLite，禁止联网。 */
// 老板 2026 年 12 月 2 日定：所有员工订单入口复用第11轮看单/第12轮看钱范围。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const RealDate = Date, fixedNow = Date.now();
global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [fixedNow])); } static now() { return fixedNow; } };
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-commission-13-');
Object.assign(process.env, { DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,NODE_ENV:'test',ALLOW_EMPTY_DB:'1',JWT_SECRET:'round13-fixture',COMMERCE_PILOT_ENABLED:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:'' });
const compile = s => ts.transpileModule(s,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
require.extensions['.ts']=(m,file)=>m._compile(compile(fs.readFileSync(file,'utf8')),file);
const resolve=Module._resolveFilename;
Module._resolveFilename=function(id,...rest){return resolve.call(this,id.startsWith('@/')?path.join(root,'src',id.slice(2)):id,...rest);};
let network=0;global.fetch=async()=>{network++;throw Error('ROUND13_NETWORK_DISABLED');};
const db=require('../src/lib/db.ts').getDb(),{signToken}=require('../src/lib/auth.ts'),{NextRequest}=require('next/server');
// 临时空库的历史建表顺序：status_locked迁移在customers建表前，测试补齐已有库字段。
db.exec('ALTER TABLE customers ADD COLUMN status_locked INTEGER NOT NULL DEFAULT 0');
const {uploadsDir}=require('../src/lib/uploads.ts');fs.mkdirSync(uploadsDir,{recursive:true});
const files={search:'search',docs:'documents',file:'files/[filename]',customers:'customers',customer:'customers/[id]',list:'orders',detail:'orders/[id]',steps:'steps/assigned',count:'orders/unclassified-count',stats:'dashboard/stats',workload:'internal/workload',workDetails:'internal/workload-details',weekly:'internal/weekly-report',auto:'work-reports/auto',picker:'work-reports/search',options:'company-archives/options',problem:'problems/[id]',problems:'problems',chat:'chat',group:'chat/group-messages',notifications:'notifications',audit:'audit-logs',feedback:'internal/client-feedback',ratings:'customer-ratings',gifts:'customer-ratings/gifts',points:'internal/points',folder:'my-folder',delivery:'visualization/delivery',issues:'issues',shopList:'commerce/orders',shopDetail:'commerce/orders/[id]',shopPage:'commerce/orders/page',reports:'work-reports',report:'work-reports/[id]'};
const routes=Object.fromEntries(Object.entries(files).map(([k,v])=>[k,require('../src/app/api/'+v+'/route.ts')]));
const names={a:'入口员工甲',b:'入口员工乙',admin:'入口管理员',client:'入口客户'},users={},tokens={};
const orderIds=['MINE-13','PRIVATE-13','HANDLED-13','RECEIVER-13','CLAIM-13'];
let groups=0;const pass=s=>{groups++;console.log('PASS '+s);};
const snapshot=()=>db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'" ORDER BY rowid').all()]);
async function call(which,actor='a',query='',id='',method='GET',body,extra={}){
 const route=typeof which==='string'?routes[which]:which;
 const r=await route[method](new NextRequest('http://fixture/api/'+(files[which]||'baseline')+query,{method,headers:{Authorization:'Bearer '+tokens[actor],'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}),{params:Promise.resolve({id,filename:id,...extra})});
 return {status:r.status,body:r.headers.get('content-type')?.includes('json')?await r.json():Buffer.from(await r.arrayBuffer()).toString()};
}
const group=(r,type)=>r.body.find(g=>g.type===type).items;
function noMoney(value){const s=JSON.stringify(value);for(const n of ['2468.37','8642.19','7654.32'])assert(!s.includes(n),'金额泄露 '+s);}
function baseline(file){
 const dir=process.env.ROUND13_BASELINE_ROOT;if(!dir)return null;
 const filename=path.join(root,file),m=new Module(filename);m.filename=filename;m.paths=Module._nodeModulePaths(path.dirname(filename));
 let source=fs.readFileSync(path.join(dir,file),'utf8');
 // 搜索/个人工作台的前版本依赖也要来自开工前源码。
 source=source.replaceAll('"@/lib/workspace-data"',JSON.stringify(path.join(dir,'src/lib/workspace-data.ts')));
 m._compile(compile(source),filename);return m.exports;
}
async function main(){
 const audit=JSON.parse(fs.readFileSync(path.join(root,'scripts/commission-13-api-audit.json'),'utf8')).apis;
 assert.equal(new Set(audit.map(row=>row.api)).size,audit.length);
 for(const row of audit){assert(fs.existsSync(path.join(root,row.source)));assert(row.methods.length);assert(row.result);}
 for(const route of Object.values(files))assert(audit.some(row=>row.api==='/api/'+route),route+' 缺少审计结果');
 pass(`01 已逐项记录${audit.length}个接口路径的方法、处理结果和未改原因`);
 for(const [key,name] of Object.entries(names)){
  const id=Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name,key==='admin'?'admin':key==='client'?'client':'employee').lastInsertRowid);
  users[key]=db.prepare('SELECT * FROM employees WHERE id=?').get(id);tokens[key]=await signToken(users[key]);
 }
 const customer=Number(db.prepare("INSERT INTO customers(company_name,status,status_locked,claimed_by,total_deal_amount) VALUES (?,'已合作',1,?,999999)").run(names.client,names.a).lastInsertRowid);
 const docs={},steps={};
 for(const [i,id] of orderIds.entries()){
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,status,responsible_person,total_amount,currency) VALUES (?,?,1,?,'进行中',?,?,'CNY')").run(id,i===1?'乙专属秘密客户':names.client,i===4?'storefront-unclassified':'company-reg',i===0?names.a:i===4?'':names.b,[123.45,7654.32,2468.37,456.78,8642.19][i]);
  for(let j=1;j<=3;j++){
   const sid=Number(db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,status,assignee,completed_at) VALUES (?,?,?, ?,?,'2026-12-02 01:00:00')").run(id,id+'步骤'+j,j,j===1?'已完成':'进行中',i===2&&j===3?names.a:i===0?names.a:names.b).lastInsertRowid);if(j===3)steps[id]=sid;
  }
  docs[id]=Number(db.prepare("INSERT INTO documents(order_id,name,file_url,status) VALUES (?,?,?,'已审核')").run(id,id+'文件','/api/files/'+id+'.pdf').lastInsertRowid);
  db.prepare("INSERT INTO file_uploads(filename,original_name,uploaded_by_id,uploaded_by_role,mime_type,size) VALUES (?,?,?,'employee','application/pdf',8)").run(id+'.pdf',id+'原始文件.pdf',users.b.id);
  fs.writeFileSync(path.join(uploadsDir,id+'.pdf'),'fixture '+id);
  db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,copy_no,internal_order_id,payload) VALUES (?,?,1,1,?,'{}')").run('IN-'+id,'WEB-'+id,id);
  db.prepare("INSERT INTO audit_logs(actor,action,target_type,target_id,detail,created_at) VALUES (?,'修改订单','order',?,?,'2026-12-02 01:00:00')").run(names.a,id,'total_amount '+[123.45,7654.32,2468.37,456.78,8642.19][i]);
  db.prepare("INSERT INTO client_feedback(order_id,responsible_person,overall) VALUES (?,?,5)").run(id,names.b);
  db.prepare("INSERT INTO rating_gifts(source_order_no,customer_name,qualified_at) VALUES (?,?,'2026-12-02 01:00:00')").run('WEB-'+id,i===1?'乙专属秘密客户':names.client);
 }
 for(const id of ['MINE-13','HANDLED-13','PRIVATE-13','RECEIVER-13']){
  db.prepare("INSERT INTO finances(order_id,type,amount,status,created_by,slip_file) VALUES (?,'income',12.34,'paid',?,?)").run(id,id==='RECEIVER-13'?names.a:names.b,'/api/files/'+id+'-slip.pdf');
  fs.writeFileSync(path.join(uploadsDir,id+'-slip.pdf'),'financial fixture');
 }
 const problem=Number(db.prepare("INSERT INTO problems(problem_number,company_name,description,assignee,source,order_id) VALUES ('P13',?,'问题内容',?,'内部发现','PRIVATE-13')").run(names.client,names.a).lastInsertRowid);
 const issue=Number(db.prepare("INSERT INTO issue_tickets(ticket_number,description,assignee,created_by,ref_type,ref_id) VALUES ('I13','工单说明',?,?,'order','PRIVATE-13')").run(names.a,names.b).lastInsertRowid);
 const archive=Number(db.prepare("INSERT INTO company_archives(name_zh,order_id,created_by,updated_by) VALUES ('入口档案','MINE-13',?,?)").run(names.a,names.a).lastInsertRowid);
 void archive;
 // 历史评价来自甲，但当前已不是经办人；不得因旧评价泄露订单。
 db.prepare("INSERT INTO step_ratings(id,source_order_no,internal_order_id,line_no,copy_no,step_order,step_name,assignee,stars,customer_name,rated_at) VALUES ('R13','WEB-PRIVATE-13','PRIVATE-13',1,1,1,'秘密步骤',?,5,'乙专属秘密客户','2026-12-02 01:00:00')").run(names.a);
 const chatSent=await call('chat','b','','','POST',{other:names.a,card_type:'order',card_id:'PRIVATE-13'});assert.equal(chatSent.status,201);assert(!JSON.stringify(chatSent.body).includes('7654.32'));
 db.prepare('UPDATE messages SET is_read=1').run();
 db.prepare("INSERT INTO notifications(type,title,body,recipient,related_type,related_id) VALUES ('','轮到你了','乙的订单第3步提醒',?,'order','PRIVATE-13')").run(names.a);
 db.prepare("INSERT INTO notifications(type,title,body,recipient,related_type,related_id) VALUES ('','收入未到账','订单 HANDLED-13 记的收入 ¥2468.37，核对为未到账',?,'order','HANDLED-13')").run(names.a);
 // 三种商城父单：混合可见、全不可见、收款人全可看钱。
 const sku=require('../src/lib/commerce-catalog.ts').ORDERABLE_SKUS[0];
 db.prepare("INSERT INTO commerce_products(id,sku,name,price_cents,active) VALUES ('PROD13',?,'商城测试商品',10000,1)").run(sku);
 db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,status,responsible_person,total_amount) VALUES ('SHOP-PRIVATE','商城秘密客户',1,'company-reg','进行中',?,100)").run(names.b);
 for(const [sale,ids]of [['SALE-MIX13',['MINE-13','HANDLED-13','PRIVATE-13']],['SALE-PRIVATE13',['SHOP-PRIVATE']],['SALE-MONEY13',['RECEIVER-13']]]){
  db.prepare("INSERT INTO commerce_sales(id,buyer_account_id,buyer_name,request_id,request_json,total_cents) VALUES (?,?,?,?,'{}',?)").run(sale,users.client.id,names.client,sale,10000*ids.length);
  db.prepare("INSERT INTO commerce_invoices(id,sale_id,total_cents) VALUES (?,?,?)").run('INV-'+sale,sale,10000*ids.length);
  db.prepare("INSERT INTO commerce_lines(id,sale_id,line_no,product_id,sku,name,product_revision,unit_cents,quantity,total_cents,template_key) VALUES (?,?,1,'PROD13',?,'商城测试商品',1,10000,?,?,'unclassified-v1')").run('LINE-'+sale,sale,sku,ids.length,10000*ids.length);
  for(const [i,id]of ids.entries())db.prepare("INSERT INTO commerce_fulfillments(line_id,copy_no,order_id,allocated_cents) VALUES (?,?,?,10000)").run('LINE-'+sale,i+1,id);
 }
 db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,status,responsible_person) VALUES ('NULL-PRIVATE','空子服务秘密客户',1,NULL,'进行中',?)").run(names.b);
 db.prepare("INSERT INTO documents(order_id,name,file_url) VALUES ('NULL-PRIVATE','空子服务文件','/api/files/NULL-PRIVATE.pdf')").run();
 db.prepare("INSERT INTO documents(order_id,name,file_url) VALUES ('PRIVATE-13','长文件名','/api/files/MINE-13.pdfx')").run();
 db.prepare("INSERT INTO file_uploads(filename,original_name,uploaded_by_id,uploaded_by_role,mime_type,size) VALUES ('HANDLED-13-slip.pdf','经办收入凭证',?,'employee','application/pdf',8)").run(users.a.id);
 const report=Number(db.prepare("INSERT INTO work_reports(employee_name,report_date,completed_items,related_objects,completed_items_zh,summary) VALUES (?,'2026-12-02',?,?,?,'')").run(names.a,JSON.stringify([{text:'PRIVATE-13 乙专属秘密客户 7654.32',type:'order',refId:'PRIVATE-13',href:'/orders/PRIVATE-13'},{text:'HANDLED-13 2468.37',type:'order',refId:'HANDLED-13',href:'/orders/HANDLED-13'},'手填事项']),JSON.stringify([{type:'order',id:'PRIVATE-13',name:'乙专属秘密客户'},{type:'order',id:'HANDLED-13',name:'HANDLED-13 2468.37'}]),'PRIVATE-13 乙专属秘密客户 7654.32').lastInsertRowid);
 const before=snapshot();
 for(const q of ['PRIVATE-13','乙专属秘密客户','WEB-PRIVATE-13']){
  const r=await call('search','a','?q='+encodeURIComponent(q));assert.equal(r.status,200);for(const type of ['orders','documents','files'])assert.equal(group(r,type).length,0,q+' '+type);
 }
 let r=await call('search','a','?q=MINE-13');assert(group(r,'orders').some(x=>x.id==='MINE-13'));assert(group(r,'documents').length);assert(group(r,'files').length);
 r=await call('search','a','?q=HANDLED-13');assert(group(r,'orders').length);assert(group(r,'files').length);noMoney(r.body);pass('02 全局订单/文件搜索拒绝乙单号/客户，甲自己的和经办订单可搜，无金额');
 const docRows=(await call('docs')).body;assert(!docRows.some(x=>x.order_id==='PRIVATE-13'));assert(docRows.some(x=>x.order_id==='HANDLED-13'));
 for(const name of ['PRIVATE-13.pdf','PRIVATE-13-slip.pdf']){r=await call('file','a','',name);assert.equal(r.status,403);}
 assert.equal((await call('file','a','','HANDLED-13.pdf')).status,200);assert.equal((await call('file','a','','HANDLED-13-slip.pdf')).status,403);
 assert.equal((await call('file','a','','RECEIVER-13-slip.pdf')).status,200);
 assert.equal((await call('file','a','','NULL-PRIVATE.pdf')).status,403);
 assert.equal((await call('file','a','','MINE-13.pdf')).status,200);
 assert(!group(await call('search','a','?q='+encodeURIComponent('经办收入凭证')),'files').length);
 assert.equal((await call('docs','a','','','POST',{name:'越权文件',order_id:'PRIVATE-13'})).status,403);
 assert.equal((await call('docs','a','?id='+docs['PRIVATE-13'],'','DELETE')).status,403);pass('03 文档列表/直链下载权限，普通经办人可读文件但不可读收款凭证');
 const mine= (await call('customers')).body.find(x=>x.id===customer);assert.equal(mine.total_deal_amount,580.23);assert.equal(mine.order_count,4);
 r=await call('customer','a','',String(customer));assert.equal(r.body.total_deal_amount,580.23);assert.equal(r.body.order_count,4);
 const rows=(await call('list')).body.filter(x=>x.customer_name===names.client);assert.deepEqual(new Set(rows.map(x=>x.id)),new Set(['MINE-13','HANDLED-13','RECEIVER-13','CLAIM-13']));noMoney(rows.filter(x=>x.can_view_money===false));
 // 单独的两单客户，验证题目中的甲单+乙单。
 const two=Number(db.prepare("INSERT INTO customers(company_name,status,status_locked,claimed_by) VALUES ('甲乙共用客户','已合作',1,?)").run(names.a).lastInsertRowid);
 for(const [id,owner,amount] of [['TWO-A',names.a,10.01],['TWO-B',names.b,20.02]])db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,status,responsible_person,total_amount) VALUES (?,'甲乙共用客户',1,'company-reg','进行中',?,?)").run(id,owner,amount);
 assert.equal((await call('customer','a','',String(two))).body.total_deal_amount,10.01);assert.equal((await call('customer','a','',String(two))).body.order_count,1);assert.equal((await call('customer','admin','',String(two))).body.total_deal_amount,30.03);
 assert.equal((await call('list','a','?customer_name='+encodeURIComponent('甲乙共用客户'))).body.filter(x=>x.customer_name==='甲乙共用客户').length,1);
 pass('04 客户列表/详情只算可见单，金额仅负责人/收款人；甲乙两单客户甲10.01、管理员30.03');
 const work=(await call('workload')).body.employees;assert.equal(work.length,1);assert.equal(work[0].name,names.a);
 r=await call('workDetails','a','?employee='+encodeURIComponent(names.b)+'&type=order_steps');assert.equal(r.status,403);
 r=await call('workDetails','a','?employee='+encodeURIComponent(names.a)+'&type=order_steps');assert(r.body.data.some(x=>x.order_id==='HANDLED-13'));assert(!r.body.data.some(x=>x.order_id==='PRIVATE-13'));
 assert((await call('weekly')).body.employees.every(e=>e.name===names.a));assert.equal((await call('steps','a','?user='+encodeURIComponent(names.b))).status,403);
 assert(!(await call('steps','a','?user='+encodeURIComponent(names.a))).body.some(x=>x.order_id==='PRIVATE-13'));r=await call('delivery');assert.equal(r.status,200);assert(!r.body.items.some(x=>x.id==='PRIVATE-13'));assert(r.body.items.some(x=>x.id==='HANDLED-13'));noMoney(r.body);pass('05 工作量/明细/周报/我的环节/交付看板仅可见范围，不能参数越权');
 r=await call('auto','a','?date=2026-12-02');assert.equal(r.status,200);assert(!r.body.groups[0].items.some(x=>x.id==='PRIVATE-13'));assert(r.body.groups[0].items.some(x=>x.id==='HANDLED-13'));noMoney(r.body);
 for(const q of ['PRIVATE-13','乙专属秘密客户','WEB-PRIVATE-13'])assert.equal((await call('picker','a','?type=order&q='+encodeURIComponent(q))).body.length,0);
 assert((await call('picker','a','?type=order&q=WEB-HANDLED-13')).body.some(x=>x.id==='HANDLED-13'));pass('06 日报自动带出及精确/模糊客户站单号搜索均按当前订单范围');
 for(const key of ['reports','report']){const saved=await call(key,'a','',key==='report'?String(report):'');assert.equal(saved.status,200);const text=JSON.stringify(saved.body);assert(!text.includes('PRIVATE-13'));assert(!text.includes('乙专属秘密客户'));noMoney(saved.body);assert(text.includes('HANDLED-13'));}
 assert.equal(group(await call('search','a','?q=PRIVATE-13'),'reports').length,0);
 r=await call('chat','a','?other='+encodeURIComponent(names.b));assert(r.body.messages.some(x=>x.order_id==='order:PRIVATE-13'));noMoney(r.body);
 const notes=(await call('notifications')).body;assert(notes.some(x=>x.related_id==='PRIVATE-13'));noMoney(notes);
 for(const id of ['PRIVATE-13']){r=await call('detail','a','',id);assert.equal(r.status,403);assert.deepEqual(r.body,{error:'没有权限查看这张单'});}
 assert(fs.readFileSync(path.join(root,'src/app/(app)/orders/[id]/page.tsx'),'utf8').includes('err.message === "没有权限查看这张单"'));pass('07 聊天卡片/订单通知保留，点击的详情接口统一403文案，通知正文不带收款金额');
 r=await call('options');assert(!r.body.orders.some(x=>x.id==='PRIVATE-13'));assert(r.body.orders.some(x=>x.id==='HANDLED-13'));
 assert.equal((await call('problem','a','',String(problem))).body.order_id,'');assert.equal((await call('problems')).body.find(x=>x.id===problem).order_id,'');
 assert.equal((await call('problem','a','',String(problem),'PATCH',{order_id:'PRIVATE-13'})).status,403);
 assert.equal((await call('issues')).body.find(x=>x.id===issue).ref_id,'');
 assert.equal((await call('issues','a','','','POST',{description:'越权关联',assignee:names.a,ref_type:'order',ref_id:'PRIVATE-13'})).status,403);
 assert.equal(db.prepare('SELECT order_id FROM problems WHERE id=?').get(problem).order_id,'PRIVATE-13');pass('08 公司档案选项/问题详情关联隐藏；越权关联拒绝，历史关联不改');
 for(const which of ['search','docs','auto','picker','options','workDetails','weekly','feedback','ratings','gifts','audit']){
  const query={search:'?q=HANDLED-13',auto:'?date=2026-12-02',picker:'?type=order&q=HANDLED-13',workDetails:'?employee='+encodeURIComponent(names.a)+'&type=order_steps'}[which]||'';
  r=await call(which,'a',query);assert.equal(r.status,200,which);noMoney(r.body);
 }
 assert(!(await call('feedback')).body.records.some(x=>x.order_id==='PRIVATE-13'));assert.equal((await call('feedback','a','?order_id=PRIVATE-13')).status,403);
 assert.equal((await call('ratings')).body.ratings.length,0);assert(!(await call('gifts')).body.gifts.some(x=>x.order_id==='PRIVATE-13'));
 assert(!(await call('audit')).body.some(x=>x.target_id==='PRIVATE-13'));pass('09 第3步经办人在各入口可见无金额；历史日志/评价/赠礼/反馈补齐');
 for(const route of ['shopList','shopPage']){
  const shop=await call(route);assert.equal(shop.status,200,route);const items=route==='shopList'?shop.body:shop.body.items;
  assert(!items.some(x=>x.id==='SALE-PRIVATE13'));const mixed=items.find(x=>x.id==='SALE-MIX13');assert(mixed);
  assert(!Object.hasOwn(mixed,'billing'));assert(!Object.hasOwn(mixed,'invoice'));assert(!Object.hasOwn(mixed,'total_cents'));
  assert.equal(mixed.lines[0].quantity,2);assert(!mixed.lines[0].fulfillments.some(x=>x.order_id==='PRIVATE-13'));
  const handled=mixed.lines[0].fulfillments.find(x=>x.order_id==='HANDLED-13');assert(handled);assert(!Object.hasOwn(handled,'allocated_cents'));
 }
 assert.equal((await call('shopDetail','a','','SALE-PRIVATE13')).status,403);
 assert.equal((await call('shopDetail','a','','SALE-MONEY13')).body.total_cents,10000);
 assert.equal((await call('shopPage','a','?search=SALE-PRIVATE13&limit=1')).body.items.length,0);
 pass('补充 商城购买单/详情/分页按办理单过滤；混合父单无整笔金额/账单，经办人无分摊金额');
 // 题目第10项：逐字段比较开工前源码；管理员/客户GET所有变更入口与未变更核心入口。
 let compared=0;
 if(process.env.ROUND13_BASELINE_ROOT){
  for(const key of Object.keys(files)){
   const old=baseline('src/app/api/'+files[key]+'/route.ts');
   const queries={search:['?q=13'],workDetails:['?employee='+encodeURIComponent(names.b)+'&type=order_steps','?employee='+encodeURIComponent(names.b)+'&type=influencer_steps'],auto:['?date=2026-12-02'],picker:['?type=order&q=13','?type=order&q=WEB-PRIVATE-13'],steps:['?user='+encodeURIComponent(names.b)],chat:['?other='+encodeURIComponent(names.b)],group:['?group_id=999999'],points:['?month=2026-12']}[key]||[''];
   const id=key==='customer'?String(customer):key==='problem'?String(problem):key==='file'?'PRIVATE-13.pdf':key==='detail'?'PRIVATE-13':key==='shopDetail'?'SALE-MIX13':key==='report'?String(report):'';
   for(const actor of ['admin','client'])for(const q of queries){assert.deepEqual(await call(key,actor,q,id),await call(old,actor,q,id),key+' '+actor+' '+q);compared++;}
  }
 }else console.log('SKIP 开工前逐字段比较：未指定 ROUND13_BASELINE_ROOT');
 // 前后原记录逐行不变；测试中新添的两单客户除外。
 const now=snapshot();for(const [table,rows]of before){const values=new Set(now.find(([name])=>name===table)[1].map(row=>JSON.stringify(row)));for(const row of rows)assert(values.has(JSON.stringify(row)),table+' 历史行发生变化');}
 assert.equal(network,0);pass(`10 管理员/客户${compared}项响应与开工前逐字段一致；读取/拒绝不改原记录、不联网`);
 fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,names,customer,problem,steps,docs}));
 console.log(`COMMISSION 13: ${groups} groups passed; ${fixture}`);
}
main().catch(e=>{console.error(e);process.exitCode=1;});
