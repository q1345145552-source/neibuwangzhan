/* eslint-disable @typescript-eslint/no-require-imports -- 隔离库中直接执行真实路由。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-boss-today-staff-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'boss-today-staff-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const { myToday } = require('../src/lib/my-today.ts'), { bossToday } = require('../src/lib/boss-today.ts');
const mineRoute = require('../src/app/api/my-today/route.ts'), bossRoute = require('../src/app/api/boss-today/route.ts');
const RealDate = Date, people = {}, tokens = {};
let today = require('../src/lib/time.ts').bangkokToday();
if(new RealDate(today+'T00:00:00Z').getUTCDay()===0) today=new RealDate(new RealDate(today+'T00:00:00Z').getTime()+86400000).toISOString().slice(0,10);
const now = new RealDate(today+'T05:00:00Z');
const stamp = days => new RealDate(now.getTime()-days*86400000).toISOString();
const call = async (route, token, query='') => {
  const res = await route.GET(new NextRequest('http://fixture/api/'+(route===mineRoute?'my-today':'boss-today')+query,{headers:token?{Authorization:'Bearer '+token}:{}}));
  return {status:res.status,body:await res.json(),cache:res.headers.get('cache-control')};
};
const mine = async (who, query='') => call(mineRoute,tokens[who],query);
const team = async (who='boss') => call(bossRoute,tokens[who]);
const view = async who => mine('boss','?employee_id='+people[who].id);
const add = (key,name,role='employee',status='在职') => {
  const id=Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name,role,status).lastInsertRowid);
  people[key]=db.prepare('SELECT * FROM employees WHERE id=?').get(id);
};
const snapshot = () => JSON.stringify(db.prepare("SELECT name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY name").all()) + JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name})=>[name,db.prepare(`SELECT * FROM "${name.replaceAll('"','""')}"`).all()]));
const noMoney = value => {
  assert(!JSON.stringify(value).includes('987654321'));
  if(value&&typeof value==='object') for(const [key,v] of Object.entries(value)) { assert(!/(amount|salary|commission|currency|financ)/i.test(key),key); noMoney(v); }
};

(async()=>{
  db.prepare("UPDATE employees SET status='离职'").run();
  add('boss','测试老板','admin'); add('a','甲'); add('b','乙'); add('left','丙','employee','离职'); add('client','客户','client'); add('suspended','停薪员工','employee','停薪留职');
  // 仅在合成库移除测试工作日的假日。
  db.prepare('DELETE FROM thai_holidays WHERE date=?').run(today);
  db.prepare("INSERT INTO attendance(employee_name,date,check_in) VALUES ('甲',?,?),('乙',?,?)").run(today,stamp(0),today,stamp(0));
  db.prepare("INSERT INTO work_reports(employee_name,report_date,completed_items,status) VALUES ('乙',?,'[\"已办\"]','已提交')").run(today);
  const bt=db.prepare('SELECT id FROM business_types WHERE id<>1 LIMIT 1').get().id;
  const order=(id,owner,age,expected)=>{
    db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,status,total_amount,created_at,updated_at) VALUES (?,?,?,?, '进行中',987654321,?,?)").run(id,'客户'+id,bt,owner,stamp(age),stamp(age));
    return Number(db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,assignee,expected_days,status,started_at) VALUES (?,'办理资料',1,?,?,'进行中',?)").run(id,owner,expected,stamp(age)).lastInsertRowid);
  };
  const late=order('A-LATE-1','甲',20,1); order('A-LATE-2','甲',10,1); order('A-OTHER','甲',1,100); order('SECRET','丙',30,1);
  const todo=Number(db.prepare("INSERT INTO todos(content,assignee,created_by,status) VALUES ('老板派给甲的待办','甲','测试老板','未完成')").run().lastInsertRowid);
  db.prepare("INSERT INTO certificates(order_id,certificate_number,expiry_date) VALUES ('A-OTHER','CERT-A',?)").run(new RealDate(now.getTime()+20*86400000).toISOString().slice(0,10));
  db.prepare("INSERT INTO issue_tickets(description,assignee,status,ref_type,ref_id) VALUES ('无权订单的秘密工单','甲','待处理','order','SECRET')").run();
  for(const [key,p] of Object.entries(people)) tokens[key]=await signToken(p,{remember:true});
  global.Date=class extends RealDate { constructor(...args){super(...(args.length?args:[now.getTime()]));} static now(){return now.getTime();} };
  let result=await team(); assert.equal(result.status,200); assert.equal(result.cache,'private, no-store');
  assert.deepEqual(result.body.staff_today,[{employee_id:people.a.id,name:'甲',escalated:2,overdue:2,must_do:1,followed:1,other_steps:1},{employee_id:people.b.id,name:'乙',escalated:0,overdue:0,must_do:0,followed:0,other_steps:0}]);
  noMoney(result.body.staff_today);
  console.log('PASS 1：甲 2/1/1/1，乙全零，甲在前；离职/停薪/客户/管理员均排除。');
  const viewed=await view('a'), own=await mine('a'), {viewing_employee,...content}=viewed.body;
  assert.equal(viewed.status,200); assert.equal(viewed.cache,'private, no-store'); assert.deepEqual(content,own.body); assert.deepEqual(content,myToday(db,people.a,now));
  assert.deepEqual(viewing_employee,{id:people.a.id,name:'甲'}); noMoney(viewed.body); assert(!JSON.stringify(content).includes('SECRET')); assert(!JSON.stringify(content).includes('秘密工单'));
  for(const key of ['overdue','must_do','followed','other_steps','certificates']) assert(content[key].every(row=>row.href));
  console.log('PASS 2：老板与甲登录的五块内容、件数和链接逐条一致，按甲的订单范围，无金额。');
  db.exec('SAVEPOINT completion');
  const stepRoute=require('../src/app/api/orders/[id]/steps/route.ts');
  const done=await stepRoute.PATCH(new NextRequest('http://fixture/api/orders/A-LATE-1/steps',{method:'PATCH',headers:{Authorization:'Bearer '+tokens.a,'Content-Type':'application/json'},body:JSON.stringify({step_id:late,status:'已完成'})}),{params:Promise.resolve({id:'A-LATE-1'})});
  assert.equal(done.status,200); assert.equal((await team()).body.staff_today[0].overdue,1); assert.equal((await view('a')).body.overdue.length,1); assert.equal((await mine('a')).body.overdue.length,1);
  db.exec('ROLLBACK TO completion; RELEASE completion');
  console.log('PASS 3：甲通过真实步骤接口办完一件，老板汇总、老板查看页、甲自己的接口均从 2 变 1。');
  const ownB=(await mine('b')).body;
  for(const query of ['?employee_id='+people.a.id,'?employee_id='+people.a.id+'&role=admin&name='+encodeURIComponent('甲'),'?employeeId='+people.a.id+'&id='+people.a.id,'?employee_id=不存在','?employee_id='+people.a.id+'&employee_id='+people.b.id]) assert.deepEqual((await mine('b',query)).body,ownB);
  console.log('PASS 4：乙伪造甲的编号、姓名、角色、重复参数及无效编号，都只拿到乙自己的内容。');
  for(const route of [mineRoute,bossRoute]) for(const who of ['client',null]) assert.equal((await call(route,who?tokens[who]:null,'?employee_id='+people.a.id)).status,who?403:401);
  console.log('PASS 5：客户两个入口都 403；匿名两个入口都 401。');
  for(const who of ['a','b']) { const denied=await team(who); assert.equal(denied.status,403); assert(!('staff_today' in denied.body)); }
  console.log('PASS 6：普通员工老板接口 403，无汇总字段。');
  for(const [id,status,message] of [[9999999,404,'员工不存在'],[people.client.id,400,'只能查看普通员工的今日'],[people.left.id,400,'该员工不在岗，无法查看今日'],[people.suspended.id,400,'该员工不在岗，无法查看今日'],[people.boss.id,400,'只能查看普通员工的今日'],['abc',400,'员工编号无效'],['',400,'员工编号无效'],['9007199254740992',400,'员工编号无效'],['1&employee_id=2',400,'员工编号无效']]) {
    const res=await mine('boss','?employee_id='+id); assert.equal(res.status,status); assert.equal(res.body.error,message);
  }
  console.log('PASS 7：不存在、客户、离职、停薪、管理员和无效编号均返回明确 400/404 提示。');
  db.exec('SAVEPOINT leave_case');
  db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status) VALUES ('甲','事假',?,?,'已通过')").run(today,today);
  db.prepare("DELETE FROM attendance WHERE employee_name='甲'").run();
  const onLeave=(await view('a')).body; assert(!onLeave.must_do.some(x=>['attendance','report'].includes(x.kind))); assert.equal((await team()).body.staff_today.find(x=>x.employee_id===people.a.id).must_do,onLeave.must_do.length);
  db.exec('ROLLBACK TO leave_case; RELEASE leave_case');
  console.log('PASS 8：甲请假时不列打卡和日报，汇总件数与员工聚合一致。');
  db.exec('SAVEPOINT empty_case'); db.prepare("UPDATE employees SET status='离职' WHERE role='employee'").run(); assert.deepEqual((await team()).body.staff_today,[]); db.exec('ROLLBACK TO empty_case; RELEASE empty_case');
  console.log('PASS 9：零在岗员工返回空数组，不报错（空态文案由 UI 测试验证）。');
  const original=bossToday(db,people.boss.name,today), {staff_today,...unchanged}=(await team()).body;
  assert.deepEqual(unchanged,original); assert.equal(staff_today.length,2);
  const before=snapshot(); db.pragma('query_only = ON'); assert.equal((await team()).status,200); assert.equal((await view('a')).status,200); db.pragma('query_only = OFF'); assert.equal(snapshot(),before);
  console.log('PASS 10：剔除新增汇总后，老板原有所有字段逐项等于原聚合；只读模式通过，全库表/结构快照不变。');
  db.exec('SAVEPOINT sort_case');
  add('trial','试用员工','employee','试用期'); add('leaving','待离职员工','employee','待离职');
  for(const key of ['trial','leaving']) tokens[key]=await signToken(people[key],{remember:true});
  let rows=(await team()).body.staff_today;
  assert.deepEqual(rows.map(x=>x.employee_id),[people.a.id,people.trial.id,people.leaving.id,people.b.id]);
  assert.equal((await view('trial')).status,200); assert.equal((await view('leaving')).status,200);
  db.prepare("INSERT INTO todos(content,assignee,created_by,status) VALUES ('排序待办','待离职员工','测试老板','未完成')").run();
  rows=(await team()).body.staff_today; assert(rows.findIndex(x=>x.name==='待离职员工')<rows.findIndex(x=>x.name==='试用员工'));
  db.exec('ROLLBACK TO sort_case; RELEASE sort_case');
  console.log('PASS extra：试用期/待离职均列出且可查看，排序依次比较超时、必须做、老板盯着。');
  global.Date=RealDate;
  const issue=Number(db.prepare("INSERT INTO issue_tickets(description,assignee,status,created_by) VALUES ('甲的普通工单','甲','待处理','测试老板')").run().lastInsertRowid);
  fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,ids:Object.fromEntries(Object.entries(people).map(([k,v])=>[k,v.id])),today,late,todo,issue,expected:myToday(db,people.a,new RealDate())}));
  db.close(); console.log('BOSS TODAY STAFF: ALL PASS; '+fixture);
})().catch(error=>{global.Date=RealDate;console.error(error);process.exitCode=1;});
