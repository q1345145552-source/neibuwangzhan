import { orderMoneyScope } from "@/lib/order-access";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { verifyAuth, isStaff } from "@/lib/auth";

// GET /api/finances/pending-verify-count — 待核对收入笔数（侧栏「费用管理」角标；员工只计可看金额订单，管理员全量）。
// 核对上线前留下的 pending 收入也算待核对（2026-10-15）
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });

  const db = getDb();
  const scope = orderMoneyScope(db, auth);
  const row = auth.role === "admin"
    ? db.prepare("SELECT COUNT(*) AS count FROM finances WHERE type = 'income' AND status IN ('待核对','pending')").get() as { count: number }
    : db.prepare(`SELECT COUNT(*) AS count FROM finances f JOIN orders o ON o.id = f.order_id
        WHERE f.type = 'income' AND f.status IN ('待核对','pending') AND ${scope.clause}`).get(...scope.params) as { count: number };
  return NextResponse.json({ count: row.count });
}
