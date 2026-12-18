import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { orderMoneyScope } from "@/lib/order-access";
import { readJson } from "@/lib/req";
import { legacyReceivables, settleReceivable, ReceivableError } from "@/lib/receivables";

// 财务页「待核对收款」清单（第41轮）：上线前就完成、没收齐的老订单。
// 谁能看跟 GET /api/finances 一样：员工（管理员看全部，普通员工只看自己能看钱的单），客户不行。
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可操作" }, { status: 403 });
  const db = getDb();
  const scope = auth.role === "employee" ? orderMoneyScope(db, auth) : { clause: "1 = 1", params: [] };
  return NextResponse.json(legacyReceivables(db, new Date(), scope), { headers: { "Cache-Control": "private, no-store" } });
}

// 管理员标记「已收齐 / 不用再收」：必须写原因；记下谁、什么时候、原因，只增不删。
// body: { order_id, kind: '已收齐' | '不用再收', reason }
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "只有管理员能标记收款" }, { status: 403 });
  const body = await readJson(req);
  try {
    const record = settleReceivable(getDb(), { id: auth.id ?? null, name: auth.name || "" }, body);
    return NextResponse.json(record, { status: 201 });
  } catch (error) {
    if (error instanceof ReceivableError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
