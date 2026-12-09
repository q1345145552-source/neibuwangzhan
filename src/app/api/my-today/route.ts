import { NextRequest, NextResponse } from "next/server";
import { verifyAuth, isStaff } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { myToday } from "@/lib/my-today";
import { isActiveTodayEmployee, type TodayEmployee } from "@/lib/boss-today-staff";

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可查看" }, { status: 403 });
  const db = getDb();
  return db.transaction(() => {
    // 普通员工的所有目标参数均忽略，始终只算登录者，且不查询目标账号。
    const ids = req.nextUrl.searchParams.getAll("employee_id");
    if (auth.role !== "admin" || !ids.length)
      return NextResponse.json(myToday(db, auth, new Date()), { headers: { "Cache-Control": "private, no-store" } });
    const id = ids[0];
    if (ids.length !== 1 || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
      return NextResponse.json({ error: "员工编号无效" }, { status: 400 });
    const employee = db.prepare("SELECT id, name, role, status FROM employees WHERE id=?").get(Number(id)) as TodayEmployee | undefined;
    if (!employee) return NextResponse.json({ error: "员工不存在" }, { status: 404 });
    if (employee.role !== "employee") return NextResponse.json({ error: "只能查看普通员工的今日" }, { status: 400 });
    if (!isActiveTodayEmployee(employee)) return NextResponse.json({ error: "该员工不在岗，无法查看今日" }, { status: 400 });
    return NextResponse.json({ ...myToday(db, employee, new Date()), viewing_employee: { id: employee.id, name: employee.name } }, { headers: { "Cache-Control": "private, no-store" } });
  })();
}
