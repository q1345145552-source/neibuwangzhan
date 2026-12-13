import type Database from "better-sqlite3";

/** 撤回只追加事件，保留完成表中每人每天每任务的唯一原始记录。 */
export function ensureRecurringTaskCompletionsSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recurring_task_done_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      done_id INTEGER NOT NULL REFERENCES recurring_task_done(id),
      action TEXT NOT NULL CHECK(action IN ('done','undo')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recurring_task_done_events_latest ON recurring_task_done_events(done_id,id);
  `);
}
