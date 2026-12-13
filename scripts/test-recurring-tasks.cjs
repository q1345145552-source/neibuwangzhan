/* eslint-disable @typescript-eslint/no-require-imports -- 隔离 SQLite fixture，禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-recurring-');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'recurring-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), route = require('../src/app/api/recurring-tasks/route.ts');
const audit = require('../src/app/api/audit-logs/route.ts');
const { recurringTasksDue, recurringTaskScheduledOn } = require('../src/lib/recurring-tasks.ts');
const { ensureRecurringTasksSchema } = require('../src/lib/recurring-tasks-schema.ts');
const { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const RealDate = Date;
let clock = '2040-01-02T05:00:00Z', serial = 0;
global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [RealDate.parse(clock)])); } static now() { return RealDate.parse(clock); } };
const at = date => { clock = date.includes('T') ? date : date + 'T05:00:00Z'; };
const people = {};
for (const [key, name, role, status] of [['a','员工甲','employee','在职'],['b','员工乙','employee','试用期'],['c','员工丙','employee','待离职'],['boss','测试管理员','admin','在职'],['client','测试客户','client','在职'],['left','离职员工','employee','离职'],['suspended','停薪员工','employee','停薪留职']]) {
  const id = Number(db.prepare('INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,?,0)').run(name,role,status).lastInsertRowid);
  people[key] = db.prepare('SELECT * FROM employees WHERE id=?').get(id);
}
const input = extra => ({ content: '每天回复客户消息', thai_content: 'ตอบข้อความลูกค้า', employee_ids: [people.a.id, people.b.id], frequency: 'workday', idempotency_key: 'request-' + (++serial), ...extra });
async function call(method, body, who='boss', target=route) {
  const token = who ? await signToken(people[who], { remember: true }) : '';
  const req = new NextRequest('http://fixture/api/' + (target===audit?'audit-logs?target_type=recurring_task':'recurring-tasks'), { method, headers: { ...(token ? { Authorization:'Bearer '+token } : {}), 'Content-Type':'application/json' }, ...(body===undefined?{}:{body:JSON.stringify(body)}) });
  const r = await target[method](req); return { status:r.status, body:await r.json() };
}
const due = (who,date,id) => recurringTasksDue(db,people[who],date).some(t=>t.id===id);
const create = async extra => { const r=await call('POST',input(extra)); assert.equal(r.status,200,JSON.stringify(r)); return r.body.id; };
const edit = async (id,extra={}) => { const r=await call('PATCH',{...input(extra),id,action:'edit'}); assert.equal(r.status,200,JSON.stringify(r)); };
const toggle = async (id,enabled) => { const r=await call('PATCH',{id,action:'set_enabled',enabled}); assert.equal(r.status,200,JSON.stringify(r)); };
const logs = id => db.prepare("SELECT * FROM audit_logs WHERE target_type='recurring_task' AND target_id=? ORDER BY id").all(String(id));
const pass = (n,text) => console.log(`PASS ${n}: ${text}`);
function snapshotOld() {
  return JSON.stringify(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'recurring_%' AND name NOT LIKE 'sqlite_%' AND name<>'audit_logs' ORDER BY name").all().map(t=>[t,db.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}

(async()=>{
  // 已有业务表的快照：所有接口操作前后逐行比对；造请假/离职数据时另行重取。
  let old = snapshotOld(); ensureRecurringTasksSchema(db); assert.equal(snapshotOld(),old);
  const body=input(), created=await call('POST',body); assert.equal(created.status,200); const id=created.body.id;
  let list=await call('GET'); assert.equal(list.status,200);
  const task=list.body.tasks.find(t=>t.id===id); assert.equal(task.content,body.content); assert.equal(task.thai_content,body.thai_content); assert.equal(task.frequency,'workday'); assert.deepEqual(task.assignees.map(p=>p.id),body.employee_ids);
  assert.equal(logs(id).length,1); assert.equal(logs(id)[0].actor,people.boss.name); assert.equal(snapshotOld(),old);
  pass('01','管理员新建、列表字段、操作记录当前管理员；原业务数据逐行未变');
  for (const who of ['a','b']) {
    for (const date of ['2040-01-02','2040-01-03','2040-01-04','2040-01-05','2040-01-06','2040-01-07']) assert(due(who,date,id),date);
    assert(!due(who,'2040-01-08',id),'周日'); assert(!due(who,'2040-01-01',id),'建立前');
  }
  db.prepare('INSERT INTO thai_holidays(date,name,year) VALUES (?,?,substr(?,1,4))').run('2040-01-09','测试泰国假日','2040-01-09');
  assert(!due('a','2040-01-09',id)); assert(!due('b','2040-01-09',id));
  pass('02','建立当天周一到周六轮到，周日/假日/建立前不轮到');
  const weekly=await create({content:'每周交报告',frequency:'weekly',weekdays:[1,4]});
  for (let day=2;day<=15;day++) { const date=`2040-01-${String(day).padStart(2,'0')}`, d=new RealDate(date+'T00:00:00Z').getUTCDay(); assert.equal(due('a',date,weekly),[1,4].includes(d)&&date!=='2040-01-09',date); }
  pass('03','周一/周四轮到；假日周一跳过，周二不补');
  const monthly=await create({content:'月底报税',frequency:'monthly',month_day:31});
  for (const date of ['2040-01-31','2040-02-29','2040-03-31']) assert(due('a',date,monthly),date);
  assert(!due('a','2040-09-30',monthly),'周日月末'); assert(due('a','2040-10-01',monthly),'跨月顺延');
  db.prepare('INSERT INTO thai_holidays(date,name,year) VALUES (?,?,substr(?,1,4))').run('2040-12-31','月末假日','2040-12-31');
  db.prepare('INSERT INTO thai_holidays(date,name,year) VALUES (?,?,substr(?,1,4))').run('2041-01-01','元旦假日','2041-01-01');
  assert(!due('a','2040-12-31',monthly)); assert(!due('a','2041-01-01',monthly)); assert(due('a','2041-01-02',monthly),'跨年顺延');
  const pure={frequency:'monthly',month_day:31,weekdays:[],created_date:'2026-01-01'};
  const calendar=d=>new RealDate(d+'T00:00:00Z').getUTCDay()!==0;
  assert(recurringTaskScheduledOn(pure,'2026-02-28',calendar),'平年二月'); assert(!recurringTaskScheduledOn(pure,'2026-02-30',calendar),'非法日期');
  pass('04','31号、平年/闰年二月、周日/假日、跨月/跨年顺延，原日不轮到');
  for (const [date,status] of [['2040-01-10','待审批'],['2040-01-11','已通过'],['2040-01-12','已驳回']]) {
    db.prepare('INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,reason,status) VALUES (?,?,?,?,?,?)').run(people.a.name,'事假',date,date,'测试',status);
    assert.equal(due('a',date,id),status==='已驳回'); assert(due('b',date,id));
  }
  pass('05','待审批/已通过请假排除甲，乙照常；驳回不排除');
  at('2040-01-13'); await edit(id,{employee_ids:[people.a.id,people.c.id]});
  assert(!due('c','2040-01-12',id)); assert(due('c','2040-01-13',id)); assert(due('b','2040-01-12',id)); assert(!due('b','2040-01-13',id));
  at('2040-01-16'); await edit(id,{employee_ids:[people.a.id,people.b.id,people.c.id]});
  assert(!due('b','2040-01-15',id)); assert(due('b','2040-01-16',id));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM recurring_task_assignees WHERE task_id=? AND employee_id=?').get(id,people.b.id).n,2);
  pass('06','丙加入当天起轮到，乙移除当天起不轮到；重新加入保留旧区间');
  db.prepare('INSERT INTO recurring_task_done(task_id,employee_id,date,completed_at) VALUES (?,?,?,?)').run(id,people.b.id,'2040-01-12',clock);
  const done=JSON.stringify(db.prepare('SELECT * FROM recurring_task_done').all());
  at('2040-01-16'); await toggle(id,false); assert(due('a','2040-01-16',id)); assert(!due('a','2040-01-17',id)); assert(!due('a','2040-01-18',id));
  await toggle(id,false); at('2040-01-19'); await toggle(id,true); assert(due('a','2040-01-19',id)); assert(!due('a','2040-01-18',id));
  await toggle(id,false); await toggle(id,true); assert(due('a','2040-01-20',id),'同日启停无虚假停用期');
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM recurring_task_done').all()),done); assert(logs(id).every(l=>l.actor===people.boss.name));
  await toggle(weekly,false); list=await call('GET'); assert.equal(list.body.tasks.at(-1).enabled,0); assert.equal(list.body.tasks[0].enabled,1);
  pass('07','停用次日起排除，重启当天起轮到，停用历史不补，重复启停幂等、完成记录保留、启用置顶');
  for (const who of ['a','client',null]) for (const [method,b] of [['GET',undefined],['POST',input()],['PATCH',{...input(),id,action:'edit'}],['PATCH',{id,action:'set_enabled',enabled:false}]]) {
    const r=await call(method,b,who); assert.equal(r.status,who?403:401,`${who}/${method}`);
  }
  // 即使与管理员同名，也不能读到管理员固定任务操作记录。
  db.prepare('UPDATE employees SET name=? WHERE id=?').run(people.boss.name,people.c.id);
  assert.deepEqual((await call('GET',undefined,'c',audit)).body,[]);
  db.prepare('UPDATE employees SET name=? WHERE id=?').run(people.c.name,people.c.id);
  pass('08','员工/客户/匿名看、建、改、启停接口全部403/401；员工审计过滤同名也生效（页面/菜单由UI测试）');
  for (const [employeeId,reason] of [[people.left.id,'不在岗'],[people.suspended.id,'不在岗'],[people.client.id,'客户账号'],[people.boss.id,'管理员'],[99999999,'不存在']]) {
    for (const method of ['POST','PATCH']) { const r=await call(method,{...input({employee_ids:[employeeId]}),id,action:'edit'}); assert.equal(r.status,400); assert(r.body.error.includes(reason),r.body.error); }
  }
  pass('09','离职、停薪留职、客户、管理员、不存在的人员，新建/修改均拒绝并说明原因');
  for (const extra of [{content:''},{content:'  \n '},{content:'字'.repeat(201)},{thai_content:'ก'.repeat(201)},{employee_ids:[]},{frequency:['weekly']},{frequency:null},{frequency:'invalid'},{frequency:'weekly',weekdays:[]},{frequency:'weekly',weekdays:[0]},{frequency:'weekly',weekdays:[7]},{frequency:'weekly',weekdays:[1.5]},...[0,32,1.5,'文字','5'].map(month_day=>({frequency:'monthly',month_day}))]) {
    for(const method of ['POST','PATCH']) { const r=await call(method,{...input(extra),id,action:'edit'}); assert.equal(r.status,400,JSON.stringify(extra)); }
  }
  for(const method of ['POST','PATCH']) { const r=await route[method](new NextRequest('http://fixture/api/recurring-tasks',{method,headers:{Authorization:'Bearer '+await signToken(people.boss)},body:'invalid-json'})); assert.equal(r.status,400); }
  const boundary=await create({content:'字'.repeat(200),thai_content:'ก'.repeat(200)}); assert(boundary);
  pass('10','空白/201字/无人/每周无天或周日/非法月日期，建改都拒绝；200字可保存，坏JSON拒绝');
  old=snapshotOld(); const repeat=input({content:'防重复任务'}), before=db.prepare('SELECT COUNT(*) n FROM recurring_tasks').get().n;
  const repeated=await Promise.all([call('POST',repeat),call('POST',repeat)]); assert(repeated.every(r=>r.status===200)); assert.equal(repeated[0].body.id,repeated[1].body.id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM recurring_tasks').get().n,before+1); assert.equal(logs(repeated[0].body.id).length,1);
  assert.equal((await call('POST',{...repeat,content:'别的内容'})).status,400); assert.equal(snapshotOld(),old);
  pass('11','同一请求同时新建两次只一条任务、一条日志；幂等键换内容被拒绝；原业务数据未变');
  at('2040-01-20'); db.prepare("UPDATE employees SET status='离职' WHERE id=?").run(people.b.id);
  assert(!due('b','2040-01-20',id)); assert(due('a','2040-01-20',id)); assert(due('c','2040-01-20',id));
  pass('12','后来离职的人不再轮到，其他人不受影响');
  // 修改频率不会重写历史日期；只读算法不产生任务实例或完成行。
  old=snapshotOld(); at('2040-01-23'); await edit(id,{employee_ids:[people.a.id,people.c.id],frequency:'weekly',weekdays:[4]});
  assert(due('a','2040-01-20',id)); assert(!due('a','2040-01-23',id)); assert(due('a','2040-01-26',id));
  assert.equal(snapshotOld(),old); assert.equal(JSON.stringify(db.prepare('SELECT * FROM recurring_task_done').all()),done);
  at('2040-01-22T17:00:00Z');
  const midnight=await create({content:'曼谷零点任务',employee_ids:[people.a.id],actor:'伪造管理员',created_by:'伪造管理员'});
  assert.equal(db.prepare('SELECT created_date FROM recurring_tasks WHERE id=?').get(midnight).created_date,'2040-01-23');
  assert(!due('a','2040-01-22',midnight)); assert(due('a','2040-01-23',midnight));
  assert.equal(logs(midnight)[0].actor,people.boss.name);
  pass('extra','频率修改保留旧算法历史，算法只读、已有完成记录未改');
  global.Date=RealDate;
  const tokens={}; for (const key of ['a','boss','client']) tokens[key]=await signToken(people[key],{remember:true});
  fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,ids:Object.fromEntries(Object.entries(people).map(([k,p])=>[k,p.id])),id}));
  console.log('RECURRING TASKS: ALL PASS; '+fixture);
  db.close();
})().catch(error=>{global.Date=RealDate;console.error(error);process.exitCode=1;});
