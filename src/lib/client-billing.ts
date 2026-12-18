import type Database from "better-sqlite3";
import type { OrderNumberInfo } from "./order-display-no";

/**
 * 客户站来的单：客户站账单付没付（客户站标「已付」时会同步过来，2026-10-16）。
 * 订单列表的 payment.client_billing 和尾款提醒（第41轮）共用这一份，口径不会各算各的。
 * 返回 客户站单号 → billingStatus（'paid' | 'unpaid'）。
 */
export function clientBillingBySource(db: Database.Database): Map<string, string> {
  const clientBilling = new Map<string, string>();
  try {
    for (const r of db.prepare("SELECT source_order_no, financial_json FROM sync_orders").all() as { source_order_no: string; financial_json: string }[]) {
      try { const f = JSON.parse(r.financial_json) as { billingStatus?: string }; if (f.billingStatus) clientBilling.set(r.source_order_no, f.billingStatus); } catch { /* 坏数据不算 */ }
    }
  } catch { /* 老库没有这张表 */ }
  return clientBilling;
}

/** 一张内部单的客户站账单状态；不是客户站来的单返回 null。numbers 来自 orderNumberInfo。 */
export function orderClientBilling(numbers: Map<string, OrderNumberInfo>, billing: Map<string, string>, orderId: string): string | null {
  const info = numbers.get(orderId);
  return info ? billing.get(info.source) || null : null;
}
