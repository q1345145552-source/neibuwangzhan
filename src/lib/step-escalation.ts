import type Database from "better-sqlite3";
import { workDays } from "./handling-report";
import { orderOwnerNames } from "./order-list-filters";
import { orderStepActivitySql } from "./order-step-activity";
import { currentStepTimings, loadHolidays } from "./step-overdue";

export const ESCALATION_WORKDAYS = 3;
export type StepEscalation = {
  order_id: string; step_id: number; customer: string; business: string; step: string;
  assignee: string; nobody: boolean; recipients: string[]; href: string;
  overdue_days: number; idle_days: number; last_activity: string; round_since: string;
};

/** 现场计算，不写业务表。onlyOrderIds 由调用方按已有可见范围提供。
 * 以现有 since/预计天数和闲置动静为准，比较未取整的工作时长。
 * workDays(since, now)-expected >= 3 等价于从超时那一刻满三个工作日，
 * 再要求最后动静至今 >= 3；因此动静发生在超时前也不会提前升级。
 */
export function currentStepEscalations(db: Database.Database, now = new Date(), onlyOrderIds?: Set<string>): StepEscalation[] {
  const timings = currentStepTimings(db, now, onlyOrderIds).filter(t => t.overdue && t.since);
  if (!timings.length) return [];
  const holidays = loadHolidays(db);
  const staff = db.prepare("SELECT name FROM employees WHERE role IN ('admin','employee') AND status NOT IN ('离职','停薪留职') AND TRIM(name)<>''").all() as { name: string }[];
  const active = new Map(staff.map(e => [e.name.trim().toLowerCase(), e.name]));
  const activity = db.prepare(`SELECT ${orderStepActivitySql(true)} activity, COALESCE(bt.name,'') business
    FROM orders o JOIN order_steps s ON s.order_id=o.id
    LEFT JOIN business_types bt ON bt.id=o.business_type_id WHERE s.id=?`);
  const out: StepEscalation[] = [];
  const overdueByStep = new Map<number, number>();
  for (const t of timings) {
    const overdue = workDays(t.since!, now, holidays) - t.expectedDays!;
    if (overdue < ESCALATION_WORKDAYS) continue;
    const row = activity.get(t.stepId) as { activity: number; business: string };
    // SQLite julianday 是浮点数，先还原至整数毫秒，避免整点边界的浮点误差。
    const last = new Date(Math.max(t.since!.getTime(), Math.round((row.activity - 2440587.5) * 86400000)));
    const idle = workDays(last, now, holidays);
    if (idle < ESCALATION_WORKDAYS) continue;
    const recipients = [...new Set([...orderOwnerNames(t.assignee), ...orderOwnerNames(t.owner)]
      .map(n => active.get(n)).filter((n): n is string => !!n))];
    overdueByStep.set(t.stepId, overdue);
    out.push({ order_id: t.orderId, step_id: t.stepId, customer: t.customer, business: row.business, step: t.stepName,
      assignee: t.assignee || t.owner || "没人接手", nobody: !recipients.length, recipients,
      href: `/orders/${encodeURIComponent(t.orderId)}`, overdue_days: Math.round(overdue * 10) / 10,
      idle_days: Math.round(idle * 10) / 10, last_activity: last.toISOString(), round_since: t.since!.toISOString() });
  }
  return out.sort((a, b) => overdueByStep.get(b.step_id)! - overdueByStep.get(a.step_id)! || a.step_id - b.step_id);
}
