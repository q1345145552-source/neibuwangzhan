import type Database from "better-sqlite3";
import { isWorkday } from "./line-push";
import { isActiveTodayEmployee, type TodayEmployee } from "./boss-today-staff";
import { bangkokDayOfWeek, bangkokLastDayOfMonth, bangkokToday } from "./time";
import { recurringTaskCompletionsInRange } from "./recurring-task-completions";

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

type RecurringPerson = TodayEmployee & { hire_date: string; resignation_date: string };
type TaskVersion = RecurringSchedule & { id: number; task_id: number; from_date: string; content: string; thai_content: string };
/** 快照供同一次统计复用；轮到谁仍统一走 recurringTasksDue。 */
function recurringSnapshot(db: Database.Database) {
  const employees = db.prepare("SELECT id,name,role,status,hire_date,resignation_date FROM employees").all() as RecurringPerson[];
  const tasks = (db.prepare("SELECT id,content,thai_content,frequency,weekdays,month_day,enabled,created_by,created_at,created_date FROM recurring_tasks ORDER BY id").all() as StoredTask[]).map(t => ({ ...t, weekdays: JSON.parse(t.weekdays) as number[] }));
  const versions = (db.prepare("SELECT * FROM recurring_task_versions ORDER BY from_date DESC,id DESC").all() as (Omit<TaskVersion, "weekdays"> & { weekdays: string })[]).map(v => ({ ...v, weekdays: JSON.parse(v.weekdays) as number[] }));
  const assignees = db.prepare("SELECT task_id,employee_id,joined_date,removed_date FROM recurring_task_assignees").all() as { task_id: number; employee_id: number; joined_date: string; removed_date: string | null }[];
  const pauses = db.prepare("SELECT task_id,from_date,to_date FROM recurring_task_pauses").all() as { task_id: number; from_date: string; to_date: string | null }[];
  const leaves = db.prepare("SELECT employee_name,start_date,end_date FROM leave_requests WHERE status IN ('待审批','已通过')").all() as { employee_name: string; start_date: string; end_date: string }[];
  const calendar = new Map<string, boolean>();
  const workday = (day: string) => { if (!calendar.has(day)) calendar.set(day, isWorkday(db, day)); return calendar.get(day)!; };
  return { employees, tasks, versions, assignees, pauses, leaves, workday };
}

/** 算谁的，不是授权函数；调用者必须先处理授权。完成记录不影响“这天应做”的结果。 */
export function recurringTasksDue(db: Database.Database, employee: { id: number }, date: string, snapshot = recurringSnapshot(db)): RecurringTask[] {
  const person = snapshot.employees.find(e => e.id === employee.id);
  if (!person || !isActiveTodayEmployee(person)) return [];
  if (snapshot.leaves.some(l => l.employee_name === person.name && l.start_date <= date && l.end_date >= date)) return [];
  // 不使用当前 enabled 排除历史日期；停用次日起、重新启用当日起的区间决定当天状态。
  return snapshot.tasks.flatMap(task => {
    const version = snapshot.versions.find(v => v.task_id === task.id && v.from_date <= date);
    if (!version || task.created_date > date) return [];
    if (!snapshot.assignees.some(a => a.task_id === task.id && a.employee_id === employee.id && a.joined_date <= date && (a.removed_date === null || a.removed_date > date))) return [];
    if (snapshot.pauses.some(p => p.task_id === task.id && p.from_date <= date && (p.to_date === null || p.to_date > date))) return [];
    const due = { ...task, content: version.content, thai_content: version.thai_content, frequency: version.frequency, weekdays: version.weekdays, month_day: version.month_day };
    return recurringTaskScheduledOn(due, date, snapshot.workday) ? [due] : [];
  });
}

export type RecurringPersonResult = { employee_id: number; name: string; completed_at: string | null };
export type RecurringDayRecord = { date: string; content: string; done: RecurringPersonResult[]; missed: RecurringPersonResult[]; pending: RecurringPersonResult[] };
export type RecurringTaskReport = { task_id: number; today: { due: number; done: number; pending: RecurringPersonResult[] }; missed_7_days: number; records: RecurringDayRecord[] };
const previousDate = (date: string, days = 1) => new Date(Date.parse(date + "T00:00:00Z") - days * 86400000).toISOString().slice(0, 10);

/** 只读现场计算：最近 30 个日历日（含今天）；7 天次数取之前 7 个已过完的日历日。
 * 在职期间的离职员工只用于历史；老板的上个工作日名单再排除当前不在岗人员。
 */
export function recurringTaskReports(db: Database.Database, today = bangkokToday(), from = previousDate(today, 29), to = today): RecurringTaskReport[] {
  const snapshot = recurringSnapshot(db);
  const completions = new Map(recurringTaskCompletionsInRange(db, from, to).map(c => [`${c.task_id}:${c.employee_id}:${c.date}`, c.completed_at]));
  const reports = new Map<number, RecurringTaskReport>(snapshot.tasks.map(t => [t.id, { task_id: t.id, today: { due: 0, done: 0, pending: [] }, missed_7_days: 0, records: [] }]));
  for (let date = from; date <= to && date <= today; date = nextRecurringDate(date)) {
    const dayRows = new Map<number, RecurringDayRecord>();
    for (const person of snapshot.employees) {
      // 离职日期及之前的指派区间提供历史依据；离职当日起不再轮到。
      const historical = date < today && person.status === "离职" && date < (person.resignation_date || today) && (!person.hire_date || date >= person.hire_date);
      const context = historical ? { ...snapshot, employees: snapshot.employees.map(e => e.id === person.id ? { ...e, status: "在职" } : e) } : snapshot;
      for (const task of recurringTasksDue(db, person, date, context)) {
        const row = dayRows.get(task.id) ?? { date, content: task.content, done: [], missed: [], pending: [] };
        const completed_at = completions.get(`${task.id}:${person.id}:${date}`) ?? null;
        const result = { employee_id: person.id, name: person.name, completed_at };
        if (completed_at !== null) row.done.push(result);
        else if (date < today) row.missed.push(result);
        else row.pending.push(result);
        dayRows.set(task.id, row);
      }
    }
    for (const [id, row] of dayRows) {
      const report = reports.get(id)!;
      report.records.unshift(row);
      if (date === today) report.today = { due: row.done.length + row.pending.length, done: row.done.length, pending: row.pending };
      if (date >= previousDate(today, 7) && date < today) report.missed_7_days += row.missed.length;
    }
  }
  return [...reports.values()];
}

/** 供设置页、老板今日和早报共同使用；today 单独传入以确保今天永远不算没做。 */
export function recurringTaskMisses(db: Database.Database, date: string, today = bangkokToday()) {
  const active = new Set((db.prepare("SELECT id,name,role,status FROM employees").all() as TodayEmployee[]).filter(isActiveTodayEmployee).map(e => e.id));
  const reports = recurringTaskReports(db, today, date, date);
  const people = new Map<number, { employee_id: number; name: string; tasks: { task_id: number; content: string }[] }>();
  for (const report of reports) for (const row of report.records) for (const person of row.missed) {
    if (!active.has(person.employee_id)) continue;
    const item = people.get(person.employee_id) ?? { employee_id: person.employee_id, name: person.name, tasks: [] };
    // 使用该日的任务名称，改名不会覆盖历史展示。
    item.tasks.push({ task_id: report.task_id, content: row.content });
    people.set(person.employee_id, item);
  }
  return { has_tasks: reports.length > 0, date, people: [...people.values()], total: [...people.values()].reduce((sum, p) => sum + p.tasks.length, 0) };
}

/** 下班提醒只取今天还没做的数量，不累计历史没做。 */
export function recurringTaskPendingCounts(db: Database.Database, today: string) {
  const counts = new Map<number, number>();
  for (const report of recurringTaskReports(db, today, today, today)) for (const person of report.today.pending) counts.set(person.employee_id, (counts.get(person.employee_id) ?? 0) + 1);
  return counts;
}
