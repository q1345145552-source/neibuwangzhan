/* eslint-disable @typescript-eslint/no-require-imports -- 测试共用（CommonJS）。 */
/* 测试共用：第37轮起 2026-11 及以前的工资条全部锁死（生成/改/删/状态流转都 423）。
 * 第37轮之前的老测试用 2024～2026-11 的工资条当素材，测的是通知、扣款算法、旧月份挑人规则等跟锁无关的逻辑。
 * 这些内存测试注入一份「不锁任何月份」的 src/lib/payslip-lock.ts（只把锁止月份换成 0000-00，其余代码原样），
 * 继续覆盖原来的逻辑；锁本身由 scripts/test-payslip-37-lock.cjs 用真实锁模块验证。
 */
'use strict';
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm'), ts = require('typescript');
const root = path.resolve(__dirname, '..', '..');

function loadPayslipLockOff() {
  const source = fs.readFileSync(path.join(root, 'src/lib/payslip-lock.ts'), 'utf8');
  const marker = 'export const PAYSLIP_LOCK_BEFORE_MONTH = "2026-12";';
  if (!source.includes(marker)) throw Error('payslip-lock.ts 的锁止月份写法变了，更新 scripts/lib/payslip-lock-off.cjs');
  const exports = {};
  vm.runInNewContext(ts.transpileModule(source.replace(marker, 'export const PAYSLIP_LOCK_BEFORE_MONTH = "0000-00";'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { exports, Date, require(name) { throw Error('Forbidden dependency ' + name); } });
  return exports;
}

module.exports = { loadPayslipLockOff };
