/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 CommonJS test harness. */
// Run against an isolated local production build. All APIs are fixtures; export uses the actual handler and memory SQLite.
const{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');const assert=require('node:assert/strict'),fs=require('node:fs'),XLSX=require('xlsx');
const path=require('node:path'),os=require('node:os'),{execFileSync}=require('node:child_process');
const{createExportHarness,matrix}=require('./test-attendance-export-sheets.cjs');
const origin=process.env.TEST_APP_ORIGIN||'http://127.0.0.1:3198';assert(['localhost','127.0.0.1'].includes(new URL(origin).hostname));
(async()=>{const browser=await chromium.launch({channel:'chrome',headless:true});try{for(const width of[1440,390]){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'attendance-export-ui-'));const uploads=path.join(temp,'uploads');fs.mkdirSync(uploads);const h=createExportHarness(undefined,{uploadsDir:uploads,tempDir:temp});h.native.exec("INSERT INTO employees VALUES ('Ing','employee','在职'),('Bam','employee','在职');INSERT INTO attendance VALUES ('Bam','2026-10-01','2026-10-01 02:00:00','2026-10-01 10:00:00',8,'正常');INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status) VALUES ('Ing','病假','2026-10-02','2026-10-02','已通过')");
 const context=await browser.newContext({viewport:{width,height:900},isMobile:width===390,hasTouch:width===390,acceptDownloads:true,serviceWorkers:'block'});context.setDefaultTimeout(15000);await context.addInitScript(()=>localStorage.setItem('authToken','fixture'));const errors=[],exports=[];
 await context.route('**/*',async route=>{const request=route.request(),url=new URL(request.url());assert.equal(url.origin,origin);if(!url.pathname.startsWith('/api/'))return route.continue();const send=body=>route.fulfill({status:200,json:body});const p=url.pathname;
  if(p==='/api/auth/me')return send({id:1,name:'老板',role:'admin'});
  if(p==='/api/attendance/export'){assert.equal(request.headers().authorization,'Bearer fixture');exports.push(url.search);const response=await h.call(url.searchParams.get('type'),url.searchParams.get('month'));return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});}
  if(p==='/api/employees')return send([{id:2,name:'Bam',role:'employee',status:'在职'},{id:3,name:'Ing',role:'employee',status:'在职'}]);
  if(p==='/api/internal/workload')return send({employees:[],thresholds:{warn:10,crit:20}});
  if(p==='/api/settings')return send({agency_enabled:'0'});
  if(p==='/api/boss-supervision/pending')return send({total:0,counts:{},items:[]});if(p==='/api/todos/unseen')return send({count:0,items:[]});if(p.includes('count'))return send({count:0});assert.equal(request.method(),'GET');return send([]);
 });
 try{const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));await page.goto(origin+'/internal');const toolbar=page.getByRole('heading',{name:'今日考勤打卡',exact:true}).locator('..');await toolbar.locator('input[type=month]').fill('2026-10');
  for(const control of await toolbar.locator('button,input').all()){const box=await control.boundingBox();assert(box&&box.x>=0&&box.x+box.width<=width+1,'Export toolbar control outside viewport: '+JSON.stringify(box));}
  const detailPromise=page.waitForEvent('download');await toolbar.getByRole('button',{name:'明细导出',exact:true}).click();const detail=await detailPromise;assert.equal(detail.suggestedFilename(),'考勤明细_2026-10.xlsx');const detailBytes=fs.readFileSync(await detail.path());const wb=XLSX.read(detailBytes,{type:'buffer'});assert.deepEqual(wb.SheetNames,['Bam','Ing','病假条']);for(const name of wb.SheetNames.slice(0,-1)){const rows=matrix(wb.Sheets[name]);assert.equal(rows.length,32);assert.deepEqual(rows[0],['日期','签到时间','签退时间','工作小时数','请假类型']);assert.equal(rows[1][0],'2026-10-01');assert.equal(rows[31][0],'2026-10-31');}assert.deepEqual(matrix(wb.Sheets.Bam)[1],['2026-10-01','09:00','17:00',8,'']);assert.deepEqual(matrix(wb.Sheets.Ing)[2],['2026-10-02','','','','病假']);await detail.delete();
  const summaryPromise=page.waitForEvent('download');await toolbar.getByRole('button',{name:'汇总导出',exact:true}).click();const summary=await summaryPromise;assert.equal(summary.suggestedFilename(),'考勤汇总_2026-10.xlsx');const summaryBook=XLSX.read(fs.readFileSync(await summary.path()),{type:'buffer'});assert.deepEqual(summaryBook.SheetNames,['月度汇总','病假条']);assert.equal(matrix(summaryBook.Sheets['月度汇总']).length,3);await summary.delete();
  const originals=[Buffer.from('JPEG original bytes'),Buffer.from('PNG original bytes'),Buffer.from('WEBP original bytes')];
  ['one.jpg','two.png','three.webp'].forEach((name,i)=>fs.writeFileSync(path.join(uploads,name),originals[i]));
  h.native.prepare('UPDATE leave_requests SET images=?').run(JSON.stringify(['/api/files/one.jpg','/api/files/two.png']));
  h.native.prepare('INSERT INTO leave_medical_proofs(leave_id,photo1) VALUES (1,?)').run('three.webp');
  for(const[type,label,originalBook]of[['detail','明细',wb],['summary','汇总',summaryBook]]){
   const promise=page.waitForEvent('download');await toolbar.getByRole('button',{name:label+'导出',exact:true}).click();const download=await promise;
   assert.equal(download.suggestedFilename(),`考勤${label}_2026-10.zip`);const zipPath=path.join(temp,type+'.zip');await download.saveAs(zipPath);
   const extracted=path.join(temp,type);execFileSync('/usr/bin/ditto',['-x','-k',zipPath,extracted]);
   const names=fs.readdirSync(path.join(extracted,'病假条')).sort();assert.deepEqual(names,['Ing_2026-10-02_1.jpg','Ing_2026-10-02_2.png','Ing_2026-10-02_3.webp']);
   names.forEach((name,i)=>assert.deepEqual(fs.readFileSync(path.join(extracted,'病假条',name)),originals[i]));
   const book=XLSX.read(fs.readFileSync(path.join(extracted,`attendance_${type}_2026-10.xlsx`)),{type:'buffer'});
   assert.deepEqual(book.SheetNames,originalBook.SheetNames);for(const name of book.SheetNames.slice(0,-1))assert.deepEqual(book.Sheets[name],originalBook.Sheets[name]);
   assert.equal(matrix(book.Sheets['病假条'])[1][7],3);await download.delete();
  }
  assert(exports.every(query=>query.includes('month=2026-10')));assert.deepEqual(errors,[]);await page.screenshot({path:path.join(temp,`attendance-export-${width}.png`)});console.log(`PASS ${width}: month selection, real detail XLSX download/read with employee sheets/full month/time/hour/leave/blanks, summary download, both ZIP downloads with Chinese names/three identical photos, export controls in viewport.`);
 }finally{await context.close();h.native.close();}
}}finally{await browser.close();}})().catch(error=>{console.error(error);process.exitCode=1});
