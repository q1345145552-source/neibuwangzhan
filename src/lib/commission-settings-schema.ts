import type Database from "better-sqlite3";

/** 返佣配置只建新表，不迁移或回填已有业务数据。比例单位 0.01%，汇率单位 0.0001 泰铢。 */
export function ensureCommissionSettingsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commission_rates (
      business_type_id INTEGER NOT NULL,
      sub_service_key TEXT NOT NULL DEFAULT '',
      rate_units INTEGER CHECK(rate_units IS NULL OR (typeof(rate_units) = 'integer' AND rate_units BETWEEN 0 AND 10000)),
      PRIMARY KEY (business_type_id, sub_service_key)
    );
    CREATE TABLE IF NOT EXISTS commission_monthly_rates (
      month TEXT PRIMARY KEY,
      rate_units INTEGER NOT NULL CHECK(typeof(rate_units) = 'integer' AND rate_units > 0 AND rate_units <= 10000000)
    );
    CREATE TABLE IF NOT EXISTS commission_participants (
      employee_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    );
  `);
}
