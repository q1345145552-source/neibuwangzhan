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

export const ORDER_MONEY_ERROR = "金额和收款只有负责人、收款人和管理员能看";

/** 老板 2026 年 12 月 2 日定：经办人和待分类旁观员工能看单，不能看钱。列表一次 SQL 判断。 */
export function orderMoneyScope(db: Database.Database, auth: OrderViewer, alias = "o"): { clause: string; params: string[] } {
  if (auth.role === "admin") return { clause: "1 = 1", params: [] };
  if (auth.role !== "employee") return { clause: "0 = 1", params: [] };
  registerNames(db);
  const name = auth.name.trim().toLowerCase();
  if (!name) return { clause: "0 = 1", params: [] };
  return {
    clause: `(order_access_has_name(${alias}.responsible_person, ?) = 1
      OR ${alias}.id IN (SELECT order_id FROM finances WHERE type = 'income' AND order_access_name(created_by) = ?))`,
    params: [name, name],
  };
}

export function canViewOrderMoney(db: Database.Database, auth: OrderViewer, orderId: string): boolean {
  if (auth.role === "admin") return true;
  const scope = orderMoneyScope(db, auth);
  return Boolean(db.prepare(`SELECT 1 FROM orders o WHERE o.id = ? AND ${scope.clause}`).get(orderId, ...scope.params));
}

/** 只收紧员工，客户继续走原入口的规则；先检查订单权限以保留上一轮错误语义。 */
export function orderMoneyResponse(db: Database.Database, auth: OrderViewer, orderId: string): NextResponse | null {
  const denied = orderAccessResponse(db, auth, orderId);
  if (denied) return denied;
  return auth.role === "employee" && !canViewOrderMoney(db, auth, orderId)
    ? NextResponse.json({ error: ORDER_MONEY_ERROR }, { status: 403 }) : null;
}

/** 在序列化前删除字段，不能用 null/0 或前端遮挡代替权限过滤。 */
export function withoutOrderMoney<T extends object>(order: T) {
  const result = { ...order } as Record<string, unknown>;
  for (const key of ["total_amount", "monthly_rent", "currency", "payment", "client_billing",
    "agent_rebate", "agent_rebates", "rebate", "rebate_amount", "rebate_cents", "rebate_currency"]) delete result[key];
  return { ...result, can_view_money: false };
}
