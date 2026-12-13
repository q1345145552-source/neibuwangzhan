import { NextRequest, NextResponse } from "next/server";
import { verifyAuth } from "@/lib/auth";
import { getDb, logOperation } from "@/lib/db";
import { recurringTasksDue } from "@/lib/recurring-tasks";
import { myToday } from "@/lib/my-today";
import { toThaiDate } from "@/lib/time";

const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });

async function mutate(req: NextRequest, done: boolean) {
  const auth = await verifyAuth(req);
  if (!auth) return bad("未登录", 401);
  if (auth.role !== "employee") return bad("只有员工本人可以完成或撤回固定任务", 403);
  let taskId: number;
  try {
    const body: unknown = await req.json();
    // 明确拒绝员工、日期等额外参数，不允许用请求指定他人或过去/未来。
    if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !("task_id" in body) ||
      !Number.isSafeInteger(body.task_id) || (body.task_id as number) <= 0 || req.nextUrl.search)
      return bad("只能提交有效的任务 id，不能指定员工或日期");
    taskId = body.task_id as number;
  } catch { return bad("请求格式不正确"); }
  const db = getDb();
  try {
    return db.transaction(() => {
      const now = new Date(), today = toThaiDate(now.toISOString()), at = now.toISOString();
      const prior = db.prepare(`SELECT d.id,COALESCE(e.action,'done') action FROM recurring_task_done d
        LEFT JOIN recurring_task_done_events e ON e.id=(SELECT id FROM recurring_task_done_events WHERE done_id=d.id ORDER BY id DESC LIMIT 1)
        WHERE d.task_id=? AND d.employee_id=? AND d.date=?`).get(taskId, auth.id, today) as { id: number; action: "done" | "undo" } | undefined;
      const action = done ? "done" : "undo";
      // 自己今天的回执可幂等重试/撤回，即使老板随后停用或移除了指派。
      if (!(prior && (!done || prior.action === "done")) &&
        !recurringTasksDue(db, auth, today).some(task => task.id === taskId))
        return bad("今天没有轮到你做这条任务", 403);
      if (prior?.action !== action && (done || prior)) {
        const id = prior?.id ?? Number(db.prepare(`INSERT OR IGNORE INTO recurring_task_done(task_id,employee_id,date,completed_at) VALUES (?,?,?,?)`).run(taskId, auth.id, today, at).lastInsertRowid);
        db.prepare("INSERT INTO recurring_task_done_events(done_id,action,created_at) VALUES (?,?,?)").run(id, action, at);
        logOperation(auth.name, done ? "完成固定任务" : "撤回固定任务", "recurring_task", String(taskId), `${today} · employee_id=${auth.id}`);
      }
      return NextResponse.json(myToday(db, auth, now), { headers: { "Cache-Control": "private, no-store" } });
    }).immediate();
  } catch (error) {
    console.error("[recurring-tasks/done] 操作失败", error);
    return bad("操作失败，请重试", 500);
  }
}

export async function POST(req: NextRequest) { return mutate(req, true); }
export async function DELETE(req: NextRequest) { return mutate(req, false); }
