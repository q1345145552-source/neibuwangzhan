import type Database from "better-sqlite3";
import type { TokenPayload } from "./auth";
import { currentOrderSteps, STUCK_DAYS } from "./boss-today";
import { parseIssueAssignees } from "./chat-todo-issue-card";
import { isWorkday } from "./line-push";
import { listMySteps } from "./my-steps";
import { orderAccessScope } from "./order-access";
import { orderOwnerNames } from "./order-list-filters";
import { currentStepTimings } from "./step-overdue";
import { currentStepEscalations } from "./step-escalation";
import { parseDbTime } from "./handling-report";
import { toThaiDate } from "./time";
import { pendingWorkReportDates } from "./work-report-sync";
import { recurringTasksDue, type RecurringSchedule } from "./recurring-tasks";
import { recurringTaskCompletions } from "./recurring-task-completions";
import { addDays, missingCheckoutReminders } from "./missing-checkout";

type Employee = Pick<TokenPayload, "id" | "name" | "role">;
type Step = { step_id: number; order_id: string; business: string; customer: string; step: string; href: string };
export type TodayRecurring = RecurringSchedule & { key: string; kind: "recurring"; date: string; task_id: number; content: string; thai_content: string };
/** 第40轮：下班没打卡、还没补卡（批准）的日子。yesterday = 缺卡日正好是昨天；pending = 已提交补卡申请等审批。 */
export type TodayCheckout = { key: string; kind: "checkout"; date: string; href: string; yesterday: boolean; pending: boolean };
export type TodayRequired = { key: string; kind: "attendance" | "report" | "makeup" | "payslip"; date: string; href: string } | TodayCheckout | TodayRecurring;
export type TodayFollowed = { key: string; kind: "todo" | "issue"; content: string; content_zh: string; created_by: string; age_days: number; urgent: boolean; href: string };

/** 只读聚合：employee 是计算对象，不是授权参数。调用方必须先决定允许看谁。 */
export function myToday(db: Database.Database, employee: Employee, now = new Date()) {
  if (employee.role !== "employee" && employee.role !== "admin") throw new Error("仅员工可查看");
  const today = toThaiDate(now.toISOString());
  const me = employee.name.trim().toLowerCase();
  const mine = (names: string | null) => !!me && orderOwnerNames(names).includes(me);
  const scope = orderAccessScope(db, employee);
  const visibleOrders = db.prepare(`SELECT o.id, COALESCE(bt.name,'') business FROM orders o
    LEFT JOIN business_types bt ON bt.id=o.business_type_id
    WHERE ${scope.clause} AND o.status NOT IN ('已完成','客户取消')`).all(...scope.params) as { id: string; business: string }[];
  const visibleIds = new Set(visibleOrders.map(o => o.id));
  const timings = currentStepTimings(db, now, visibleIds);
  const escalatedIds = new Set(currentStepEscalations(db, now, visibleIds).map(s => s.step_id));
  // listMySteps 保留 can_start、负责人兜底的现有口径；对经办人再逐名比较，防止 LIKE 的子串误认。
  const assignees = new Map((db.prepare("SELECT id, assignee FROM order_steps").all() as { id: number; assignee: string | null }[]).map(s => [s.id, s.assignee]));
  const steps = listMySteps(db, employee.name, employee).filter(s => visibleIds.has(s.order_id) && (s.via_owner || mine(assignees.get(s.step_id) ?? null)));
  const stepRow = (s: typeof steps[number]): Step => ({ step_id: s.step_id, order_id: s.order_id, business: s.business_type_name,
    customer: s.customer_name, step: s.step_name, href: `/orders/${encodeURIComponent(s.order_id)}` });
  const businessByOrder = new Map(visibleOrders.map(o => [o.id, o.business]));
  // 超时提醒的现有归属：当前经办人及订单负责人都要跟进。
  const overdue = timings.filter(s => s.overdue && (mine(s.assignee) || mine(s.owner))).map(s => ({
    escalated: escalatedIds.has(s.stepId), step_id: s.stepId, order_id: s.orderId, business: businessByOrder.get(s.orderId) ?? "", customer: s.customer, step: s.stepName,
    href: `/orders/${encodeURIComponent(s.orderId)}`, elapsed_days: s.elapsedDays, expected_days: s.expectedDays!, follow_up: /^(再次)?等待/.test(s.stepName.trim()),
  })).sort((a, b) => (b.elapsed_days - b.expected_days) - (a.elapsed_days - a.expected_days) || a.step_id - b.step_id);
  const overdueIds = new Set(overdue.map(s => s.step_id));
  const idleByOrder = new Map(currentOrderSteps(db, now).map(o => [o.order_id, o.idle_days]));
  const other_steps = steps.filter(s => s.can_start && !overdueIds.has(s.step_id)).map(s => {
    const idle_days = Math.max(0, idleByOrder.get(s.order_id) ?? 0);
    return { ...stepRow(s), idle_days, stale: idle_days >= STUCK_DAYS };
  }).sort((a, b) => b.idle_days - a.idle_days || a.step_id - b.step_id);

  const must_do: TodayRequired[] = [];
  const onLeave = db.prepare("SELECT 1 FROM leave_requests WHERE employee_name=? AND status IN ('待审批','已通过') AND start_date<=? AND end_date>=?").get(employee.name, today, today);
  if (isWorkday(db, today) && !onLeave) {
    if (!db.prepare("SELECT 1 FROM attendance WHERE employee_name=? AND date=? AND COALESCE(check_in,'')<>''").get(employee.name, today))
      must_do.push({ key: "attendance", kind: "attendance", date: today, href: "/internal" });
    if (!db.prepare("SELECT 1 FROM work_reports WHERE employee_name=? AND report_date=? AND status='已提交'").get(employee.name, today))
      must_do.push({ key: "report", kind: "report", date: today, href: "/work-reports" });
  }
  // 第40轮：下班没打卡提醒补卡（2026-12-01 起；补卡批准或该月工资条生成后消失）。按钮进现有补卡申请入口。
  for (const d of missingCheckoutReminders(db, employee, today))
    must_do.push({ key: `checkout:${d.date}`, kind: "checkout", date: d.date, href: "/internal", yesterday: d.date === addDays(today, -1), pending: d.pending });
  const recurring_done = recurringTaskCompletions(db, employee.id, today);
  const completedTaskIds = new Set(recurring_done.map(task => task.task_id));
  for (const task of recurringTasksDue(db, employee, today)) {
    if (!completedTaskIds.has(task.id)) must_do.push({ key: `recurring:${task.id}`, kind: "recurring", date: today,
      task_id: task.id, content: task.content, thai_content: task.thai_content,
      frequency: task.frequency, weekdays: task.weekdays, month_day: task.month_day });
  }
  for (const date of pendingWorkReportDates(db, employee.name, today))
    must_do.push({ key: `makeup:${date}`, kind: "makeup", date, href: "/work-reports" });
  const payslips = db.prepare("SELECT id, month FROM payslips WHERE employee_id=? AND status='待确认' ORDER BY month").all(employee.id) as { id: number; month: string }[];
  for (const p of payslips) must_do.push({ key: `payslip:${p.id}`, kind: "payslip", date: p.month, href: `/internal?payslip=${p.id}` });

  const age = (created: string) => Math.max(0, Math.floor((now.getTime() - (parseDbTime(created)?.getTime() ?? now.getTime())) / 86_400_000));
  const todos = db.prepare(`SELECT id, content, COALESCE(content_zh,'') content_zh, assignee, priority, created_by, created_at
    FROM todos WHERE status='未完成' AND COALESCE(source_type,'')<>'work_report'`).all() as {
      id: number; content: string; content_zh: string; assignee: string; priority: string; created_by: string; created_at: string;
    }[];
  const followed: TodayFollowed[] = todos.filter(t => t.assignee === employee.name && t.created_by.trim().toLowerCase() !== me).map(t => ({
    key: `todo:${t.id}`, kind: "todo", content: t.content, content_zh: t.content_zh, created_by: t.created_by,
    age_days: age(t.created_at), urgent: t.priority === "紧急", href: `/todos?todo=${t.id}`,
  }));
  const issues = db.prepare(`SELECT id, description, COALESCE(description_zh,'') description_zh, assignee, created_by, created_at, priority, ref_type, ref_id
    FROM issue_tickets WHERE status IN ('待处理','处理中')`).all() as {
      id: number; description: string; description_zh: string; assignee: string; created_by: string; created_at: string; priority: string; ref_type: string; ref_id: string;
    }[];
  // 关联订单的工单同样不越过订单可见范围；不把关联单内容或金额带进响应。
  const accessibleIds = new Set((db.prepare(`SELECT o.id FROM orders o WHERE ${scope.clause}`).all(...scope.params) as { id: string }[]).map(o => o.id));
  for (const i of issues.filter(i => parseIssueAssignees(i.assignee).includes(employee.name) && (i.ref_type !== "order" || accessibleIds.has(i.ref_id)))) followed.push({
    key: `issue:${i.id}`, kind: "issue", content: i.description, content_zh: i.description_zh, created_by: i.created_by,
    age_days: age(i.created_at), urgent: i.priority === "urgent", href: `/issues?open=${i.id}`,
  });
  followed.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.age_days - a.age_days || a.key.localeCompare(b.key));

  const certificates = (db.prepare(`SELECT c.id, c.order_id, o.customer_name, o.responsible_person, c.certificate_number, c.expiry_date,
      CAST(julianday(c.expiry_date)-julianday(?) AS INTEGER) days_left
    FROM certificates c JOIN orders o ON o.id=c.order_id
    WHERE ${scope.clause} AND o.status<>'客户取消' AND c.expiry_date>=?
      AND julianday(c.expiry_date)-julianday(?) BETWEEN 0 AND 60
    ORDER BY c.expiry_date, c.id`).all(today, ...scope.params, today, today) as {
      id: number; order_id: string; customer_name: string; responsible_person: string | null; certificate_number: string; expiry_date: string; days_left: number;
    }[]).filter(c => mine(c.responsible_person) && /^\d{4}-\d{2}-\d{2}$/.test(c.expiry_date)).map(c => ({
      id: c.id, order_id: c.order_id, customer: c.customer_name, number: c.certificate_number, expiry_date: c.expiry_date,
      days_left: c.days_left, href: `/orders/${encodeURIComponent(c.order_id)}`,
    }));
  return { today, summary: { overdue: overdue.length, must_do: must_do.length, followed: followed.length }, overdue, must_do, recurring_done, followed, other_steps, certificates };
}
export type MyToday = ReturnType<typeof myToday>;
