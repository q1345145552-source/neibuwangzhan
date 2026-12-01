import { NextRequest, NextResponse } from "next/server";
import { isStaff, verifyAuth } from "@/lib/auth";
import { readMyCommissions } from "@/lib/my-commissions";

const headers = { "Cache-Control": "private, no-store" };
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "กรุณาเข้าสู่ระบบ / 请先登录" }, { status: 401, headers });
  if (!isStaff(auth)) return NextResponse.json({ error: "ไม่มีสิทธิ์เข้าถึง / 没有权限" }, { status: 403, headers });
  try { return NextResponse.json(readMyCommissions(auth.id), { headers }); }
  catch (error) {
    console.error("[my-commissions] Read failed", error);
    return NextResponse.json({ error: "โหลดไม่สำเร็จ กรุณาลองใหม่ / 加载失败，请重试" }, { status: 500, headers });
  }
}
