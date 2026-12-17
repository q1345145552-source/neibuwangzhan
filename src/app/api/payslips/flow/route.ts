import { NextRequest, NextResponse } from "next/server";
import { getDb, sendNotification, logOperation } from "@/lib/db";
import { verifyAuth, isStaff } from "@/lib/auth";
import { AUTO_COMMISSION_MONTH, lockPayslipCommissions, releasePayslipCommissions, refreshCommissionPayslips } from "@/lib/commission-payslips";
import { readJson } from "@/lib/req";
import { PAYSLIP_LOCKED_STATUS_MESSAGE, canChangePayslipStatus } from "@/lib/payslip-lock";
import { PAYSLIP_REJECTED_TITLE, PAYSLIP_PAID_TITLE } from "@/lib/notification-types";

const FIELDS = "id, employee_id, employee_name, month, base_salary, diligence_bonus, skill_allowance, bonus, commission, overtime, social_security, late_deduction, personal_leave_deduction, sick_leave_deduction, withholding_tax, status, reject_reason, summary";

// POST /api/payslips/flow — 工资单流程流转
// action: send（管理员发给员工）| confirm（员工确认）| reject（员工打回，带意见）| pay（管理员发放）
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });

  const db = getDb();
  const body = await readJson(req);
  const id = Number(body?.id);
  const action = String(body?.action || "").trim();
  const reason = String(body?.reason || "").trim();
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "缺少工资单" }, { status: 400 });

  // 第37轮：10 月及以前的工资条已锁住，发送/确认/打回/发放一律不能改状态（老板解锁中也只能改数字）。
  const lockRef = db.prepare("SELECT month FROM payslips WHERE id = ?").get(id) as { month: string } | undefined;
  if (lockRef && !canChangePayslipStatus(lockRef)) return NextResponse.json({ error: PAYSLIP_LOCKED_STATUS_MESSAGE, locked: true }, { status: 423 });

  // pay 沿用管理员手动确认已实际付款的入口，不对接或执行转账。
  if (action === "pay") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
    return db.transaction(() => {
      const p = db.prepare(`SELECT ${FIELDS}, merit_income, absence_deduction, demerit_deduction FROM payslips WHERE id = ?`).get(id) as Record<string, any> | undefined;
      if (!p) return NextResponse.json({ error: "工资单不存在" }, { status: 404 });
      if (p.status !== "已确认") return NextResponse.json({ error: `当前状态（${p.status}）不能发放` }, { status: 400 });
      if (typeof p.employee_name !== "string" || !p.employee_name.trim()) return NextResponse.json({ error: "工资单员工信息无效" }, { status: 409 });
      const changed = db.prepare("UPDATE payslips SET status = '已发放' WHERE id = ? AND status = '已确认'").run(id);
      if (changed.changes !== 1) return NextResponse.json({ error: "工资单状态已变化，请刷新后重试" }, { status: 409 });
      // 仅汇总已存字段供提醒展示，与员工工资条原口径一致，不重算或写回任何工资金额。
      const income = ["base_salary", "diligence_bonus", "skill_allowance", "bonus", "commission", "overtime", "merit_income"].reduce((sum, field) => sum + (Number(p[field]) || 0), 0);
      const deduction = ["social_security", "late_deduction", "personal_leave_deduction", "sick_leave_deduction", "absence_deduction", "demerit_deduction", "withholding_tax"].reduce((sum, field) => sum + (Number(p[field]) || 0), 0);
      db.prepare("INSERT INTO notifications (type, title, body, recipient, related_id, related_type) VALUES (?, ?, ?, ?, ?, ?)").run(
        "", PAYSLIP_PAID_TITLE, `${auth.name}已确认完成你 ${p.month} 的工资实际付款，工资单已记录为已发放。\n工资单记录金额：收入合计 ${income.toFixed(2)}，扣除合计 ${deduction.toFixed(2)}，净收入 ${(income - deduction).toFixed(2)}。`,
        p.employee_name, String(p.id), "payslip_paid"
      );
      logOperation(auth.name, "发放工资单", "payslip", String(id), p.employee_name);
      return NextResponse.json(db.prepare(`SELECT ${FIELDS} FROM payslips WHERE id = ?`).get(id));
    }).immediate();
  }

  if (action === "reject") return db.transaction(() => {
    const p = db.prepare("SELECT id, employee_name, month, status FROM payslips WHERE id = ?").get(id) as
      { id: number; employee_name: string; month: string; status: string } | undefined;
    if (!p) return NextResponse.json({ error: "工资单不存在" }, { status: 404 });
    if (p.month >= AUTO_COMMISSION_MONTH ? auth.id !== (db.prepare("SELECT employee_id FROM payslips WHERE id = ?").get(id) as { employee_id: number }).employee_id : auth.name !== p.employee_name) return NextResponse.json({ error: "只能打回自己的工资单" }, { status: 403 });
    if (p.status !== "待确认") return NextResponse.json({ error: `当前状态（${p.status}）不能打回` }, { status: 400 });
    if (typeof body?.reason !== "string" || !reason) return NextResponse.json({ error: "请填写修改意见" }, { status: 400 });
    const changed = db.prepare("UPDATE payslips SET status = '打回', reject_reason = ? WHERE id = ? AND status = '待确认'").run(reason, id);
    if (changed.changes !== 1) return NextResponse.json({ error: "工资单状态已变化，请刷新后重试" }, { status: 409 });
    releasePayslipCommissions(db, id, p.month);
    // 与系统“所有管理员”口径一致，不只通知原处理人；按通知使用的姓名身份去重。
    const bosses = db.prepare("SELECT DISTINCT name FROM employees WHERE role = 'admin' AND TRIM(name) <> ''").all() as { name: string }[];
    const insert = db.prepare("INSERT INTO notifications (type, title, body, recipient, related_id, related_type) VALUES (?, ?, ?, ?, ?, ?)");
    for (const boss of bosses) insert.run("", PAYSLIP_REJECTED_TITLE, `${auth.name}打回了 ${p.month} 的工资单。\n员工：${p.employee_name}\n修改意见：${reason}`, boss.name, String(p.id), "payslip_rejected");
    logOperation(auth.name, "打回工资单", "payslip", String(id), reason);
    return NextResponse.json(db.prepare(`SELECT ${FIELDS} FROM payslips WHERE id = ?`).get(id));
  }).immediate();

  const p = db.prepare("SELECT id, employee_name, month, status FROM payslips WHERE id = ?").get(id) as
    { id: number; employee_name: string; month: string; status: string } | undefined;
  if (!p) return NextResponse.json({ error: "工资单不存在" }, { status: 404 });

  if (action === "send") {
    if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });
    if (p.status !== "草稿" && p.status !== "打回") return NextResponse.json({ error: `当前状态（${p.status}）不能发送` }, { status: 400 });
    return db.transaction(() => {
      const current = db.prepare("SELECT status FROM payslips WHERE id = ?").get(id) as { status: string } | undefined;
      if (!current || !["草稿", "打回"].includes(current.status)) return NextResponse.json({ error: "工资单状态已变化，请刷新后重试" }, { status: 409 });
      lockPayslipCommissions(db, id);
      db.prepare("UPDATE payslips SET status = '待确认', reject_reason = '' WHERE id = ?").run(id);
      if (p.month >= AUTO_COMMISSION_MONTH) refreshCommissionPayslips(db);
      sendNotification("payslip", "工资单待确认", `你 ${p.month} 的工资单已生成，请查看并确认`, p.employee_name, String(id), "payslip");
      logOperation(auth.name, "发送工资单", "payslip", String(id), p.employee_name);
      return NextResponse.json(db.prepare(`SELECT ${FIELDS} FROM payslips WHERE id = ?`).get(id));
    }).immediate();
  } else if (action === "confirm") {
    if (p.month >= AUTO_COMMISSION_MONTH ? auth.id !== (db.prepare("SELECT employee_id FROM payslips WHERE id = ?").get(id) as { employee_id: number }).employee_id : auth.name !== p.employee_name) return NextResponse.json({ error: "只能确认自己的工资单" }, { status: 403 });
    if (p.status !== "待确认") return NextResponse.json({ error: `当前状态（${p.status}）不能确认` }, { status: 400 });
    const changed = db.prepare("UPDATE payslips SET status = '已确认' WHERE id = ? AND status = '待确认'").run(id);
    if (changed.changes !== 1) return NextResponse.json({ error: "工资单状态已变化，请刷新后重试" }, { status: 409 });
    logOperation(auth.name, "确认工资单", "payslip", String(id));
  } else {
    return NextResponse.json({ error: "未知操作" }, { status: 400 });
  }

  const row = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE id = ?`).get(id);
  return NextResponse.json(row);
}
