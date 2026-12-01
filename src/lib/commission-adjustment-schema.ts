import type Database from "better-sqlite3";

/** 独立追加流水，保留第二轮原表的约束和每一笔原始返佣。 */
export function ensureCommissionAdjustmentSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commission_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_commission_id INTEGER NOT NULL REFERENCES commission_records(id),
      sequence INTEGER NOT NULL CHECK(typeof(sequence) = 'integer' AND sequence > 0),
      order_id TEXT NOT NULL,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'THB')),
      rate_units INTEGER NOT NULL CHECK(typeof(rate_units) = 'integer' AND rate_units BETWEEN 1 AND 10000),
      received_cents INTEGER NOT NULL CHECK(typeof(received_cents) = 'integer' AND received_cents >= 0),
      commission_cents INTEGER NOT NULL CHECK(typeof(commission_cents) = 'integer' AND commission_cents != 0),
      record_type TEXT NOT NULL CHECK(record_type IN ('扣回', '补回')),
      month TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(original_commission_id, sequence),
      CHECK((record_type = '扣回' AND commission_cents < 0) OR (record_type = '补回' AND commission_cents > 0))
    );
  `);
}
