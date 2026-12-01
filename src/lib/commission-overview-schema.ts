import type Database from "better-sqlite3";

/** 第四轮只加新表。原始返佣、扣回/补回及待处理快照永远不更新。 */
export function ensureCommissionOverviewSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commission_manual_operations (
      request_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS commission_pending_resolutions (
      order_id TEXT PRIMARY KEY,
      resolution TEXT NOT NULL CHECK(resolution IN ('指定', '不返')),
      request_key TEXT NOT NULL UNIQUE REFERENCES commission_manual_operations(request_key),
      reason TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS commission_manual_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_commission_id INTEGER NOT NULL REFERENCES commission_records(id),
      order_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      request_key TEXT NOT NULL REFERENCES commission_manual_operations(request_key),
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'THB')),
      received_cents INTEGER NOT NULL CHECK(typeof(received_cents) = 'integer' AND received_cents >= 0),
      rate_units INTEGER CHECK(rate_units IS NULL OR (typeof(rate_units) = 'integer' AND rate_units BETWEEN 1 AND 10000)),
      commission_cents INTEGER NOT NULL CHECK(typeof(commission_cents) = 'integer' AND commission_cents != 0),
      record_type TEXT NOT NULL CHECK(record_type IN ('指定返佣', '手动调整')),
      month TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(request_key, employee_id),
      CHECK(record_type != '指定返佣' OR (commission_cents > 0 AND rate_units IS NOT NULL))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_commission_assignment_once ON commission_manual_entries(original_commission_id) WHERE record_type = '指定返佣';
    CREATE INDEX IF NOT EXISTS idx_commission_manual_target ON commission_manual_entries(target_key);
    CREATE INDEX IF NOT EXISTS idx_commission_manual_month ON commission_manual_entries(month);
    CREATE TABLE IF NOT EXISTS commission_assigned_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      assigned_commission_id INTEGER NOT NULL REFERENCES commission_manual_entries(id),
      sequence INTEGER NOT NULL CHECK(typeof(sequence) = 'integer' AND sequence > 0),
      order_id TEXT NOT NULL,
      employee_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'THB')),
      received_cents INTEGER NOT NULL CHECK(typeof(received_cents) = 'integer' AND received_cents >= 0),
      rate_units INTEGER NOT NULL CHECK(typeof(rate_units) = 'integer' AND rate_units BETWEEN 1 AND 10000),
      commission_cents INTEGER NOT NULL CHECK(typeof(commission_cents) = 'integer' AND commission_cents != 0),
      record_type TEXT NOT NULL CHECK(record_type IN ('扣回', '补回')),
      month TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(assigned_commission_id, sequence),
      CHECK((record_type = '扣回' AND commission_cents < 0) OR (record_type = '补回' AND commission_cents > 0))
    );
  `);
}
