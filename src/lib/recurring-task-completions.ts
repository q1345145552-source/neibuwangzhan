import type Database from "better-sqlite3";
import type { RecurringSchedule } from "./recurring-tasks";

export type RecurringCompletion = RecurringSchedule & {
  task_id: number; content: string; thai_content: string; completed_at: string;
};

/** 不按当前派发/启用状态过滤：做完之后改派或停用，也保留当天回执。 */
export function recurringTaskCompletions(db: Database.Database, employeeId: number, date: string): RecurringCompletion[] {
  return recurringTaskCompletionsInRange(db, date, date, employeeId).map(row => ({ task_id: row.task_id, content: row.content, thai_content: row.thai_content, frequency: row.frequency, weekdays: row.weekdays, month_day: row.month_day, completed_at: row.completed_at }));
}

/** 统计共用同一完成/撤回口径；整段日期一次读取，避免逐人逐天查询。 */
export function recurringTaskCompletionsInRange(db: Database.Database, from: string, to: string, employeeId?: number): (RecurringCompletion & { employee_id: number; date: string })[] {
  const rows = db.prepare(`SELECT d.task_id,COALESCE(v.content,t.content) content,
      COALESCE(v.thai_content,t.thai_content) thai_content,COALESCE(v.frequency,t.frequency) frequency,
      COALESCE(v.weekdays,t.weekdays) weekdays,COALESCE(v.month_day,t.month_day) month_day,
      COALESCE(e.created_at,d.completed_at) completed_at,d.employee_id,d.date
    FROM recurring_task_done d JOIN recurring_tasks t ON t.id=d.task_id
    LEFT JOIN recurring_task_versions v ON v.id=(SELECT id FROM recurring_task_versions
      WHERE task_id=d.task_id AND from_date<=d.date ORDER BY from_date DESC,id DESC LIMIT 1)
    LEFT JOIN recurring_task_done_events e ON e.id=(SELECT id FROM recurring_task_done_events WHERE done_id=d.id ORDER BY id DESC LIMIT 1)
    WHERE d.date>=? AND d.date<=? AND (? IS NULL OR d.employee_id=?) AND COALESCE(e.action,'done')='done'
    ORDER BY completed_at,d.task_id`).all(from, to, employeeId ?? null, employeeId ?? null) as (Omit<RecurringCompletion, "weekdays"> & { weekdays: string; employee_id: number; date: string })[];
  return rows.map(row => ({ ...row, weekdays: JSON.parse(row.weekdays) as number[] }));
}
