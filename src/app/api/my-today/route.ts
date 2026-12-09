import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { myToday } from "@/lib/my-today";

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可查看" }, { status: 403 });
  // 不接收查询参数里的姓名、编号或角色；管理员在本接口也只能算自己。
  const db = getDb();
  return NextResponse.json(db.transaction(() => myToday(db, auth, new Date()))(), { headers: { "Cache-Control": "private, no-store" } });
}
