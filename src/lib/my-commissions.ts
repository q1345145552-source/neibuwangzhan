import { getDb } from "./db";
import { ledgerSql } from "./commission-ledger";
import { commissionPayrollStatus } from "./commission-payslips";
import { commissionParticipantEnabled } from "./commission-settings";
import { commissionCents, commissionOwnerNames } from "./commissions";
import { parseCommissionUnits } from "./commission-settings-values";
import { sourceOrderOf } from "./delivery-sync";
import { canViewOrderMoney } from "./order-access";

export type MyCommissionPayments = {
  source: "internal" | "storefront";
  receipts: { id: number; amount_cents: number | null; currency: string; status: string;
    created_by: string; created_at: string; verify_at: string | null; matches_deal_time: boolean }[];
  bill: { currency: "CNY" | "THB"; total_cents: number; discount_cents: number; net_cents: number;
    billing_status: "paid" | "unpaid" } | null;
  deal_at: string | null;
};
export type MyCommissionPaymentState = "none" | "pending" | "partial" | "storefront_unpaid";

export type MyCommissionEntry = {
  key: string; order_id: string; customer_name: string; business_type_name: string;
  currency: "CNY" | "THB"; commission_cents: number; record_type: string;
  month: string; exchange_month: string; payroll_status: string;
  payments: MyCommissionPayments | null;
};
export type MyCommissionEstimate = {
  order_id: string; customer_name: string; currency: "CNY" | "THB";
  total_cents: number; received_cents: number; estimated_cents: number | null;
  payments: MyCommissionPayments; payment_state: MyCommissionPaymentState;
};
export type MyCommissions = { enabled: false } | {
  enabled: true;
  months: { month: string; entries: MyCommissionEntry[]; totals: { currency: "CNY" | "THB"; cents: number }[] }[];
  estimates: MyCommissionEstimate[];
};
type Order = { id: string; customer_name: string; responsible_person: string | null; business_type_id: number;
  sub_service_type: string | null; total_amount: number; currency: "CNY" | "THB"; source_system: string | null };

/** 只读快照；身份只能由已验证的登录账号传入，绝不读取请求中的人员筛选。 */
export function readMyCommissions(employeeId: number): MyCommissions {
  const db = getDb();
  return db.transaction((): MyCommissions => {
    const me = db.prepare(`SELECT e.name, e.role, p.enabled FROM employees e
      LEFT JOIN commission_participants p ON p.employee_id = e.id WHERE e.id = ?`).get(employeeId) as
      { name: string; role: string; enabled: number | null } | undefined;
    if (!me || !["employee", "admin"].includes(me.role) || !commissionParticipantEnabled(me.role, me.enabled)) return { enabled: false };
    const viewer = { id: employeeId, name: me.name, role: me.role };
    // 付款详情额外复用第12轮的钱权限；历史返佣仍按账号读取，不改变总账或工资单合计。
    function payments(orderId: string, dealAt: string | null = null, dealReceivedCents: number | null = null): MyCommissionPayments | null {
      if (!canViewOrderMoney(db, viewer, orderId)) return null;
      const order = db.prepare("SELECT source_system, currency FROM orders WHERE id = ?").get(orderId) as
        { source_system: string | null; currency: string } | undefined;
      if (!order) return null;
      if (order.source_system === "storefront") {
        const source = sourceOrderOf(db, orderId);
        const bill = source ? db.prepare(`SELECT currency, total_cents, discount_cents, net_cents, financial_json
          FROM sync_orders WHERE source_order_no = ?`).get(source) as
          { currency: "CNY" | "THB"; total_cents: number; discount_cents: number; net_cents: number; financial_json: string } | undefined : undefined;
        let status: unknown;
        try { status = JSON.parse(bill?.financial_json || "null")?.billingStatus; } catch { /* 损坏账单不猜已付款。 */ }
        return { source: "storefront", receipts: [], deal_at: dealAt,
          bill: bill && ["CNY", "THB"].includes(bill.currency) &&
            [bill.total_cents, bill.discount_cents, bill.net_cents].every(Number.isSafeInteger) &&
            (status === "paid" || status === "unpaid") ? {
              currency: bill.currency, total_cents: bill.total_cents, discount_cents: bill.discount_cents,
              net_cents: bill.net_cents, billing_status: status,
            } : null };
      }
      // 显式只取收入和所需字段；不返回支出、凭证、核对备注或其他财务字段。
      const receipts = (db.prepare(`SELECT id, amount, currency, status, created_by, created_at, verify_at,
        (status = 'paid' AND currency = ? AND julianday(created_at) = julianday(?)) AS matches_deal_time
        FROM finances WHERE order_id = ? AND type = 'income' ORDER BY julianday(created_at), id`)
        .all(order.currency, dealAt, orderId) as { id: number; amount: number; currency: string; status: string;
          created_by: string; created_at: string; verify_at: string | null; matches_deal_time: number | null }[])
        .map(({ amount, matches_deal_time, ...row }) => ({ ...row,
          amount_cents: parseCommissionUnits(amount, 2, Number.MAX_SAFE_INTEGER) ?? null,
          matches_deal_time: Boolean(matches_deal_time) }));
      // 同一秒可能录入多笔，按成交检查相同的录入顺序，仅标出首次达到原始成交实收的那一笔。
      // 只用于展示定位，使用已保存的原始成交金额；不按当前订单金额重算返佣。
      let sum = BigInt(0), completed = false;
      for (const receipt of receipts) {
        let completing = false;
        if (receipt.status === "paid" && receipt.currency === order.currency && receipt.amount_cents !== null &&
          dealReceivedCents !== null && Number.isSafeInteger(dealReceivedCents) && dealReceivedCents > 0) {
          sum += BigInt(receipt.amount_cents);
          completing = !completed && sum >= BigInt(dealReceivedCents);
          if (completing) completed = true;
        }
        receipt.matches_deal_time = receipt.matches_deal_time && completing;
      }
      return { source: "internal", receipts, bill: null, deal_at: dealAt };
    }
    // 显式白名单，不带出返佣内部原因、操作历史或其他人员的返佣。
    const entries = (db.prepare(`SELECT key, order_id, customer_name, business_type_name, currency,
      commission_cents, record_type, month, exchange_month, deal_at,
      (SELECT r.received_cents FROM commission_records r WHERE r.id = l.original_commission_id) AS deal_received_cents
      FROM (${ledgerSql}) l WHERE employee_id = ?
      ORDER BY month DESC, created_at DESC, key DESC`).all(employeeId) as
      (Omit<MyCommissionEntry, "payments" | "payroll_status"> & { deal_at: string | null; deal_received_cents: number | null })[])
      .map(row => {
        const { deal_at, deal_received_cents, ...entry } = row;
        return { ...entry, payroll_status: commissionPayrollStatus(db, row), payments: payments(row.order_id, deal_at, deal_received_cents) };
      });
    const months: Extract<MyCommissions, { enabled: true }>["months"] = [];
    for (const row of entries) {
      let group = months.at(-1);
      if (!group || group.month !== row.month) { group = { month: row.month, entries: [], totals: [] }; months.push(group); }
      group.entries.push(row);
      let total = group.totals.find(t => t.currency === row.currency);
      if (!total) { total = { currency: row.currency, cents: 0 }; group.totals.push(total); }
      total.cents += row.commission_cents;
      if (!Number.isSafeInteger(total.cents)) throw new Error("Commission total out of range");
    }
    const estimates: MyCommissionEstimate[] = [];
    const ownName = me.name.trim().toLowerCase();
    // 同名账号无法从旧的名字负责人字段确定归属，沿用成交检查的保守规则。
    const names = db.prepare("SELECT id, name FROM employees WHERE role IN ('employee', 'admin')").all() as { id: number; name: string }[];
    if (names.filter(e => e.name.trim().toLowerCase() === ownName).length !== 1) return { enabled: true, months, estimates };
    const rates = new Map((db.prepare("SELECT business_type_id, sub_service_key, rate_units FROM commission_rates").all() as
      { business_type_id: number; sub_service_key: string; rate_units: number | null }[])
      .map(r => [`${r.business_type_id}:${r.sub_service_key}`, r.rate_units]));
    const orders = db.prepare(`SELECT o.id, o.customer_name, o.responsible_person, o.business_type_id,
      o.sub_service_type, o.total_amount, o.currency, o.source_system FROM orders o
      WHERE o.status != '客户取消'
      AND NOT EXISTS (SELECT 1 FROM commission_observations c WHERE c.order_id = o.id AND c.deal_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM commission_records c WHERE c.order_id = o.id AND (c.status = '返佣' OR c.deal_at IS NOT NULL))
      ORDER BY o.created_at DESC, o.id`).all() as Order[];
    for (const order of orders) {
      const owners = commissionOwnerNames(order.responsible_person);
      if (owners.length !== 1 || owners[0] !== ownName || !canViewOrderMoney(db, viewer, order.id)) continue;
      let total = parseCommissionUnits(order.total_amount, 2, Number.MAX_SAFE_INTEGER);
      let currency = order.currency;
      let received = 0;
      if (order.source_system === "storefront") {
        const source = sourceOrderOf(db, order.id);
        const bill = source ? db.prepare("SELECT net_cents, currency, financial_json FROM sync_orders WHERE source_order_no = ?").get(source) as
          { net_cents: number; currency: "CNY" | "THB"; financial_json: string } | undefined : undefined;
        if (!bill || !Number.isSafeInteger(bill.net_cents) || !["CNY", "THB"].includes(bill.currency)) continue;
        let financial: { billingStatus?: string } | null;
        try { financial = JSON.parse(bill.financial_json); } catch { continue; }
        if (financial?.billingStatus !== "unpaid") continue;
        total = bill.net_cents; currency = bill.currency;
      } else if (!order.source_system) {
        const receipts = db.prepare("SELECT amount FROM finances WHERE order_id = ? AND type = 'income' AND status = 'paid' AND currency = ?")
          .all(order.id, currency) as { amount: number }[];
        const cents = receipts.map(r => parseCommissionUnits(r.amount, 2, Number.MAX_SAFE_INTEGER));
        if (cents.some(c => c === undefined)) continue;
        received = Number(cents.reduce<bigint>((sum, c) => sum + BigInt(c!), BigInt(0)));
        if (!Number.isSafeInteger(received)) continue;
      } else continue;
      if (total === undefined || total <= 0 || received >= total) continue;
      const rate = rates.get(`${order.business_type_id}:${order.sub_service_type || ""}`) ?? rates.get(`${order.business_type_id}:`) ?? null;
      const estimated = rate === null || rate === 0 ? null : commissionCents(total, rate);
      if (estimated !== null && !Number.isSafeInteger(estimated)) throw new Error("Commission estimate out of range");
      const payment = payments(order.id);
      if (!payment) continue;
      const state: MyCommissionPaymentState = payment.source === "storefront" ? "storefront_unpaid"
        : !payment.receipts.length ? "none" : payment.receipts.some(r => r.status === "待核对") ? "pending" : "partial";
      estimates.push({ order_id: order.id, customer_name: order.customer_name, currency, total_cents: total,
        received_cents: received, estimated_cents: estimated, payments: payment, payment_state: state });
    }
    return { enabled: true, months, estimates };
  })();
}
