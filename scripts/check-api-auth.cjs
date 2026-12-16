#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 脚本（CommonJS）。 */
// 接口登录校验检查：扫描 src/app/**/route.{ts,tsx,js,mjs,cjs} 里每个导出的接口入口（GET/POST/PATCH/PUT/DELETE/HEAD/OPTIONS），
// 逐个入口判断有没有登录或凭证校验。
//
// 怎么算「有校验」：入口函数体里调用到了下面这些「校验原件」。接口文件自己的函数一路往下跟；
// 从别的文件导入的函数只跟一层（它自己的函数体里必须直接调用校验原件），免得 getDb() 这类通用函数让所有接口都被误认为有校验：
//   登录校验  verifyAuth / verifyToken（src/lib/auth.ts）、jwtVerify（jose，JWT 验签）
//   同步凭证  isSyncRequest（src/lib/sync-auth.ts，客户站同步通道）
//   定时凭证  isCronRequest（src/lib/cron-auth.ts）
//   LINE 签名 verifyLineSignature（src/lib/line.ts）
//   账号密码  bcrypt.compare / compareSync（bcryptjs，登录接口自己比对密码）
// 例如 requireAdmin/requireStaff（src/lib/agents.ts）、commerceResponse（src/lib/commerce-api.ts）、
// customerBridgeRequest（src/lib/customer-bridge-api.ts）里面调了 verifyAuth，就会被顺着认出来；
// visualization 的 `export const GET = createGET(openSession)`：createGET 调用了参数 open，传进去的 openSession 里有 jwtVerify，也能认出来。
// 只认按「导入来源 + 名字」解析出来的真函数，本文件里自己写一个同名 verifyAuth 不算。
//
// 判定：
//   - 不在放行名单的入口：必须有「登录校验」。没有（包括只有同步/定时/签名/密码凭证、或者导出写法认不出）→ 有问题，退出码 1。
//   - 在放行名单的入口（scripts/api-auth-allowlist.txt，一行一个「/api/路径 方法 # 原因」）：不要求登录，
//     但会列出它自己的凭证校验；找不到任何凭证的单独指出来（只提醒，不算失败）。
//   - 放行名单写错（缺原因、路径或方法不存在、重复）→ 也算失败，避免名单越放越宽。
//
// 用法：
//   node scripts/check-api-auth.cjs              检查并打印清单
//   node scripts/check-api-auth.cjs --verbose    额外列出每个入口是靠哪条调用认出来的
//   node scripts/check-api-auth.cjs --json       输出 JSON（给别的脚本用）
//   node scripts/check-api-auth.cjs --root <目录> --allowlist <文件>   换一个项目根目录 / 放行名单（测试用）
// 退出码：0 通过；1 有问题；2 检查工具自身出错。
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const argValue = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const root = path.resolve(argValue('--root') || path.join(__dirname, '..'));
const allowlistFile = path.resolve(argValue('--allowlist') || path.join(root, 'scripts', 'api-auth-allowlist.txt'));
const verbose = argv.includes('--verbose');
const asJson = argv.includes('--json');

let ts;
try { ts = require(path.join(root, 'node_modules', 'typescript')); }
catch { ts = require(path.join(__dirname, '..', 'node_modules', 'typescript')); }

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const CATEGORY_LABEL = { login: '登录校验', sync: '同步通道凭证', cron: '定时任务凭证', line: 'LINE 签名', password: '账号密码比对' };

// 校验原件：键是「项目内相对路径:导出名」或「外部包:导入名[.属性]」
const PRIMITIVES = {
  'src/lib/auth.ts:verifyAuth': 'login',
  'src/lib/auth.ts:verifyToken': 'login',
  'jose:jwtVerify': 'login',
  'src/lib/sync-auth.ts:isSyncRequest': 'sync',
  'src/lib/cron-auth.ts:isCronRequest': 'cron',
  'src/lib/line.ts:verifyLineSignature': 'line',
  'bcryptjs:default.compare': 'password',
  'bcryptjs:default.compareSync': 'password',
  'bcryptjs:*.compare': 'password',
  'bcryptjs:*.compareSync': 'password',
  'bcryptjs:compare': 'password',
  'bcryptjs:compareSync': 'password',
};

const rel = (f) => path.relative(root, f).split(path.sep).join('/');

// ---------- 文件解析 ----------
const fileCache = new Map();
function resolveModule(fromFile, spec) {
  let base;
  if (spec.startsWith('@/')) base = path.join(root, 'src', spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec);
  else return { external: spec };
  for (const ext of ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js']) {
    const f = base + ext;
    if (fs.existsSync(f) && fs.statSync(f).isFile()) return { file: f };
  }
  return { missing: spec };
}

function loadFile(file) {
  if (fileCache.has(file)) return fileCache.get(file);
  const text = fs.readFileSync(file, 'utf8');
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(c|m)?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const info = { file, sf, locals: new Map(), imports: new Map(), exports: new Map(), stars: [], odd: [] };
  const hasExport = (n) => (ts.getModifiers?.(n) || n.modifiers || []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hasDefault = (n) => (ts.getModifiers?.(n) || n.modifiers || []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      const c = st.importClause;
      if (!c) continue;
      if (c.name) info.imports.set(c.name.text, { spec, imported: 'default' });
      const nb = c.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) info.imports.set(nb.name.text, { spec, imported: '*' });
      if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) info.imports.set(el.name.text, { spec, imported: (el.propertyName || el.name).text });
    } else if (ts.isFunctionDeclaration(st) && st.name) {
      info.locals.set(st.name.text, st);
      if (hasExport(st)) info.exports.set(hasDefault(st) ? 'default' : st.name.text, { local: st.name.text });
    } else if (ts.isFunctionDeclaration(st) && hasExport(st) && hasDefault(st)) {
      info.exports.set('default', { node: st });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        info.locals.set(d.name.text, d);
        if (hasExport(st)) info.exports.set(d.name.text, { local: d.name.text });
      }
    } else if (ts.isClassDeclaration(st) && st.name) {
      info.locals.set(st.name.text, st);
      if (hasExport(st)) info.exports.set(st.name.text, { local: st.name.text });
    } else if (ts.isExportDeclaration(st)) {
      const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (!st.exportClause) { if (spec) info.stars.push(spec); continue; }
      if (ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          const from = (el.propertyName || el.name).text;
          info.exports.set(el.name.text, spec ? { reexport: { spec, imported: from } } : { local: from });
        }
      } else {
        info.odd.push(st); // export * as ns from '…'
      }
    } else if (ts.isExportAssignment(st)) {
      info.exports.set('default', { node: st.expression });
    }
  }
  fileCache.set(file, info);
  return info;
}

// 名字解析：返回 {primitive, category, label} | {file, node, label} | null
function resolveImport(info, imp, member) {
  const r = resolveModule(info.file, imp.spec);
  const name = member ? `${imp.imported}.${member}` : imp.imported;
  if (r.external) {
    const key = `${r.external}:${name}`;
    return PRIMITIVES[key] ? { primitive: true, category: PRIMITIVES[key], label: `${name}（${r.external}）` } : null;
  }
  if (!r.file) return null;
  const key = `${rel(r.file)}:${name}`;
  if (PRIMITIVES[key]) return { primitive: true, category: PRIMITIVES[key], label: `${name}（${rel(r.file)}）` };
  if (imp.imported === '*') return member ? resolveExport(loadFile(r.file), member, new Set()) : null;
  if (member) return null;
  return resolveExport(loadFile(r.file), imp.imported, new Set());
}

function resolveExport(info, name, seen) {
  const tag = info.file + '#' + name;
  if (seen.has(tag)) return null; seen.add(tag);
  const key = `${rel(info.file)}:${name}`;
  if (PRIMITIVES[key]) return { primitive: true, category: PRIMITIVES[key], label: `${name}（${rel(info.file)}）` };
  const e = info.exports.get(name);
  if (e) {
    if (e.node) return { file: info.file, node: e.node, label: `${name}（${rel(info.file)}）` };
    if (e.local) return resolveName(info, e.local);
    if (e.reexport) return resolveImport(info, e.reexport);
  }
  for (const spec of info.stars) {
    const r = resolveModule(info.file, spec);
    if (r.file) { const hit = resolveExport(loadFile(r.file), name, seen); if (hit) return hit; }
  }
  return null;
}

function resolveName(info, name) {
  if (info.locals.has(name)) {
    const key = `${rel(info.file)}:${name}`;
    if (PRIMITIVES[key]) return { primitive: true, category: PRIMITIVES[key], label: `${name}（${rel(info.file)}）` };
    return { file: info.file, node: info.locals.get(name), label: `${name}（${rel(info.file)}）` };
  }
  if (info.imports.has(name)) return resolveImport(info, info.imports.get(name));
  return null;
}

// ---------- 调用分析 ----------
// 返回 Map<category, chain[]>：每类校验第一次被找到时的调用链
const memo = new Map();
const inProgress = new Set();

function merge(into, from, prefix) {
  for (const [cat, chain] of from) if (!into.has(cat)) into.set(cat, prefix ? [prefix, ...chain] : chain);
}

function fnBodyOf(node) {
  if (!node) return null;
  if (ts.isVariableDeclaration(node)) return node.initializer || null;
  return node;
}

// 分析一个声明（函数/变量初值/表达式），找出它能走到的校验。
// home = 入口所在的接口文件：本文件里的函数一路往下跟；别的文件导入的函数只看它自己函数体里有没有直接调用校验原件（只跟一层），
// 免得 getDb() 这类到处被调用、里面某处碰巧用了 bcrypt 的函数让所有接口都被误认成「有校验」。
function analyzeTarget(target, home) {
  if (!target) return new Map();
  if (target.primitive) return new Map([[target.category, [target.label]]]);
  const node = fnBodyOf(target.node);
  if (!node) return new Map();
  const deep = target.file === home;
  const key = (deep ? 'deep:' : 'direct:') + target.file + ':' + node.pos + ':' + node.end;
  if (memo.has(key)) return memo.get(key);
  if (inProgress.has(key)) return new Map();
  inProgress.add(key);
  const found = analyzeNode(loadFile(target.file), node, deep ? home : null);
  inProgress.delete(key);
  memo.set(key, found);
  return found;
}

function calleeTarget(info, callee) {
  if (ts.isIdentifier(callee)) return resolveName(info, callee.text);
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && info.imports.has(callee.expression.text)) {
    return resolveImport(info, info.imports.get(callee.expression.text), callee.name.text);
  }
  return null;
}

function paramNames(fn) {
  if (!fn) return [];
  if (ts.isVariableDeclaration(fn)) fn = fn.initializer;
  if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn))) return [];
  return fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : null));
}

function callsIdentifier(node, name) {
  let hit = false;
  const visit = (n) => {
    if (hit) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) { hit = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return hit;
}

// home 为 null 时（别的文件导入来的函数）只认直接调用的校验原件
function analyzeNode(info, node, home) {
  const found = new Map();
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const t = calleeTarget(info, n.expression);
      if (t && t.primitive) merge(found, analyzeTarget(t, home), null);
      else if (t && home) {
        merge(found, analyzeTarget(t, home), t.label);
        // 工厂/包装：把一个本身会校验的函数当参数传进去，并且被调用的函数确实会调用这个参数
        if (!t.primitive && t.node) {
          const params = paramNames(t.node);
          n.arguments.forEach((arg, i) => {
            if (!ts.isIdentifier(arg) || !params[i]) return;
            const at = resolveName(info, arg.text);
            if (!at) return;
            if (!callsIdentifier(fnBodyOf(t.node), params[i])) return;
            merge(found, analyzeTarget(at, home), `${t.label} 调用参数 ${params[i]} = ${at.label}`);
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

// ---------- 入口收集 ----------
function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/^route\.(ts|tsx|js|mjs|cjs)$/.test(ent.name)) out.push(p);
  }
  return out;
}

function routePath(file) {
  const dir = path.relative(path.join(root, 'src', 'app'), path.dirname(file)).split(path.sep);
  // 路由分组 (xxx) 和并行路由 @xxx 不出现在网址里
  const parts = dir.filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith('@'));
  return '/' + parts.join('/');
}

function collectEntries() {
  const files = walk(path.join(root, 'src', 'app'), []).sort();
  const entries = [];
  for (const file of files) {
    const info = loadFile(file);
    const names = new Set([...info.exports.keys()].filter((n) => HTTP_METHODS.includes(n)));
    // export * from 其他文件：把对方的 HTTP 方法也算进来
    for (const spec of info.stars) {
      const r = resolveModule(file, spec);
      if (r.file) for (const n of loadFile(r.file).exports.keys()) if (HTTP_METHODS.includes(n)) names.add(n);
    }
    const odd = info.odd.length > 0;
    for (const method of HTTP_METHODS) {
      if (!names.has(method)) continue;
      const target = resolveExport(info, method, new Set());
      let found = new Map(), note = '';
      if (!target) note = '导出写法认不出（找不到这个入口的函数），请人工确认';
      else if (target.primitive) found = new Map([[target.category, [target.label]]]);
      else {
        const body = fnBodyOf(target.node);
        if (!body) note = '导出写法认不出（没有函数体），请人工确认';
        else if (ts.isFunctionDeclaration(body) || ts.isFunctionExpression(body) || ts.isArrowFunction(body) || ts.isCallExpression(body)) {
          // 工厂调用（export const GET = createGET(x)）在 analyzeNode 里对整个调用表达式处理
          found = ts.isCallExpression(body) ? analyzeNode(loadFile(target.file), body, file) : analyzeTarget(target, file);
        } else note = '导出的不是函数，写法认不出，请人工确认';
      }
      entries.push({ path: routePath(file), method, file: rel(file), found, note, oddExports: odd });
    }
  }
  return entries;
}

// ---------- 放行名单 ----------
function readAllowlist(entries) {
  const errors = [];
  const map = new Map();
  if (!fs.existsSync(allowlistFile)) { errors.push(`放行名单文件不存在：${rel(allowlistFile)}`); return { map, errors }; }
  const known = new Set(entries.map((e) => `${e.path} ${e.method}`));
  const paths = new Set(entries.map((e) => e.path));
  fs.readFileSync(allowlistFile, 'utf8').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const hash = line.indexOf('#');
    const head = (hash >= 0 ? line.slice(0, hash) : line).trim();
    const reason = hash >= 0 ? line.slice(hash + 1).trim() : '';
    const m = head.match(/^(\/\S*)\s+([A-Z]+)$/);
    const where = `${rel(allowlistFile)} 第 ${i + 1} 行`;
    if (!m) { errors.push(`${where} 格式不对，应为「/api/路径 方法 # 原因」：${line}`); return; }
    const [, p, method] = m;
    if (!HTTP_METHODS.includes(method)) { errors.push(`${where} 方法写错了：${method}（一行只写一个方法，不支持整文件放行）`); return; }
    if (!reason) { errors.push(`${where} 没写原因：${head}`); return; }
    const key = `${p} ${method}`;
    if (map.has(key)) { errors.push(`${where} 重复：${key}`); return; }
    if (!known.has(key)) { errors.push(`${where} 这个入口不存在了（${paths.has(p) ? '接口还在但没有 ' + method + ' 入口' : '没有这个接口'}），请从名单里删掉：${key}`); return; }
    map.set(key, reason);
  });
  return { map, errors };
}

// ---------- 主流程 ----------
function main() {
  const entries = collectEntries();
  const { map: allow, errors: allowErrors } = readAllowlist(entries);
  const protectedOnes = [], allowed = [], problems = [];
  for (const e of entries) {
    const key = `${e.path} ${e.method}`;
    const cats = [...e.found.keys()];
    if (allow.has(key)) {
      allowed.push({ ...e, reason: allow.get(key), cats });
    } else if (e.found.has('login')) {
      protectedOnes.push({ ...e, cats });
    } else {
      const why = e.note || (cats.length
        ? `只有${cats.map((c) => CATEGORY_LABEL[c]).join('、')}，没有登录校验；如果确实对外开放，请列进放行名单并写原因`
        : '没有找到任何登录或权限校验');
      problems.push({ ...e, cats, why });
    }
  }
  const allowedNoCred = allowed.filter((a) => a.cats.length === 0);
  const ok = problems.length === 0 && allowErrors.length === 0;

  if (asJson) {
    const view = (e) => ({ path: e.path, method: e.method, file: e.file, checks: Object.fromEntries([...e.found].map(([c, chain]) => [c, chain.join(' → ')])), ...(e.reason ? { reason: e.reason } : {}), ...(e.why ? { why: e.why } : {}) });
    console.log(JSON.stringify({ ok, total: entries.length, protected: protectedOnes.map(view), allowed: allowed.map(view), problems: problems.map(view), allowlistErrors: allowErrors }, null, 2));
    process.exit(ok ? 0 : 1);
  }

  const files = new Set(entries.map((e) => e.file)).size;
  console.log(`接口登录校验检查：${files} 个接口文件，${entries.length} 个入口`);
  console.log(`  有登录校验：${protectedOnes.length} 个入口`);
  console.log(`  放行名单：${allowed.length} 个入口（其中没有可识别凭证校验的 ${allowedNoCred.length} 个）`);
  console.log(`  有问题：${problems.length} 个入口`);

  if (problems.length) {
    console.log('\n有问题的入口（不在放行名单，又没有登录校验）：');
    for (const p of problems) console.log(`  - ${p.path} ${p.method}  （${p.file}）  ${p.why}`);
  }
  if (allowErrors.length) {
    console.log('\n放行名单有错：');
    for (const e of allowErrors) console.log(`  - ${e}`);
  }
  console.log('\n放行名单里的入口和它们自己的凭证校验：');
  if (!allowed.length) console.log('  无');
  for (const a of allowed) {
    const cred = a.cats.length ? a.cats.map((c) => CATEGORY_LABEL[c]).join('、') : '【没有找到凭证校验】';
    console.log(`  - ${a.path} ${a.method}  凭证：${cred}  原因：${a.reason}`);
  }
  if (allowedNoCred.length) {
    console.log('\n注意：下面这些放行入口没有找到任何凭证校验（只提醒，不算失败，请人工确认是否可以完全公开）：');
    for (const a of allowedNoCred) console.log(`  - ${a.path} ${a.method}  （${a.file}）`);
  }
  const allowedWithLogin = allowed.filter((a) => a.cats.includes('login'));
  if (allowedWithLogin.length) {
    console.log('\n提示：下面这些放行入口本身也有登录校验，如果整个入口都要求登录，可以从放行名单拿掉：');
    for (const a of allowedWithLogin) console.log(`  - ${a.path} ${a.method}`);
  }
  if (verbose) {
    console.log('\n每个入口是靠什么认出来的：');
    for (const e of [...protectedOnes, ...allowed]) {
      const how = [...e.found].map(([c, chain]) => `${CATEGORY_LABEL[c]}：${chain.join(' → ')}`).join('；') || '无';
      console.log(`  ${e.path} ${e.method}  ${how}`);
    }
  }
  console.log(`\n结果：${ok ? '通过' : '失败'}`);
  process.exit(ok ? 0 : 1);
}

try { main(); }
catch (e) { console.error('接口登录校验检查自身出错：', e && e.stack || e); process.exit(2); }
