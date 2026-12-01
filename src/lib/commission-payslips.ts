import type Database from "better-sqlite3";
import { ledgerSql } from "./commission-ledger";

type Db = Database.Database;
export const AUTO_COMMISSION_MONTH = "2026-12";
export type PayslipCommissionDetail = {
  key: string; order_id: string; business_type_name: string; record_type: string;
  currency: "CNY" | "THB"; commission_cents: number; month: string; exchange_month: string;
  exchange_rate_units: number | null; thb_cents: number | null;
};
type LedgerRow = Omit<PayslipCommissionDetail, "exchange_rate_units" | "thb_cents"> & { employee_id: number };
type Slip = { id: number; employee_id: number; month: string; summary: string; commission: number };

/** 对称四舍五入（包括负数），全部以整数分计算。 */
export function convertCommissionCents(cents: number, rate: number): number {
  const n = BigInt(cents) * BigInt(rate);
  const value = Number(n < BigInt(0) ? -((-n + BigInt(5000)) / BigInt(10000)) : (n + BigInt(5000)) / BigInt(10000));
  if (!Number.isSafeInteger(value)) throw new Error("返佣换算金额超出安全范围");
  return value;
}
function summaryObject(raw: string): Record<string, unknown> {
  try { const v: unknown = JSON.parse(raw || "{}"); if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>; } catch { /* legacy */ }
  return {};
}
function converted(db: Db, row: LedgerRow): PayslipCommissionDetail {
  const rate = row.currency === "THB" ? 10000 : (db.prepare("SELECT rate_units FROM commission_monthly_rates WHERE month = ?").get(row.exchange_month) as { rate_units: number } | undefined)?.rate_units ?? null;
  return { key: row.key, order_id: row.order_id, business_type_name: row.business_type_name, record_type: row.record_type,
    currency: row.currency, commission_cents: row.commission_cents, month: row.month, exchange_month: row.exchange_month,
    exchange_rate_units: rate, thb_cents: rate === null ? null : convertCommissionCents(row.commission_cents, rate) };
}

/** 调用方可嵌套在记账/汇率/状态事务中；即刻事务避免并发提交重复领取。 */
export function refreshCommissionPayslips(db: Db, employeeId?: number): void {
  db.transaction(() => {
    const slips = db.prepare(`SELECT id, employee_id, month, summary, commission FROM payslips
      WHERE month >= ? AND status IN ('草稿', '打回') ${employeeId === undefined ? "" : "AND employee_id = ?"}
      ORDER BY employee_id, month, id`).all(...(employeeId === undefined ? [AUTO_COMMISSION_MONTH] : [AUTO_COMMISSION_MONTH, employeeId])) as Slip[];
    // 只要没有可编辑的新工资单，不读取返佣账本，更不碰历史工资单。
    if (!slips.length) return;
    const claimed = new Set<string>();
    for (const slip of slips) {
      const ledger = db.prepare(`SELECT * FROM (${ledgerSql}) l WHERE employee_id = ? AND month <= ?
        AND NOT EXISTS (SELECT 1 FROM commission_payslip_links p WHERE p.ledger_key = l.key)
        ORDER BY month, created_at, key`).all(slip.employee_id, slip.month) as LedgerRow[];
      // 多个月同时为草稿时，优先归入最早可容纳该笔流水的月份，避免页面同时显示两次。
      const details = ledger.filter(row => !claimed.has(row.key)).map(row => { claimed.add(row.key); return converted(db, row); });
      const cents = details.reduce((sum, d) => sum + (d.thb_cents ?? 0), 0);
      if (!Number.isSafeInteger(cents)) throw new Error("返佣合计超出安全范围");
      const summary = JSON.stringify({ ...summaryObject(slip.summary), commission_details: details });
      if (summary !== slip.summary || cents / 100 !== slip.commission) db.prepare(`UPDATE payslips SET commission = ?, summary = ?
        WHERE id = ? AND month >= ? AND status IN ('草稿', '打回')`).run(cents / 100, summary, slip.id, AUTO_COMMISSION_MONTH);
    }
  }).immediate();
}

/** 必须和转待确认放在同一个事务；只领取已换算成功的流水，缺汇率的继续等待。 */
export function lockPayslipCommissions(db: Db, id: number): void {
  const slip = db.prepare("SELECT employee_id, month FROM payslips WHERE id = ? AND status IN ('草稿', '打回')").get(id) as { employee_id: number; month: string } | undefined;
  if (!slip || slip.month < AUTO_COMMISSION_MONTH) return;
  refreshCommissionPayslips(db, slip.employee_id);
  const row = db.prepare("SELECT summary FROM payslips WHERE id = ?").get(id) as { summary: string };
  const details = summaryObject(row.summary).commission_details as PayslipCommissionDetail[];
  const insert = db.prepare(`INSERT INTO commission_payslip_links
    (ledger_key, payslip_id, month, exchange_month, exchange_rate_units, thb_cents, locked_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const d of details) if (d.thb_cents !== null) insert.run(d.key, id, slip.month, d.exchange_month, d.exchange_rate_units, d.thb_cents, new Date().toISOString());
}
export function releasePayslipCommissions(db: Db, id: number, month: string): void {
  if (month < AUTO_COMMISSION_MONTH) return;
  db.prepare("DELETE FROM commission_payslip_links WHERE payslip_id = ?").run(id);
  const slip = db.prepare("SELECT employee_id FROM payslips WHERE id = ?").get(id) as { employee_id: number };
  refreshCommissionPayslips(db, slip.employee_id);
}
export function commissionPayrollStatus(db: Db, row: { key: string; currency: string; exchange_month: string }): string {
  const link = db.prepare("SELECT month FROM commission_payslip_links WHERE ledger_key = ?").get(row.key) as { month: string } | undefined;
  if (link) return `已进${link.month}工资单`;
  if (row.currency === "CNY" && !db.prepare("SELECT 1 FROM commission_monthly_rates WHERE month = ?").get(row.exchange_month)) return "待设汇率";
  return "未进工资单";
}
