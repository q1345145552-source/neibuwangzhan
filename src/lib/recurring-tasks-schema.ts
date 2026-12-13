import type Database from "better-sqlite3";

/** 本模块只创建新表，不修改任何已有业务表或记录。 */
export function ensureRecurringTasksSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recurring_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      thai_content TEXT NOT NULL DEFAULT '',
      frequency TEXT NOT NULL CHECK(frequency IN ('workday','weekly','monthly')),
      weekdays TEXT NOT NULL DEFAULT '[]',
      month_day INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_date TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      request_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recurring_task_assignees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES recurring_tasks(id),
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      joined_date TEXT NOT NULL,
      removed_date TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS recurring_task_assignees_current
      ON recurring_task_assignees(task_id,employee_id) WHERE removed_date IS NULL;
    CREATE TABLE IF NOT EXISTS recurring_task_pauses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES recurring_tasks(id),
      from_date TEXT NOT NULL,
      to_date TEXT CHECK(to_date IS NULL OR to_date>=from_date)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS recurring_task_pauses_current
      ON recurring_task_pauses(task_id) WHERE to_date IS NULL;
    CREATE TABLE IF NOT EXISTS recurring_task_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES recurring_tasks(id),
      from_date TEXT NOT NULL,
      content TEXT NOT NULL,
      thai_content TEXT NOT NULL,
      frequency TEXT NOT NULL CHECK(frequency IN ('workday','weekly','monthly')),
      weekdays TEXT NOT NULL,
      month_day INTEGER
    );
    CREATE INDEX IF NOT EXISTS recurring_task_versions_date ON recurring_task_versions(task_id,from_date,id);
    CREATE TABLE IF NOT EXISTS recurring_task_done (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES recurring_tasks(id),
      employee_id INTEGER NOT NULL REFERENCES employees(id),
      date TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      UNIQUE(task_id,employee_id,date)
    );
  `);
}
