import type Database from "better-sqlite3";
import { bossToday } from "./boss-today";
import { myToday, type MyToday } from "./my-today";

export type TodayEmployee = { id: number; name: string; role: string; status: string };
export type ViewedMyToday = MyToday & { viewing_employee?: { id: number; name: string } };

/** 与 order-reminders.activeStaff 相同：排除离职、停薪留职和空名字；这里只列普通员工。 */
export function isActiveTodayEmployee(employee: TodayEmployee) {
  return employee.role === "employee" && !["离职", "停薪留职"].includes(employee.status) && employee.name !== "";
}

/** 调用方负责管理员授权及只读事务；旧老板聚合保持原样，所有员工复用 myToday。 */
export function bossTodayWithStaff(db: Database.Database, viewer: string, today: string, now = new Date()) {
  const original = bossToday(db, viewer, today, now);
  const employees = (db.prepare("SELECT id, name, role, status FROM employees WHERE role='employee'").all() as TodayEmployee[])
    .filter(isActiveTodayEmployee);
  const staff_today = employees.map(employee => {
    const data = myToday(db, employee, now);
    return { employee_id: employee.id, name: employee.name, ...data.summary, escalated: data.overdue.filter(s => s.escalated).length, other_steps: data.other_steps.length };
  }).sort((a, b) => b.escalated - a.escalated || b.overdue - a.overdue || b.must_do - a.must_do || b.followed - a.followed || a.employee_id - b.employee_id);
  return { ...original, staff_today };
}

export type BossTodayWithStaff = ReturnType<typeof bossTodayWithStaff>;
