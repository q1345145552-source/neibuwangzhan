import type Database from "better-sqlite3";
import { missingCheckoutDays, type MissingCheckoutDay } from "./payslips";

// 第40轮：判断本体在 src/lib/payslips.ts 的 missingCheckoutDays（工资单和我的今日共用一份）。
export { MISSING_CHECKOUT_FROM, MISSING_CHECKOUT_MONTH, missingCheckoutDays, type MissingCheckoutDay } from "./payslips";

type Db = Pick<Database.Database, "prepare">;

export function addDays(date: string, n: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/**
 * 我的今日用：今天（曼谷）之前、本月和上月、且不早于 2026-12-01 的缺卡日。
 * 某月该员工已经有工资条（payslips 有记录，任何状态）就不再提醒那个月的。今天本身不算（还没过完）。
 */
export function missingCheckoutReminders(db: Db, employee: { id: number; name: string }, today: string): MissingCheckoutDay[] {
  const [y, m] = today.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  const days = missingCheckoutDays(db, employee.name, prev, addDays(today, -1));
  if (!days.length) return [];
  const months = new Set((db.prepare("SELECT month FROM payslips WHERE employee_id = ?").all(employee.id) as { month: string }[]).map(p => p.month));
  return days.filter(d => !months.has(d.date.slice(0, 7)));
}
