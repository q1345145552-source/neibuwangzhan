/* eslint-disable @typescript-eslint/no-require-imports -- 隔离 SQLite、TS 即时转译；禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const fixture = fs.mkdtempSync('/tmp/xt-recurring-25-'), root = path.resolve(__dirname, '..');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'recurring-25-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const route = require('../src/app/api/recurring-tasks/done/route.ts'), settings = require('../src/app/api/recurring-tasks/route.ts'), todayRoute = require('../src/app/api/my-today/route.ts');
const { myToday } = require('../src/lib/my-today.ts'), { bossTodayWithStaff } = require('../src/lib/boss-today-staff.ts');
const { toThaiDate } = require('../src/lib/time.ts');
const RealDate = Date, add = (day, n) => new RealDate(RealDate.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
let today = toThaiDate(new RealDate().toISOString());
while ([0,6].includes(new RealDate(today + 'T00:00:00Z').getUTCDay())) today = add(today, 1);
let clock = today + 'T05:34:56Z', serial = 0;
global.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [RealDate.parse(clock)])); } static now() { return RealDate.parse(clock); } };
const at = day => { clock = day.includes('T') ? day : day + 'T05:34:56Z'; };
const people = {}, tokens = {}, ids = {};
for (const [key, name, role] of [['a','第25轮甲','employee'],['b','第25轮乙','employee'],['boss','第25轮老板','admin'],['client','第25轮客户','client'],['empty','第25轮无固定任务','employee']]) {
  const id = Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name,role).lastInsertRowid);
  people[key] = db.prepare('SELECT * FROM employees WHERE id=?').get(id); ids[key] = id;
}
function snapshot() {
  return JSON.stringify(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('recurring_task_done','recurring_task_done_events','audit_logs') ORDER BY name").all().map(t => [t, db.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
}
async function request(target, method, body, who = 'a', query = '') {
  const req = new NextRequest('http://fixture/api/recurring-tasks/done' + query, { method, headers: { ...(who ? { Authorization: 'Bearer ' + tokens[who] } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const r = await target[method](req); return { status: r.status, body: await r.json() };
}
const call = (method, id, who = 'a', extra, query = '') => request(route, method, { task_id: id, ...extra }, who, query);
const read = (who = 'a') => myToday(db, people[who], new Date());
const tasks = result => result.must_do.filter(t => t.kind === 'recurring');
const create = async extra => {
  const r = await request(settings, 'POST', { content: '检查客户消息', thai_content: 'ตรวจข้อความลูกค้า', frequency: 'workday', employee_ids: [ids.a], idempotency_key: 'r25-' + ++serial, ...extra }, 'boss');
  assert.equal(r.status, 200, JSON.stringify(r)); return r.body.id;
};
const toggle = async (id, enabled) => { const r = await request(settings, 'PATCH', { id, action: 'set_enabled', enabled }, 'boss'); assert.equal(r.status, 200); };
const pass = (n, message) => console.log(`PASS ${n}: ${message}`);

(async () => {
  for (const key of Object.keys(people)) tokens[key] = await signToken(people[key], { remember: true });
  db.prepare('DELETE FROM thai_holidays WHERE date IN (?,?)').run(today, add(today,1));
  at(add(today, -1));
  const main = await create(), foreign = await create({content:'乙的任务',employee_ids:[ids.b]});
  const disabled = await create({content:'早已停用'}); await toggle(disabled, false);
  const day = new RealDate(today + 'T00:00:00Z').getUTCDay();
  const notToday = await create({content:'今天不轮到',frequency:'weekly',weekdays:[day===1?2:1]});
  const weekly = await create({content:'每周核对',thai_content:'',frequency:'weekly',weekdays:[day]});
  const monthly = await create({content:'每月整理',frequency:'monthly',month_day:Number(today.slice(8))});
  db.prepare('INSERT INTO recurring_task_done(task_id,employee_id,date,completed_at) VALUES (?,?,?,?)').run(main,ids.a,add(today,-1),clock);
  at(today);
  db.prepare("INSERT INTO todos(content,assignee,source_type,source_id,status) VALUES ('补交日报',?,'work_report',?,'未完成')").run(people.a.name, add(today,-1));
  db.prepare("INSERT INTO payslips(employee_id,employee_name,month,status) VALUES (?,?,?,'待确认')").run(ids.a,people.a.name,today.slice(0,7));
  db.prepare("INSERT INTO attendance(employee_name,date,check_in) VALUES (?,?,?)").run(people.empty.name,today,clock);
  db.prepare("INSERT INTO work_reports(employee_name,report_date,status) VALUES (?,?,'已提交')").run(people.empty.name,today);
  const original = snapshot(), history = db.prepare('SELECT * FROM recurring_task_done').all();
  db.exec('SAVEPOINT checks25');
  let initial = read();
  assert.deepEqual(initial.must_do.map(t=>t.kind),['attendance','report','recurring','recurring','recurring','makeup','payslip']);
  assert.deepEqual(tasks(initial).map(t=>t.task_id),[main,weekly,monthly]);
  assert.equal(tasks(initial)[0].thai_content,'ตรวจข้อความลูกค้า'); assert.equal(tasks(initial)[0].frequency,'workday');
  assert.equal(initial.summary.must_do,7); assert.deepEqual(initial.recurring_done,[]);
  pass('01/05','今日任务在打卡/日报之后，三频率字段齐全；件数含固定任务；错日/停用/他人任务不出现');
  let r = await call('POST',main); assert.equal(r.status,200); assert.equal(r.body.summary.must_do,6);
  assert(!tasks(r.body).some(t=>t.task_id===main)); assert.equal(r.body.recurring_done[0].task_id,main);
  const completed = db.prepare('SELECT * FROM recurring_task_done WHERE task_id=? AND date=?').get(main,today);
  assert.equal(completed.employee_id,ids.a); assert.equal(completed.completed_at,new Date(clock).toISOString());
  assert.deepEqual(read(),r.body); assert.equal(snapshot(),original);
  assert.equal(bossTodayWithStaff(db,people.boss.name,today,new Date()).staff_today.find(e=>e.employee_id===ids.a).must_do,6);
  pass('02','完成后消失、件数减一、当天回执含时间；重新读取保持；老板汇总自动减一，其他业务记录未变');
  r = await call('DELETE',main); assert.equal(r.status,200); assert.equal(r.body.summary.must_do,7); assert.deepEqual(r.body.recurring_done,[]);
  assert(tasks(r.body).some(t=>t.task_id===main)); assert.deepEqual(db.prepare('SELECT * FROM recurring_task_done WHERE id=?').get(completed.id),completed);
  pass('03','撤回后恢复任务/件数，回执隐藏；撤回不删除/改写原始完成记录');
  const pair = await Promise.all([call('POST',main),call('POST',main)]); assert(pair.every(r=>r.status===200));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM recurring_task_done WHERE task_id=? AND employee_id=? AND date=?').get(main,ids.a,today).n,1);
  const eventCount = () => db.prepare('SELECT COUNT(*) n FROM recurring_task_done_events WHERE done_id=?').get(completed.id).n;
  assert.equal(eventCount(),3); await call('POST',main); assert.equal(eventCount(),3);
  assert.equal((await call('DELETE',weekly)).status,200); assert.equal(eventCount(),3);
  await Promise.all([call('DELETE',main),call('DELETE',main)]); assert.equal(eventCount(),4);
  pass('11','并发完成/撤回、重复完成/撤回均幂等；撤回再完成仍只有一条唯一完成记录');
  const unchanged = JSON.stringify(db.prepare('SELECT * FROM recurring_task_done').all());
  for (const method of ['POST','DELETE']) {
    assert.equal((await call(method,main,'b')).status,403);
    assert.equal((await call(method,foreign)).status,403);
    for (const body of [{employee_id:ids.a},{employee_id:ids.b},{date:add(today,-1)},{date:add(today,1)},{completed_at:clock},{name:'冒名'}])
      assert.equal((await call(method,main,'a',body)).status,400);
    for (const q of [`?employee_id=${ids.a}`,`?date=${add(today,-1)}`,`?date=${add(today,1)}`]) assert.equal((await call(method,main,'a',undefined,q)).status,400);
    for (const who of ['boss','client',null]) assert.equal((await call(method,main,who)).status,who?403:401);
  }
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM recurring_task_done').all()),unchanged);
  for (const invalid of [{},null,[],{task_id:'1'},{task_id:0},{task_id:1.5},{task_id:-1}]) assert.equal((await request(route,'POST',invalid)).status,400);
  assert.equal((await call('POST',99999999)).status,403);
  pass('07/08/09/10','他人/未派发/昨天/明天/伪造员工或时间/客户/匿名/管理员，完成和撤回均拒绝，记录不变；非法id拒绝');
  await call('POST',main);
  r = await request(todayRoute,'GET',undefined,'boss',`?employee_id=${ids.a}`);
  assert.equal(r.status,200); assert.equal(r.body.viewing_employee.id,ids.a); assert.equal(r.body.recurring_done[0].task_id,main); assert(tasks(r.body).some(t=>t.task_id===weekly));
  pass('10-read','管理员可读员工今日的待做和完成回执，写接口403');
  at(add(today,1)); assert(read().must_do.some(t=>t.kind==='recurring'&&t.task_id===main)); assert.deepEqual(read().recurring_done,[]);
  assert.equal((await call('POST',main)).status,200); assert.equal(db.prepare('SELECT COUNT(*) n FROM recurring_task_done WHERE task_id=? AND employee_id=?').get(main,ids.a).n,3);
  assert.deepEqual(db.prepare('SELECT * FROM recurring_task_done WHERE id=?').get(completed.id),completed);
  pass('04','次日工作日重新出现新任务；昨日已完成/未完成不影响，昨日完成记录逐列未变');
  at(today);
  db.exec('SAVEPOINT leave25');
  db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,reason,status) VALUES (?,'事假',?,?,'测试','已通过')").run(people.a.name,today,today);
  assert.deepEqual(tasks(read()),[]); assert.equal((await call('POST',weekly)).status,403);
  db.exec('ROLLBACK TO leave25; RELEASE leave25');
  let sunday = today; while (new RealDate(sunday+'T00:00:00Z').getUTCDay()!==0) sunday=add(sunday,1);
  at(sunday); assert.deepEqual(tasks(read()),[]); assert.equal((await call('POST',main)).status,403);
  at(today); db.exec('SAVEPOINT holiday25');
  db.prepare("INSERT INTO thai_holidays(year,date,name) VALUES (substr(?,1,4),?,'验收假日')").run(today,today);
  assert.deepEqual(tasks(read()),[]); assert.equal((await call('POST',weekly)).status,403);
  db.exec('ROLLBACK TO holiday25; RELEASE holiday25');
  pass('06','请假、周日、泰国假日无待做固定任务，不能请求完成；既有回执保留');
  db.exec('SAVEPOINT legacy25');
  db.prepare('INSERT INTO recurring_task_done(task_id,employee_id,date,completed_at) VALUES (?,?,?,?)').run(weekly,ids.a,today,clock);
  const legacy = db.prepare('SELECT * FROM recurring_task_done WHERE task_id=? AND date=?').get(weekly,today);
  assert(read().recurring_done.some(t=>t.task_id===weekly)); assert(!tasks(read()).some(t=>t.task_id===weekly));
  assert.equal((await call('DELETE',weekly)).status,200); assert(tasks(read()).some(t=>t.task_id===weekly));
  assert.deepEqual(db.prepare('SELECT * FROM recurring_task_done WHERE id=?').get(legacy.id),legacy);
  db.exec('ROLLBACK TO legacy25; RELEASE legacy25');
  pass('extra-legacy','无事件的既有完成记录仍正确显示和撤回，原记录逐列不变');
  at(today+'T16:59:59Z'); assert.equal((await call('POST',monthly)).status,200); assert.equal(read().today,today);
  at(today+'T17:00:00Z'); assert.equal(read().today,add(today,1)); assert(!read().recurring_done.some(t=>t.task_id===monthly));
  assert.equal((await call('DELETE',monthly)).status,403);
  at(today);
  pass('extra-midnight','曼谷零点前后按服务器切日；昨日月任务无法撤回，不依赖客户端日期');
  await toggle(main,false); assert.equal(read().recurring_done[0].task_id,main);
  r=await request(settings,'PATCH',{id:main,action:'edit',content:'改派后任务',thai_content:'',frequency:'workday',employee_ids:[ids.b]},'boss'); assert.equal(r.status,200);
  assert.equal(read().recurring_done[0].task_id,main); assert.equal((await call('POST',main)).status,200);
  assert.equal((await call('DELETE',main)).status,200); assert(!tasks(read()).some(t=>t.task_id===main)); assert.equal((await call('POST',main)).status,403);
  assert.deepEqual(db.prepare('SELECT * FROM recurring_task_done WHERE id=?').get(completed.id),completed);
  pass('12','完成后停用/移除仍显示回执，记录保留；可撤回当日回执，已移除的任务不能重新完成');
  db.exec('ROLLBACK TO checks25; RELEASE checks25');
  assert.equal(snapshot(),original); assert.deepEqual(db.prepare('SELECT * FROM recurring_task_done').all(),history);
  assert.equal(read('empty').summary.must_do,0); assert.deepEqual(read('empty').recurring_done,[]);
  pass('15-data','所有测试回滚后全库业务快照相同；无固定任务员工聚合不增加待做或回执');
  // 保留真实浏览器可复现的未完成 fixture；只在 /tmp 内固定服务时钟。
  // Next 的 Date 包装器只复制自身静态属性，测试时钟须显式提供 UTC/parse。
  fs.writeFileSync(path.join(fixture,'clock.cjs'), `const RealDate=Date;const at=${JSON.stringify(clock)};global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealDate.parse(at)]))}static now(){return RealDate.parse(at)}static UTC(...args){return RealDate.UTC(...args)}static parse(value){return RealDate.parse(value)}};`);
  fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,ids,today,clock,main,weekly,monthly,foreign,disabled,notToday,expected:read()}));
  global.Date=RealDate; db.close(); console.log('RECURRING TASKS 25: ALL PASS; '+fixture);
})().catch(error=>{global.Date=RealDate;console.error(error);process.exitCode=1;});
