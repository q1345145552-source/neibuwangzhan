import type Database from "better-sqlite3";

/** 只追加人工核对事件和处理结果，不改变任何既有表或流水。 */
export function ensureCommissionReceiptReviewSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commission_receipt_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK(sequence > 0),
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'THB')),
      previous_received_cents INTEGER NOT NULL CHECK(typeof(previous_received_cents) = 'integer' AND previous_received_cents >= 0),
      received_cents INTEGER NOT NULL CHECK(typeof(received_cents) = 'integer' AND received_cents >= 0),
      rate_units INTEGER NOT NULL CHECK(typeof(rate_units) = 'integer' AND rate_units BETWEEN 1 AND 10000),
      suggested_cents INTEGER NOT NULL CHECK(typeof(suggested_cents) = 'integer'),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(order_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS commission_receipt_review_resolutions (
      review_id INTEGER PRIMARY KEY REFERENCES commission_receipt_reviews(id),
      request_key TEXT NOT NULL UNIQUE REFERENCES commission_manual_operations(request_key),
      reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}
