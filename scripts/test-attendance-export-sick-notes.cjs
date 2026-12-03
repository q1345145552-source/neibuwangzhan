/* eslint-disable @typescript-eslint/no-require-imports -- Node 24 CommonJS test harness. */
// Node 24, isolated SQLite/files, actual route/helper/XLSX; never opens the application DB or uses the network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const XLSX = require('xlsx');
const { createExportHarness, matrix } = require('./test-attendance-export-sheets.cjs');
process.env.NODE_ENV = 'test';
process.env.ALLOW_EMPTY_DB = '1';
global.fetch = () => { throw Error('Network forbidden'); };
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'attendance-sick-notes-'));
process.env.DB_PATH = path.join(temp, 'fixture.db');
const uploadsDir = path.join(temp, 'uploads');
const fallback = path.join(temp, 'xiangtai-uploads');
fs.mkdirSync(uploadsDir); fs.mkdirSync(fallback);
const opened = [];
const options = { uploadsDir, tempDir: temp, databasePath: process.env.DB_PATH,
  fileSystem: { ...fsp, async open(filename, flags) { opened.push(filename); return fsp.open(filename, flags); } } };
const h = createExportHarness(undefined, options);
const baselineSource = process.env.BASELINE_EXPORT_FILE
  ? fs.readFileSync(process.env.BASELINE_EXPORT_FILE, 'utf8')
  : execFileSync('git', ['show', 'HEAD:src/app/api/attendance/export/route.ts'], { cwd: root, encoding: 'utf8' });
const baseline = createExportHarness(baselineSource);
function seed(target) {
  target.native.exec("INSERT INTO employees VALUES ('甲','employee','在职'),('乙','employee','在职'),('老板','admin','在职'); INSERT INTO attendance VALUES ('甲','2026-10-01','2026-10-01 02:10:00','2026-10-01 10:00:00',7.83,'正常')");
  const insert = target.native.prepare('INSERT INTO leave_requests(id,employee_name,leave_type,start_date,end_date,status,images) VALUES (?,?,?,?,?,?,?)');
  insert.run(1, '甲', '病假', '2026-10-02', '2026-10-04', '已通过', JSON.stringify(['/api/files/a.JPG', '/api/files/b.png']));
  insert.run(2, '乙', '病假', '2026-10-05', '2026-10-05', '已通过', '[]');
  for (const [id, status, type] of [[3,'待审批','病假'], [4,'已驳回','病假'], [5,'已通过','事假']]) {
    insert.run(id, '甲', type, '2026-10-10', '2026-10-10', status, JSON.stringify(['/api/files/excluded.png']));
    target.native.prepare('INSERT INTO leave_medical_proofs(leave_id,photo1) VALUES (?,?)').run(id, 'excluded-proof.png');
  }
  target.native.prepare('INSERT INTO leave_medical_proofs VALUES (?,?,?,?,?,?,?,?)').run(1, '中文医院', '00123', '已核查', 'c.webp', '', '', '');
}
// Independent ZIP reader verifies local and central UTF-8 flags and stored bytes.
function unzip(bytes) {
  const files = new Map(); let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 6) & 0x800, 0x800);
    assert.equal(bytes.readUInt16LE(offset + 8), 0);
    const size = bytes.readUInt32LE(offset + 18), length = bytes.readUInt16LE(offset + 26), extra = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('utf8', offset + 30, offset + 30 + length);
    assert(!files.has(name));
    const start = offset + 30 + length + extra;
    files.set(name, bytes.subarray(start, start + size)); offset = start + size;
  }
  let count = 0;
  while (bytes.readUInt32LE(offset) === 0x02014b50) {
    assert.equal(bytes.readUInt16LE(offset + 8) & 0x800, 0x800);
    const nameLength = bytes.readUInt16LE(offset + 28);
    assert(files.has(bytes.toString('utf8', offset + 46, offset + 46 + nameLength)));
    count++; offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  assert.equal(bytes.readUInt32LE(offset), 0x06054b50);
  assert.equal(count, files.size); assert.equal(bytes.readUInt16LE(offset + 10), count);
  return files;
}
async function exported(type = 'summary', month = '2026-10') {
  const response = await h.call(type, month); assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const zip = response.headers.get('content-type') === 'application/zip';
  const files = zip ? unzip(bytes) : new Map();
  const filename = `attendance_${type}_${month}.xlsx`;
  const workbook = XLSX.read(zip ? files.get(filename) : bytes, { type: 'buffer' });
  assert.equal(workbook.SheetNames.at(-1), '病假条');
  return { response, bytes, files, workbook, zip, notes: matrix(workbook.Sheets['病假条']) };
}
const photoNames = result => [...result.files.keys()].filter(name => name.startsWith('病假条/') && !name.endsWith('/'));
const noteFor = (result, employee) => result.notes.find(row => row[0] === employee);
async function main() {
  seed(h); seed(baseline);
  const originals = [Buffer.from([255,216,255,0,1,3,255,217]), Buffer.from([137,80,78,71,13,10,26,10,4,5]), Buffer.from('RIFF\x00\x00\x00\x00WEBP病假原图')];
  ['a.JPG','b.png','c.webp'].forEach((name, index) => fs.writeFileSync(path.join(uploadsDir, name), originals[index]));
  fs.writeFileSync(path.join(uploadsDir, 'excluded.png'), 'never export'); fs.writeFileSync(path.join(uploadsDir, 'excluded-proof.png'), 'never export proof');
  const snapshot = () => JSON.stringify(['employees','attendance','leave_requests','leave_medical_proofs'].map(table => h.native.prepare(`SELECT * FROM ${table}`).all()));
  const before = snapshot();
  let summary;
  for (const [index, type] of ['summary','detail'].entries()) {
    const result = await exported(type); if (type === 'summary') summary = result;
    assert(result.zip); assert.equal(photoNames(result).length, 3);
    const expected = ['甲_2026-10-02_1.JPG','甲_2026-10-02_2.png','甲_2026-10-02_3.webp'];
    assert.deepEqual(photoNames(result), expected.map(name => '病假条/' + name));
    expected.forEach((name, i) => assert.deepEqual(result.files.get('病假条/' + name), originals[i]));
    assert.equal(decodeURIComponent(result.response.headers.get('content-disposition').split("UTF-8''")[1]), `${type === 'summary' ? '考勤汇总' : '考勤明细'}_2026-10.zip`);
    console.log(`PASS ${index + 1}: ${type} ZIP, workbook + 病假条/, exactly three photos, correct names/extensions and byte-for-byte originals`);
    const originalBook = XLSX.read(Buffer.from(await (await baseline.call(type, '2026-10')).arrayBuffer()), { type: 'buffer' });
    const originalNames = originalBook.SheetNames.filter(name => name !== '病假条');
    assert.deepEqual(result.workbook.SheetNames.slice(0,-1), originalNames);
    for (const name of originalNames) assert.deepEqual(result.workbook.Sheets[name], originalBook.Sheets[name]);
    assert.deepEqual(noteFor(result, '甲'), ['甲','2026-10-02','2026-10-04',3,'中文医院','00123','已核查',3,expected.join('；')]);
  }
  console.log('PASS 3: every original worksheet name/order/cell/metadata equals pre-change handler; last sheet has full sick note row and count 3');
  assert.deepEqual(noteFor(summary, '乙'), ['乙','2026-10-05','2026-10-05',1,'','','',0,'未提交']);
  console.log('PASS 4: approved sick leave without photos is included with 0 / 未提交');
  for (const type of ['detail','summary']) {
    const empty = await exported(type, '2026-11'); assert(!empty.zip);
    const old = await baseline.call(type, '2026-11'); assert.equal(empty.response.headers.get('content-disposition'), old.headers.get('content-disposition'));
    assert.deepEqual(empty.notes, [['员工','开始日期','结束日期','本月病假天数','医院','证明编号','核查状态','照片张数','照片文件名']]);
  }
  console.log('PASS 5: month without photos remains XLSX with unchanged filename and last 病假条 sheet');
  for (const actor of [null, { role:'employee', name:'甲' }, { role:'client', name:'客户' }]) {
    h.setActor(actor); const reads = h.reads, fileReads = opened.length;
    for (const type of ['summary','detail']) {
      const result = await h.call(type); assert.equal(result.status, actor ? 403 : 401);
      assert(!result.headers.has('content-disposition')); assert.match(result.headers.get('content-type'), /json/);
    }
    assert.equal(h.reads, reads); assert.equal(opened.length, fileReads);
  }
  h.setActor({ role:'admin', name:'老板' });
  console.log('PASS 6: employee/client/anonymous rejected before any DB query or photo read for both exports');
  assert.equal(summary.notes.length, 3); assert(!opened.some(file => file.includes('excluded')));
  assert.equal(snapshot(), before);
  console.log('PASS 7: pending/rejected sick leave and personal leave (both image sources) excluded; all database rows unchanged');
  h.native.prepare('UPDATE leave_medical_proofs SET photo2=?,photo3=?,photo4=? WHERE leave_id=1').run('a.JPG','/api/files/b.png','duplicate.jpg');
  fs.copyFileSync(path.join(uploadsDir, 'a.JPG'), path.join(uploadsDir, 'duplicate.jpg'));
  const duplicate = await exported(); assert.equal(photoNames(duplicate).length, 3); assert.equal(noteFor(duplicate,'甲')[7],3);
  console.log('PASS 8: same path in both sources and identical bytes uploaded under a different name are included once');
  h.native.prepare('INSERT INTO leave_requests(id,employee_name,leave_type,start_date,end_date,status,images) VALUES (6,?,?,?,?,?,?)').run('跨月','病假','2026-09-29','2026-10-03','已通过',JSON.stringify(['fallback.gif','gone.png']));
  fs.writeFileSync(path.join(fallback, 'fallback.gif'), Buffer.from('GIF89a\x01\x00'));
  const crossed = await exported(); assert.equal(noteFor(crossed,'跨月')[3],3); assert.equal(noteFor(crossed,'跨月')[7],1);
  assert.match(noteFor(crossed,'跨月')[8], /跨月_2026-09-29_1.gif；文件缺失（gone.png）/);
  assert.deepEqual(crossed.files.get('病假条/跨月_2026-09-29_1.gif'), fs.readFileSync(path.join(fallback, 'fallback.gif')));
  h.native.prepare("UPDATE leave_requests SET images='[\"only-missing.png\"]' WHERE id=6").run();
  const allMissing = await exported('detail','2026-09'); assert(!allMissing.zip); assert.equal(noteFor(allMissing,'跨月')[3],2); assert.equal(noteFor(allMissing,'跨月')[7],0); assert.match(noteFor(allMissing,'跨月')[8],/文件缺失/);
  console.log('PASS 9: overlapping cross-month leave included with monthly days; fallback directory works; missing photos skipped/marked; all missing still downloads XLSX');
  fs.writeFileSync(path.join(temp,'outside.png'), 'secret outside uploads');
  fs.symlinkSync(path.join(temp,'outside.png'),path.join(uploadsDir,'symlink.png'));
  h.native.prepare('UPDATE leave_requests SET images=? WHERE id=6').run(JSON.stringify(['../outside.png','sub/../../outside.png','/api/files/../outside.png','/api/files/%2e%2e%2foutside.png','..\\outside.png','/api/files/%252e%252e%252foutside.png','https://example.com/outside.png','symlink.png']));
  const startReads = opened.length;
  const unsafe = await exported('detail','2026-09'); assert(!unsafe.zip); assert.equal(noteFor(unsafe,'跨月')[7],0); assert.match(noteFor(unsafe,'跨月')[8],/文件缺失/);
  assert(opened.slice(startReads).every(file => [path.join(uploadsDir,'symlink.png'),path.join(fallback,'symlink.png')].includes(file)));
  console.log('PASS 10: slash/backslash/dot-dot/encoded traversal/external URLs never opened; symlink escape rejected; no unsafe bytes packaged');
  const initialReads = h.reads;
  for (const month of ['2026-1','2026-00','2026-13','bad','2026-10-01','../2026-10','0000-01']) for (const type of ['summary','detail']) {
    const response = await h.call(type, encodeURIComponent(month)); assert.equal(response.status,400);
  }
  assert.equal(h.reads,initialReads);
  console.log('PASS 11: malformed/out-of-range months return 400 for both exports before DB or file reads');
  const zipPath = path.join(temp, '考勤汇总_2026-10.zip'); fs.writeFileSync(zipPath,summary.bytes);
  const extracted = path.join(temp, '系统解压');
  execFileSync('/usr/bin/ditto', ['-x','-k',zipPath,extracted]);
  assert.deepEqual(fs.readdirSync(extracted).sort(),['attendance_summary_2026-10.xlsx','病假条'].sort());
  for (const name of photoNames(summary)) assert.deepEqual(fs.readFileSync(path.join(extracted,name)), summary.files.get(name));
  console.log('PASS 12: macOS built-in ditto extracts correct Chinese directory/filenames; bytes match, both ZIP header UTF-8 flags verified');
  // Same employee/start day can have multiple records; unsafe employee characters cannot create ZIP paths.
  h.native.prepare('INSERT INTO leave_requests(id,employee_name,leave_type,start_date,end_date,status,images) VALUES (7,?,?,?,?,?,?)').run('甲','病假','2026-10-02','2026-10-02','已通过','["other.png"]');
  fs.writeFileSync(path.join(uploadsDir,'other.png'),'another original');
  const collision = await exported(); assert(collision.files.has('病假条/甲_2026-10-02_4.png'));
  console.log('PASS extra: multiple leave records with same employee/start date get unique sequential filenames');
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n病假证明\n'), Buffer.from([0, 128, 255]), Buffer.from('\n%%EOF')]);
  fs.writeFileSync(path.join(uploadsDir, '甲的病假条.pdf'), pdf);
  h.native.prepare('INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status,images) VALUES (?,?,?,?,?,?)').run('甲','病假','2026-12-02','2026-12-02','已通过',JSON.stringify(['/api/files/' + encodeURIComponent('甲的病假条.pdf')]));
  for (const type of ['summary','detail']) {
    const result = await exported(type, '2026-12'); assert(result.zip);
    assert.deepEqual(photoNames(result), ['病假条/甲_2026-12-02_1.pdf']);
    assert.deepEqual(result.files.get('病假条/甲_2026-12-02_1.pdf'), pdf);
    assert.equal(noteFor(result,'甲')[7],1);
    assert.equal(noteFor(result,'甲')[8],'甲_2026-12-02_1.pdf');
  }
  console.log('PASS 13: PDF-only approved sick leave downloads ZIP in both exports; 病假条/ naming and .pdf retained, original bytes unchanged, worksheet count 1');
  fs.writeFileSync(path.join(uploadsDir, '乙的病假说明.docx'), Buffer.from('PK\x03\x04 DOCX fixture'));
  h.native.prepare('INSERT INTO leave_requests(employee_name,leave_type,start_date,end_date,status,images) VALUES (?,?,?,?,?,?)').run('乙','病假','2027-01-05','2027-01-05','已通过',JSON.stringify(['/api/files/' + encodeURIComponent('乙的病假说明.docx')]));
  const readsBeforeDocx = opened.length;
  for (const type of ['summary','detail']) {
    const result = await exported(type, '2027-01'); assert(!result.zip);
    assert.match(result.response.headers.get('content-type'), /spreadsheetml/);
    assert.match(result.response.headers.get('content-disposition'), new RegExp(`attendance_${type}_2027-01\\.xlsx`));
    assert.equal(result.files.size,0);
    assert.equal(noteFor(result,'乙')[7],0);
    assert.equal(noteFor(result,'乙')[8],'其他格式未导出（乙的病假说明.docx）');
    assert(!noteFor(result,'乙')[8].includes('未提交'));
  }
  assert.equal(opened.length,readsBeforeDocx);
  console.log('PASS 14: DOCX-only month downloads XLSX in both exports; count 0, 其他格式未导出 with original filename, no 未提交, no attachment read/packaged');
  console.log(`All 14 acceptance cases passed; artifacts: ${temp}`);
}
main().catch(error => { console.error(error); process.exitCode=1; }).finally(() => { h.native.close(); baseline.native.close(); });
