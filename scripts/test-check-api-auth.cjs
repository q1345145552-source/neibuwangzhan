#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports -- 纯 Node 脚本（CommonJS）。 */
// 第29轮：接口登录校验检查（scripts/check-api-auth.cjs）的自测。
// 在 /tmp 下造一个迷你项目（src/lib + src/app/api），用 --root/--allowlist 指过去跑，不碰真实 src。
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const checker = path.join(__dirname, 'check-api-auth.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xt-api-auth-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

function write(rel, text) {
  const f = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
function run(allow = '') {
  write('allow.txt', allow);
  const r = spawnSync(process.execPath, [checker, '--root', tmp, '--allowlist', path.join(tmp, 'allow.txt')], { encoding: 'utf8' });
  const j = spawnSync(process.execPath, [checker, '--root', tmp, '--allowlist', path.join(tmp, 'allow.txt'), '--json'], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, json: JSON.parse(j.stdout) };
}
const problemKeys = (r) => r.json.problems.map((p) => `${p.path} ${p.method}`).sort();

// 校验原件和几种项目里真实存在的包装写法
write('src/lib/auth.ts', `export async function verifyAuth(req: any) { return null as any; }
export async function verifyToken(t: string) { return null as any; }`);
write('src/lib/sync-auth.ts', `export function isSyncRequest(req: any) { return false; }`);
write('src/lib/guards.ts', `import { verifyAuth } from "./auth";
export async function requireAdmin(req: any) { const a = await verifyAuth(req); return a; }
function deepInner() { return verifyAuth(null as any); }
export function getDbLike() { return deepInner(); } // 别的文件里隔一层才碰到校验，不算
export * from "./more";`);
write('src/lib/more.ts', `import { verifyAuth } from "@/lib/auth";
export async function requireStaff(req: any) { return verifyAuth(req); }`);
write('src/lib/factory.ts', `export function createGET(open: (r: Request) => Promise<unknown>) { return async (r: Request) => { await open(r); return new Response(); }; }
export function createIgnoring(open: (r: Request) => Promise<unknown>) { return async (r: Request) => new Response(String(open)); }`);
write('src/lib/session.ts', `import { jwtVerify } from "jose";
export const openSession = async (r: Request) => jwtVerify("x" as any, new Uint8Array());`);

// 1. 有登录校验的各种写法
write('src/app/api/ok-direct/route.ts', `import { verifyAuth } from "@/lib/auth";
export async function GET(req: any) { const a = await verifyAuth(req); if (!a) return new Response(null, { status: 401 }); return new Response("ok"); }`);
write('src/app/api/ok-wrapper/route.ts', `import { requireAdmin } from "@/lib/guards";
import { requireStaff } from "@/lib/guards";
export async function GET(req: any) { return requireAdmin(req); }
export async function POST(req: any) { return requireStaff(req); }`);
write('src/app/api/ok-local-helper/route.ts', `import { verifyAuth as va } from "../../../lib/auth";
async function gate(req: any) { return va(req); }
const mutate = async (req: any) => gate(req);
export async function PATCH(req: any) { return mutate(req); }`);
write('src/app/api/ok-factory/route.ts', `import { createGET } from "@/lib/factory";
import { openSession } from "@/lib/session";
export const GET = createGET(openSession);`);
write('src/app/(group)/api/ok-reexport/route.ts', `import { verifyAuth } from "@/lib/auth";
async function handle(req: any) { return verifyAuth(req); }
export { handle as GET, handle as DELETE };`);
let r = run();
assert.equal(r.code, 0, r.out);
assert.equal(r.json.protected.length, 7, r.out);
assert.ok(r.json.protected.some((p) => p.path === '/api/ok-reexport' && p.method === 'DELETE'), '路由分组 (group) 不进网址，export {handle as X} 能认');

// 2. 什么校验都没有 → 失败并指出
write('src/app/api/bad-none/route.ts', `export async function GET() { return new Response("secret"); }`);
// 3. 读有校验、写没有 → 只指出写
write('src/app/api/bad-mixed/route.ts', `import { verifyAuth } from "@/lib/auth";
export async function GET(req: any) { await verifyAuth(req); return new Response("ok"); }
export async function POST(req: any) { return new Response("written"); }`);
// 4. 自己写一个同名假 verifyAuth 不算
write('src/app/api/bad-fake/route.ts', `async function verifyAuth(req: any) { return { role: "admin" }; }
export async function GET(req: any) { await verifyAuth(req); return new Response("ok"); }`);
// 5. 调用的函数在别的文件里隔了一层才碰到校验，不算；工厂不调用传进去的校验函数，也不算
write('src/app/api/bad-deep/route.ts', `import { getDbLike } from "@/lib/guards";
import { createIgnoring } from "@/lib/factory";
import { openSession } from "@/lib/session";
export async function GET() { getDbLike(); return new Response("x"); }
export const POST = createIgnoring(openSession);`);
// 6. 只有同步凭证、没进放行名单 → 也算有问题
write('src/app/api/sync-thing/route.ts', `import { isSyncRequest } from "@/lib/sync-auth";
export async function POST(req: any) { if (!isSyncRequest(req)) return new Response(null, { status: 401 }); return new Response("ok"); }
export async function OPTIONS() { return new Response(null); }`);
// 7. 导出的不是函数 → 认不出，报出来
write('src/app/api/bad-odd/route.ts', `const table: Record<string, any> = {};
export const GET = table.handler;`);
r = run();
assert.equal(r.code, 1, r.out);
assert.deepEqual(problemKeys(r), [
  '/api/bad-deep GET', '/api/bad-deep POST', '/api/bad-fake GET', '/api/bad-mixed POST', '/api/bad-none GET',
  '/api/bad-odd GET', '/api/sync-thing OPTIONS', '/api/sync-thing POST',
], r.out);
assert.match(r.out, /\/api\/bad-mixed POST/);
assert.doesNotMatch(r.out, /\/api\/bad-mixed GET/);
assert.match(r.out, /\/api\/sync-thing POST .*只有同步通道凭证/);
assert.match(r.out, /\/api\/bad-odd GET .*认不出/);

// 8. 放行名单：按入口放行；放行入口列出自己的凭证，没凭证的提醒但不算失败
for (const f of ['bad-none', 'bad-mixed', 'bad-fake', 'bad-deep', 'bad-odd']) fs.rmSync(path.join(tmp, 'src/app/api', f), { recursive: true });
r = run('/api/sync-thing POST # 服务间调用\n/api/sync-thing OPTIONS # 跨域预检\n');
assert.equal(r.code, 0, r.out);
assert.equal(r.json.allowed.length, 2);
assert.match(r.out, /\/api\/sync-thing POST {2}凭证：同步通道凭证/);
assert.match(r.out, /没有找到任何凭证校验[\s\S]*\/api\/sync-thing OPTIONS/);

// 9. 放行名单写错都算失败：没原因、入口不存在、整文件放行、重复
r = run('/api/sync-thing POST\n/api/sync-thing OPTIONS # 跨域预检\n');
assert.equal(r.code, 1); assert.match(r.out, /没写原因/);
r = run('/api/sync-thing POST # a\n/api/sync-thing OPTIONS # b\n/api/gone GET # 已删\n');
assert.equal(r.code, 1); assert.match(r.out, /入口不存在了/);
r = run('/api/sync-thing * # 整个文件\n');
assert.equal(r.code, 1); assert.match(r.out, /格式不对|方法写错/);
r = run('/api/sync-thing POST # a\n/api/sync-thing POST # a\n/api/sync-thing OPTIONS # b\n');
assert.equal(r.code, 1); assert.match(r.out, /重复/);

console.log('test-check-api-auth 通过');
