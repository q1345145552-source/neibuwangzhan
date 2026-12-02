import type Database from "better-sqlite3";
import { NextResponse } from "next/server";
import type { TokenPayload } from "./auth";
import { isClientOrderVisible } from "./client-scope";
import { orderOwnerNames } from "./order-list-filters";

type OrderViewer = Pick<TokenPayload, "id" | "name" | "role">;
export const ORDER_ACCESS_ERROR = "没有权限查看这张单";
const registered = new WeakSet<Database.Database>();

/** 复用负责人拆名规则；连接内注册，不改表、不重写历史姓名。 */
function registerNames(db: Database.Database) {
  if (registered.has(db)) return;
  db.function("order_access_has_name", { deterministic: true }, (value: unknown, name: unknown) =>
    orderOwnerNames(typeof value === "string" ? value : "").includes(String(name)) ? 1 : 0);
  db.function("order_access_name", { deterministic: true }, (value: unknown) =>
    typeof value === "string" ? value.trim().toLowerCase() : "");
  registered.add(db);
}

/** 老板 2026-12-02：全部 = 能看的全部。关联表各筛一遍，禁止列表逐单查询权限。alias 仅传代码内常量。 */
export function orderAccessScope(db: Database.Database, auth: OrderViewer, alias = "o"): { clause: string; params: string[] } {
  if (auth.role === "admin") return { clause: "1 = 1", params: [] };
  if (auth.role !== "employee") return { clause: "0 = 1", params: [] };
  registerNames(db);
  const name = auth.name.trim().toLowerCase();
  if (!name) return { clause: "0 = 1", params: [] };
  return {
    clause: `(${alias}.sub_service_type = 'storefront-unclassified'
      OR order_access_has_name(${alias}.responsible_person, ?) = 1
      OR ${alias}.id IN (
        SELECT order_id FROM finances WHERE type = 'income' AND order_access_name(created_by) = ?
        UNION
        SELECT order_id FROM order_steps WHERE order_access_has_name(assignee, ?) = 1
      ))`,
    params: [name, name, name],
  };
}

/** 所有订单入口共用；经办过已完成/已跳过步骤、录过任意状态收入都算相关人员。 */
export function canViewOrder(db: Database.Database, auth: OrderViewer, orderId: string): boolean {
  if (auth.role === "admin") return true;
  if (auth.role === "client") return isClientOrderVisible(auth.id, auth.name, orderId);
  const scope = orderAccessScope(db, auth);
  return Boolean(db.prepare(`SELECT 1 FROM orders o WHERE o.id = ? AND ${scope.clause}`).get(orderId, ...scope.params));
}

/** 只收紧员工范围，原有管理员/客户的入口权限、404 语义均保留。必须先于订单内容查询和写入。 */
export function orderAccessResponse(db: Database.Database, auth: OrderViewer, orderId: string): NextResponse | null {
  if (auth.role === "employee" && !canViewOrder(db, auth, orderId)) {
    return NextResponse.json({ error: ORDER_ACCESS_ERROR }, { status: 403 });
  }
  return null;
}
