import type Database from "better-sqlite3";

/** 仅新增领取标记。打回时只删除本表标记，永不改写返佣流水。 */
export function ensureCommissionPayslipSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS commission_payslip_links (
    ledger_key TEXT PRIMARY KEY,
    payslip_id INTEGER NOT NULL REFERENCES payslips(id),
    month TEXT NOT NULL,
    exchange_month TEXT NOT NULL,
    exchange_rate_units INTEGER NOT NULL,
    thb_cents INTEGER NOT NULL CHECK(typeof(thb_cents) = 'integer'),
    locked_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_commission_payslip_links_payslip ON commission_payslip_links(payslip_id);`);
}
