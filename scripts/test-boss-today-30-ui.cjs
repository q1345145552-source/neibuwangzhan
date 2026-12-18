/* eslint-disable @typescript-eslint/no-require-imports -- 第30轮老板今日页整理：Orca 浏览器、隔离库、本地生产服务；需先 next build。 */
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca', port=3230, origin=`http://127.0.0.1:${port}`;
let page;
const command=args=>{const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;};
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const login=(token,url)=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href=${JSON.stringify(url)}`);
const api=(token,url)=>evaluate(`fetch(${JSON.stringify(url)},{headers:{Authorization:'Bearer '+${JSON.stringify(token)}},cache:'no-store'}).then(async r=>({status:r.status,body:await r.json()}))`);
// Orca 的测试标签在后台时不跑动画帧，侧栏收起的过渡动画会停在半路挡住点击（第26轮界面测试同样卡在这里）。
// 只在测试页里关掉侧栏过渡，让它直接到最终位置；不影响被测页面的排版。
const noAnim=()=>evaluate("(()=>{if(!document.getElementById('xt30-no-anim')){const s=document.createElement('style');s.id='xt30-no-anim';s.textContent='#sidebar-nav{transition:none!important}';document.head.append(s);}return true})()");
const viewport=width=>{browser('viewport',['--width',String(width),'--height',width===390?'700':'900',...(width===390?['--mobile']:[])]);noAnim();browser('wait',['--fn',`innerWidth===${width}&&(innerWidth>=768||document.querySelector('#sidebar-nav').getBoundingClientRect().right<=1)`]);};
// 点页面上的「刷新」并等新数据渲染完（更新时间变化）。
// 在页面里给 fetch 套一层：记下老板今日接口每次返回的内容；刷新=点「刷新」按钮，等接口返回且按钮恢复（数据和按钮在同一次渲染里更新）。
const HOOK="(()=>{if(!window.__captured){window.__captured=[];const f=window.fetch;window.fetch=async(...a)=>{const r=await f(...a);if(String(a[0]).includes('/api/boss-today')){const b=await r.clone().json();window.__captured.push({url:String(a[0]),body:b});}return r;};}return window.__captured.length})()";
const refresh=()=>{const n=evaluate(HOOK);evaluate("Array.from(document.querySelectorAll('main button')).find(b=>b.textContent.trim()==='刷新').click()");browser('wait',['--fn',`window.__captured.length>${n}&&!!document.querySelector('[data-boss-summary-nav]')&&!Array.from(document.querySelectorAll('main button')).some(b=>b.textContent.includes('刷新中'))`]);};
const KEYS=['escalations','decisions','stuck','staff','recurring','problems','completed','misses'];
const LABELS=['超时没人管','等你拍板','卡住的事','谁欠着什么','固定任务没做','员工提的问题','员工办完了你派的事','谁没做到'];
const expectedCounts=d=>{const owes=e=>e.overdue+e.must_do+e.followed+e.other_steps>0;return {escalations:d.escalations.length,decisions:d.decisions.length,stuck:d.stuck_orders.length+d.stuck_issues.length,staff:d.staff_today.filter(owes).length,recurring:d.recurring_misses.total,problems:d.raised_problems.length,completed:d.completed_todos.length,misses:d.misses.length};};
const tiles=()=>evaluate("Array.from(document.querySelectorAll('[data-boss-summary-nav] [data-boss-summary]')).map(t=>({key:t.dataset.bossSummary,number:Number(t.querySelector('[data-summary-number]').textContent),label:t.innerText.replace(/^\\d+\\s*/,'').trim(),link:t.tagName==='A',danger:t.hasAttribute('data-danger'),opacity:getComputedStyle(t).opacity}))");
const sectionInfo=key=>evaluate(`(()=>{const s=document.querySelector('[data-boss-section="${key}"]');if(!s)return null;const c=s.cloneNode(true);c.querySelectorAll('.sr-only,[hidden]').forEach(e=>e.remove());const b=s.querySelector('[data-section-count]');return {collapsed:s.hasAttribute('data-collapsed'),height:s.getBoundingClientRect().height,visibleText:c.textContent,badgeText:b.textContent,badgeCount:Number(b.dataset.sectionCount),title:s.querySelector('h2').textContent,items:s.querySelectorAll('li').length,visibleItems:Array.from(s.querySelectorAll('li')).filter(l=>l.offsetParent!==null).length}})()`);
// 把任意 CSS 颜色（oklch/color-mix 等）经 canvas 换成 sRGB，叠在背景上计算 WCAG 对比度。
const CONTRAST=`window.__rgb=(c,under)=>{const x=document.createElement('canvas').getContext('2d',{willReadFrequently:true});x.fillStyle=under||'#fff';x.fillRect(0,0,1,1);x.fillStyle=c;x.fillRect(0,0,1,1);return Array.from(x.getImageData(0,0,1,1).data).slice(0,3);};
window.__bg=el=>{const chain=[];for(let e=el;e;e=e.parentElement)chain.push(getComputedStyle(e).backgroundColor);let rgb=[255,255,255];for(const c of chain.reverse()){rgb=__rgb(c,'rgb('+rgb.join(',')+')');}return rgb;};
window.__lum=rgb=>{const [r,g,b]=rgb.map(v=>{v/=255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);});return 0.2126*r+0.7152*g+0.0722*b;};
window.__ratio=el=>{const bg=__bg(el),fg=__rgb(getComputedStyle(el).color,'rgb('+bg.join(',')+')');const a=__lum(fg),b=__lum(bg);return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);};true`;

(async()=>{
 const setup=spawnSync(process.execPath,['scripts/test-boss-today-staff.cjs'],{encoding:'utf8',timeout:60000,cwd:root});assert.equal(setup.status,0,setup.stdout+setup.stderr);
 const fixture=setup.stdout.match(/BOSS TODAY STAFF: ALL PASS; (\S+)/)[1], auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json')));
 const db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
 // 合成库加第三名员工「丁」：今天已打卡、已交日报，没有欠着的事。
 const dId=Number(db.prepare("INSERT INTO employees(name,role,status,must_change_password) VALUES ('丁','employee','在职',0)").run().lastInsertRowid);
 db.prepare("INSERT INTO attendance(employee_name,date,check_in) VALUES ('丁',?,?)").run(auth.today,new Date().toISOString());
 db.prepare("INSERT INTO work_reports(employee_name,report_date,completed_items,status) VALUES ('丁',?,'[\"已办\"]','已提交')").run(auth.today);
 const log=fs.openSync(path.join(fixture,'ui-server-30.log'),'w');
 const server=spawn(process.execPath,['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{cwd:root,env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'boss-today-staff-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
 const shots=[];
 try{
  for(let i=0;;i++){if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true)}).on('error',()=>resolve(false))))break;if(i>150||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'ui-server-30.log'),'utf8'));await new Promise(r=>setTimeout(r,100));}
  page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
  viewport(1440);
  login(auth.tokens.boss,'/boss-today');wait('[data-boss-summary-nav]');

  // ---- 8. 页面拿到的数据和接口直接返回逐项相同（整理只动了页面）
  // 第30轮自己的提交（94053d0）在 src 下只改了老板今日页面（接口、计算、早报都不动）。
  // 只比这一个提交和它的父提交，不看当前工作区：以后各轮按需求改 src 别的文件，不会让这条误报（第41轮改）。
  const r30=spawnSync('git',['diff','--name-only','94053d0^','94053d0','--','src'],{cwd:root,encoding:'utf8'});
  assert.equal(r30.status,0,'读第30轮提交失败：'+r30.stderr);
  const diff=r30.stdout.split('\n').filter(Boolean);
  assert(diff.length>0,'第30轮提交在 src 下应有改动');
  assert(diff.every(f=>f==='src/app/(app)/boss-today/page.tsx'),'本轮 src 下只应改老板今日页面：'+diff.join(','));
  refresh();
  const captured=evaluate('window.__captured.at(-1)'),direct=api(auth.tokens.boss,'/api/boss-today');
  assert.equal(captured.url,'/api/boss-today');assert.equal(direct.status,200);
  const strip=body=>{const rest={...body};delete rest.generated_at;return rest;};
  assert.deepEqual(strip(captured.body),strip(direct.body));
  const data=direct.body,counts=expectedCounts(data);
  console.log('UI PASS 8：第30轮提交 94053d0 在 src 下的改动 '+JSON.stringify(diff)+'；页面实际拿到的 /api/boss-today 与直接调用逐项相同（除生成时间）。件数 '+JSON.stringify(counts));

  // ---- 1. 顶部数字与各块件数逐个相等
  assert(counts.escalations>0&&counts.staff===1&&counts.decisions===0,'夹具应为：有超时没人管、一人有欠、等你拍板为零 '+JSON.stringify(counts));
  assert.deepEqual(data.staff_today.map(e=>e.name),['甲','乙','丁']);
  let t=tiles();
  assert.deepEqual(t.map(x=>x.key),KEYS);assert.deepEqual(t.map(x=>x.label),LABELS);
  for(const x of t){
   assert.equal(x.number,counts[x.key],x.key);
   const s=sectionInfo(x.key);
   if(x.key==='escalations'&&!x.number){assert.equal(s,null);continue;}
   assert(s,x.key+' 块不存在');assert.equal(s.badgeCount,x.number,x.key);
   assert.equal(s.badgeText,x.number?`${x.number} ${x.key==='staff'?'人有欠':'件'}`:'没有',x.key);
   assert.equal(x.link,x.number>0,x.key);assert.equal(s.collapsed,x.number===0,x.key);
  }
  console.log('UI PASS 1：8 个数字块顺序和名称正确，数字与下面各块标题旁件数逐个相等：'+t.map(x=>x.label+x.number).join('、'));

  // ---- 2. 点非零数字滚到对应块；点零数字页面不动
  viewport(390);
  for(const x of t.filter(x=>x.number)){
   evaluate('window.scrollTo(0,0)');browser('wait',['--fn','window.scrollY===0']);
   browser('click',['--selector',`[data-boss-summary="${x.key}"]`]);
   browser('wait',['--fn',`(()=>{const s=document.getElementById('boss-section-${x.key}'),r=s.getBoundingClientRect(),m=parseFloat(getComputedStyle(s).scrollMarginTop);const bottom=window.scrollY+innerHeight>=document.documentElement.scrollHeight-2;return (Math.abs(r.top-m)<=4||(bottom&&r.top>=0&&r.top<innerHeight))})()`]);
   const pos=evaluate(`({y:scrollY,top:document.getElementById('boss-section-${x.key}').getBoundingClientRect().top,hash:location.hash})`);
   assert(pos.y>0,JSON.stringify(pos));
   console.log(`  点「${x.label}」→ scrollY=${pos.y}，块顶部离视口顶 ${Math.round(pos.top)}px`);
  }
  for(const x of t.filter(x=>!x.number)){
   evaluate('window.scrollTo(0,40)');browser('wait',['--fn','window.scrollY===40']);
   const before=evaluate('({y:scrollY,url:location.href})');
   browser('click',['--selector',`[data-boss-summary="${x.key}"]`]);browser('wait',['--timeout','300']);
   assert.deepEqual(evaluate('({y:scrollY,url:location.href})'),before,x.key);
   assert.equal(Number(t.find(y=>y.key===x.key).opacity),0.45);
  }
  console.log('UI PASS 2：非零数字块（真实鼠标点击）都滚到对应块；零数字块淡色（opacity 0.45），点了 scrollY 和地址都不变：'+t.filter(x=>!x.number).map(x=>x.label).join('、'));

  // ---- 3. 等你拍板零件时只占一行；造一条请假待批后恢复展开并列出
  viewport(1440);evaluate('window.scrollTo(0,0)');
  let dec=sectionInfo('decisions');
  assert(dec.collapsed&&dec.height<70&&dec.items===0,JSON.stringify(dec));
  assert.equal(dec.visibleText.replace(/\s+/g,''),'2等你拍板没有',JSON.stringify(dec));
  const leaveId=Number(db.prepare("INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,start_time,end_time,status) VALUES ('乙','事假','2099-01-05','2099-01-05','09:00','18:00','待审批')").run().lastInsertRowid);
  refresh();
  dec=sectionInfo('decisions');
  assert(!dec.collapsed&&dec.height>100&&dec.visibleItems===1&&dec.badgeText==='1 件',JSON.stringify(dec));
  assert(dec.visibleText.includes('乙')&&dec.visibleText.includes('事假')&&dec.visibleText.includes('去批'),dec.visibleText);
  assert.equal(tiles().find(x=>x.key==='decisions').number,1);
  db.prepare('DELETE FROM leave_requests WHERE id=?').run(leaveId);refresh();assert(sectionInfo('decisions').collapsed);
  console.log(`UI PASS 3：等你拍板零件时整块高 ${Math.round(sectionInfo('decisions').height)}px，只有「2 等你拍板 没有」；加一条乙的请假待审批后展开为 ${Math.round(dec.height)}px 并列出这条（去批），数字块同步变 1；删掉后又收起`);

  // ---- 4. 一人有欠两人没欠：只列有欠的，下面一行写还有两人，点开出现
  const staffRows=()=>evaluate("Array.from(document.querySelectorAll('[data-staff-today] [data-employee-id]')).map(li=>({id:Number(li.dataset.employeeId),visible:li.offsetParent!==null}))");
  let rows=staffRows();
  assert.deepEqual(rows,[{id:auth.ids.a,visible:true},{id:auth.ids.b,visible:false},{id:dId,visible:false}]);
  const toggle=()=>evaluate("(()=>{const b=document.querySelector('[data-staff-today] [data-staff-idle-toggle]');return {text:b.textContent,expanded:b.getAttribute('aria-expanded'),visible:b.offsetParent!==null}})()");
  assert.deepEqual(toggle(),{text:'还有 2 人没有欠着的事，点开看',expanded:'false',visible:true});
  evaluate("document.querySelector('[data-staff-idle-toggle]').scrollIntoView({block:'center'})");browser('click',['--selector','[data-staff-today] [data-staff-idle-toggle]']);
  browser('wait',['--fn',`document.querySelector('[data-employee-id="${dId}"]').offsetParent!==null`]);
  rows=staffRows();assert(rows.every(r=>r.visible),JSON.stringify(rows));
  assert.equal(toggle().expanded,'true');
  assert(evaluate(`document.querySelector('[data-employee-id="${auth.ids.b}"]').innerText.includes('没有欠着的事')&&document.querySelector('[data-employee-id="${dId}"]').innerText.includes('丁')`));
  assert.equal(evaluate(`document.querySelector('[data-employee-id="${dId}"] a').getAttribute('href')`),'/my-today?employee_id='+dId);
  browser('click',['--selector','[data-staff-today] [data-staff-idle-toggle]']);browser('wait',['--fn',`document.querySelector('[data-employee-id="${dId}"]').offsetParent===null`]);
  console.log('UI PASS 4：名单只显示有欠的甲；下面一行「还有 2 人没有欠着的事，点开看」，点开后乙、丁出现（链接仍去各自的今日），再点收起');

  // ---- 5. 全部员工都没有欠：整块收成一行
  db.prepare("UPDATE employees SET status='离职' WHERE id=?").run(auth.ids.a);refresh();
  let staff=sectionInfo('staff');
  assert(staff.collapsed&&staff.height<70&&staff.badgeText==='没有'&&staff.visibleItems===0,JSON.stringify(staff));
  assert.equal(tiles().find(x=>x.key==='staff').number,0);
  assert.deepEqual(toggle(),{text:'还有 2 人没有欠着的事，点开看',expanded:'false',visible:true});
  const oneLine=evaluate("(()=>{const h=document.querySelector('[data-staff-today] header');const tops=new Set(Array.from(h.children).filter(e=>e.offsetParent!==null).map(e=>Math.round(e.getBoundingClientRect().top+e.getBoundingClientRect().height/2)));return Math.max(...tops)-Math.min(...tops)})()");
  assert(oneLine<=12,'标题、没有、展开按钮应在同一行，中线差 '+oneLine);
  console.log(`UI PASS 5：甲离职后（仅合成库）所有在岗员工都没欠，谁欠着什么整块高 ${Math.round(staff.height)}px 一行：「4 谁欠着什么 没有 … 还有 2 人没有欠着的事」`);
  db.prepare("UPDATE employees SET status='在职' WHERE id=?").run(auth.ids.a);refresh();assert(!sectionInfo('staff').collapsed);

  // ---- 9. 390/1440、浅色/深色都无横向滚动；深色下数字和文字看得清；截图
  for(const theme of ['light','dark']){
   evaluate(`localStorage.setItem('theme','${theme}');location.reload()`);wait('[data-boss-summary-nav]');evaluate(CONTRAST);
   assert.equal(evaluate("document.documentElement.classList.contains('dark')"),theme==='dark');
   evaluate("document.querySelector('[data-staff-idle-toggle]').click()");
   for(const width of [390,1440]){
    viewport(width);evaluate('window.scrollTo(0,0)');browser('wait',['--timeout','400']);
    const lay=evaluate("({vw:innerWidth,sw:document.documentElement.scrollWidth,bw:document.body.scrollWidth,cols:new Set(Array.from(document.querySelectorAll('[data-boss-summary]')).map(t=>Math.round(t.getBoundingClientRect().top))).size,perRow:Array.from(document.querySelectorAll('[data-boss-summary]')).filter(t=>Math.round(t.getBoundingClientRect().top)===Math.round(document.querySelector('[data-boss-summary]').getBoundingClientRect().top)).length,over:Array.from(document.querySelectorAll('[data-boss-section],[data-boss-summary],[data-staff-today] a')).filter(e=>e.offsetParent!==null&&e.scrollWidth>e.clientWidth+1).map(e=>e.dataset.bossSection||e.dataset.bossSummary||e.getAttribute('href'))})");
    assert.equal(lay.vw,width);assert(lay.sw<=width&&lay.bw<=width,JSON.stringify(lay));assert.deepEqual(lay.over,[],JSON.stringify(lay));
    if(width===390)assert(lay.perRow>=2&&lay.perRow<=3,JSON.stringify(lay));
    const ratios=evaluate("Array.from(document.querySelectorAll('[data-boss-summary]')).filter(t=>t.tagName==='A').flatMap(t=>[['数字:'+t.dataset.bossSummary,__ratio(t.querySelector('[data-summary-number]'))],['名称:'+t.dataset.bossSummary,__ratio(t.querySelector('[data-summary-number]').nextElementSibling)]]).concat(Array.from(document.querySelectorAll('main h2')).map(h=>['标题:'+h.textContent,__ratio(h)])).concat(Array.from(document.querySelectorAll('[data-section-count]')).map(b=>['件数:'+b.closest('section').querySelector('h2').textContent,__ratio(b)]))");
    const low=ratios.filter(([name,v])=>v<(name.startsWith('数字')?3:4.5));
    assert.deepEqual(low,[],`${theme} ${width} 对比度不足`);
    const shot=path.join(fixture,`round30-boss-${theme}-${width}.png`);fs.copyFileSync(browser('full-screenshot').path,shot);shots.push(shot);
    console.log(`UI PASS 9 ${theme} ${width}：无横向滚动（页面宽 ${lay.sw}），数字块每行 ${lay.perRow} 个；数字/名称/标题/件数最低对比度 ${Math.min(...ratios.map(x=>x[1])).toFixed(2)}；${shot}`);
   }
  }
  evaluate("localStorage.setItem('theme','light');location.reload()");wait('[data-boss-summary-nav]');viewport(1440);

  // ---- 6. 超时没人管：红色；清掉后红色消失
  evaluate(CONTRAST);
  const red=()=>evaluate("(()=>{const p=document.createElement('span');p.style.color='var(--destructive)';document.body.append(p);const d=getComputedStyle(p).color;p.remove();const tile=document.querySelector('[data-boss-summary=escalations]'),s=document.querySelector('[data-boss-section=escalations]');return {destructive:d,tileBorder:getComputedStyle(tile).borderTopColor,tileDanger:tile.hasAttribute('data-danger'),tileBg:__bg(tile).join(','),sectionBorder:s&&getComputedStyle(s).borderTopColor,sectionTitle:s&&__rgb(getComputedStyle(s.querySelector('h2')).color).join(','),tileNumber:__rgb(getComputedStyle(tile.querySelector('[data-summary-number]')).color).join(','),sectionHeaderBg:s&&__bg(s.querySelector('header')).join(','),cardBg:__rgb(getComputedStyle(document.querySelector('[data-boss-section=stuck]')).backgroundColor).join(',')}})()");
  let r=red();
  const reddish=rgb=>{const [R,G,B]=rgb.split(',').map(Number);return R>G+60&&R>B+60;};
  assert(r.tileDanger&&r.tileBorder===r.destructive&&r.sectionBorder===r.destructive&&reddish(r.sectionTitle)&&reddish(r.tileNumber),JSON.stringify(r));
  assert.notEqual(r.tileBg,r.cardBg);assert.notEqual(r.sectionHeaderBg,r.cardBg);
  const redR=Number(r.tileBg.split(',')[0]),redG=Number(r.tileBg.split(',')[1]);assert(redR>redG,'数字块底色应偏红 '+r.tileBg);
  for(const item of data.escalations){const res=evaluate(`fetch('/api/orders/${item.order_id}/steps/${item.step_id}/notes',{method:'POST',headers:{Authorization:'Bearer '+${JSON.stringify(auth.tokens.boss)},'Content-Type':'application/json'},body:JSON.stringify({content:'第30轮验收：已跟进'})}).then(r=>r.status)`);assert.equal(res,201);}
  refresh();r=red();
  assert(!r.tileDanger&&r.tileBorder!==r.destructive&&r.sectionBorder===null&&r.tileBg===r.cardBg&&!reddish(r.tileNumber),JSON.stringify(r));
  assert.equal(tiles().find(x=>x.key==='escalations').number,0);
  console.log(`UI PASS 6：有 ${data.escalations.length} 条超时没人管时，数字块红框红底、块红框红标题红底头；用备注接口跟进后，数字块变 0 淡色、不再红，块消失`);

  // ---- 7. 普通员工打开：只看到「这个页面只给老板看」，没有任何数字块
  login(auth.tokens.b,'/boss-today');browser('wait',['--text','这个页面只给老板看。']);
  assert.equal(evaluate("document.querySelectorAll('[data-boss-summary-nav],[data-boss-summary],[data-boss-section]').length"),0);
  assert.equal(evaluate("document.querySelectorAll('main section,main nav').length"),0);
  assert.equal(api(auth.tokens.b,'/api/boss-today').status,403);
  console.log('UI PASS 7：员工乙打开老板今日只看到「这个页面只给老板看。」，没有数字块和任何块，接口 403');
  console.log('截图：'+shots.join(' '));
  console.log('ROUND 30 UI: ALL PASS; '+fixture);
 }finally{try{if(page)command(['tab','close','--page',page]);}catch(e){console.error('清理浏览器标签失败：'+e.message);}finally{server.kill('SIGTERM');db.close();fs.closeSync(log);}}
})().catch(e=>{console.error(e);process.exitCode=1;});
