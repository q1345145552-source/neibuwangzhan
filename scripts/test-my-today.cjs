/* eslint-disable @typescript-eslint/no-require-imports -- 隔离 SQLite fixture + TS 即时转译。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-my-today-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'my-today-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb();
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const { myToday } = require('../src/lib/my-today.ts');
const { currentStepTimings } = require('../src/lib/step-overdue.ts');
const { currentOrderSteps, STUCK_DAYS } = require('../src/lib/boss-today.ts');
const { toThaiDate } = require('../src/lib/time.ts');
const route = require('../src/app/api/my-today/route.ts');
const RealDate = Date;
const addDays = (date, days) => new RealDate(new RealDate(date+'T00:00:00Z').getTime()+days*86400000).toISOString().slice(0,10);
let today = toThaiDate(new RealDate().toISOString());
// 固定一个工作日中午；只有测试库会移除这一天的假日。
if (new RealDate(today+'T00:00:00Z').getUTCDay() === 0) today = addDays(today, 1);
const now = new RealDate(today+'T05:00:00Z'), stamp = days => new RealDate(now.getTime()-days*86400000).toISOString();
const people = {};
let passed = 0;
const pass = (n, message) => { passed++; console.log(`PASS ${n}: ${message}`); };
const read = person => myToday(db, people[person], now);
const call = async (token, query='') => {
  const res = await route.GET(new NextRequest('http://fixture/api/my-today'+query, { headers: token ? { Authorization: 'Bearer '+token } : {} }));
  return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
};
const snapshot = () => JSON.stringify(db.prepare("SELECT name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY name").all()) +
  JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({name}) => [name, db.prepare(`SELECT * FROM "${name.replaceAll('"','""')}"`).all()]));
function assertNoMoney(value) {
  const text = JSON.stringify(value);
  assert(!/987654321|876543219|765432198/.test(text), '金额哨兵没有泄漏');
  const walk = v => { if (!v || typeof v !== 'object') return; for (const [k,x] of Object.entries(v)) { assert(!/(amount|salary|commission|currency|receipt|financ|summary_json|base_salary)/i.test(k), k); walk(x); } };
  walk(value);
}
const report = (name, date) => db.prepare("INSERT INTO work_reports(employee_name,report_date,completed_items,status,submitted_at) VALUES (?,?,'[\"已办\"]','已提交',?)").run(name,date,stamp(0));

(async () => {
  const addPerson = (key, name, role='employee') => {
    const id = Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name,role,'在职').lastInsertRowid);
    people[key] = db.prepare('SELECT * FROM employees WHERE id=?').get(id);
  };
  addPerson('a','员工甲'); addPerson('b','员工乙'); addPerson('boss','测试老板','admin'); addPerson('client','测试客户','client');
  addPerson('ann','Ann'); addPerson('bam','Bam'); addPerson('anna','Anna'); addPerson('empty','无欠事');
  db.prepare('DELETE FROM thai_holidays WHERE date=?').run(today);
  const bt = db.prepare('SELECT id FROM business_types WHERE id<>1 LIMIT 1').get().id;
  const order = (id, owner, idle=1, status='进行中', business=bt, sub=null) => db.prepare(`INSERT INTO orders(id,customer_name,business_type_id,sub_service_type,responsible_person,status,total_amount,created_at,updated_at)
    VALUES (?,?,?,?,?,?,987654321,?,?)`).run(id,'客户'+id,business,sub,owner,status,stamp(idle),stamp(idle));
  const step = (id, name, who, expected, idle=1, index=1, status='进行中') => Number(db.prepare(`INSERT INTO order_steps(order_id,step_name,step_order,assignee,expected_days,status,started_at) VALUES (?,?,?,?,?,?,?)`).run(id,name,index,who,expected,status,stamp(idle)).lastInsertRowid);
  const todo = (text,who='员工甲',by='测试老板',priority='普通',source='',date='',days=2) => Number(db.prepare(`INSERT INTO todos(content,assignee,created_by,priority,source_type,source_id,created_at) VALUES (?,?,?,?,?,?,?)`).run(text,who,by,priority,source,date,stamp(days)).lastInsertRowid);
  const cert = (id, days) => db.prepare('INSERT INTO certificates(order_id,certificate_number,expiry_date) VALUES (?,?,?)').run(id,'CERT-'+id,addDays(today,days));
  order('A-LATE','员工甲',12); const late=step('A-LATE','再次等待材料','员工甲',1,12);
  const next=step('A-LATE','下一步','员工甲',100,0,2,'待处理');
  order('A-IDLE','员工甲',10); const idle=step('A-IDLE','办理资料','员工甲',100,10);
  order('A-FRESH','员工甲'); const fresh=step('A-FRESH','提交资料','员工甲',100);
  order('A-CERT','员工甲'); cert('A-CERT',20);
  const urgent=todo('老板紧急待办','员工甲','测试老板','紧急'); const normal=todo('老板普通待办');
  todo('补交日报','员工甲','系统','紧急','work_report',addDays(today,-2));
  const issue=Number(db.prepare("INSERT INTO issue_tickets(ticket_number,description,assignee,created_by,status,created_at) VALUES ('I-A','甲的问题','员工甲','测试老板','待处理',?)").run(stamp(4)).lastInsertRowid);
  db.prepare("INSERT INTO payslips(employee_id,employee_name,month,status,base_salary,commission) VALUES (?,?,?,'待确认',876543219,765432198)").run(people.a.id,'员工甲',today.slice(0,7));
  order('B-PRIVATE','员工乙',20); step('B-PRIVATE','乙私密步骤','员工乙',1,20); cert('B-PRIVATE',5); todo('乙私密待办','员工乙');
  const tokens={}; for (const [key,p] of Object.entries(people)) tokens[key]=await signToken(p,{remember:true});
  // 路由与原处理接口也使用相同的可控时刻；JWT 由实际时钟签发，测试后恢复。
  global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [now.getTime()])); } static now() { return now.getTime(); } };
  let r=read('a');
  assert.deepEqual([r.overdue.length,r.must_do.length,r.followed.length,r.other_steps.length,r.certificates.length],[1,4,3,2,1]);
  assert.deepEqual(r.summary,{overdue:1,must_do:4,followed:3}); assert.equal(r.today,today);
  assert.equal(r.overdue[0].follow_up,true); assert.equal(r.overdue[0].expected_days,1);
  const timing=currentStepTimings(db,now).find(s=>s.stepId===late); assert.equal(r.overdue[0].elapsed_days,timing.elapsedDays);
  assert.deepEqual(r.followed.map(x=>x.key),[`todo:${urgent}`,`issue:${issue}`,`todo:${normal}`]);
  assert.deepEqual(r.other_steps.map(x=>x.step_id),[idle,fresh]); assert.equal(r.other_steps[0].idle_days,10); assert(r.other_steps[0].stale);
  assert.equal(r.other_steps[0].idle_days,currentOrderSteps(db,now).find(x=>x.order_id==='A-IDLE').idle_days);
  assert.equal(r.certificates[0].days_left,20); assertNoMoney(r);
  const api=await call(tokens.a); assert.equal(api.status,200); assert.deepEqual(api.body,r); assert.equal(api.cache,'private, no-store');
  for(const s of [...r.overdue,...r.other_steps,...r.certificates]) assert.equal(s.href,`/orders/${s.order_id}`);
  assert(r.must_do.filter(x=>x.kind==='makeup'||x.kind==='report').every(x=>x.href==='/work-reports'));
  assert.equal(r.must_do.find(x=>x.kind==='attendance').href,'/internal'); assert(r.must_do.find(x=>x.kind==='payslip').href.startsWith('/internal?payslip='));
  pass('01','五块 1/4/3/2/1；汇总 1/4/3；工作日耗时、闲置、排序、去催、20 天证书、跳转均匹配');
  db.exec('SAVEPOINT verification');
  const patch = require('../src/app/api/todos/[id]/route.ts');
  assert.equal((await patch.PATCH(new NextRequest('http://fixture/api/todos/'+urgent,{method:'PATCH',headers:{Authorization:'Bearer '+tokens.a,'Content-Type':'application/json'},body:JSON.stringify({status:'已完成'})}),{params:Promise.resolve({id:String(urgent)})})).status,200);
  const wr = require('../src/app/api/work-reports/route.ts');
  assert.equal((await wr.POST(new NextRequest('http://fixture/api/work-reports',{method:'POST',headers:{Authorization:'Bearer '+tokens.a,'Content-Type':'application/json'},body:JSON.stringify({report_date:today,completed_items:['测试完成日报']})}))).status,201);
  const attendance = require('../src/app/api/attendance/route.ts');
  assert.equal((await attendance.POST(new NextRequest('http://fixture/api/attendance',{method:'POST',headers:{Authorization:'Bearer '+tokens.a,'Content-Type':'application/json'},body:JSON.stringify({action:'check_in'})}))).status,200);
  r=(await call(tokens.a)).body;
  assert.equal(r.followed.length,2); assert.equal(r.must_do.length,2); assert(!r.followed.some(x=>x.key===`todo:${urgent}`)); assert(!r.must_do.some(x=>['attendance','report'].includes(x.kind)));
  pass('02','通过原待办、日报、打卡接口办完后三条消失，件数同步减少');
  const stepRoute = require('../src/app/api/orders/[id]/steps/route.ts');
  assert.equal((await stepRoute.PATCH(new NextRequest('http://fixture/api/orders/A-LATE/steps',{method:'PATCH',headers:{Authorization:'Bearer '+tokens.a,'Content-Type':'application/json'},body:JSON.stringify({step_id:late,status:'已完成'})}),{params:Promise.resolve({id:'A-LATE'})})).status,200);
  r=(await call(tokens.a)).body; assert(!r.overdue.some(x=>x.step_id===late)); assert(r.other_steps.some(x=>x.step_id===next));
  pass('03','通过原订单步骤接口完成后超时消失，轮到甲的下一步进入第四块');
  const ownB=(await call(tokens.b)).body; assert.equal(ownB.overdue.length,1); assert.equal(ownB.overdue[0].order_id,'B-PRIVATE');
  for(const query of [`?employee_id=${people.a.id}&name=${encodeURIComponent(people.a.name)}`,`?id=${people.a.id}&employeeId=${people.a.id}&employee_name=${encodeURIComponent(people.a.name)}`]) assert.deepEqual((await call(tokens.b,query)).body,ownB);
  assert(!JSON.stringify(ownB).includes('A-LATE')); assert(!JSON.stringify(ownB).includes('老板普通待办'));
  pass('04','乙只得到乙自己的事，换甲的姓名、编号参数均无效');
  assert.equal((await call(tokens.client)).status,403); assert.equal((await call(null)).status,401);
  pass('05','客户接口 403、未登录 401；菜单由独立菜单测试验证');
  r=read('a'); assert(!JSON.stringify(r).includes('B-PRIVATE')); assertNoMoney(r); assertNoMoney((await call(tokens.a)).body);
  const before=snapshot(); db.pragma('query_only = ON'); assert.deepEqual(read('a'),r); assert.equal((await call(tokens.a)).status,200); db.pragma('query_only = OFF'); assert.equal(snapshot(),before);
  pass('06','无权订单不出现；页面数据契约无金额；聚合及接口在 SQLite query_only 下通过，所有表/结构快照不变');
  order('A-CANCELLED','员工甲',30,'客户取消'); step('A-CANCELLED','取消步骤','员工甲',1,30); cert('A-CANCELLED',2);
  cert('A-CERT',-1); cert('A-CERT',61); todo('自己给自己的','员工甲','员工甲');
  const resolved=Number(db.prepare("INSERT INTO issue_tickets(description,assignee,status) VALUES ('已解决工单','员工甲','已解决')").run().lastInsertRowid);
  r=read('a'); assert(!JSON.stringify(r).includes('A-CANCELLED')); assert.equal(r.certificates.length,1); assert(!r.followed.some(x=>x.content==='自己给自己的'||x.key===`issue:${resolved}`));
  pass('07','取消单步骤/证书、过期及 61 天证书、自建待办、已解决工单全部排除');
  // 删掉刚才的日常完成记录，独立验证本应有日常欠项，但请假/假日将其抑制。
  db.prepare('DELETE FROM attendance WHERE employee_name=?').run('员工甲'); db.prepare('DELETE FROM work_reports WHERE employee_name=?').run('员工甲');
  db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status) VALUES ('员工甲','事假',?,?,'已通过')").run(today,today);
  assert(!read('a').must_do.some(x=>['attendance','report'].includes(x.kind)));
  db.prepare("DELETE FROM leave_requests WHERE employee_name='员工甲'").run();
  db.prepare("INSERT INTO thai_holidays(date,name,year) VALUES (?,'测试假日',?)").run(today,Number(today.slice(0,4)));
  assert(!read('a').must_do.some(x=>['attendance','report'].includes(x.kind)));
  let sunday=today; while(new RealDate(sunday+'T00:00:00Z').getUTCDay()!==0) sunday=addDays(sunday,1);
  assert(!myToday(db,people.a,new RealDate(sunday+'T05:00:00Z')).must_do.some(x=>['attendance','report'].includes(x.kind)));
  assert(read('a').must_do.some(x=>x.kind==='makeup')); assert(read('a').must_do.some(x=>x.kind==='payslip'));
  pass('08','已通过请假、泰国假日、周日均不列缺打卡/缺日报；补交及工资单继续保留');
  db.prepare('DELETE FROM thai_holidays WHERE date=?').run(today); report('无欠事',today);
  db.prepare("INSERT INTO attendance(employee_name,date,check_in) VALUES ('无欠事',?,?)").run(today,stamp(0));
  const empty=read('empty'); assert.deepEqual([empty.overdue,empty.must_do,empty.followed,empty.other_steps,empty.certificates],[[],[],[],[],[]]);
  pass('09','无欠事对象五块皆空、汇总为零；空态文案交界面验证');
  r=read('a'); assert.equal(new Set([...r.overdue,...r.other_steps].map(x=>x.step_id)).size,r.overdue.length+r.other_steps.length);
  assert(!r.followed.some(x=>x.content==='补交日报')); assert.equal(r.must_do.filter(x=>x.kind==='makeup').length,1);
  pass('10','同一步骤不跨块重复；系统补交日期只在第二块出现一次');
  order('SHARED','Ann / Bam',10); const shared=step('SHARED','负责人兜底',null,null,10); cert('SHARED',10);
  order('ANNA','Anna',10); step('ANNA','Anna 专属',null,null,10); cert('ANNA',8);
  for(const person of ['ann','bam']) { const x=read(person); assert(x.other_steps.some(s=>s.step_id===shared)); assert(x.certificates.some(c=>c.order_id==='SHARED')); assert(!JSON.stringify(x).includes('ANNA')); }
  // 能看整单的 Ann 也不能因为经办人 LIKE 匹配，混入 Anna 的环节。
  order('ANN-OWNER','Ann',1); const annaAssigned=step('ANN-OWNER','Anna 经办','Anna',100,1);
  assert(!read('ann').other_steps.some(s=>s.step_id===annaAssigned));
  pass('11','Ann / Bam 两人均可见，Ann 不匹配 Anna；负责人兜底及经办人均逐名比较');
  assert(read('ann').other_steps.some(s=>s.step_id===shared)); assert(!read('ann').overdue.some(s=>s.step_id===shared));
  pass('12','未设预计天数的旧步骤进入第四块，不判超时');
  order('BOSS-OWN','测试老板'); step('BOSS-OWN','管理员自己的步骤','测试老板',100); todo('派给管理员','测试老板','员工乙');
  const admin=(await call(tokens.boss)).body;
  assert.equal(admin.other_steps.length,1); assert.equal(admin.other_steps[0].order_id,'BOSS-OWN'); assert.equal(admin.followed[0].content,'派给管理员'); assert(!JSON.stringify(admin).includes('老板普通待办')); assertNoMoney(admin);
  const {viewing_employee,...viewed}=(await call(tokens.boss,`?employee_id=${people.a.id}`)).body;
  assert.deepEqual(viewed,read('a')); assert.deepEqual(viewing_employee,{id:people.a.id,name:people.a.name});
  pass('13','管理员不带参数时读取自己，带员工编号时复用员工聚合并明确标注查看对象');
  // 额外边界：当天和第 60 天证书、耗时排序、并行及阻塞后续、原接口不自动产生通知。
  cert('SHARED',0); cert('SHARED',60); assert.deepEqual(read('ann').certificates.map(c=>c.days_left),[0,10,60]);
  order('OWNER-LATE','Ann',20); const ownerLate=step('OWNER-LATE','等待其他经办人','Bam',1,20);
  assert(read('ann').overdue.some(s=>s.step_id===ownerLate));
  order('SHORTER-LATE','Ann',10); const shorterLate=step('SHORTER-LATE','办理中','Ann',1,10);
  assert.deepEqual(read('ann').overdue.map(s=>s.step_id),[ownerLate,shorterLate],'按超过设定天数的长短排序');
  db.prepare("INSERT INTO issue_tickets(description,assignee,status,ref_type,ref_id) VALUES ('无权订单工单','员工甲','待处理','order','B-PRIVATE'),('多人待处理工单','员工乙,员工甲','处理中','','')").run();
  assert(!read('a').followed.some(s=>s.content==='无权订单工单'));
  assert(read('a').followed.some(s=>s.content==='多人待处理工单'));
  order('PARALLEL','员工甲',1,'进行中',1); const p1=step('PARALLEL','并行1','员工甲',100); const p2=step('PARALLEL','并行2','员工甲',100,1,2);
  assert(read('a').other_steps.some(s=>s.step_id===p1)); assert(read('a').other_steps.some(s=>s.step_id===p2));
  assert.equal(STUCK_DAYS,7);
  pass('extra','证书 0/60 天、超时排序、负责人跟进、并行步骤、多人工单及关联订单权限沿用现有口径');
  db.exec('ROLLBACK TO verification; RELEASE verification');
  global.Date=RealDate;
  // 给真实浏览器保留最初五块 fixture，另备真实今天已完成的空员工。
  const actualToday=toThaiDate(new RealDate().toISOString()); report('无欠事',actualToday);
  db.prepare("INSERT INTO attendance(employee_name,date,check_in) VALUES ('无欠事',?,?)").run(actualToday,stamp(0));
  const uiTokens={}; for(const [key,p] of Object.entries(people)) uiTokens[key]=await signToken(p);
  fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens:uiTokens,ids:Object.fromEntries(Object.entries(people).map(([k,v])=>[k,v.id])),today,urgent,late,next,expected:myToday(db,people.a,new RealDate())}));
  console.log(`MY TODAY: ${passed} groups passed; ${fixture}`);
  db.close();
})().catch(error=>{ global.Date=RealDate; console.error(error); process.exitCode=1; });
