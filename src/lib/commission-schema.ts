import type Database from "better-sqlite3";

/** 只追加返佣专用表；无外键级联，订单、收款删除也不会抹掉已记返佣。 */
export function ensureCommissionSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commission_observations (
      order_id TEXT PRIMARY KEY,
      deal_at TEXT,
      first_checked_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('返佣', '待处理', '不返佣')),
      reason TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS commission_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL UNIQUE,
      employee_id INTEGER,
      employee_name TEXT NOT NULL DEFAULT '',
      responsible_person TEXT NOT NULL DEFAULT '',
      business_type_id INTEGER NOT NULL,
      business_type_name TEXT NOT NULL,
      sub_service_key TEXT NOT NULL DEFAULT '',
      sub_service_name TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'THB')),
      received_cents INTEGER NOT NULL CHECK(typeof(received_cents) = 'integer' AND received_cents >= 0),
      rate_units INTEGER CHECK(rate_units IS NULL OR (typeof(rate_units) = 'integer' AND rate_units BETWEEN 0 AND 10000)),
      commission_cents INTEGER CHECK(commission_cents IS NULL OR (typeof(commission_cents) = 'integer' AND commission_cents >= 0)),
      deal_at TEXT,
      month TEXT,
      record_type TEXT NOT NULL DEFAULT '返佣' CHECK(record_type = '返佣'),
      status TEXT NOT NULL CHECK(status IN ('返佣', '待处理')),
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      CHECK(status != '返佣' OR (employee_id IS NOT NULL AND rate_units IS NOT NULL AND rate_units > 0
        AND commission_cents IS NOT NULL AND commission_cents > 0 AND deal_at IS NOT NULL AND month IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS commission_receipt_owners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      finance_id INTEGER NOT NULL,
      order_id TEXT NOT NULL,
      verify_at TEXT NOT NULL,
      responsible_person TEXT NOT NULL,
      captured_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_commission_receipt_owner ON commission_receipt_owners(finance_id, verify_at, id);
    -- 仅观察到账事件，将当时负责人追加到新表。不 UPDATE/DELETE 任何订单或收款。
    CREATE TRIGGER IF NOT EXISTS commission_capture_receipt_insert
    AFTER INSERT ON finances WHEN NEW.type = 'income' AND NEW.status = 'paid'
    BEGIN
      INSERT INTO commission_receipt_owners(finance_id, order_id, verify_at, responsible_person)
      SELECT NEW.id, NEW.order_id, COALESCE(NEW.verify_at, ''), COALESCE(responsible_person, '') FROM orders WHERE id = NEW.order_id;
    END;
    CREATE TRIGGER IF NOT EXISTS commission_capture_receipt_verify
    AFTER UPDATE OF status, verify_at ON finances
    WHEN NEW.type = 'income' AND NEW.status = 'paid'
      AND (OLD.status IS NOT NEW.status OR OLD.verify_at IS NOT NEW.verify_at)
    BEGIN
      INSERT INTO commission_receipt_owners(finance_id, order_id, verify_at, responsible_person)
      SELECT NEW.id, NEW.order_id, COALESCE(NEW.verify_at, ''), COALESCE(responsible_person, '') FROM orders WHERE id = NEW.order_id;
    END;
  `);
}
