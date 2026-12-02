import type Database from "better-sqlite3";
import type { TokenPayload } from "./auth";
import { readSale, listSales, CommerceError } from "./commerce";
import { orderAccessScope, orderMoneyScope, ORDER_ACCESS_ERROR } from "./order-access";

/** 商城购买单是多张办理单的父记录；有一份可见才列父单，金额必须逐办理单核对。 */
export function commerceOrderScope(db: Database.Database, auth: TokenPayload, alias = "s") {
  if (auth.role !== "employee") return { clause: "1=1", params: [] as string[] };
  const access = orderAccessScope(db, auth);
  return { clause: `EXISTS (SELECT 1 FROM commerce_lines l JOIN commerce_fulfillments f ON f.line_id=l.id JOIN orders o ON o.id=f.order_id WHERE l.sale_id=${alias}.id AND ${access.clause})`, params: access.params };
}

export function readSaleForViewer(db: Database.Database, auth: TokenPayload, id: string) {
  if (auth.role !== "employee") return readSale(db, auth, id);
  const access = orderAccessScope(db, auth), money = orderMoneyScope(db, auth);
  const rows = db.prepare(`SELECT o.id, CASE WHEN ${money.clause} THEN 1 ELSE 0 END AS money
    FROM commerce_lines l JOIN commerce_fulfillments f ON f.line_id=l.id JOIN orders o ON o.id=f.order_id
    WHERE l.sale_id=? AND ${access.clause}`).all(...money.params, id, ...access.params) as { id: string; money: number }[];
  if (!rows.length) throw new CommerceError(403, "ORDER_ACCESS_DENIED", ORDER_ACCESS_ERROR);
  const allowed = new Map(rows.map(r => [r.id, Boolean(r.money)]));
  const sale = readSale(db, auth, id);
  const fullMoney = sale.lines.every(line => line.fulfillments.length > 0 && line.fulfillments.every(f => allowed.get(f.order_id) === true));
  if (fullMoney) return sale;
  // 父账单、折扣、退款与取消快照可能包含其他办理单，不能在部分可见时原样返回。
  const result = { ...sale } as Record<string, unknown>;
  for (const key of ["total_cents", "currency", "invoice", "billing", "cancellations"]) delete result[key];
  result.can_view_money = false;
  result.lines = sale.lines.flatMap(line => {
    const fulfillments = line.fulfillments.filter(f => allowed.has(f.order_id)).map(f => {
      if (allowed.get(f.order_id)) return f;
      const { allocated_cents, ...visible } = f;
      void allocated_cents;
      return { ...visible, can_view_money: false };
    });
    if (!fulfillments.length) return [];
    const { unit_cents, total_cents, ...visible } = line;
    void unit_cents; void total_cents;
    return [{ ...visible, quantity: fulfillments.length, fulfillments }];
  });
  return result;
}

export function listSalesForViewer(db: Database.Database, auth: TokenPayload) {
  if (auth.role !== "employee") return listSales(db, auth);
  const scope = commerceOrderScope(db, auth);
  const ids = db.prepare(`SELECT s.id FROM commerce_sales s WHERE ${scope.clause} ORDER BY s.created_at DESC,s.id DESC LIMIT 100`).all(...scope.params) as { id: string }[];
  return ids.map(row => readSaleForViewer(db, auth, row.id));
}
