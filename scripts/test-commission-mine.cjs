/* eslint-disable @typescript-eslint/no-require-imports -- Node 24；真实路由及隔离 SQLite，禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const fixture = fs.mkdtempSync('/tmp/xt-commission-mine-'), root = path.resolve(__dirname, '..');
Object.assign(process.env, { DB_PATH: path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'mine-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { NextRequest } = require('next/server');
const { signToken } = require('../src/lib/auth.ts'), route = require('../src/app/api/internal/my-commissions/route.ts');
const { runCommissionCheck: check } = require('../src/lib/commissions.ts');
const { mutateCommission: mutate, readCommissionOverview: overview } = require('../src/lib/commission-overview.ts');
const flow = require('../src/app/api/payslips/flow/route.ts');
const { refreshCommissionPayslips: refresh } = require('../src/lib/commission-payslips.ts');
const labels = require('../src/lib/my-commission-labels.ts');
const add = (name, role = 'employee') => Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES (?,?,'在职',0)").run(name, role).lastInsertRowid);
const ids = { employee: add('MineAlpha'), other: add('绝密员工乙'), admin: add('私密管理员', 'admin'), client: add('测试客户账号', 'client'), empty: add('没有返佣'), off: add('未参与') };
const tokens = {};
const order = (id, options = {}) => {
  const o = { owner: 'MineAlpha', total: 10000, currency: 'CNY', status: '进行中', line: 1, sub: '', source: '', ...options };
  db.prepare('INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status,sub_service_type,source_system) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, '客户-'+id, o.line, o.owner, o.total, o.currency, o.status, o.sub, o.source);
};
const receipt = (id, amount, options = {}) => {
  const r = { currency: 'CNY', status: 'paid', type: 'income', ...options };
  db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES (?,?,?,?,?,'2026-12-01T01:00:00Z','2026-12-01T02:00:00Z')").run(id,r.type,amount,r.currency,r.status);
};
let sequence = 0, groups = 0;
const manual = (body, date = '2027-01-10T00:00:00Z') => mutate({ ...body, requestKey: 'mine-request-'+(++sequence).toString().padStart(8,'0'), reason: '绝密员工乙转给私密管理员的私密原因' }, '私密管理员', Date.parse(date));
const entries = data => data.months.flatMap(m => m.entries);
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
const snapshot = () => JSON.stringify(tables.map(t => [t, db.prepare('SELECT * FROM "'+t.replaceAll('"','""')+'" ORDER BY rowid').all()]));
async function call(role='employee', query='', expected=200) {
  const before = snapshot();
  const res = await route.GET(new NextRequest('http://fixture/api/internal/my-commissions'+query, { headers: tokens[role] ? { Authorization:'Bearer '+tokens[role] } : {} }));
  const json = await res.json(); assert.equal(res.status, expected, JSON.stringify(json));
  assert(res.headers.get('cache-control').includes('no-store')); assert.equal(snapshot(), before, '每次 GET 必须完全只读'); return json;
}
async function transition(id, action, role='admin') {
  const res = await flow.POST(new NextRequest('http://fixture/api/payslips/flow',{ method:'POST', headers:{ Authorization:'Bearer '+tokens[role], 'Content-Type':'application/json' },body:JSON.stringify({ id, action, reason:'测试退回' }) }));
  assert.equal(res.status,200,await res.text());
}
async function group(title, run) { await run();groups++;console.log('PASS '+title); }
async function main() {
  try {
    for (const [role,id] of Object.entries(ids)) tokens[role] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
    db.prepare("INSERT INTO commission_rates VALUES (1,'',500)").run();
    db.prepare("INSERT INTO commission_monthly_rates VALUES ('2026-12',48000)").run();
    for (const [id,opts] of [['OWN-CNY',{}],['OWN-THB',{currency:'THB'}],['OTHER-SECRET',{owner:'绝密员工乙'}],['ASSIGNED',{owner:''}],['TRANSFER',{owner:'绝密员工乙'}],['MANUAL',{}],['FEB-CNY',{}]]) {
      order(id,opts); receipt(id,10000,{currency:opts.currency||'CNY'});
    }
    check(Date.parse('2026-12-02T00:00:00Z'));
    // FEB-CNY 的记账时间移到二月：只修改隔离合成数据以构造缺汇率场景。
    db.prepare("UPDATE commission_records SET month='2027-02' WHERE order_id='FEB-CNY'").run();
    const pending=db.prepare("SELECT id FROM commission_records WHERE order_id='ASSIGNED'").get();
    manual({ kind:'assign',pendingId:pending.id,employeeId:ids.employee,rate:'5' },'2026-12-10T00:00:00Z');
    const transferred=overview('2026-12').details.find(d=>d.order_id==='TRANSFER');
    manual({ kind:'transfer',targetKey:transferred.key,version:0,employeeId:ids.employee });
    const adjusted=overview('2026-12').details.find(d=>d.order_id==='MANUAL');
    manual({ kind:'amount',targetKey:adjusted.key,version:0,amount:450 });
    for (const id of ['OWN-CNY','ASSIGNED']) db.prepare('UPDATE finances SET amount=6000 WHERE order_id=?').run(id);
    check(Date.parse('2027-01-11T00:00:00Z'));
    for (const id of ['OWN-CNY','ASSIGNED']) db.prepare('UPDATE finances SET amount=8000 WHERE order_id=?').run(id);
    check(Date.parse('2027-01-12T00:00:00Z'));
    const slip=Number(db.prepare("INSERT INTO payslips(employee_id,employee_name,month) VALUES (?,'MineAlpha','2026-12')").run(ids.employee).lastInsertRowid);
    refresh(db,ids.employee);await transition(slip,'send');
    order('PARTIAL');receipt('PARTIAL',6000);receipt('PARTIAL',1000,{status:'待核对'});receipt('PARTIAL',1000,{status:'未到账'});receipt('PARTIAL',1000,{type:'expense'});receipt('PARTIAL',1000,{currency:'THB'});
    order('ZERO',{sub:'zero'});order('UNSET',{line:2});order('OVERRIDE',{sub:'eight'});order('INHERIT',{sub:'inherit'});
    for (const [key,rate] of [['zero',0],['eight',800],['inherit',null]]) db.prepare('INSERT INTO commission_rates VALUES (1,?,?)').run(key,rate);
    order('CANCELLED',{status:'客户取消'});order('PAID-NOT-CHECKED');receipt('PAID-NOT-CHECKED',10000);
    order('OTHER-FORECAST',{owner:'绝密员工乙'});order('PREFIX-NOT-ME',{owner:'MineAlphaExtra'});
    for (const [i,separator] of ['/', '、', ',', '，'].entries()) {
      order('MULTI-'+i,{owner:'  minealpha '+separator+' 绝密员工乙'});receipt('MULTI-'+i,6000);
    }
    order('LOWERCASE-OWNER',{owner:'  minealpha  '});receipt('LOWERCASE-OWNER',6000);
    for (const paid of [false,true]) {
      const id=paid?'WEB-PAID':'WEB-UNPAID';order(id,{source:'storefront',total:999999});
      db.prepare("INSERT INTO sync_inbox(id,source_order_no,line_no,internal_order_id,payload) VALUES (?,?,1,?,'{}')").run(id,'SRC-'+id,id);
      db.prepare("INSERT INTO sync_orders(source_order_no,source_customer_id,source,currency,billing_revision,total_cents,discount_cents,net_cents,identity_json,financial_json,payload) VALUES (?,'fixture','storefront','CNY',1,900000,50000,850000,'{}',?,'{}')")
        .run('SRC-'+id,JSON.stringify({billingStatus:paid?'paid':'unpaid'}));
    }
    await group('01 自己的四表总账逐笔与管理员返佣页相同',async()=>{
      const data=await call();const own=entries(data);assert(own.length>8);
      for(const month of data.months){const expected=overview(month.month,ids.employee).details;assert.equal(month.entries.length,expected.length);
        for(const row of month.entries){const source=expected.find(d=>d.key===row.key);for(const key of ['order_id','customer_name','business_type_name','currency','commission_cents','record_type','month','exchange_month','payroll_status'])assert.equal(row[key],source[key],key);}}
      for(const prefix of ['r:','a:','m:','s:'])assert(own.some(d=>d.key.startsWith(prefix)));
    });
    await group('02 越权筛选和同名账号均不能泄漏其他员工记录、姓名、原因、历史',async()=>{
      const expected=await call();for(const query of ['?employee_id='+ids.other,'?employeeId='+ids.other,'?id='+ids.other+'&name=绝密员工乙','?month=all&employeeId=1'])assert.deepEqual(await call('employee',query),expected);
      const raw=JSON.stringify(expected);for(const secret of ['绝密员工乙','私密管理员','OTHER-SECRET','OTHER-FORECAST','employee_name','responsible_person','reason','history'])assert(!raw.includes(secret),secret);
      const duplicate=add('  minealpha '),duplicateToken=await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(duplicate));tokens.duplicate=duplicateToken;
      assert.deepEqual(await call('duplicate'),{enabled:true,months:[],estimates:[]});
      assert.equal((await call()).estimates.length,0,'同名负责人无法确定账号时不猜归属');db.prepare('DELETE FROM employees WHERE id=?').run(duplicate);
    });
    await group('03 客户403、匿名401、失效账号401；接口仅导出GET',async()=>{
      await call('client','',403);await call('anonymous','',401);assert.deepEqual(Object.keys(route),['GET']);
      db.prepare('UPDATE employees SET auth_version=auth_version+1 WHERE id=?').run(ids.empty);await call('empty','',401);
      tokens.empty=await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(ids.empty));
    });
    await group('04 指定泰语原文与中文齐全；状态、类型、币种均泰中双语',async()=>{
      const expected={title:['ค่าคอมมิชชั่นของฉัน','我的返佣'],closed:['ปิดการขายแล้ว','已成交'],estimated:['ค่าคอมมิชชั่นที่คาดว่าจะได้รับ','预计返佣'],included:['รวมในสลิปเงินเดือนแล้ว','已进工资单'],waiting:['รอรวมในสลิปเงินเดือน','待进工资单'],exchange:['รอกำหนดอัตราแลกเปลี่ยน','待设汇率'],unpaid:['ยังเก็บเงินไม่ครบ','还没收齐款'],received:['เก็บแล้ว','已收'],disabled:['คุณยังไม่ได้เข้าร่วมระบบค่าคอมมิชชั่น กรุณาติดต่อหัวหน้า','你还没有参与返佣，请联系老板']};
      for(const [key,parts] of Object.entries(expected))assert.equal(labels.myCommissionLabels[key],parts.join(' / '));
      for(const v of Object.values(labels.myCommissionLabels))assert(/[\u0e00-\u0e7f].*\/.*[\u4e00-\u9fff]/.test(v));
      for(const type of ['返佣','扣回','补回','手动调整'])assert(labels.myCommissionType(type).endsWith(' / '+type));
    });
    await group('05 10000人民币/实收6000/5% => 预计500；不计待核对、未到账、支出、异币种',async()=>{
      const row=(await call()).estimates.find(d=>d.order_id==='PARTIAL');assert.deepEqual([row.total_cents,row.received_cents,row.estimated_cents],[1000000,600000,50000]);
    });
    await group('06 零比例和未设返回null；子服务优先/NULL继承；取消及成交不进预计',async()=>{
      const rows=(await call()).estimates;const find=id=>rows.find(d=>d.order_id===id);
      assert.equal(find('ZERO').estimated_cents,null);assert.equal(find('UNSET').estimated_cents,null);assert.equal(find('OVERRIDE').estimated_cents,80000);assert.equal(find('INHERIT').estimated_cents,50000);
      for(const id of ['CANCELLED','OWN-CNY','OWN-THB','ASSIGNED','TRANSFER','MANUAL','FEB-CNY','PAID-NOT-CHECKED','WEB-PAID','PREFIX-NOT-ME'])assert(!find(id),id);
      assert.equal(find('WEB-UNPAID').total_cents,850000);assert.equal(find('WEB-UNPAID').estimated_cents,42500);assert.equal(find('WEB-UNPAID').received_cents,0);
    });
    await group('07 参与开关关闭时没有任何金额/记录；重开恢复；管理员默认关、显式开',async()=>{
      const before=await call();db.prepare('INSERT INTO commission_participants VALUES (?,0)').run(ids.employee);assert.deepEqual(await call(),{enabled:false});
      db.prepare('UPDATE commission_participants SET enabled=1 WHERE employee_id=?').run(ids.employee);assert.deepEqual(await call(),before);
      assert.deepEqual(await call('admin'),{enabled:false});db.prepare('INSERT INTO commission_participants VALUES (?,1)').run(ids.admin);assert.deepEqual(await call('admin'),{enabled:true,months:[],estimates:[]});
      db.prepare('INSERT INTO commission_participants VALUES (?,0)').run(ids.off);assert.deepEqual(await call('off'),{enabled:false});
    });
    await group('08 工资单锁定、打回、重新提交与返佣页状态逐笔一致；扣补沿用原月汇率',async()=>{
      const rows=entries(await call());assert(rows.some(d=>d.payroll_status==='已进2026-12工资单'));assert(rows.some(d=>d.payroll_status==='未进工资单'));assert(rows.some(d=>d.payroll_status==='待设汇率'));
      for(const row of rows.filter(d=>['扣回','补回'].includes(d.record_type))){assert.equal(row.exchange_month,'2026-12');assert.equal(row.payroll_status,'未进工资单');}
      const p=db.prepare('SELECT summary FROM payslips WHERE id=?').get(slip);for(const detail of JSON.parse(p.summary).commission_details)assert(rows.some(d=>d.key===detail.key&&d.commission_cents===detail.commission_cents));
      await transition(slip,'reject','employee');assert(!entries(await call()).some(d=>d.payroll_status.startsWith('已进')));await transition(slip,'send');
      for(const row of entries(await call()))assert.equal(row.payroll_status,overview(row.month,ids.employee).details.find(d=>d.key===row.key).payroll_status);
    });
    await group('09 负数扣回和分币种月合计精确；月份倒序',async()=>{
      const data=await call();assert(entries(data).filter(d=>d.record_type==='扣回').every(d=>d.commission_cents<0));
      assert.deepEqual(data.months.map(m=>m.month),[...data.months.map(m=>m.month)].sort().reverse());
      const jan=data.months.find(m=>m.month==='2027-01');assert.equal(jan.totals.find(t=>t.currency==='CNY').cents,25000);
      for(const month of data.months)for(const total of month.totals)assert.equal(total.cents,month.entries.filter(d=>d.currency===total.currency).reduce((sum,d)=>sum+d.commission_cents,0));
    });
    await group('10 没有返佣员工两块为空；开启的管理员也仅能查自己',async()=>{
      assert.deepEqual(await call('empty'),{enabled:true,months:[],estimates:[]});assert.deepEqual(await call('admin','?employeeId='+ids.employee),{enabled:true,months:[],estimates:[]});
    });
    await group('11 多人负责未收齐单不出现在任何负责人的预计里（/、,，四种分隔符）',async()=>{
      for(const role of ['employee','other']) {
        const rows=(await call(role)).estimates;
        for(let i=0;i<4;i++)assert(!rows.some(d=>d.order_id==='MULTI-'+i),role+' 不应看到 MULTI-'+i);
      }
    });
    await group('12 单人负责人小写及首尾空白仍匹配本人并显示正确预计金额',async()=>{
      const row=(await call()).estimates.find(d=>d.order_id==='LOWERCASE-OWNER');assert(row);
      assert.deepEqual([row.total_cents,row.received_cents,row.estimated_cents],[1000000,600000,50000]);
      assert(!(await call('other')).estimates.some(d=>d.order_id==='LOWERCASE-OWNER'));
    });
    await group('补充 所有读取逐表快照一致，未写订单/收款/工资单/代理返点/返佣/日志',async()=>{await call();await call('other');await call('client','',403);});
    fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,ids,slip}));
    console.log(`COMMISSION MINE: ${groups} groups passed; ${fixture}`);
  } finally { db.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
