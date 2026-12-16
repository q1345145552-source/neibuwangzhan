import type Database from "better-sqlite3";

/** 工作日：周一到周六，扣掉 thai_holidays 里的泰国法定假日（老库没有假日表时只扣周日）。 */
export function isWorkday(db: Pick<Database.Database, "prepare">, date: string): boolean {
  if (new Date(date + "T00:00:00Z").getUTCDay() === 0) return false;
  try { return !db.prepare("SELECT 1 FROM thai_holidays WHERE date=?").get(date); } catch { return true; }
}
