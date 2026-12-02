import { NextRequest, NextResponse } from "next/server";
import { isStaff, verifyAuth } from "@/lib/auth";
import { readMyCommissions } from "@/lib/my-commissions";

const headers = { "Cache-Control": "private, no-store" };
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "กรุณาเข้าสู่ระบบ / 请先登录" }, { status: 401, headers });
  if (!isStaff(auth)) return NextResponse.json({ error: "ไม่มีสิทธิ์เข้าถึง / 没有权限" }, { status: 403, headers });
  try {
    const data = readMyCommissions(auth.id);
    const orderId = req.nextUrl.searchParams.get("order_id");
    if (orderId !== null) {
      // 单单查询也只从当前账号的只读结果里选，且必须通过金额权限；不能拿订单号绕过归属。
      const row = data.enabled ? [...data.estimates, ...data.months.flatMap(m => m.entries)]
        .find(row => row.order_id === orderId && row.payments) : undefined;
      if (!row) return NextResponse.json({ error: "ไม่มีสิทธิ์ดูการชำระเงินของคำสั่งซื้อนี้ / 没有权限查看这张单的付款记录" }, { status: 403, headers });
      return NextResponse.json(row.payments, { headers });
    }
    return NextResponse.json(data, { headers });
  }
  catch (error) {
    console.error("[my-commissions] Read failed", error);
    return NextResponse.json({ error: "โหลดไม่สำเร็จ กรุณาลองใหม่ / 加载失败，请重试" }, { status: 500, headers });
  }
}
