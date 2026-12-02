import type Database from "better-sqlite3";
import { NextResponse } from "next/server";
import type { TokenPayload } from "./auth";
import { orderAccessResponse, orderAccessScope, orderMoneyScope, ORDER_ACCESS_ERROR, ORDER_MONEY_ERROR, canViewOrder, canViewOrderMoney } from "./order-access";

const fileFunctions = new WeakSet<Database.Database>();
function registerFileReferences(db: Database.Database) {
  if (fileFunctions.has(db)) return;
  db.function("order_entry_file_reference", { deterministic: true }, (value: unknown, name: unknown) => {
    if (typeof value !== "string" || typeof name !== "string" || !name) return 0;
    let text = value;
    try { text = decodeURIComponent(text); } catch { /* 旧文件名含未编码的百分号，按原文匹配。 */ }
    if (text === name) return 1;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`/(?:api/files|uploads)/${escaped}(?=$|[?&#\\s\"'<>\\)\\]\\}，。])`).test(text) ? 1 : 0;
  });
  fileFunctions.add(db);
}

type Viewer = Pick<TokenPayload, "id" | "name" | "role">;

/** 仅组合第11、12轮的判断；多个位置引用同一附件时，不能绕过其中的订单/收款权限。 */
export function orderFileScope(db: Database.Database, auth: Viewer, filename = "u.filename", kind: "all" | "order" | "money" = "all") {
  if (auth.role !== "employee") return { clause: "1 = 1", params: [] as string[] };
  registerFileReferences(db);
  const access = orderAccessScope(db, auth);
  const money = orderMoneyScope(db, auth);
  // 包含旧 /uploads、查询参数及备注正文中的文件链接；filename 来自数据库或已验证的 basename。
  const references = `SELECT order_id, file_url AS url FROM documents
    UNION ALL SELECT order_id, file_url FROM certificates
    UNION ALL SELECT order_id, content FROM step_notes
    UNION ALL SELECT order_id, slip_file FROM finances`;
  const match = (url: string) => `order_entry_file_reference(${url}, ${filename}) = 1`;
  const clauses = [];
  const params: string[] = [];
  if (kind !== "money") {
    clauses.push(`NOT EXISTS (SELECT 1 FROM (${references}) ref LEFT JOIN orders o ON o.id=ref.order_id
      WHERE COALESCE(ref.order_id,'') <> '' AND ${match("ref.url")} AND (o.id IS NULL OR COALESCE(${access.clause}, 0) = 0))`);
    params.push(...access.params);
  }
  if (kind !== "order") {
    clauses.push(`NOT EXISTS (SELECT 1 FROM finances f LEFT JOIN orders o ON o.id=f.order_id
      WHERE ${match("f.slip_file")} AND (o.id IS NULL OR COALESCE(${money.clause}, 0) = 0))`);
    params.push(...money.params);
  }
  return { clause: clauses.join(" AND "), params };
}

export function orderFileResponse(db: Database.Database, auth: Viewer, filename: string) {
  if (auth.role !== "employee") return null;
  const scope = orderFileScope(db, auth, "file.filename");
  if (db.prepare(`SELECT 1 FROM (SELECT ? AS filename) file WHERE ${scope.clause}`).get(filename, ...scope.params)) return null;
  const order = orderFileScope(db, auth, "file.filename", "order");
  const orderDenied = !db.prepare(`SELECT 1 FROM (SELECT ? AS filename) file WHERE ${order.clause}`).get(filename, ...order.params);
  return NextResponse.json({ error: orderDenied ? ORDER_ACCESS_ERROR : ORDER_MONEY_ERROR }, { status: 403 });
}

/** 管理员继续用原查询；员工的订单数和成交额分别按看单/看钱范围汇总。 */
export function customerOrderSummary(db: Database.Database, auth: Viewer) {
  const total = "COALESCE((SELECT SUM(o.total_amount) FROM orders o WHERE o.customer_name = c.company_name), 0) as total_deal_amount";
  if (auth.role !== "employee") return { select: total, params: [] as string[] };
  const access = orderAccessScope(db, auth), money = orderMoneyScope(db, auth);
  return {
    select: `COALESCE((SELECT SUM(ROUND(o.total_amount * 100)) / 100.0 FROM orders o WHERE o.customer_name=c.company_name AND ${access.clause} AND ${money.clause}), 0) as total_deal_amount,
      (SELECT COUNT(*) FROM orders o WHERE o.customer_name=c.company_name AND ${access.clause}) as order_count`,
    params: [...access.params, ...money.params, ...access.params],
  };
}

export function customerOrderProjection(db: Database.Database, auth: Viewer, row: unknown) {
  if (auth.role !== "employee" || !row || typeof row !== "object" || !("id" in row)) return row;
  const summary = customerOrderSummary(db, auth);
  const values = db.prepare(`SELECT ${summary.select} FROM customers c WHERE c.id=?`).get(...summary.params, row.id);
  return { ...row, ...values as object };
}

/** 问题仍可办理；只隐藏失去权限的关联订单字段，不改历史关联。 */
export function problemOrderProjection(db: Database.Database, auth: Viewer, row: unknown) {
  if (auth.role !== "employee" || !row || typeof row !== "object" || !("order_id" in row) || !row.order_id) return row;
  return canViewOrder(db, auth, String(row.order_id)) ? row : { ...row, order_id: "" };
}

/** 日志可能记的是子记录ID；在返回历史操作前重新核对当前权限。 */
export function auditOrderId(db: Database.Database, type: string, id: string): string | null {
  if (type === "order") return id;
  const tables: Record<string, string> = { step: "order_steps", step_note: "step_notes", step_document: "step_documents", document: "documents", finance: "finances", certificate: "certificates", client_feedback: "client_feedback" };
  if (!tables[type]) return null;
  const row = db.prepare(`SELECT order_id FROM ${tables[type]} WHERE id=?`).get(id) as { order_id: string } | undefined;
  return row?.order_id || (type === "document" || type === "client_feedback" ? id : "");
}

export function auditOrderProjection(db: Database.Database, auth: Viewer, row: Record<string, unknown>) {
  if (auth.role !== "employee") return row;
  const id = auditOrderId(db, String(row.target_type || ""), String(row.target_id || ""));
  if (id === null) return row;
  if (!id || !canViewOrder(db, auth, id)) return null;
  if (canViewOrderMoney(db, auth, id)) return row;
  if (row.target_type === "finance") return null;
  // 历史订单日志 detail/old/new 可含金额，保留动作和时间，禁止按原快照带出金额。
  const result = { ...row };
  for (const field of ["detail", "old_value", "new_value"]) if (field in result) result[field] = "";
  return result;
}

/** 工单的结构化关联使用 ref_type/ref_id；工单办理权限保持原样。 */
export function issueOrderProjection(db: Database.Database, auth: Viewer, row: unknown) {
  if (auth.role !== "employee" || !row || typeof row !== "object" || !("ref_type" in row) || row.ref_type !== "order" || !("ref_id" in row) || !row.ref_id) return row;
  return canViewOrder(db, auth, String(row.ref_id)) ? row : { ...row, ref_id: "", ref_type: "" };
}
export function issueOrderResponse(db: Database.Database, auth: Viewer, type: unknown, id: unknown) {
  return type === "order" && id ? orderAccessResponse(db, auth, String(id)) : null;
}

/** 已保存日报的结构化订单快照也按当前权限投影；原文和数据库记录不改。 */
export function reportOrderProjection<T extends object>(db: Database.Database, auth: Viewer, row: T): T {
  if (auth.role !== "employee") return row;
  const result = { ...row } as Record<string, unknown>;
  for (const field of ["completed_items", "related_objects"]) {
    const raw = result[field];
    let items: unknown;
    try { items = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { continue; }
    if (!Array.isArray(items)) continue;
    let changed = false;
    const visible = items.flatMap(item => {
      if (!item || typeof item !== "object") return [item];
      const value = item as Record<string, unknown>;
      const linkId = typeof value.href === "string" ? /^\/orders\/([^/?#]+)/.exec(value.href)?.[1] : "";
      const id = value.type === "order" ? String(value.refId || value.id || linkId || "") : linkId;
      if (!id) return [item];
      if (!canViewOrder(db, auth, id)) { changed = true; return []; }
      if (!canViewOrderMoney(db, auth, id)) {
        changed = true;
        const safe = { ...value };
        for (const key of ["text", "name"]) if (key in safe) safe[key] = `订单 ${id}`;
        return [safe];
      }
      return [item];
    });
    if (changed) {
      result[field] = typeof raw === "string" ? JSON.stringify(visible) : visible;
      if (field === "completed_items" && "completed_items_zh" in result) result.completed_items_zh = "";
    }
  }
  return result as T;
}
