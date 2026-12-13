/* eslint-disable @typescript-eslint/no-require-imports -- 隔离数据库、固定曼谷时钟；禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), fixture = fs.mkdtempSync('/tmp/xt-recurring-26-');
Object.assign(process.env, { DB_PATH: path.join(fixture,'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV:'test', ALLOW_EMPTY_DB:'1', JWT_SECRET:'round26-fixture', CUSTOMER_SYNC_URL:'', SYNC_SECRET:'' });
const compile = source => ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText;
require.extensions['.ts'] = (m,f) => m._compile(compile(fs.readFileSync(f,'utf8')),f);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id,...rest) { return resolve.call(this,id.startsWith('@/')?path.join(root,'src',id.slice(2)):id,...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const RealDate = Date; let clock = '2026-11-24T05:00:00Z';
global.Date = class extends RealDate { constructor(...args){super(...(args.length?args:[RealDate.parse(clock)]));} static now(){return RealDate.parse(clock);} };
const at = d => {clock=d.includes('T')?d:d+'T05:00:00Z';};
const db = require('../src/lib/db.ts').getDb(), { signToken } = require('../src/lib/auth.ts'), { NextRequest } = require('next/server');
const recurring = require('../src/lib/recurring-tasks.ts'), boss = require('../src/lib/boss-today.ts'), { bossTodayWithStaff } = require('../src/lib/boss-today-staff.ts');
const settings = require('../src/app/api/recurring-tasks/route.ts'), doneRoute = require('../src/app/api/recurring-tasks/done/route.ts'), bossRoute = require('../src/app/api/boss-today/route.ts');
const line = require('../src/lib/line-push.ts'), { myToday } = require('../src/lib/my-today.ts');
function original(file) { const filename=path.join(root,file),m=new Module(filename,module);m.filename=filename;m.paths=module.paths;m._compile(compile(execFileSync('git',['show','HEAD:'+file],{encoding:'utf8'})),filename);return m.exports; }
const oldBoss = original('src/lib/boss-today.ts'), oldRecurring = original('src/lib/recurring-tasks.ts'), oldLine = original('src/lib/line-push.ts');
const people = {}, ids = {}, tokens = {}; let serial=0;
for (const [key,name,role] of [['a','验收甲','employee'],['b','验收乙','employee'],['c','验收丙','employee'],['boss','验收老板','admin'],['client','验收客户','client']]) {
 ids[key]=Number(db.prepare("INSERT INTO employees(name,role,status,hire_date,must_change_password) VALUES (?,?,'在职','2026-01-01',0)").run(name,role).lastInsertRowid);
 people[key]=db.prepare('SELECT * FROM employees WHERE id=?').get(ids[key]);
}
async function call(route,method,body,who='boss',query='') {
 const r=await route[method](new NextRequest('http://fixture/api/x'+query,{method,headers:{...(who?{Authorization:'Bearer '+tokens[who]}:{}),'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}));return {status:r.status,body:await r.json()};
}
async function create(extra={}) {const r=await call(settings,'POST',{content:'每日检查客户消息',frequency:'workday',employee_ids:[ids.a,ids.b,ids.c],idempotency_key:'r26-'+ ++serial,...extra});assert.equal(r.status,200,JSON.stringify(r));return r.body.id;}
const report = id => recurring.recurringTaskReports(db).find(r=>r.task_id===id);
const readBoss = () => bossTodayWithStaff(db,people.boss.name,'2026-11-25',new Date());
const snapshot = () => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(t=>[t.name,db.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all()]));
const pass = (n,message) => console.log(`PASS ${n}: ${message}`);
(async()=>{
 for(const key of Object.keys(ids)) tokens[key]=await signToken(people[key],{remember:true});
 const main=await create();
 assert.equal((await call(doneRoute,'POST',{task_id:main},'a')).status,200);
 db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status) VALUES (?,'事假','2026-11-24','2026-11-24','已通过')").run(people.c.name);
 at('2026-11-25');
 let data=readBoss();assert.equal(data.last_workday,'2026-11-24');
 assert.deepEqual(data.recurring_misses.people,[{employee_id:ids.b,name:people.b.name,tasks:[{task_id:main,content:'每日检查客户消息'}]}]);assert.equal(data.recurring_misses.total,1);
 pass('1','上个工作日甲做完、乙没做、丙请假：老板只有乙和任务名');
 let r=report(main);assert.deepEqual(r.today,{due:3,done:0,pending:['a','b','c'].map(k=>({employee_id:ids[k],name:people[k].name,completed_at:null}))});assert.equal(r.missed_7_days,1);
 const yesterday=r.records.find(x=>x.date==='2026-11-24');assert.deepEqual(yesterday.done,[{employee_id:ids.a,name:people.a.name,completed_at:'2026-11-24T05:00:00.000Z'}]);assert.deepEqual(yesterday.missed.map(p=>p.employee_id),[ids.b]);assert.equal(yesterday.pending.length,0);
 const api=await call(settings,'GET');assert.equal(api.status,200);assert.deepEqual(api.body.tasks.find(t=>t.id===main).report,r);
 pass('2','设置页接口今天3人/完成0人/待做3人，7天1次；历史甲带时间、乙没做、丙不列');
 assert.deepEqual(r.records[0].missed,[]);assert(r.today.pending.some(p=>p.employee_id===ids.b));assert.equal(recurring.recurringTaskMisses(db,'2026-11-25').total,0);
 pass('3','今天未结束不算没做；老板只算昨天');
 const before=JSON.stringify(yesterday), beforeStaff=data.staff_today.find(e=>e.employee_id===ids.b).must_do;
 assert.equal((await call(doneRoute,'POST',{task_id:main},'b')).status,200);r=report(main);assert.equal(r.today.done,1);assert(!r.today.pending.some(p=>p.employee_id===ids.b));assert.equal(JSON.stringify(r.records.find(x=>x.date==='2026-11-24')),before);
 data=readBoss();assert.equal(data.staff_today.find(e=>e.employee_id===ids.b).must_do,beforeStaff-1);assert.equal(data.staff_today.find(e=>e.employee_id===ids.b).must_do,myToday(db,people.b,new Date()).summary.must_do);
 // 原函数逐项对比；前25轮数据口径和当日算法保持。
 for(const person of Object.values(people)) for(const date of ['2026-11-24','2026-11-25','2026-11-29'])assert.deepEqual(recurring.recurringTasksDue(db,person,date),oldRecurring.recurringTasksDue(db,person,date));
 pass('4/5-count','完成后接口立即更新、今天必须做减1且与我的今日相同；昨天没做不变、轮到谁与修改前相同');
 assert.equal(boss.recentWorkdays(db,'2026-11-30',1)[0],'2026-11-28');
 db.exec('SAVEPOINT holiday');db.prepare("INSERT OR REPLACE INTO thai_holidays(year,date,name) VALUES (2026,'2026-11-28','测试假日'),(2026,'2026-11-27','测试假日')").run();assert.equal(boss.recentWorkdays(db,'2026-11-30',1)[0],'2026-11-26');db.exec('ROLLBACK TO holiday; RELEASE holiday');
 pass('5','周一看周六；连续泰国假日自动跳过');
 for(const who of ['a','client',null])for(const route of [settings,bossRoute])for(const query of ['',`?employee_id=${ids.b}&task_id=${main}`])assert.equal((await call(route,'GET',undefined,who,query)).status,who?403:401);
 pass('6','员工/客户403、匿名401；伪造查询参数也拿不到统计');
 db.exec('SAVEPOINT boundaries');
 at('2026-11-24T05:00:00Z');const noon=await create({content:'昨天中午建',employee_ids:[ids.b]});at('2026-11-25');const fresh=await create({content:'今天才建',employee_ids:[ids.b]});
 assert(report(noon).records.some(r=>r.date==='2026-11-24'&&r.missed.length===1));assert(!report(fresh).records.some(r=>r.date==='2026-11-24'));
 pass('7','昨天中午建立当天算轮到，今天建的不追记昨天');
 at('2026-11-23');const removed=await create({content:'昨天被移除',employee_ids:[ids.b]});const paused=await create({content:'昨天停用',employee_ids:[ids.b]});
 at('2026-11-24');assert.equal((await call(settings,'PATCH',{id:removed,action:'edit',content:'改派',frequency:'workday',employee_ids:[ids.a]})).status,200);assert.equal((await call(settings,'PATCH',{id:paused,action:'set_enabled',enabled:false})).status,200);
 at('2026-11-25');assert(!report(removed).records.find(r=>r.date==='2026-11-24').missed.some(p=>p.employee_id===ids.b));assert(report(removed).records.find(r=>r.date==='2026-11-23').missed.some(p=>p.employee_id===ids.b));assert(report(paused).records.find(r=>r.date==='2026-11-24').missed.some(p=>p.employee_id===ids.b));assert(!report(paused).records.some(r=>r.date==='2026-11-25'));
 for(const person of [people.a,people.b,people.c])for(const date of ['2026-11-23','2026-11-24','2026-11-25'])assert.deepEqual(recurring.recurringTasksDue(db,person,date),oldRecurring.recurringTasksDue(db,person,date));
 pass('8','移除当天不轮到，之前保留；停用次日生效，停用当天仍算；历史不多记漏记');
 db.prepare("UPDATE employees SET status='离职',resignation_date='2026-11-25' WHERE id=?").run(ids.b);
 assert(!readBoss().recurring_misses.people.some(p=>p.employee_id===ids.b));assert(report(main).records.find(r=>r.date==='2026-11-24').missed.some(p=>p.employee_id===ids.b));assert(!report(main).today.pending.some(p=>p.employee_id===ids.b));
 db.prepare("UPDATE employees SET resignation_date='2026-12-01' WHERE id=?").run(ids.b);assert(!report(main).today.pending.some(p=>p.employee_id===ids.b));
 pass('9','离职员工不在老板没做名单，在职期间30天记录保留');
 db.exec('ROLLBACK TO boundaries; RELEASE boundaries');
 db.exec('SAVEPOINT empty');db.prepare("UPDATE recurring_task_assignees SET removed_date='2026-11-24'").run();db.prepare("UPDATE recurring_tasks SET created_date='2026-11-26'").run();assert.equal(readBoss().recurring_misses.total,0);db.exec('ROLLBACK TO empty; RELEASE empty');
 const pristine=require('better-sqlite3')(':memory:');require('../src/lib/recurring-tasks-schema.ts').ensureRecurringTasksSchema(pristine);require('../src/lib/recurring-task-completions-schema.ts').ensureRecurringTaskCompletionsSchema(pristine);
 pristine.exec("CREATE TABLE employees(id INTEGER,name TEXT,role TEXT,status TEXT,hire_date TEXT,resignation_date TEXT);CREATE TABLE leave_requests(employee_name TEXT,status TEXT,start_date TEXT,end_date TEXT)");assert.deepEqual(recurring.recurringTaskMisses(pristine,'2026-11-24','2026-11-25'),{has_tasks:false,date:'2026-11-24',people:[],total:0});pristine.close();
 pass('10','完全没有固定任务返回has_tasks=false和空名单，已设但没有漏做返回空名单');
 const empty={...data,escalations:[],decisions:[],stuck_orders:[],stuck_issues:[],raised_problems:[],completed_todos:[],misses:[],recurring_misses:{has_tasks:true,date:'2026-11-24',people:[],total:0}};
 const missed={...empty,recurring_misses:{has_tasks:true,date:'2026-11-24',people:[{name:'乙',tasks:[{}]}],total:1}};
 assert.equal(line.bossMorningText(missed,'https://fixture'),'早上好，「老板今日」有这些事：\n· 上一个工作日固定任务没做：1 人，共 1 条\n\n打开处理 👉 https://fixture/boss-today');
 const mixed={...missed,decisions:[{}],misses:[{name:'乙',no_report:true,no_attendance:false}]};
 assert.equal(line.bossMorningText(mixed,'https://fixture'),'早上好，「老板今日」有这些事：\n· 等你拍板：1 件\n· 11/24 没做到：乙（没交日报）\n· 上一个工作日固定任务没做：1 人，共 1 条\n\n打开处理 👉 https://fixture/boss-today');
 assert.equal(line.bossMorningText(empty,'https://fixture'),'早上好，「老板今日」今天没有要你处理的事 👍\nhttps://fixture/boss-today');
 for(const variant of [empty,{...empty,decisions:[{}]},{...empty,escalations:[{}]}, {...empty,escalations:[{}],misses:[{name:'乙',no_report:true}]}])assert.equal(line.bossMorningText(variant,'https://fixture'),oldLine.bossMorningText(variant,'https://fixture'));
 pass('11','早报仅固定没做、固定没做加其他事项、没有没做完整文字逐字断言；无没做4种与修改前相同');
 const intro='验收乙 ก่อนเลิกงานอย่าลืมนะคะ 🙏\n下班前提醒：\n',fixed='· ยังมีงานประจำที่ยังไม่เสร็จ 1 รายการ / 还有 1 条固定任务没做';
 assert.equal(line.employeeEveningText('验收乙',false,false,'https://fixture',1),intro+fixed+'\n\n👉 https://fixture/my-today');
 assert.equal(line.employeeEveningText('验收乙',true,false,'https://fixture',1),intro+'· ยังไม่ได้ส่งรายงานประจำวัน / 还没交今天的日报\n'+fixed+'\n\n👉 https://fixture/work-reports');
 assert.equal(line.employeeEveningText('验收乙',false,false,'https://fixture',0),null);
 for(const noReport of [true,false])for(const noCheckIn of [true,false])assert.equal(line.employeeEveningText('验收乙',noReport,noCheckIn,'https://fixture',0),oldLine.employeeEveningText('验收乙',noReport,noCheckIn,'https://fixture'));
 pass('12-text','固定任务单独提醒、日报+固定任务合并、都完成不发、没有固定任务与修改前逐字相同');
 // 真正跑17:30发送入口，外网由本地替身拦截。
 db.exec('SAVEPOINT evening');assert.equal((await call(doneRoute,'DELETE',{task_id:main},'b')).status,200);
 db.prepare('INSERT INTO line_links(employee_id,line_user_id) VALUES (?,?)').run(ids.b,'U-r26-b');
 db.prepare('INSERT INTO attendance(employee_name,date,check_in) VALUES (?,?,?)').run(people.b.name,'2026-11-25','2026-11-25T01:00:00Z');db.prepare("INSERT INTO work_reports(employee_name,report_date,status) VALUES (?,?,'已提交')").run(people.b.name,'2026-11-25');
 const sent=[];global.fetch=async(url,init)=>{assert.equal(String(url),'https://api.line.me/v2/bot/message/push');sent.push(JSON.parse(init.body));return new Response('{}',{status:200});};
 const cfg={enabled:true,token:'fixture',oaId:'@fixture',secret:'fixture',appUrl:'https://fixture'};
 assert.equal(await line.runEmployeeEvening(db,cfg,'2026-11-25'),1);assert.equal(sent[0].messages[0].text,intro+fixed+'\n\n👉 https://fixture/my-today');
 assert.equal(await line.runEmployeeEvening(db,cfg,'2026-11-25'),0);db.exec('ROLLBACK TO evening; RELEASE evening');
 // 同一入口还验证日报+任务、都完成、没任务原文、请假排除。
 db.exec('SAVEPOINT eveningMore');
 db.prepare('INSERT INTO line_links(employee_id,line_user_id) VALUES (?,?)').run(ids.b,'U-r26-b');
 db.prepare('INSERT INTO attendance(employee_name,date,check_in) VALUES (?,?,?)').run(people.b.name,'2026-11-25','2026-11-25T01:00:00Z');
 await call(doneRoute,'DELETE',{task_id:main},'b');sent.length=0;
 assert.equal(await line.runEmployeeEvening(db,cfg,'2026-11-25'),1);assert.equal(sent[0].messages[0].text,intro+'· ยังไม่ได้ส่งรายงานประจำวัน / 还没交今天的日报\n'+fixed+'\n\n👉 https://fixture/work-reports');
 db.prepare("DELETE FROM reminder_log WHERE kind='line_staff_evening'").run();await call(doneRoute,'POST',{task_id:main},'b');db.prepare("INSERT INTO work_reports(employee_name,report_date,status) VALUES (?,?,'已提交')").run(people.b.name,'2026-11-25');sent.length=0;assert.equal(await line.runEmployeeEvening(db,cfg,'2026-11-25'),0);assert.equal(sent.length,0);
 db.prepare('DELETE FROM work_reports WHERE employee_name=? AND report_date=?').run(people.b.name,'2026-11-25');db.prepare("UPDATE recurring_task_assignees SET removed_date='2026-11-25' WHERE employee_id=?").run(ids.b);sent.length=0;assert.equal(await line.runEmployeeEvening(db,cfg,'2026-11-25'),1);assert.equal(sent[0].messages[0].text,oldLine.employeeEveningText(people.b.name,true,false,cfg.appUrl));
 db.prepare("DELETE FROM reminder_log WHERE kind='line_staff_evening'").run();db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status) VALUES (?,'事假','2026-11-25','2026-11-25','已通过')").run(people.b.name);sent.length=0;assert.equal(await line.runEmployeeEvening(db,cfg,'2026-11-25'),0);assert.equal(sent.length,0);
 db.exec('ROLLBACK TO eveningMore; RELEASE eveningMore');
 pass('12-send','打卡日报齐全但固定任务没做也发送，且同日不重复');
 db.exec('SAVEPOINT ranges');
 at('2026-10-01');const rangeTask=await create({content:'范围计数',employee_ids:[ids.a,ids.b]});at('2026-11-25');
 const range=report(rangeTask);assert(range.records.every(r=>r.date>='2026-10-27'&&r.date<='2026-11-25'));assert.equal(range.records.at(-1).date,'2026-10-27');
 assert.equal(range.missed_7_days,12);assert.deepEqual(range.records[0].missed,[]);
 const neverToday=await create({content:'今天不轮到',employee_ids:[ids.b],frequency:'weekly',weekdays:[1]});assert.deepEqual(report(neverToday).today,{due:0,done:0,pending:[]});
 at('2026-11-25T16:59:59Z');assert.equal(report(rangeTask).records[0].missed.length,0);at('2026-11-25T17:00:00Z');assert.equal(report(rangeTask).records.find(r=>r.date==='2026-11-25').missed.length,2);
 at('2026-11-25');db.exec('ROLLBACK TO ranges; RELEASE ranges');
 pass('extra-ranges','30天边界、前7个日历日（周日不算）、今天不用做及曼谷零点切换均正确');
 // 对比老板原有聚合每个字段及只读快照。
 const saved=snapshot(),newData=readBoss(),legacy=oldBoss.bossToday(db,people.boss.name,'2026-11-25',new Date());
 for(const key of Object.keys(legacy))assert.deepEqual(newData[key],legacy[key],key);assert.equal(snapshot(),saved);
 const prepared=db.prepare;let doneQueries=0,totalQueries=0;db.prepare=function(sql){totalQueries++;if(sql.includes('FROM recurring_task_done d'))doneQueries++;return prepared.call(this,sql);};recurring.recurringTaskReports(db);db.prepare=prepared;assert.equal(doneQueries,1);assert(totalQueries<45,totalQueries);
 pass('13/14-data','老板原有所有字段逐项相同，全库读前后逐列相同；30天完成记录仅查1次，总查询数<45');
 // 保留浏览器测试的原始场景（乙今日未完成）。
 assert.equal((await call(doneRoute,'DELETE',{task_id:main},'b')).status,200);
 fs.writeFileSync(path.join(fixture,'clock.cjs'),`const RealDate=Date;const at=${JSON.stringify(clock)};global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[RealDate.parse(at)]))}static now(){return RealDate.parse(at)}static UTC(...args){return RealDate.UTC(...args)}static parse(s){return RealDate.parse(s)}};`);
 fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,ids,today:'2026-11-25',yesterday:'2026-11-24',main,clock}));
 global.Date=RealDate;db.close();console.log('RECURRING TASKS 26: ALL PASS; '+fixture);
})().catch(e=>{global.Date=RealDate;console.error(e);process.exitCode=1;});
