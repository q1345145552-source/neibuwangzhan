import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { commissionSubServices, readCommissionSettings, saveCommissionExchange, saveCommissionParticipant, saveCommissionRate } from "@/lib/commission-settings";
import { COMMISSION_EXCHANGE_ERROR, COMMISSION_PERCENT_ERROR, parseCommissionUnits } from "@/lib/commission-settings-values";

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "没有权限，只有管理员可以打开返佣设置" }, { status: 403 });
  return NextResponse.json(readCommissionSettings(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "没有权限，只有管理员可以保存返佣设置" }, { status: 403 });
  const bad = (error: string) => NextResponse.json({ error }, { status: 400 });
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad("请求格式不正确");
    body = parsed as Record<string, unknown>;
  } catch { return bad("请求格式不正确"); }
  const db = getDb();
  try {
    if (body.kind === "rate") {
      if (!Number.isSafeInteger(body.businessTypeId) || typeof body.subServiceKey !== "string") return bad("请选择有效的业务线和子服务");
      const line = db.prepare("SELECT id, name FROM business_types WHERE id = ?").get(body.businessTypeId as number) as { id: number; name: string } | undefined;
      if (!line || (body.subServiceKey !== "" && !commissionSubServices(line).some(s => s.key === body.subServiceKey))) return bad("请选择有效的业务线和子服务");
      const rate = body.value === "" || body.value === null ? null : parseCommissionUnits(body.value, 2, 10000);
      if (rate === undefined) return bad(COMMISSION_PERCENT_ERROR);
      saveCommissionRate(auth.name, line, body.subServiceKey, rate);
    } else if (body.kind === "exchange") {
      if (typeof body.month !== "string" || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(body.month)) return bad("请选择有效月份（YYYY-MM）");
      const rate = parseCommissionUnits(body.value, 4, 10000000);
      if (rate === undefined || rate === 0) return bad(COMMISSION_EXCHANGE_ERROR);
      saveCommissionExchange(auth.name, body.month, rate);
    } else if (body.kind === "participant") {
      if (!Number.isSafeInteger(body.employeeId) || typeof body.enabled !== "boolean") return bad("请选择有效员工和开关状态");
      const employee = db.prepare(`SELECT id, name, role FROM employees WHERE id = ? AND role IN ('admin', 'employee') AND status IN ('在职', '试用期', '待离职')`).get(body.employeeId as number) as { id: number; name: string; role: string } | undefined;
      if (!employee) return bad("该员工不在参与返佣名单中");
      saveCommissionParticipant(auth.name, employee, body.enabled);
    } else return bad("请选择要保存的返佣设置");
    return NextResponse.json({ saved: true });
  } catch (error) {
    console.error("[commission-settings] 保存失败", error);
    return NextResponse.json({ error: "保存失败，请重试" }, { status: 500 });
  }
}
