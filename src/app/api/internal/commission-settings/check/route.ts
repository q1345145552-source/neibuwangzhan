import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { runCommissionCheck } from "@/lib/commissions";

export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "只有管理员可以检查成交" }, { status: 403 });
  try {
    return NextResponse.json(runCommissionCheck(Date.now(), auth.name), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[commissions] 检查成交失败", error);
    return NextResponse.json({ error: "检查失败，请重试" }, { status: 500 });
  }
}
