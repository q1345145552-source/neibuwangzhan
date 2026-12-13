import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { getDb, logOperation } from "@/lib/db";
import { isActiveTodayEmployee, type TodayEmployee } from "@/lib/boss-today-staff";
import { nextRecurringDate, readRecurringTasks, recurringTaskReports, type RecurringSchedule } from "@/lib/recurring-tasks";
import { bangkokToday, utcNowStr } from "@/lib/time";

class InvalidTask extends Error {}
const bad = (message: string, status = 400) => NextResponse.json({ error: message }, { status });
type TaskInput = RecurringSchedule & { content: string; thai_content: string; employee_ids: number[] };
function parseInput(body: Record<string, unknown>): TaskInput {
  if (typeof body.content !== "string" || !body.content.trim() || [...body.content.trim()].length > 200) throw new InvalidTask("任务内容必填，不能只有空格，最多 200 个字");
  if (body.thai_content !== undefined && (typeof body.thai_content !== "string" || [...body.thai_content.trim()].length > 200)) throw new InvalidTask("泰语说明最多 200 个字");
  if (!Array.isArray(body.employee_ids) || !body.employee_ids.length || body.employee_ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new InvalidTask("请至少选择一位有效员工");
  const employee_ids = [...new Set(body.employee_ids as number[])].sort((a, b) => a - b);
  if (typeof body.frequency !== "string" || !["workday", "weekly", "monthly"].includes(body.frequency)) throw new InvalidTask("请选择有效的频率");
  const frequency = body.frequency as RecurringSchedule["frequency"];
  let weekdays: number[] = [], month_day: number | null = null;
  if (frequency === "weekly") {
    if (!Array.isArray(body.weekdays) || !body.weekdays.length || body.weekdays.some(d => !Number.isInteger(d) || d < 1 || d > 6)) throw new InvalidTask("每周至少选一天，只能选择周一到周六");
    weekdays = [...new Set(body.weekdays as number[])].sort();
  }
  if (frequency === "monthly") {
    if (typeof body.month_day !== "number" || !Number.isInteger(body.month_day) || body.month_day < 1 || body.month_day > 31) throw new InvalidTask("每月日期必须是 1 到 31 的整数");
    month_day = body.month_day;
  }
  return { content: body.content.trim(), thai_content: typeof body.thai_content === "string" ? body.thai_content.trim() : "", employee_ids, frequency, weekdays, month_day };
}

export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return bad("未登录", 401);
  if (auth.role !== "admin") return bad("没有权限，只有管理员可以使用固定任务", 403);
  const db = getDb();
  const employees = (db.prepare("SELECT id,name,role,status FROM employees ORDER BY id").all() as TodayEmployee[]).filter(isActiveTodayEmployee);
  const result = db.transaction(() => {
    const reports = new Map(recurringTaskReports(db).map(report => [report.task_id, report]));
    return { tasks: readRecurringTasks(db).map(task => ({ ...task, report: reports.get(task.id)! })), employees: employees.map(({ id, name }) => ({ id, name })) };
  })();
  return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
}

async function mutate(req: NextRequest, create: boolean) {
  const auth = await verifyAuth(req);
  if (!auth) return bad("未登录", 401);
  if (auth.role !== "admin") return bad("没有权限，只有管理员可以设置固定任务", 403);
  let body: Record<string, unknown>;
  try {
    const data: unknown = await req.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return bad("请求格式不正确");
    body = data as Record<string, unknown>;
  } catch { return bad("请求格式不正确"); }
  const db = getDb();
  try {
    const result = db.transaction(() => {
      const today = bangkokToday(), now = utcNowStr();
      if (!create && (!Number.isSafeInteger(body.id) || (body.id as number) <= 0)) throw new InvalidTask("请选择有效的固定任务");
      const old = create ? undefined : readRecurringTasks(db).find(t => t.id === body.id);
      if (!create && !old) throw new InvalidTask("固定任务不存在");
      if (!create && body.action === "set_enabled") {
        if (typeof body.enabled !== "boolean") throw new InvalidTask("启用状态必须是布尔值");
        if (old!.enabled === Number(body.enabled)) return { id: old!.id };
        db.prepare("UPDATE recurring_tasks SET enabled=? WHERE id=?").run(Number(body.enabled), old!.id);
        if (body.enabled) db.prepare("UPDATE recurring_task_pauses SET to_date=MAX(?,from_date) WHERE task_id=? AND to_date IS NULL").run(today, old!.id);
        else db.prepare("INSERT INTO recurring_task_pauses(task_id,from_date) VALUES (?,?)").run(old!.id, nextRecurringDate(today));
        logOperation(auth.name, body.enabled ? "启用固定任务" : "停用固定任务", "recurring_task", String(old!.id), body.enabled ? "当天起重新启用" : "次日起停用", String(old!.enabled), String(Number(body.enabled)), "enabled");
        return { id: old!.id };
      }
      if (!create && body.action !== "edit") throw new InvalidTask("请选择修改或启停操作");
      const input = parseInput(body), requestJson = JSON.stringify(input);
      if (create) {
        if (typeof body.idempotency_key !== "string" || !body.idempotency_key.trim() || body.idempotency_key.length > 100) throw new InvalidTask("缺少有效的新建请求标识，请刷新后重试");
        const prior = db.prepare("SELECT id,request_json FROM recurring_tasks WHERE idempotency_key=?").get(body.idempotency_key) as { id: number; request_json: string } | undefined;
        if (prior) {
          if (prior.request_json !== requestJson) throw new InvalidTask("请求标识已用于其他内容，请重新新建");
          return { id: prior.id, replayed: true };
        }
      }
      for (const id of input.employee_ids) {
        const employee = db.prepare("SELECT id,name,role,status FROM employees WHERE id=?").get(id) as TodayEmployee | undefined;
        if (!employee) throw new InvalidTask(`员工 ${id} 不存在`);
        if (employee.role !== "employee") throw new InvalidTask(`${employee.name} 是${employee.role === "admin" ? "管理员" : "客户账号"}，只能派给普通员工`);
        if (!isActiveTodayEmployee(employee)) throw new InvalidTask(`${employee.name} 不在岗（${employee.status || "姓名为空"}），不能指派`);
      }
      const values = [input.content, input.thai_content, input.frequency, JSON.stringify(input.weekdays), input.month_day];
      let id: number;
      if (create) {
        id = Number(db.prepare(`INSERT INTO recurring_tasks(content,thai_content,frequency,weekdays,month_day,created_by,created_at,created_date,idempotency_key,request_json) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(...values, auth.name, now, today, body.idempotency_key as string, requestJson).lastInsertRowid);
      } else {
        id = old!.id;
        db.prepare("UPDATE recurring_tasks SET content=?,thai_content=?,frequency=?,weekdays=?,month_day=? WHERE id=?").run(...values, id);
      }
      const previous = old?.assignees.map(e => e.id) ?? [];
      for (const employeeId of previous.filter(e => !input.employee_ids.includes(e))) db.prepare("UPDATE recurring_task_assignees SET removed_date=? WHERE task_id=? AND employee_id=? AND removed_date IS NULL").run(today, id, employeeId);
      for (const employeeId of input.employee_ids.filter(e => !previous.includes(e))) db.prepare("INSERT INTO recurring_task_assignees(task_id,employee_id,joined_date) VALUES (?,?,?)").run(id, employeeId, today);
      db.prepare("INSERT INTO recurring_task_versions(task_id,from_date,content,thai_content,frequency,weekdays,month_day) VALUES (?,?,?,?,?,?,?)").run(id, today, ...values);
      logOperation(auth.name, create ? "新建固定任务" : "修改固定任务", "recurring_task", String(id), input.content, old ? JSON.stringify(old) : "", requestJson);
      return { id };
    }).immediate();
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof InvalidTask) return bad(error.message);
    console.error("[recurring-tasks] 保存失败", error);
    return bad("保存失败，请重试", 500);
  }
}

export async function POST(req: NextRequest) { return mutate(req, true); }
export async function PATCH(req: NextRequest) { return mutate(req, false); }
