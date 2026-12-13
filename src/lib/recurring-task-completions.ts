import type Database from "better-sqlite3";
import type { RecurringSchedule } from "./recurring-tasks";

export type RecurringCompletion = RecurringSchedule & {
  task_id: number; content: string; thai_content: string; completed_at: string;
};

/** 不按当前派发/启用状态过滤：做完之后改派或停用，也保留当天回执。 */
export function recurringTaskCompletions(db: Database.Database, employeeId: number, date: string): RecurringCompletion[] {
  const rows = db.prepare(`SELECT d.task_id,COALESCE(v.content,t.content) content,
      COALESCE(v.thai_content,t.thai_content) thai_content,COALESCE(v.frequency,t.frequency) frequency,
      COALESCE(v.weekdays,t.weekdays) weekdays,COALESCE(v.month_day,t.month_day) month_day,
      COALESCE(e.created_at,d.completed_at) completed_at
    FROM recurring_task_done d JOIN recurring_tasks t ON t.id=d.task_id
    LEFT JOIN recurring_task_versions v ON v.id=(SELECT id FROM recurring_task_versions
      WHERE task_id=d.task_id AND from_date<=d.date ORDER BY from_date DESC,id DESC LIMIT 1)
    LEFT JOIN recurring_task_done_events e ON e.id=(SELECT id FROM recurring_task_done_events WHERE done_id=d.id ORDER BY id DESC LIMIT 1)
    WHERE d.employee_id=? AND d.date=? AND COALESCE(e.action,'done')='done'
    ORDER BY completed_at,d.task_id`).all(employeeId, date) as (Omit<RecurringCompletion, "weekdays"> & { weekdays: string })[];
  return rows.map(row => ({ ...row, weekdays: JSON.parse(row.weekdays) as number[] }));
}
