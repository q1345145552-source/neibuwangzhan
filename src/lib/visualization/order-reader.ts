import type Database from "better-sqlite3";
import type { Actor, Reader } from "./types";
import { orderAccessScope } from "../order-access";

/** 交付看板沿用只读连接；筛选必须先于聚合/分页/负责人选项，不能只过滤最终items。 */
export function visibleOrderReader(db: Database.Database, reader: Reader, actor: Actor): Reader {
  if (actor.role !== "employee") return reader;
  const scope = orderAccessScope(db, actor);
  const visible = `SELECT o.id FROM orders o WHERE ${scope.clause}`;
  const direct: Record<string, string> = {
    orders: "id", order_steps: "order_id", step_documents: "order_id", documents: "order_id",
    sync_document_requests: "internal_order_id", sync_documents: "internal_order_id", sync_inbox: "internal_order_id",
    commerce_fulfillments: "order_id", finances: "order_id",
  };
  function scoped(sql: string) {
    const table = /\bFROM\s+(\w+)/i.exec(sql)?.[1]?.toLowerCase() || "";
    let clause = direct[table] ? `scoped.${direct[table]} IN (${visible})` : "";
    if (table === "commerce_lines") clause = `scoped.id IN (SELECT line_id FROM commerce_fulfillments WHERE order_id IN (${visible}))`;
    if (table === "commerce_sales") clause = `scoped.id IN (SELECT sale_id FROM commerce_lines WHERE id IN (SELECT line_id FROM commerce_fulfillments WHERE order_id IN (${visible})))`;
    if (table === "sync_orders") clause = `scoped.source_order_no IN (SELECT source_order_no FROM sync_inbox WHERE internal_order_id IN (${visible}))`;
    if (table === "audit_logs") clause = `scoped.target_id IN (SELECT CAST(id AS TEXT) FROM order_steps WHERE order_id IN (${visible}))`;
    return clause ? { sql: `SELECT scoped.* FROM (${sql}) scoped WHERE ${clause}`, params: scope.params } : { sql, params: [] };
  }
  return {
    all(sql, ...args) { const q = scoped(sql); return reader.all(q.sql, ...args, ...q.params); },
    get(sql, ...args) { const q = scoped(sql); return reader.get(q.sql, ...args, ...q.params); },
  };
}
