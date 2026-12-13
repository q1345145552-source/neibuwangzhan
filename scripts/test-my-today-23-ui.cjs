/* eslint-disable @typescript-eslint/no-require-imports -- Orca 浏览器、隔离 SQLite、本地生产服务。 */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const cli=process.env.ORCA_CLI_COMMAND||'/Applications/Orca.app/Contents/Resources/bin/orca',port=3233,origin=`http://127.0.0.1:${port}`;
let page;
const command=args=>{const r=spawnSync(cli,[...args,'--json'],{encoding:'utf8',timeout:30000,maxBuffer:5e6});assert.equal(r.status,0,r.stdout+r.stderr);const out=JSON.parse(r.stdout);assert(out.ok,r.stdout);return out.result;};
const browser=(name,args=[])=>command([name,'--page',page,...args]);
const evaluate=expression=>JSON.parse(browser('eval',['--expression',`(async()=>JSON.stringify({value:await eval(${JSON.stringify(expression)})}))()`]).result).value;
const wait=selector=>browser('wait',['--selector',selector]);
const login=(token,url='/my-today')=>evaluate(`localStorage.setItem('authToken',${JSON.stringify(token)});location.href=${JSON.stringify(url)}`);
const keys=['overdue','must_do','followed','other_steps','certificates'];
const rows=()=>evaluate("Array.from(document.querySelectorAll('[data-section]')).map(s=>({name:s.dataset.section,html:s.innerHTML}))");
const refresh=()=>{browser('reload');wait('[data-section=certificates]');};
const expand=()=>{evaluate("document.querySelector('[data-expand-steps]').click()");wait('[data-expand-steps][aria-expanded=true]');};
const groupData=()=>evaluate("Array.from(document.querySelectorAll('[data-business-group]')).map(g=>({name:g.dataset.businessGroup,count:Number(g.querySelector('[data-group-count]').textContent),keys:Array.from(g.querySelectorAll('[data-item]')).map(r=>r.dataset.item)}))");

function captureFullPage(destination,width) {
  // 本机 Orca 的 full-screenshot 未等待滚动重绘，会重复旧帧；逐屏等待绘制后合成。
  browser('viewport',['--width',String(width),'--height','700',...(width===390?['--mobile']:[])]);
  const height=evaluate("(()=>{const canvas=document.createElement('canvas');canvas.width=innerWidth;canvas.height=document.documentElement.scrollHeight;window.__todayCapture={canvas,fixed:[]};return canvas.height})()");
  try {
    let covered=0;
    while(covered<height) {
      const y=evaluate(`new Promise(resolve=>{window.scrollTo(0,${Math.max(0,covered-64)});requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(()=>resolve(scrollY),100)))})`);
      const png=fs.readFileSync(browser('screenshot').path).toString('base64');
      const copyHeight=Math.min(700-(covered-y),height-covered);
      evaluate(`new Promise((resolve,reject)=>{const image=new Image();image.onload=()=>{window.__todayCapture.canvas.getContext('2d').drawImage(image,0,${covered-y},${width},${copyHeight},0,${covered},${width},${copyHeight});resolve(true)};image.onerror=reject;image.src=${JSON.stringify('data:image/png;base64,'+png)}})`);
      covered+=copyHeight;
      // 固定导航只保留第一屏，避免每个分段重复覆盖正文；截图结束恢复原样。
      evaluate("(()=>{const capture=window.__todayCapture;if(!capture.fixed.length){capture.fixed=[...document.querySelectorAll('body *')].filter(e=>getComputedStyle(e).position==='fixed').map(e=>({e,value:e.style.visibility}));capture.fixed.forEach(({e})=>e.style.visibility='hidden')}return true})()");
    }
    const data=evaluate("window.__todayCapture.canvas.toDataURL('image/png').split(',')[1]");
    fs.writeFileSync(destination,Buffer.from(data,'base64'));
  } finally {
    evaluate("window.__todayCapture.fixed.forEach(({e,value})=>e.style.visibility=value);delete window.__todayCapture;window.scrollTo(0,0)");
  }
}

(async()=>{
  const setup=spawnSync(process.execPath,['scripts/test-my-today.cjs'],{encoding:'utf8',timeout:60000});assert.equal(setup.status,0,setup.stdout+setup.stderr);
  const fixture=setup.stdout.match(/MY TODAY: \d+ groups passed; (\S+)/)[1],auth=JSON.parse(fs.readFileSync(path.join(fixture,'ui-auth.json'))),db=require('better-sqlite3')(path.join(fixture,'fixture.db'));
  const fixtureNow=Date.parse(auth.today+'T05:00:00Z'),stamp=days=>new Date(fixtureNow-days*86400000).toISOString();
  const businessNames=['验收业务甲','验收业务乙','验收业务丙'];
  const business=businessNames.map(name=>Number(db.prepare('INSERT INTO business_types(name) VALUES (?)').run(name).lastInsertRowid));
  db.prepare("UPDATE orders SET business_type_id=? WHERE id IN ('A-IDLE','A-FRESH')").run(business[0]);
  const extra=[];
  for(const [index,[line,idle]] of [[0,5],[0,2],[1,9],[1,6],[1,4],[1,1],[2,8],[2,3],[2,2]].entries()) {
    const id=`R23-${index}`;
    db.prepare("INSERT INTO orders(id,customer_name,business_type_id,responsible_person,status,total_amount,created_at,updated_at) VALUES (?,?,?,'员工甲','进行中',987654321,?,?)").run(id,`验收客户${index}`,business[line],stamp(idle),stamp(idle));
    const step=Number(db.prepare("INSERT INTO order_steps(order_id,step_name,step_order,assignee,expected_days,status,started_at) VALUES (?,'验收步骤',1,'员工甲',100,'进行中',?)").run(id,stamp(idle)).lastInsertRowid);
    extra.push({id,step});
  }
  const log=fs.openSync(path.join(fixture,'round23-server.log'),'w');
  // 两次真实登录的完整 HTML 比对必须使用同一时刻，避免刚好跨过 0.1 工作日的进位边界。
  const fixedClock=path.join(fixture,'fixed-clock.cjs');
  fs.writeFileSync(fixedClock,`const RealDate=Date;global.Date=class extends RealDate{constructor(...args){super(...(args.length?args:[${fixtureNow}]))}static now(){return ${fixtureNow}}static UTC(...args){return RealDate.UTC(...args)}static parse(value){return RealDate.parse(value)}};`);
  const server=spawn(process.execPath,['--require',fixedClock,'node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port',String(port)],{env:{...process.env,DB_PATH:path.join(fixture,'fixture.db'),INTERNAL_APP_ROOT:fixture,JWT_SECRET:'my-today-fixture-only',NODE_ENV:'production',ALLOW_EMPTY_DB:'1',CUSTOMER_SYNC_URL:'',SYNC_SECRET:''},stdio:['ignore',log,log]});
  try {
    for(let i=0;;i++){if(await new Promise(resolve=>http.get(origin+'/login',r=>{r.resume();resolve(true);}).on('error',()=>resolve(false))))break;if(i>150||server.exitCode!==null)throw Error(fs.readFileSync(path.join(fixture,'round23-server.log'),'utf8'));await new Promise(r=>setTimeout(r,100));}
    page=command(['tab','create','--url',origin+'/login']).browserPageId;browser('snapshot',['--interactive']);
    login(auth.tokens.a);wait('[data-section=certificates]');
    const data=await fetch(origin+'/api/my-today',{headers:{Authorization:'Bearer '+auth.tokens.a}}).then(r=>r.json());
    assert.deepEqual(keys.map(k=>data[k].length),[1,4,3,11,1]);
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-section]')).map(s=>s.dataset.section)"),keys);
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-summary-number]')).map(s=>Number(s.textContent))"),[1,4,3,11,1]);
    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-section] > header [data-count]')).map(s=>Number(s.textContent))"),[1,4,3,11,1]);
    const appearances=evaluate("Array.from(document.querySelectorAll('[data-section]')).map(s=>{const h=s.querySelector('[data-section-header]'),icon=h.querySelector('[data-section-icon]'),badge=h.querySelector('[data-count]');return {border:parseFloat(getComputedStyle(s).borderTopWidth),radius:parseFloat(getComputedStyle(s).borderRadius),bg:getComputedStyle(s).backgroundColor,header:getComputedStyle(h).backgroundColor,divider:parseFloat(getComputedStyle(h).borderBottomWidth),icon:icon.querySelector('svg').getAttribute('class'),color:getComputedStyle(badge).backgroundColor,white:getComputedStyle(badge).color}})");
    assert(appearances.every(s=>s.border===1&&s.radius>0&&s.bg!=='rgba(0, 0, 0, 0)'&&s.header!==s.bg&&s.divider===1));
    assert.equal(new Set(appearances.map(s=>s.icon)).size,5);assert.equal(new Set(appearances.map(s=>s.color)).size,5);assert.equal(new Set(appearances.map(s=>s.white)).size,1);
    assert(evaluate("Array.from(document.querySelectorAll('[data-section]')).every(s=>getComputedStyle(document.querySelector('[data-summary-link='+s.dataset.section+']')).borderTopColor===getComputedStyle(s.querySelector('[data-count]')).backgroundColor)"));
    console.log('PASS 1：五卡片独立边框/底色/圆角/标题栏分隔，五种图标颜色；五数字、卡片件数及分类色逐项相等。');

    assert.equal(evaluate("document.querySelectorAll('[data-section=other_steps] [data-item]').length"),8);
    assert.match(evaluate("document.querySelector('[data-expand-steps]').textContent"),/还有 3 条/);
    expand();
    const groups=groupData();assert.deepEqual(groups.map(g=>g.name),businessNames);assert.deepEqual(groups.map(g=>g.count),[4,4,3]);
    for(const group of groups){assert.equal(group.keys.length,group.count);const steps=group.keys.map(key=>data.other_steps.find(s=>'step:'+s.step_id===key));assert.deepEqual(steps.map(s=>s.idle_days),steps.map(s=>s.idle_days).sort((a,b)=>b-a));}
    assert.deepEqual(groups.map(g=>data.other_steps.find(s=>'step:'+s.step_id===g.keys[0]).idle_days),[10,9,8]);
    assert(evaluate("Array.from(document.querySelectorAll('[data-section=other_steps] [data-item]')).every(r=>!r.textContent.includes('验收业务'))"));
    for(const step of data.other_steps.filter(s=>s.stale))assert(evaluate(`document.querySelector('[data-item="step:${step.step_id}"] span.rounded')?.textContent.includes('天没动')`));
    evaluate("document.querySelector('[data-expand-steps]').click()");wait('[data-expand-steps][aria-expanded=false]');
    assert.equal(evaluate("document.querySelectorAll('[data-section=other_steps] [data-item]').length"),8);
    console.log('PASS 2：三业务线 4/4/3，组间最久 10/9/8 天，组内降序，标题不重复业务线；8→11→8，闲置标记保留。');

    assert.deepEqual(evaluate("Array.from(document.querySelectorAll('[data-followed-group]')).map(g=>({kind:g.dataset.followedGroup,count:Number(g.querySelector('[data-group-count]').textContent)}))"),[{kind:'todo',count:2},{kind:'issue',count:1}]);
    assert.equal(evaluate("document.querySelector('[data-followed-group=todo] [data-item]').dataset.item"),'todo:'+auth.urgent);
    // 为工单组补一条紧急工单，验证两组各自紧急优先，然后完成它恢复 2+1。
    const urgentIssue=Number(db.prepare("INSERT INTO issue_tickets(description,assignee,created_by,status,priority) VALUES ('验收紧急问题','员工甲','测试老板','待处理','urgent')").run().lastInsertRowid);
    refresh();assert.equal(evaluate("document.querySelector('[data-followed-group=issue] [data-item]').dataset.item"),'issue:'+urgentIssue);
    db.prepare("UPDATE issue_tickets SET status='已解决' WHERE id=?").run(urgentIssue);refresh();
    login(auth.tokens.b);wait('[data-section=followed]');assert.equal(evaluate("document.querySelectorAll('[data-followed-group] [data-group-heading]').length"),0);
    login(auth.tokens.a);wait('[data-section=certificates]');
    console.log('PASS 3：待办 2/工单 1 各组计数正确，两组均验证紧急置顶；只有待办的乙没有小组标题。');

    const required=evaluate("Array.from(document.querySelectorAll('[data-section=must_do] [data-item]')).map(r=>({key:r.dataset.item,icon:r.querySelector('[data-required-icon] svg').getAttribute('class'),action:r.querySelector('[data-row-action]').textContent,href:r.querySelector('a').getAttribute('href')}))");
    assert.equal(new Set(required.map(r=>r.icon)).size,4);
    for(const [i,chinese] of ['去打卡','去写日报','去补交','去确认'].entries()){assert(required[i].action.endsWith(chinese));assert(/[^\x00-\xff]/.test(required[i].action.split(' / ')[0]));assert.equal(required[i].href,data.must_do[i].href);evaluate(`document.querySelector('[data-item="${required[i].key}"] a').click()`);browser('wait',['--url',required[i].href]);assert.equal(evaluate('location.pathname+location.search'),required[i].href);browser('goto',['--url',origin+'/my-today']);wait('[data-section=certificates]');}
    console.log('PASS 4：四种必做图标各异、泰中去向正确，四条均真实点击并与原接口链接一致。');

    for(const key of keys){const position=evaluate(`(()=>{window.scrollTo(0,0);const section=document.querySelector('[data-section=${key}]');const expected=Math.min(document.documentElement.scrollHeight-innerHeight,section.getBoundingClientRect().top-24);document.querySelector('[data-summary-link=${key}]').click();return {y:scrollY,expected,path:location.pathname}})()`);assert.equal(position.path,'/my-today');assert(Math.abs(position.y-position.expected)<=1,JSON.stringify(position));}
    db.prepare("UPDATE order_steps SET status='已完成' WHERE id=?").run(auth.late);refresh();
    assert.equal(evaluate("document.querySelector('[data-summary-link=overdue] [data-summary-number]').textContent"),'0');
    assert(evaluate("(()=>{const s=document.querySelector('[data-summary-link=overdue]');window.scrollTo(0,0);s.click();return s.tagName==='SPAN'&&s.getAttribute('aria-disabled')==='true'&&!s.hasAttribute('href')&&getComputedStyle(s).opacity<1&&scrollY===0&&!document.querySelector('[data-section=overdue]')})()"));
    db.prepare("UPDATE order_steps SET status='进行中',completed_at=NULL WHERE id=?").run(auth.late);refresh();
    console.log('PASS 5：五数字分别准确滚动到卡片；零件显示淡色 0、无链接、点击不动、卡片隐藏。');

    login(auth.tokens.empty);wait('[data-empty]');assert.equal(evaluate("document.querySelector('[data-empty]').textContent"),'วันนี้ไม่มีงานค้าง / 今天没有欠着的事');
    assert(evaluate("!!document.querySelector('[data-empty-card] svg')&&!document.querySelector('[data-section]')&&!document.querySelector('[data-summary]')&&document.querySelectorAll('[data-empty-card]').length===1"));
    login(auth.tokens.a);wait('[data-section=certificates]');
    console.log('PASS 6：全空仅一张打勾空态卡，原泰中文案不变，无分类卡和数字块。');

    // 长客户名、长步骤名同时验证，保留 11 条以覆盖折叠后完整内容。
    const longCustomer='ลูกค้าชื่อยาว'.repeat(15)+'超长客户名称'.repeat(15),longStep='ขั้นตอนที่ยาว'.repeat(15)+'超长步骤名称'.repeat(15);
    db.prepare("UPDATE orders SET customer_name=? WHERE id='A-IDLE'").run(longCustomer);db.prepare("UPDATE order_steps SET step_name=? WHERE order_id='A-IDLE'").run(longStep);refresh();
    for(const width of [390,768,1440]){browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);assert.equal(evaluate('innerWidth'),width);assert(evaluate('document.documentElement.scrollWidth<=innerWidth'));assert(evaluate(`document.querySelector('[data-section=other_steps]').textContent.includes(${JSON.stringify(longCustomer)})&&document.querySelector('[data-section=other_steps]').textContent.includes(${JSON.stringify(longStep)})`));assert(evaluate("Array.from(document.querySelectorAll('[data-item] a')).every(a=>a.scrollWidth<=a.clientWidth&&a.getBoundingClientRect().height>=44)&&Array.from(document.querySelectorAll('[data-item] a span')).every(e=>getComputedStyle(e).textOverflow!=='ellipsis'&&getComputedStyle(e).webkitLineClamp==='none')"));}
    db.prepare("UPDATE orders SET customer_name='客户A-IDLE' WHERE id='A-IDLE'").run();db.prepare("UPDATE order_steps SET step_name='办理资料' WHERE order_id='A-IDLE'").run();refresh();
    console.log('PASS 8：390/768/1440 下超长客户名和步骤名完整换行、无截断、无横向滚动。');

    for(const row of extra.slice(-3))db.prepare("UPDATE order_steps SET status='已完成' WHERE id=?").run(row.step);refresh();
    assert.equal(evaluate("document.querySelector('[data-summary-link=other_steps] [data-summary-number]').textContent"),'8');assert.equal(evaluate("document.querySelectorAll('[data-expand-steps]').length"),0);
    db.prepare("UPDATE order_steps SET status='进行中' WHERE id=?").run(extra.at(-3).step);refresh();assert.match(evaluate("document.querySelector('[data-expand-steps]').textContent"),/还有 1 条/);expand();assert.equal(evaluate("document.querySelectorAll('[data-section=other_steps] [data-item]').length"),9);
    for(const row of extra.slice(-3))db.prepare("UPDATE order_steps SET status='进行中' WHERE id=?").run(row.step);refresh();
    console.log('PASS 9：8 条无按钮；9 条显示还有 1 条，展开后确为 9 条。');

    // 空和空白业务线归同一组，纵使该组最久仍固定最后。
    db.prepare("UPDATE business_types SET name='' WHERE id=?").run(business[2]);db.prepare("UPDATE orders SET updated_at=? WHERE business_type_id=?").run(stamp(30),business[2]);refresh();expand();
    assert.equal(groupData().at(-1).name,'');assert.equal(groupData().at(-1).count,3);assert(evaluate("Array.from(document.querySelectorAll('[data-business-group]')).at(-1).querySelector('h3').textContent.includes('其他')"));
    db.prepare("UPDATE business_types SET name='   ' WHERE id=?").run(business[2]);refresh();expand();assert.equal(groupData().at(-1).name,'');
    db.prepare('UPDATE business_types SET name=? WHERE id=?').run(businessNames[2],business[2]);for(const [row,idle] of extra.slice(-3).map((row,i)=>[row,[8,3,2][i]]))db.prepare('UPDATE orders SET updated_at=? WHERE id=?').run(stamp(idle),row.id);refresh();
    console.log('PASS 10：空名称和纯空白名称归入其他，计数 3，最久 30 天仍排最后。');

    const screenshots=[];
    for(const [width,dark] of [[390,false],[768,false],[1440,false],[1440,true]]) {
      browser('viewport',['--width',String(width),'--height','900',...(width===390?['--mobile']:[])]);
      evaluate(`document.documentElement.classList.toggle('dark',${dark});window.scrollTo(0,0)`);
      assert.equal(evaluate('innerWidth'),width);assert(evaluate('document.documentElement.scrollWidth<=innerWidth'));
      const actions=evaluate("Array.from(document.querySelectorAll('[data-section=must_do] [data-item]')).map(r=>{const a=r.querySelector('a'),button=a.querySelector('[data-row-action]'),title=a.children[1].firstElementChild,b=button.getBoundingClientRect(),t=title.getBoundingClientRect(),link=a.getBoundingClientRect(),range=document.createRange();range.selectNodeContents(button);return {key:r.dataset.item,lines:new Set([...range.getClientRects()].map(r=>Math.round(r.top))).size,height:b.height,left:b.left,right:b.right,top:b.top,bottom:b.bottom,titleLeft:t.left,titleTop:t.top,titleBottom:t.bottom,titleLines:t.height/parseFloat(getComputedStyle(title).lineHeight),rowRight:link.right-parseFloat(getComputedStyle(a).paddingRight),nowrap:getComputedStyle(button).whiteSpace,border:parseFloat(getComputedStyle(button).borderTopWidth)}})");
      assert.equal(actions.length,4);
      for(const a of actions){
        assert.equal(a.lines,1,`${width} ${a.key} 去向不换行`);assert.equal(a.nowrap,'nowrap');assert(a.border>=1);
        if(width===390){assert(a.titleLines<=2,JSON.stringify(a));assert(a.top>=a.titleBottom&&Math.abs(a.left-a.titleLeft)<1,JSON.stringify(a));assert(a.height>=44);}
        else{assert(Math.abs(a.right-a.rowRight)<1&&a.top<a.titleBottom&&a.bottom>a.titleTop,JSON.stringify(a));}
      }
      console.log(`PASS 修复1 ${width} ${dark?'深色':'浅色'}：四去向单行${width===390?'、标题最多两行、按钮在标题下方左对齐且高 44px':'、按钮在同行最右侧'}；无横向滚动。`);
      assert(evaluate("(()=>{const sections=[...document.querySelectorAll('[data-section]')];return sections.every((s,i)=>!i||s.getBoundingClientRect().top-sections[i-1].getBoundingClientRect().bottom>=24)})()"));
      const boxes=evaluate("Array.from(document.querySelectorAll('[data-summary-link]')).map(s=>({top:s.getBoundingClientRect().top,client:s.clientWidth,scroll:s.scrollWidth}))");assert.equal(boxes.length,5);assert(boxes.every(s=>s.scroll<=s.client&&Math.abs(s.top-boxes[0].top)<1));
      if(width===390)assert(evaluate("document.querySelector('[data-summary]').scrollWidth>document.querySelector('[data-summary]').clientWidth"));
      if(dark){const contrast=evaluate("(()=>{const marker=document.createElement('span');marker.style.color='var(--destructive-foreground)';document.body.append(marker);const white=getComputedStyle(marker).color;marker.remove();return Array.from(document.querySelectorAll('[data-section]')).map(s=>{const h=s.querySelector('header'),icon=h.querySelector('[data-section-icon]'),badge=h.querySelector('[data-count]');return {name:s.dataset.section,text:getComputedStyle(s).color,bg:getComputedStyle(s).backgroundColor,icon:getComputedStyle(icon).color,iconBg:getComputedStyle(icon).backgroundColor,badge:getComputedStyle(badge).color,white,header:getComputedStyle(h).backgroundColor}})})()");assert(contrast.every(s=>s.text!==s.bg&&s.icon!==s.iconBg&&s.badge===s.white&&s.header!==s.bg),JSON.stringify(contrast));}
      if(dark){const ratios=evaluate("(()=>{const ctx=document.createElement('canvas').getContext('2d');const luminance=color=>{ctx.fillStyle=color;ctx.fillRect(0,0,1,1);const rgb=[...ctx.getImageData(0,0,1,1).data].slice(0,3).map(v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4});return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722};return [...document.querySelectorAll('[data-summary-number],[data-row-action],[data-overdue-days],[data-escalation-notice]')].map(e=>{const foreground=luminance(getComputedStyle(e).color),background=luminance(getComputedStyle(e.matches('[data-row-action]')?e:e.closest('[data-section],[data-summary-link]')).backgroundColor);return (Math.max(foreground,background)+0.05)/(Math.min(foreground,background)+0.05)})})()");assert(ratios.every(r=>r>=4.5),JSON.stringify(ratios));console.log('DARK TEXT CONTRAST minimum '+Math.min(...ratios).toFixed(2)+':1');}
      browser('viewport',['--width',String(width),'--height','700',...(width===390?['--mobile']:[])]);
      evaluate("new Promise(resolve=>{document.querySelector('[data-section=must_do]').scrollIntoView({block:'start',behavior:'instant'});requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,100)))})");
      const actionShot=path.join(fixture,`round23-fix1-actions-${width}-${dark?'dark':'light'}.png`);fs.copyFileSync(browser('screenshot').path,actionShot);screenshots.push(actionShot);console.log('SCREEN '+actionShot);
      const dest=path.join(fixture,`round23-${width}-${dark?'dark':'light'}-full.png`);captureFullPage(dest,width);screenshots.push(dest);console.log('SCREEN '+dest);
    }
    fs.writeFileSync(path.join(fixture,'round23-screenshots.json'),JSON.stringify(screenshots,null,2));
    evaluate("document.documentElement.classList.remove('dark')");expand();const employeeRows=rows();
    login(auth.tokens.boss,'/boss-today');wait('[data-staff-today]');evaluate(`document.querySelector('[data-employee-id="${auth.ids.a}"] a').click()`);wait('[data-viewing-employee]');wait('[data-section=certificates]');expand();
    assert.equal(evaluate("document.querySelector('[data-viewing-employee] p').textContent"),'正在看：员工甲的今日');assert.deepEqual(rows(),employeeRows);
    evaluate("document.querySelector('[data-viewing-employee] a').click()");wait('[data-staff-today]');assert.equal(evaluate('location.pathname'),'/boss-today');
    console.log('PASS 11/12：四张完整截图，三宽度及深色均无横滚/卡片间距清晰；老板从员工入口进入，卡片 HTML 与员工逐项完全相同，返回老板今日成功。');
    console.log('ROUND 23 UI: ALL PASS; '+fixture);
  } finally {if(page)command(['tab','close','--page',page]);server.kill('SIGTERM');db.close();fs.closeSync(log);}
})().catch(error=>{console.error(error);process.exitCode=1;});
