import { NextRequest, NextResponse } from "next/server";
import { getDb, logOperation } from "@/lib/db";
import { verifyAuth } from "@/lib/auth";
import { readJson } from "@/lib/req";
import { canUnlockPayslip, isPayslipMonthLocked, isPayslipUnlocked, logPayslipLock, logPayslipUnlock, payslipLockLogs, payslipLockState } from "@/lib/payslip-lock";

// 第37轮：10 月及以前工资条的解锁/锁上和记录。
// 系统里分不出老板本人和其他管理员（都是 role='admin'），所以所有管理员都能解锁；员工、客户一律不行。

// GET /api/payslips/lock?id= — 这张工资条的锁状态 + 全部解锁/修改/锁上记录（只读）
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!canUnlockPayslip(auth)) return NextResponse.json({ error: "仅老板可查看" }, { status: 403 });
  const id = Number(new URL(req.url).searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "缺少工资单" }, { status: 400 });
  const db = getDb();
  const slip = db.prepare("SELECT id, month FROM payslips WHERE id = ?").get(id) as { id: number; month: string } | undefined;
  if (!slip) return NextResponse.json({ error: "工资单不存在" }, { status: 404 });
  return NextResponse.json({ id, lock_state: payslipLockState(db, slip), logs: payslipLockLogs(db, id) }, { headers: { "Cache-Control": "private, no-store" } });
}

// POST /api/payslips/lock — { id, action: "unlock" | "lock", reason }；解锁必须写原因
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!canUnlockPayslip(auth)) return NextResponse.json({ error: "只有老板能解锁或锁上工资条" }, { status: 403 });

  const body = await readJson(req);
  const id = Number(body?.id);
  const action = String(body?.action || "").trim();
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "缺少工资单" }, { status: 400 });
  if (action !== "unlock" && action !== "lock") return NextResponse.json({ error: "未知操作" }, { status: 400 });
  if (reason.length > 500) return NextResponse.json({ error: "原因太长了，500 字以内" }, { status: 400 });

  const db = getDb();
  const actor = { id: auth.id, name: auth.name };
  type Slip = { id: number; month: string; employee_name: string };
  const result = db.transaction((): { status: number; error?: string; slip?: Slip } => {
    const slip = db.prepare("SELECT id, month, employee_name FROM payslips WHERE id = ?").get(id) as Slip | undefined;
    if (!slip) return { status: 404, error: "工资单不存在" };
    if (!isPayslipMonthLocked(slip.month)) return { status: 400, error: "11 月起的工资条没有锁，不用解锁" };
    const unlocked = isPayslipUnlocked(db, id);
    if (action === "unlock") {
      if (!reason) return { status: 400, error: "解锁要写原因" };
      if (unlocked) return { status: 409, error: "这张已经是解锁状态了" };
      logPayslipUnlock(db, slip, actor, reason);
    } else {
      if (!unlocked) return { status: 409, error: "这张本来就锁着" };
      logPayslipLock(db, slip, actor, reason);
    }
    return { status: 200, slip };
  }).immediate();

  if (result.status !== 200 || !result.slip) return NextResponse.json({ error: result.error }, { status: result.status });
  logOperation(auth.name, action === "unlock" ? "解锁工资单" : "锁上工资单", "payslip", String(id), `${result.slip.employee_name} ${result.slip.month}${reason ? `：${reason}` : ""}`);
  return NextResponse.json({ id, lock_state: payslipLockState(db, result.slip), logs: payslipLockLogs(db, id) });
}
