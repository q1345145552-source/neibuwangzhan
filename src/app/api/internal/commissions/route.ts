import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { CommissionInputError, commissionQuery, mutateCommission, readCommissionOverview } from "@/lib/commission-overview";

const headers = { "Cache-Control": "no-store" };
function failure(error: unknown) {
  if (error instanceof CommissionInputError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
  console.error("[commissions] 返佣操作失败", error);
  return NextResponse.json({ error: "返佣操作失败，请重试" }, { status: 500, headers });
}
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401, headers });
  if (auth.role !== "admin") return NextResponse.json({ error: "没有权限，只有管理员可以打开返佣" }, { status: 403, headers });
  try {
    const { month, employeeId } = commissionQuery(req.nextUrl.searchParams);
    return NextResponse.json(readCommissionOverview(month, employeeId), { headers });
  } catch (error) { return failure(error); }
}
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401, headers });
  if (auth.role !== "admin") return NextResponse.json({ error: "没有权限，只有管理员可以处理返佣" }, { status: 403, headers });
  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "请求格式无效" }, { status: 400, headers }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "请求格式无效" }, { status: 400, headers });
  try { return NextResponse.json(mutateCommission(body as Record<string, unknown>, auth.name), { headers }); }
  catch (error) { return failure(error); }
}
