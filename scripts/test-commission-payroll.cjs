/* eslint-disable @typescript-eslint/no-require-imports -- Node 24；真实接口、隔离数据库、禁止联网。 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), Module = require('node:module'), ts = require('typescript');
const worker = process.argv[2] === '--send-worker';
const root = path.resolve(__dirname, '..'), fixture = worker ? path.dirname(process.argv[3]) : fs.mkdtempSync('/tmp/xt-commission-payroll-');
Object.assign(process.env, { DB_PATH: worker ? process.argv[3] : path.join(fixture, 'fixture.db'), INTERNAL_APP_ROOT: fixture, NODE_ENV: 'test', ALLOW_EMPTY_DB: '1', JWT_SECRET: 'payroll-fixture-only', CUSTOMER_SYNC_URL: '', SYNC_SECRET: '' });
require.extensions['.ts'] = (m, file) => m._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText, file);
const resolve = Module._resolveFilename;
Module._resolveFilename = function(id, ...rest) { return resolve.call(this, id.startsWith('@/') ? path.join(root, 'src', id.slice(2)) : id, ...rest); };
global.fetch = async () => { throw Error('NETWORK_DISABLED'); };
const db = require('../src/lib/db.ts').getDb(), { NextRequest } = require('next/server'), XLSX = require('xlsx');
const { signToken } = require('../src/lib/auth.ts');
const check = require('../src/lib/commissions.ts').runCommissionCheck;
const { mutateCommission, readCommissionOverview: overview } = require('../src/lib/commission-overview.ts');
const { refreshCommissionPayslips: refresh, convertCommissionCents } = require('../src/lib/commission-payslips.ts');
const breakdown = require('../src/lib/payslip-breakdown.ts').buildPayslipBreakdown;
const routes = { slips: require('../src/app/api/payslips/route.ts'), flow: require('../src/app/api/payslips/flow/route.ts'), settings: require('../src/app/api/internal/commission-settings/route.ts'), check: require('../src/app/api/internal/commission-settings/check/route.ts'), export: require('../src/app/api/payslips/export/route.ts') };
if (worker) {
  (async () => {
    const token = await signToken(db.prepare("SELECT * FROM employees WHERE name='工资管理员'").get());
    const res = await routes.flow.POST(new NextRequest('http://fixture/api/payslips/flow', { method: 'POST', headers: {Authorization:'Bearer '+token,'Content-Type':'application/json'}, body: JSON.stringify({id:Number(process.argv[4]),action:'send'}) }));
    assert([200,400,409].includes(res.status));db.close();
  })().catch(e => { console.error(e);db.close();process.exitCode=1; });
} else {
const add = (name, role = 'employee') => Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password,base_salary,diligence_bonus,skill_allowance) VALUES (?,?,'在职',0,18000,1000,500)").run(name, role).lastInsertRowid);
const admin = add('工资管理员', 'admin'), employee = add('工资员工甲'), other = add('工资员工乙'), client = add('工资客户', 'client');
db.prepare("INSERT INTO commission_rates VALUES (1,'',500)").run();
const order = (id, currency, owner, amount, at = '2026-12-01 02:00:00') => {
  db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,total_amount,currency,status) VALUES (?,'工资隔离客户',1,?,?,?,'进行中')").run(id, owner, amount, currency);
  db.prepare("INSERT INTO finances(order_id,type,amount,currency,status,created_at,verify_at) VALUES (?,'income',?,?,'paid',?,?)").run(id, amount, currency, at, at);
};
const slip = (id = employee, month = '2026-12') => db.prepare('SELECT * FROM payslips WHERE employee_id=? AND month=?').get(id, month);
const details = p => JSON.parse(p.summary).commission_details;
const sourceTables = ['commission_records','commission_adjustments','commission_manual_entries','commission_assigned_adjustments'];
const sourceSnapshot = () => Object.fromEntries(sourceTables.map(t => [t, db.prepare('SELECT * FROM '+t+' ORDER BY id').all()]));
const historicalIds = [];
for (const [i, status] of ['草稿','打回','待确认','已确认','已发放'].entries()) {
  historicalIds.push(Number(db.prepare("INSERT INTO payslips(employee_id,employee_name,month,status,commission,bonus,withholding_tax,summary) VALUES (?,?,?, ?,123.45,321,98.76,'{\"legacy\":true}')").run(employee,'工资员工甲',`2026-${String(11-i).padStart(2,'0')}`,status).lastInsertRowid));
}
const historical = () => historicalIds.map(id => db.prepare('SELECT * FROM payslips WHERE id=?').get(id));
const numericExceptCommission = p => Object.fromEntries(Object.entries(p).filter(([k,v]) => typeof v === 'number' && k !== 'commission'));
const tokens = {}; let groupCount = 0, requestSeq = 0;
function request(role, method, body, query='') { return new NextRequest('http://fixture/api/payroll'+query, { method, headers: { ...(tokens[role] ? {Authorization:'Bearer '+tokens[role]} : {}), 'Content-Type':'application/json' }, ...(body === undefined ? {} : {body:JSON.stringify(body)}) }); }
async function call(route, method='GET', body, query='', role='admin', expected=200) {
  const res = await routes[route][method](request(role,method,body,query));
  if (route === 'export' && res.status === 200) return res;
  const json = await res.json(); assert.equal(res.status,expected,JSON.stringify(json)); return json;
}
const flow = (id, action, role='admin', reason='请重算返佣') => call('flow','POST',{id,action,reason},'',role);
const generate = month => call('slips','POST',{month});
const exchange = (month,value) => call('settings','POST',{kind:'exchange',month,value});
const manual = (body, now='2027-01-10T00:00:00Z') => mutateCommission({...body,reason:'工资测试调整',requestKey:'payroll-request-'+String(++requestSeq).padStart(8,'0')},'工资管理员',Date.parse(now));
async function group(label, fn) { await fn(); console.log('PASS '+label); groupCount++; }
async function main() {
  for (const [role,id] of Object.entries({admin,employee,other,client})) tokens[role] = await signToken(db.prepare('SELECT * FROM employees WHERE id=?').get(id));
  const realNow = Date.now; Date.now = () => Date.parse('2027-03-01T00:00:00Z');
  try {
    order('PAY-CNY','CNY','工资员工甲',10000); order('PAY-THB','THB','工资员工甲',20000);
    check(Date.parse('2026-12-02T00:00:00Z'));
    const originalRows = sourceSnapshot();
    let legacyBefore;
    await group('02 12月API拒绝手填；11月仍可手填并保持旧明细', async () => {
      await generate('2026-12');
      const p=slip(), before={...p};
      for(const commission of [1,-1,0,'',null]) await call('slips','PATCH',{id:p.id,commission},'','admin',400);
      assert.deepEqual(slip(),before);
      const old=slip(employee,'2026-11'); await call('slips','PATCH',{id:old.id,commission:678.90});
      assert.equal(slip(employee,'2026-11').commission,678.90); assert.equal(slip(employee,'2026-11').summary,'{"legacy":true}');
      legacyBefore=historical();
    });
    await group('03 缺12月汇率只计1000THB，500CNY列待设；保存4.8后自动3400', async () => {
      const p=slip(); assert.equal(p.commission,1000); assert.equal(details(p).filter(d=>d.thb_cents===null).length,1);
      assert.equal(details(p).find(d=>d.currency==='CNY').commission_cents,50000);
      assert.equal(overview('2026-12').details.find(d=>d.order_id==='PAY-CNY').payroll_status,'待设汇率');
      await exchange('2026-12','4.8'); assert.equal(slip().commission,3400);
    });
    await group('01 明细逐笔订单/业务线/币种/金额/汇率/泰铢正确，3400.00', async () => {
      const ds=details(slip());assert.equal(ds.length,2);
      assert.deepEqual(ds.map(d=>[d.order_id,d.currency,d.commission_cents,d.exchange_rate_units,d.thb_cents]),[['PAY-CNY','CNY',50000,48000,240000],['PAY-THB','THB',100000,10000,100000]]);
      assert(ds.every(d=>d.business_type_name));assert.equal(slip().commission.toFixed(2),'3400.00');
      assert.equal(convertCommissionCents(1,15000),2);assert.equal(convertCommissionCents(-1,15000),-2);
    });
    const otherNumbers=numericExceptCommission(slip());
    await group('04 待确认后新记12月300，12月逐列不变，1月生成自动承接300', async () => {
      await flow(slip().id,'send');const frozen=slip();assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commission_payslip_links WHERE payslip_id=?').get(frozen.id).n,2);
      order('PAY-LATE','THB','工资员工甲',6000);check(Date.parse('2026-12-25T00:00:00Z'));assert.deepEqual(slip(),frozen);
      await generate('2027-01');assert.equal(slip(employee,'2027-01').commission,300);assert.deepEqual(slip(),frozen);
    });
    await group('05 打回取消锁定标记，12月含300变3700，1月不重复；重新提交只领一次', async () => {
      await flow(slip().id,'reject','employee');assert.equal(slip().commission,3700);assert.equal(slip(employee,'2027-01').commission,0);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commission_payslip_links').get().n,0);
      await flow(slip().id,'send');assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commission_payslip_links WHERE payslip_id=?').get(slip().id).n,3);
      await call('flow','POST',{id:slip().id,action:'send'},'','admin',400);
    });
    await group('06 1月扣回200CNY沿用原始12月4.8，得到-960.00', async () => {
      await exchange('2027-01','5.0');db.prepare("UPDATE finances SET amount=6000 WHERE order_id='PAY-CNY'").run();check(Date.parse('2027-01-10T00:00:00Z'));
      const d=details(slip(employee,'2027-01')).find(d=>d.record_type==='扣回');assert.equal(d.commission_cents,-20000);assert.equal(d.exchange_month,'2026-12');assert.equal(d.exchange_rate_units,48000);assert.equal(d.thb_cents,-96000);
    });
    await group('07 仅扣回时佣金-960，页面模型实发合计正确', async () => {
      const p=slip(employee,'2027-01');assert.equal(p.commission,-960);const b=breakdown(p);assert.equal(b.net,Math.round((b.income-b.deduction)*100)/100);
      const sec=b.sections.find(s=>s.title==='返佣明细');assert(sec.lines.some(l=>l.amount===-960));
    });
    await group('08 除佣金外所有金额及原计算快照逐项一致', async () => {
      assert.deepEqual(numericExceptCommission(slip()),otherNumbers);
      const p=slip(employee,'2027-01'), before=numericExceptCommission(p), summary=JSON.parse(p.summary);delete summary.commission_details;
      await exchange('2027-01','5.1');for(let i=0;i<3;i++)refresh(db);
      assert.deepEqual(numericExceptCommission(slip(employee,'2027-01')),before);const after=JSON.parse(slip(employee,'2027-01').summary);delete after.commission_details;assert.deepEqual(after,summary);
    });
    await group('09 待确认/已确认/已发放在新记、改汇率、立即检查、重新生成、PATCH后金额快照不变', async () => {
      for(const status of ['待确认','已确认','已发放']) {
        if(status==='已确认')await flow(slip().id,'confirm','employee');if(status==='已发放')await flow(slip().id,'pay');
        const frozen=slip();manual({kind:'amount',targetKey:overview('2026-12').details.find(d=>d.order_id==='PAY-THB').key,version:overview('2026-12').details.find(d=>d.order_id==='PAY-THB').version,amount:1100+requestSeq});
        await exchange('2026-12','4.8');await call('check','POST');await generate('2026-12');await call('slips','GET',undefined,'?month=all');
        for(const field of ['commission','bonus','overtime','withholding_tax'])await call('slips','PATCH',{id:frozen.id,[field]:999},'','admin',400);
        assert.deepEqual(slip(),frozen);
      }
    });
    await group('10 2026-11及以前5种状态全列快照无变化；旧返佣原行未改', async () => {
      assert.deepEqual(historical(),legacyBefore);
      for(const [t,rows]of Object.entries(originalRows))for(const row of rows)assert.deepEqual(db.prepare('SELECT * FROM '+t+' WHERE id=?').get(row.id),row);
    });
    await group('11 连续刷新3次不变；多个草稿不重复；提交唯一约束；事务失败完整回滚', async () => {
      await generate('2027-02'); const before=sourceSnapshot();refresh(db);const rows=db.prepare('SELECT * FROM payslips ORDER BY id').all();for(let i=0;i<3;i++)refresh(db);assert.deepEqual(db.prepare('SELECT * FROM payslips ORDER BY id').all(),rows);assert.deepEqual(sourceSnapshot(),before);
      const keys=db.prepare("SELECT summary FROM payslips WHERE employee_id=? AND status IN ('草稿','打回') AND month>='2026-12'").all(employee).flatMap(p=>details(p).map(d=>d.key));assert.equal(keys.length,new Set(keys).size);
      const january=slip(employee,'2027-01'), state=JSON.stringify(db.prepare('SELECT * FROM payslips ORDER BY id').all()), links=db.prepare('SELECT * FROM commission_payslip_links').all();
      db.exec("CREATE TEMP TRIGGER fail_payroll_send BEFORE UPDATE OF status ON payslips WHEN NEW.status='待确认' AND NEW.month='2027-01' BEGIN SELECT RAISE(ABORT,'payroll fixture failure'); END");
      try {await assert.rejects(flow(january.id,'send'),/payroll fixture failure/);}finally{db.exec('DROP TRIGGER fail_payroll_send');}
      assert.equal(JSON.stringify(db.prepare('SELECT * FROM payslips ORDER BY id').all()),state);assert.deepEqual(db.prepare('SELECT * FROM commission_payslip_links').all(),links);
      const racer=add('并发工资员工');order('PAY-RACE','THB','并发工资员工',6000);check(Date.parse('2027-01-15T00:00:00Z'));
      db.prepare("INSERT INTO payslips(employee_id,employee_name,month) VALUES (?,?,'2027-01')").run(racer,'并发工资员工');refresh(db,racer);
      const raceSlip=slip(racer,'2027-01');const {execFile}=require('node:child_process');
      const send=()=>new Promise((resolve,reject)=>execFile(process.execPath,[__filename,'--send-worker',process.env.DB_PATH,String(raceSlip.id)],{timeout:30000},e=>e?reject(e):resolve()));
      await Promise.all([send(),send(),send()]);assert.equal(slip(racer,'2027-01').status,'待确认');assert.equal(slip(racer,'2027-01').commission,300);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commission_payslip_links WHERE payslip_id=?').get(raceSlip.id).n,1);

    });
    await group('12 Excel每员工工作表与页面共用明细逐项一致，佣金合计相同（含待设汇率）', async () => {
      order('PAY-FEB-CNY','CNY','工资员工乙',10000,'2027-02-01 02:00:00');check(Date.parse('2027-02-02T00:00:00Z'));
      const res=await call('export','GET',undefined,'?month=2027-02'), book=XLSX.read(Buffer.from(await res.arrayBuffer()),{type:'buffer'});
      for(const p of db.prepare("SELECT * FROM payslips WHERE month='2027-02'").all()) {
        const rows=XLSX.utils.sheet_to_json(book.Sheets[p.employee_name],{header:1}), strings=rows.flat().join('');
        assert.equal(rows.find(r=>r[0]==='佣金')[1],p.commission);assert.equal(rows.find(r=>r[0]==='佣金合计')[2],p.commission);
        for(const line of breakdown(p).sections.find(s=>s.title==='返佣明细').lines){assert(strings.includes(line.label));const i=rows.findIndex(r=>r[0]===line.label);let formula=String(rows[i][1]||'');for(let j=i+1;j<rows.length&&!rows[j][0];j++)formula+=rows[j][1]||'';assert.equal(formula,line.formula);}
      }
      assert(JSON.stringify(book.Sheets['工资员工乙']).includes('待设汇率'));
    });
    await group('13 返佣页标记未进、已进月份、待设汇率均正确', async () => {
      const ds=overview('2026-12').details;assert(ds.filter(d=>['PAY-CNY','PAY-THB','PAY-LATE'].includes(d.order_id)).every(d=>d.payroll_status==='已进2026-12工资单'));
      assert(overview('2027-01').details.some(d=>d.payroll_status==='未进工资单'));
      assert(overview('2027-02').details.some(d=>d.order_id==='PAY-FEB-CNY'&&d.payroll_status==='待设汇率'));
    });
    await group('14 员工仅按账号ID读取自己明细；同名其他人、客户、匿名与越权操作拒绝', async () => {
      const duplicate=add('工资员工甲');db.prepare("INSERT INTO payslips(employee_id,employee_name,month,summary) VALUES (?,?,'2027-02','{\"secret\":\"他人返佣\"}')").run(duplicate,'工资员工甲');
      for(const q of ['','?month=all','?month=2027-02','?employee_id='+other]){const rows=await call('slips','GET',undefined,q,'employee');assert(rows.length);assert(rows.every(p=>p.employee_id===employee));assert(!JSON.stringify(rows).includes('他人返佣'));}
      await call('slips','GET',undefined,'?month=2027-02','client',403);await call('slips','GET',undefined,'?month=2027-02','anonymous',401);
      await call('flow','POST',{id:slip(employee,'2027-01').id,action:'send'},'','other',403);
      await call('export','GET',undefined,'?month=2027-02','employee',403);
    });
    await group('补充 指定返佣及其扣回用指定月汇率；手动调整用自身月汇率；缺汇率拦住发出，设好后换算再发', async () => {
      order('PAY-ASSIGNED','CNY','',10000,'2026-12-05 02:00:00');check(Date.parse('2027-02-06T00:00:00Z'));
      const pending=db.prepare("SELECT id FROM commission_records WHERE order_id='PAY-ASSIGNED'").get();manual({kind:'assign',pendingId:pending.id,employeeId:other,rate:'5'},'2027-01-01T00:00:00Z');
      const assigned=overview('2027-01').details.find(d=>d.order_id==='PAY-ASSIGNED');assert.equal(assigned.exchange_month,'2027-01');assert.equal(details(slip(other,'2027-01')).find(d=>d.key===assigned.key).thb_cents,255000);
      db.prepare("UPDATE finances SET amount=6000 WHERE order_id='PAY-ASSIGNED'").run();check(Date.parse('2027-02-10T00:00:00Z'));
      const adjustment=overview('2027-02').details.find(d=>d.order_id==='PAY-ASSIGNED');assert.equal(adjustment.exchange_month,'2027-01');assert.equal(details(slip(other,'2027-02')).find(d=>d.key===adjustment.key).thb_cents,-102000);
      db.prepare("UPDATE finances SET amount=8000 WHERE order_id='PAY-ASSIGNED'").run();check(Date.parse('2027-02-11T00:00:00Z'));
      const restore=details(slip(other,'2027-02')).find(d=>d.order_id==='PAY-ASSIGNED'&&d.record_type==='补回');assert.equal(restore.exchange_month,'2027-01');assert.equal(restore.thb_cents,51000);
      manual({kind:'amount',targetKey:assigned.key,version:0,amount:600},'2027-02-12T00:00:00Z');assert(details(slip(other,'2027-02')).some(d=>d.record_type==='手动调整'&&d.exchange_month==='2027-02'&&d.thb_cents===null));
      // 第38轮起：有人民币返佣缺汇率的工资单不能发出（不再带着缺口发出、下月追补）；设好汇率后自动换算再发出。
      const blocked=await call('flow','POST',{id:slip(other,'2027-02').id,action:'send'},'','admin',409);assert.equal(blocked.rate_blocked,true);assert.deepEqual(blocked.months,['2027-02']);
      assert.equal(slip(other,'2027-02').status,'草稿');await call('slips','POST',{month:'2027-03'},'','admin',400);
      db.prepare("INSERT INTO payslips(employee_id,employee_name,month) VALUES (?,?,'2027-03')").run(other,'工资员工乙');
      const febBefore=slip(other,'2027-02').commission;
      await exchange('2027-02','5.2');assert.equal(slip(other,'2027-02').commission,Math.round((febBefore+3120)*100)/100);assert.equal(slip(other,'2027-03').commission,0);
      await flow(slip(other,'2027-02').id,'send');const frozen=slip(other,'2027-02');assert.equal(frozen.status,'待确认');
      await exchange('2027-02','5.3');assert.deepEqual(slip(other,'2027-02'),frozen);assert.equal(slip(other,'2027-03').commission,0);
    });
    fs.writeFileSync(path.join(fixture,'ui-auth.json'),JSON.stringify({tokens,employee,other,admin}));
    fs.writeFileSync(path.join(fixture,'result.json'),JSON.stringify({passed:true,groups:groupCount,fixture},null,2));
    console.log(`COMMISSION PAYROLL: ${groupCount} groups passed; ${fixture}`);
  } finally { Date.now=realNow;db.close(); }
}
main().catch(e=>{console.error(e);try{db.close();}catch{}process.exitCode=1;});

}
