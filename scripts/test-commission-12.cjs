/* eslint-disable @typescript-eslint/no-require-imports -- Node 24、隔离 SQLite，真实路由、不联网。 */
// 老板 2026 年 12 月 2 日定：金额和收款只给负责人、录过收入的收款人、管理员看。
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-commission-12-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'round12-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
require.extensions['.ts'] = (m, file) => m._compile(compile(fs.readFileSync(file, 'utf8')), file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
let networkCalls = 0;
global.fetch = async () => { networkCalls++; throw Error('NETWORK_DISABLED_ROUND12'); };
const db = require('../src/lib/db.ts').getDb(), { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const access = require('../src/lib/order-access.ts');
const paymentData = { source_order_no: 'WEB-HANDLED', order_status: 'confirmed', invoice: { invoice_no: 'INVOICE-12', amount: 9876.54, currency: 'CNY', status: 'paid', discount: 123.45, discount_type: 'amount', deposit: 100, paid_at: '2026-12-01T10:00:00Z' }, receipts: [{ id: 'receipt-12', name: '客户付款.png', ext: '.png', submitted_at: '2026-12-01T09:00:00Z' }] };
// 仅替代跨系统传输；鉴权/来源查找/路由/SQL 都是真实代码，global.fetch 永远禁止联网。
const paymentModule = require('../src/lib/customer-payment.ts');
let paymentReads = 0, receiptReads = 0;
paymentModule.fetchCustomerPayment = async () => { paymentReads++; return structuredClone(paymentData); };
paymentModule.fetchCustomerReceipt = async () => { receiptReads++; return { body: new Uint8Array([1,2,3]).buffer, type: 'image/png', name: '客户付款.png' }; };
const routes = Object.fromEntries(Object.entries({ list: 'orders', detail: 'orders/[id]', finances: 'orders/[id]/finances', verify: 'orders/[id]/finances/verify', payment: 'orders/[id]/payment', receipt: 'orders/[id]/payment/receipts/[rid]', confirm: 'orders/[id]/payment/confirm', global: 'finances', count: 'finances/pending-verify-count', dashboard: 'dashboard/stats', steps: 'orders/[id]/steps' }).map(([key,p]) => [key, require('../src/app/api/' + p + '/route.ts')]));
const tokens = {}, users = {}, names = { a: '金额员工甲', b: '金额员工乙', admin: '金额管理员', client: '金额客户', ann: 'Ann', ing: 'Ing' };
const snapshot = () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name}) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"','""') + '" ORDER BY rowid').all()]);
function order(id, owner, { assignee = '', sub = 'company-reg', source = '', currency = 'CNY', amount = 100.12 } = {}) {
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,status,responsible_person,total_amount,monthly_rent,currency,source_system) VALUES (?,?,1,?,'进行中',?,?,678.90,?,?)").run(id, names.client, sub, owner, amount, currency, source);
  for (let i=1; i<=3; i++) db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,status,assignee) VALUES (?,?,?, ?,?)").run(id,'第'+i+'步',i,i<3?'已完成':'进行中',i===3?assignee:'');
  return id;
}
function finance(id, by, status = '待核对', type = 'income', amount = 12.34, currency = 'CNY') {
  return Number(db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_by,created_at,verify_at,verify_by) VALUES (?,?,?,?,?,?,'2026-12-01 01:02:03',?,?)").run(id,type,amount,currency,status,by, status==='paid'?'2026-12-01 04:05:06':status==='未到账'?'2026-12-01T05:06:07Z':null,status==='paid'||status==='未到账'?names.admin:'').lastInsertRowid);
}
async function call(route, actor='a', id='', method='GET', body, query='') {
  const r = await route[method](new NextRequest('http://fixture/api/test'+query, { method, headers: { Authorization:'Bearer '+tokens[actor], 'Content-Type':'application/json' }, ...(body===undefined?{}:{body:JSON.stringify(body)}) }), {params:Promise.resolve({id,rid:'receipt-12'})});
  return { status:r.status, body:r.headers.get('content-type')?.includes('json') ? await r.json() : Array.from(new Uint8Array(await r.arrayBuffer())) };
}
const forbidden = ['total_amount','monthly_rent','currency','payment','client_billing','agent_rebate','agent_rebates','rebate','rebate_amount','rebate_cents','rebate_currency'];
function hidden(row) { assert.equal(row.can_view_money,false); for (const key of forbidden) assert(!Object.hasOwn(row,key),'不得返回 '+key); assert(!Object.hasOwn(row,'_can_view_money')); }
function baseline(file) {
  if (!process.env.ROUND12_BASELINE_ROOT) return null;
  const name=path.join(root,file), m=new Module(name); m.filename=name;m.paths=Module._nodeModulePaths(path.dirname(name));m._compile(compile(fs.readFileSync(path.join(process.env.ROUND12_BASELINE_ROOT,file),'utf8')),name);return m.exports;
}
let groups=0;
const pass = message => { groups++;console.log('PASS '+message); };
async function main() {
  for (const [key,name] of Object.entries(names)) {
    const id=Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name,key==='admin'?'admin':key==='client'?'client':'employee').lastInsertRowid);
    users[key]=db.prepare('SELECT * FROM employees WHERE id=?').get(id);tokens[key]=await signToken(users[key]);
  }
  order('MINE',names.a);order('HANDLED',names.b,{assignee:names.a,source:'storefront',amount:9876.54});order('RECEIVER',names.b,{currency:'THB',amount:432.10});order('PRIVATE',names.b);order('CLAIM','',{sub:'storefront-unclassified',source:'storefront',amount:55555.55});
  for (const [i,status] of ['待核对','paid','未到账','pending'].entries()) finance('MINE',i===0?names.a:names.b,status,'income',12.34+i,i===2?'THB':'CNY');
  finance('MINE',names.b,'pending','expense');finance('HANDLED',names.b);finance('PRIVATE',names.b,'pending');finance('RECEIVER','  '+names.a+'  ','未到账');finance('RECEIVER',names.b,'paid');finance('RECEIVER',names.b,'pending');finance('CLAIM',names.b,'待核对','expense');
  for (const id of ['HANDLED','CLAIM']) {
    const source='WEB-'+id;
    db.prepare("INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload) VALUES (?,'fixture-client','fixture','CNY',1,100000,1000,99000,'{}',?,'{}')").run(source,JSON.stringify({billingStatus:'paid'}));
    db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,copy_no,internal_order_id,payload) VALUES (?,?,1,1,?,'{}')").run('IN-'+id,source,id);
  }
  const before=snapshot();
  let r=await call(routes.detail,'a','HANDLED');assert.equal(r.status,200);hidden(r.body);assert.equal(r.body.customer_name,names.client);assert.equal(r.body.steps.length,3);assert.equal(r.body.steps[2].assignee,names.a);
  hidden((await call(routes.list)).body.find(o=>o.id==='HANDLED'));
  pass('01 第3步经办人可读客户和步骤；列表/详情无金额');
  for(const key of ['finances','payment','receipt']) {r=await call(routes[key],'a','HANDLED');assert.equal(r.status,403);assert.deepEqual(r.body,{error:access.ORDER_MONEY_ERROR});}
  assert.equal(paymentReads,0);assert.equal(receiptReads,0);pass('02 收款/账单/付款截图接口403，拒绝发生在跨系统读取前');
  const shown=(await call(routes.list)).body;
  for(const row of shown.filter(o=>['HANDLED','CLAIM'].includes(o.id)))hidden(row);
  for(const id of ['HANDLED','CLAIM'])hidden((await call(routes.detail,'a',id)).body);
  const synthetic=Object.fromEntries(forbidden.map(k=>[k,998877]));hidden(access.withoutOrderMoney(synthetic));
  pass('03 逐个检查金额、月租、币种、收款摘要、账单状态、代理返点字段完全不存在');
  r=await call(routes.finances,'a','MINE');assert.equal(r.status,200);const expected=db.prepare('SELECT * FROM finances WHERE order_id=? ORDER BY created_at DESC').all('MINE').map(row=>({...row,commerce_refund:false}));assert.deepEqual(r.body,expected);
  assert.deepEqual(new Set(r.body.filter(f=>f.type==='income').map(f=>f.status)),new Set(['待核对','paid','未到账','pending']));
  for (const row of r.body) for (const key of ['created_at','amount','currency','created_by','status','verify_at'])assert(Object.hasOwn(row,key));
  for(const actor of ['a','b']) {const bill=await call(routes.payment,actor,'HANDLED');if(actor==='a')assert.equal(bill.status,403);else{assert.equal(bill.status,200);assert.equal(bill.body.can_confirm,false);assert.deepEqual(bill.body.invoice,paymentData.invoice);assert.deepEqual(bill.body.receipts,paymentData.receipts);assert.deepEqual((await call(routes.receipt,actor,'HANDLED')).body,[1,2,3]);}}
  pass('04 负责人能读全部收款与核对时间、网站账单金额/折扣/已付/截图；can_confirm=false');
  assert(access.canViewOrderMoney(db,users.a,'RECEIVER'));assert.equal((await call(routes.detail,'a','RECEIVER')).body.total_amount,432.10);assert.equal((await call(routes.finances,'a','RECEIVER')).body.length,3);
  pass('05 录过未到账收入仍是收款人，能看订单金额和所有人的全部收款');
  const global=(await call(routes.global)).body;assert.deepEqual(global.map(f=>f.id).sort((a,b)=>a-b),db.prepare("SELECT id FROM finances WHERE order_id IN ('MINE','RECEIVER')").all().map(f=>f.id).sort((a,b)=>a-b));
  const count=(await call(routes.count)).body.count;assert.equal(count,3);
  assert.equal((await call(routes.global,'a','','GET',undefined,'?type=income&status=pending')).body.length,2);
  pass('06 全局收支只包含可看金额订单；待核对角标只数该范围3笔（含旧pending）');
  // 当前仪表盘只有数量统计，没有金额统计字段；它加载的订单源也必须脱敏。
  const stats=await call(routes.dashboard);assert.equal(stats.status,200);assert.deepEqual(Object.keys(stats.body).sort(),['canceled','completed','in_progress','today_todos','total_orders']);
  const line=(await call(routes.list,'a','','GET',undefined,'?business_type_id=1')).body;
  const totals=line.filter(o=>o.can_view_money!==false).reduce((sum,o)=>{sum[o.currency]+=Math.round(o.total_amount*100);return sum;},{CNY:0,THB:0});assert.deepEqual(totals,{CNY:10012,THB:43210});
  pass('07 业务线金额输入只含有权订单（CNY100.12/THB432.10）；仪表盘现有接口无金额字段，订单源已脱敏');
  hidden((await call(routes.detail,'a','CLAIM')).body);assert.equal((await call(routes.finances,'a','CLAIM')).status,403);
  for(const status of ['paid','待核对','未到账','cancelled']) {const id=order('RECEIPT-'+status,names.b);finance(id,names.a,status);assert(access.canViewOrderMoney(db,users.a,id));}
  for(const sep of ['/','、',',','，'])assert(access.canViewOrderMoney(db,users.a,order('MULTI-'+sep,' '+names.b+sep+' '+names.a+' ')));
  assert(access.canViewOrderMoney(db,users.ing,order('CASE',' \ting  ')));assert(!access.canViewOrderMoney(db,users.ann,order('ANNA','Anna')));assert(access.canViewOrderMoney(db,users.ann,order('ANN','Bob / ann')));
  assert(!access.canViewOrderMoney(db,users.a,order('EXPENSE',names.b)));finance('EXPENSE',names.a,'paid','expense');assert(!access.canViewOrderMoney(db,users.a,'EXPENSE'));
  pass('08 未领取待分类可看单不可看钱；多人/大小写/精确姓名匹配，支出不授予收款人权限');
  // 比较修改前和修改后响应，含管理员全量、客户脱敏、不具备访问权时原状态码。
  for(const [key,file] of Object.entries({list:'orders',detail:'orders/[id]',global:'finances',count:'finances/pending-verify-count',payment:'orders/[id]/payment',receipt:'orders/[id]/payment/receipts/[rid]',dashboard:'dashboard/stats'})) {
    const old=baseline('src/app/api/'+file+'/route.ts');if(!old)continue;
    for(const actor of ['admin','client'])for(const id of (['detail','payment','receipt'].includes(key)?['MINE','HANDLED','PRIVATE','CLAIM']:['']))assert.deepEqual(await call(routes[key],actor,id),await call(old,actor,id),key+' '+actor+' '+id+' 必须与第12轮前逐字段相同');
  }
  // 上方新增边界测试造数据以后再取快照；纯读取绝不改数据。
  const readBefore=snapshot();for(const actor of ['a','b','admin','client']) {await call(routes.list,actor);await call(routes.global,actor);await call(routes.count,actor);}assert.deepEqual(snapshot(),readBefore);
  // 基础 fixture 的原有每条记录都未改动；新增边界行是测试数据。
  for(const [table,rows] of before) {const now=new Map(snapshot().find(([name])=>name===table)[1].map(row=>[JSON.stringify(row),true]));for(const row of rows)assert(now.has(JSON.stringify(row)),table+' 原有行发生变动');}
  pass('09 管理员/客户响应与修改前逐字段相同（设置ROUND12_BASELINE_ROOT时）；读取及拒绝不改任何原记录');
  const mutationBefore=snapshot();
  for(const actor of ['a','b']) {assert.equal((await call(routes.verify,actor,'MINE','POST',{finance_id:expected[0].id,action:'arrived'})).status,403);assert.equal((await call(routes.confirm,actor,'HANDLED','POST',{})).status,403);}
  for(const method of ['PATCH','DELETE'])assert.equal((await call(routes.finances,'a','HANDLED',method,{finance_id:expected[0].id})).status,403);
  assert.equal((await call(routes.detail,'a','HANDLED','PATCH',{total_amount:999})).status,403);
  assert.deepEqual(snapshot(),mutationBefore);
  const edit=await call(routes.detail,'a','HANDLED','PATCH',{description:'经办人补充说明'});assert.equal(edit.status,200);hidden(edit.body);
  // 仍能办理自己的步骤；仅在临时库内验证已授权变更。
  const st=db.prepare("SELECT id FROM order_steps WHERE order_id='HANDLED' AND step_order=3").get();assert.equal((await call(routes.steps,'a','HANDLED','PATCH',{step_id:st.id,status:'已完成'})).status,200);
  assert.equal(networkCalls,0);
  fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,names,paymentData,totals,count:(await call(routes.count)).body.count}));
  pass('10 核对/确认收款仍仅管理员；越权写拒绝且整库不变；经办人编辑说明/办理步骤成功且响应脱敏');
  console.log(`COMMISSION 12: ${groups} groups passed; ${fixture}`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
