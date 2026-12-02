import type { Employee, Order } from "./api";

export type OrderQuickFilter = "all" | "mine" | "unowned" | "blocked" | "overdue" | "unpaid";
export type OrderScope = "mine" | "all";

/** 与原订单列表、commissionOwnerNames 一致：逐个名字匹配，忽略空白和大小写。 */
export function orderOwnerNames(value: string | null | undefined): string[] {
  return (value || "").split(/[\/、,，]/).map(name => name.trim().toLowerCase()).filter(Boolean);
}

export function isMyOrder(order: Pick<Order, "responsible_person" | "status">, name: string): boolean {
  return order.status !== "客户取消" && orderOwnerNames(order.responsible_person).includes(name.trim().toLowerCase());
}

export function initialOrderQuickFilter(params: Pick<URLSearchParams, "get" | "has">, role: string | undefined, unclassifiedOnly: boolean): OrderQuickFilter {
  const quick = params.get("quick");
  if (quick === "unowned") return role === "admin" ? quick : "all";
  if (quick === "all" || quick === "mine" || quick === "blocked" || quick === "overdue" || quick === "unpaid") return quick;
  // 网址已有任意列表筛选时保持原有范围，不额外叠加「我负责的」。
  if (["q", "status", "biz", "quick"].some(key => params.has(key))) return "all";
  return role === "employee" && !unclassifiedOnly ? "mine" : "all";
}

export function activeOrderOwnerNames(employees: Employee[]): Set<string> {
  return new Set(employees.filter(employee =>
    (employee.role === "admin" || employee.role === "employee") &&
    ["在职", "试用期", "待离职"].includes(employee.status || "")
  ).map(employee => employee.name.trim().toLowerCase()).filter(Boolean));
}

export function needsOrderOwner(order: Pick<Order, "responsible_person" | "status">, activeNames: Set<string>): boolean {
  return order.status !== "客户取消" && order.status !== "已完成" &&
    !orderOwnerNames(order.responsible_person).some(name => activeNames.has(name));
}
