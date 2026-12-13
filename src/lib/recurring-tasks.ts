import type Database from "better-sqlite3";
import { isWorkday } from "./line-push";
import { isActiveTodayEmployee, type TodayEmployee } from "./boss-today-staff";
import { bangkokDayOfWeek, bangkokLastDayOfMonth } from "./time";

export type RecurringSchedule = { frequency: "workday" | "weekly" | "monthly"; weekdays: number[]; month_day: number | null };
export type RecurringTask = RecurringSchedule & {
  id: number; content: string; thai_content: string; enabled: number; created_by: string; created_at: string; created_date: string;
};
export type RecurringTaskListItem = RecurringTask & { assignees: { id: number; name: string; status: string; joined_date: string }[] };
type StoredTask = Omit<RecurringTask, "weekdays"> & { weekdays: string };
export const nextRecurringDate = (date: string) => new Date(Date.parse(date + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);

/** 纯函数：工作日日历由调用方提供。月任务允许跨月、跨年顺延。 */
export function recurringTaskScheduledOn(task: RecurringSchedule & { created_date: string }, date: string, workday: (date: string) => boolean): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date + "T00:00:00Z")) || new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date) return false;
  if (date < task.created_date || !workday(date)) return false;
  if (task.frequency === "workday") return true;
  if (task.frequency === "weekly") return task.weekdays.includes(bangkokDayOfWeek(date));
  if (!task.month_day) return false;
  const [startYear, startMonth] = task.created_date.split("-").map(Number);
  const [endYear, endMonth] = date.split("-").map(Number);
  for (let month = startYear * 12 + startMonth - 1; month <= endYear * 12 + endMonth - 1; month++) {
    const year = Math.floor(month / 12), m = month % 12 + 1;
    let due = `${year}-${String(m).padStart(2, "0")}-${String(Math.min(task.month_day, bangkokLastDayOfMonth(year, m))).padStart(2, "0")}`;
    while (due <= date && !workday(due)) due = nextRecurringDate(due);
    if (due === date) return true;
  }
  return false;
}

export function readRecurringTasks(db: Database.Database): RecurringTaskListItem[] {
  const tasks = db.prepare("SELECT id,content,thai_content,frequency,weekdays,month_day,enabled,created_by,created_at,created_date FROM recurring_tasks ORDER BY enabled DESC,created_at DESC,id DESC").all() as StoredTask[];
  const assignees = db.prepare(`SELECT e.id,e.name,e.status,a.joined_date FROM recurring_task_assignees a JOIN employees e ON e.id=a.employee_id WHERE a.task_id=? AND a.removed_date IS NULL ORDER BY e.id`);
  return tasks.map(t => ({ ...t, weekdays: JSON.parse(t.weekdays), assignees: assignees.all(t.id) as RecurringTaskListItem["assignees"] }));
}

/** 算谁的，不是授权函数；调用者必须先处理授权。完成记录不影响“这天应做”的结果。 */
export function recurringTasksDue(db: Database.Database, employee: { id: number }, date: string): RecurringTask[] {
  const person = db.prepare("SELECT id,name,role,status FROM employees WHERE id=?").get(employee.id) as TodayEmployee | undefined;
  if (!person || !isActiveTodayEmployee(person)) return [];
  if (db.prepare("SELECT 1 FROM leave_requests WHERE employee_name=? AND status IN ('待审批','已通过') AND start_date<=? AND end_date>=?").get(person.name, date, date)) return [];
  // 不使用当前 enabled 排除历史日期；停用次日起、重新启用当日起的区间决定当天状态。
  const tasks = db.prepare(`SELECT t.id,v.content,v.thai_content,v.frequency,v.weekdays,v.month_day,t.enabled,t.created_by,t.created_at,t.created_date
    FROM recurring_tasks t JOIN recurring_task_versions v ON v.id=(
      SELECT v2.id FROM recurring_task_versions v2 WHERE v2.task_id=t.id AND v2.from_date<=? ORDER BY v2.from_date DESC,v2.id DESC LIMIT 1)
    WHERE t.created_date<=? AND EXISTS (
      SELECT 1 FROM recurring_task_assignees a WHERE a.task_id=t.id AND a.employee_id=? AND a.joined_date<=? AND (a.removed_date IS NULL OR a.removed_date>?))
    AND NOT EXISTS (SELECT 1 FROM recurring_task_pauses p WHERE p.task_id=t.id AND p.from_date<=? AND (p.to_date IS NULL OR p.to_date>?)) ORDER BY t.id`).all(date, date, employee.id, date, date, date, date) as StoredTask[];
  const calendar = new Map<string, boolean>();
  const workday = (day: string) => { if (!calendar.has(day)) calendar.set(day, isWorkday(db, day)); return calendar.get(day)!; };
  return tasks.map(t => ({ ...t, weekdays: JSON.parse(t.weekdays) as number[] })).filter(t => recurringTaskScheduledOn(t, date, workday));
}
