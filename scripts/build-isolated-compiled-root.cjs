#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 脚本（CommonJS）。 */
// 给 scripts/test-visualization-round3～9 准备「隔离编译目录」：把 src 下全部 .ts 逐个转译成 CommonJS（不做类型检查，
// 类型检查由 tsc --noEmit 负责），按 tsconfig 的 "@/*" → "src/*" 把 @/ 引用改写成相对路径，放进 /private/tmp 下的新目录，
// 并在旁边放 node_modules 链接（测试会读 <根>/../node_modules/jose）。不碰项目里的任何文件和数据库。
// 用法：node scripts/build-isolated-compiled-root.cjs            → 打印编译好的根目录（…/src），之后
//       node scripts/test-visualization-round3.cjs <那个目录>
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');

function buildIsolatedCompiledRoot(parentDir) {
  const ts = require(path.join(projectRoot, 'node_modules/typescript'));
  const base = parentDir || fs.mkdtempSync('/private/tmp/xt-vis-compiled-');
  if (!path.resolve(base).startsWith('/private/tmp/')) throw Error('隔离编译目录必须在 /private/tmp 下：' + base);
  const srcDir = path.join(projectRoot, 'src');
  const out = path.join(base, 'src');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(file); continue; }
      if (!/\.(ts|cjs)$/.test(entry.name) || /\.d\.ts$/.test(entry.name)) continue;
      const rel = path.relative(srcDir, file);
      const target = path.join(out, rel.replace(/\.ts$/, '.js'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let code = fs.readFileSync(file, 'utf8');
      if (entry.name.endsWith('.ts')) {
        code = ts.transpileModule(code, { fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
      }
      code = code.replace(/require\((["'])@\/([^"']+)\1\)/g, (_m, q, spec) => {
        let rel2 = path.relative(path.dirname(target), path.join(out, spec)).split(path.sep).join('/');
        if (!rel2.startsWith('.')) rel2 = './' + rel2;
        return `require(${q}${rel2}${q})`;
      });
      fs.writeFileSync(target, code);
    }
  };
  walk(srcDir);
  fs.symlinkSync(path.join(projectRoot, 'node_modules'), path.join(base, 'node_modules'), 'dir');
  return { base, root: out };
}

module.exports = { buildIsolatedCompiledRoot };
if (require.main === module) console.log(buildIsolatedCompiledRoot(process.argv[2]).root);
