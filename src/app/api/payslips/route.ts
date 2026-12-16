import { NextRequest, NextResponse } from "next/server";
import { getDb, logOperation } from "@/lib/db";
import { verifyAuth, isStaff } from "@/lib/auth";
import { readJson } from "@/lib/req";
import { AUTO_COMMISSION_MONTH, refreshCommissionPayslips } from "@/lib/commission-payslips";
import { computePayslipAutoItems } from "@/lib/payslips";
import { bangkokMonthKey } from "@/lib/time";
import { PAYSLIP_LOCKED_MESSAGE, PAYSLIP_LOCKED_MONTH_MESSAGE, PAYSLIP_LOCKED_STATUS_MESSAGE, isPayslipMonthLocked, logPayslipAmountChanges, payslipLockState } from "@/lib/payslip-lock";

const MONTH_RE = /^\d{4}-\d{2}$/;
// 从这个月起，试用期/待离职/本月离职的员工也生成工资条（第35轮）
const WIDER_ELIGIBILITY_MONTH = "2026-12";

const FIELDS = "id, employee_id, employee_name, month, base_salary, diligence_bonus, skill_allowance, bonus, commission, overtime, merit_income, social_security, late_deduction, personal_leave_deduction, sick_leave_deduction, absence_deduction, demerit_deduction, withholding_tax, status, reject_reason, summary";

// GET /api/payslips?month=YYYY-MM — 管理员看某月全部工资单；?month=all 看全部历史月份；员工看自己的工资单
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (!isStaff(auth)) return NextResponse.json({ error: "仅员工可用" }, { status: 403 });

  const db = getDb();
  const month = new URL(req.url).searchParams.get("month") || "";

  if (month === "all" || !month || month >= AUTO_COMMISSION_MONTH) refreshCommissionPayslips(db, auth.role === "admin" ? undefined : auth.id);

  if (auth.role === "admin") {
    // 管理员列表多带一个 lock_state（open/locked/unlocked），给列表画锁标记；员工看到的内容不变。
    const withLock = (rows: unknown[]) => (rows as { id: number; month: string }[]).map((r) => ({ ...r, lock_state: payslipLockState(db, r) }));
    if (month === "all") {
      const rows = db.prepare(`SELECT ${FIELDS} FROM payslips ORDER BY month DESC, employee_name ASC, id ASC`).all();
      return NextResponse.json(withLock(rows));
    }
    if (!MONTH_RE.test(month)) return NextResponse.json({ error: "月份格式不正确" }, { status: 400 });
    const rows = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE month = ? ORDER BY employee_name ASC, id ASC`).all(month);
    return NextResponse.json(withLock(rows));
  }

  // 员工：只看自己的工资单
  if (month && MONTH_RE.test(month)) {
    const rows = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE employee_id = ? AND month = ? ORDER BY month DESC, id DESC`).all(auth.id, month);
    return NextResponse.json(rows);
  }
  const rows = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE employee_id = ? ORDER BY month DESC, id DESC`).all(auth.id);
  return NextResponse.json(rows);
}

// POST /api/payslips — 自动读收入和扣除；12月起佣金由返佣总账计算，之前月份保留手填佣金。
export async function POST(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });

  const db = getDb();
  const body = await readJson(req);
  const month = String(body?.month || "").trim();
  if (!MONTH_RE.test(month)) return NextResponse.json({ error: "月份格式不正确" }, { status: 400 });

  // 当月还没过完、或未来月份，禁止生成工资单：只能算已经过完的月份
  if (month >= bangkokMonthKey()) {
    return NextResponse.json({ error: "当月还没结束，不能生成工资单，只能生成已过完的月份" }, { status: 400 });
  }
  // 第37轮：11 月及以前的工资条已锁住，重新生成一张都不动（也不补新的）。
  if (isPayslipMonthLocked(month)) return NextResponse.json({ error: PAYSLIP_LOCKED_MONTH_MESSAGE, locked: true }, { status: 423 });

  // 谁出工资条：2026-11 及以前保持原规则（只出在职）；2026-12 起试用期、待离职、离职日期落在本月的也出。
  // 离职状态只看 resignation_date：落在本月才出最后一个月，本月之前或没填离职日期的不出；停薪留职、客户账号、管理员不出。
  // 入职日期在本月之后的都不出。试用期按档案里现在的工资算，不另设试用期工资；月中入职/离职的按在职工作日折算（第36轮）。
  const employees = (month >= WIDER_ELIGIBILITY_MONTH
    ? db.prepare(
      "SELECT id, name, base_salary, diligence_bonus, skill_allowance FROM employees WHERE role = 'employee' AND (hire_date = '' OR hire_date <= ?) AND (status IN ('在职', '试用期', '待离职') OR (status = '离职' AND substr(resignation_date, 1, 7) = ?))"
    ).all(`${month}-31`, month)
    : db.prepare(
      "SELECT id, name, base_salary, diligence_bonus, skill_allowance FROM employees WHERE status = '在职' AND role = 'employee' AND (hire_date = '' OR hire_date <= ?)"
    ).all(`${month}-31`)) as { id: number; name: string; base_salary: number | null; diligence_bonus: number | null; skill_allowance: number | null }[];

  let created = 0;
  db.transaction(() => {
    for (const e of employees) {
      const existing = db.prepare("SELECT id,status FROM payslips WHERE employee_id = ? AND month = ?").get(e.id, month) as { id: number; status: string } | undefined;
      // 新规则也只重算可编辑工资单，不能用重新生成覆盖已进入确认/发放流程的历史金额。
      if (existing && existing.status !== "草稿" && existing.status !== "打回") continue;
      // 2026-12 起月中入职/离职的按在职工作日折算底薪/勤奋奖/技能津贴（第36轮），整月在职的照旧
      const { base, diligence, skill, ded, summary } = computePayslipAutoItems(db, e, month);

      // 功过联动：当月记优点总分×10 = 功过收入；当月记过总分×10 = 功过扣款
      const meritPoints = (db.prepare("SELECT COALESCE(SUM(points), 0) AS total FROM employee_records WHERE employee_id = ? AND type = 'merit' AND substr(created_at, 1, 7) = ?").get(e.id, month) as { total: number }).total;
      const demeritPoints = (db.prepare("SELECT COALESCE(SUM(points), 0) AS total FROM employee_records WHERE employee_id = ? AND type = 'demerit' AND substr(created_at, 1, 7) = ?").get(e.id, month) as { total: number }).total;
      const meritIncome = meritPoints * 10;
      const demeritDeduction = demeritPoints * 10;

      if (existing) {
        // 已存在：刷新自动字段（收入自动项 + 扣除自动项 + 功过 + 考勤汇总），保留手动填写的奖金/佣金/加班费/预扣税
        db.prepare(
          `UPDATE payslips SET employee_name = ?, base_salary = ?, diligence_bonus = ?, skill_allowance = ?, merit_income = ?, social_security = ?, late_deduction = ?, personal_leave_deduction = ?, sick_leave_deduction = ?, absence_deduction = ?, demerit_deduction = ?, summary = ? WHERE employee_id = ? AND month = ?`
        ).run(e.name, base, diligence, skill, meritIncome, ded.social, ded.late, ded.personalLeave, ded.sickLeave, ded.absenceDeduction, demeritDeduction, summary, e.id, month);
      } else {
        db.prepare(
          `INSERT INTO payslips (employee_id, employee_name, month, base_salary, diligence_bonus, skill_allowance, bonus, commission, overtime, merit_income, social_security, late_deduction, personal_leave_deduction, sick_leave_deduction, absence_deduction, demerit_deduction, withholding_tax, summary)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
        ).run(e.id, e.name, month, base, diligence, skill, meritIncome, ded.social, ded.late, ded.personalLeave, ded.sickLeave, ded.absenceDeduction, demeritDeduction, summary);
        created++;
      }
    }
    if (month >= AUTO_COMMISSION_MONTH) refreshCommissionPayslips(db);
  }).immediate();

  logOperation(auth.name, "生成工资单", "payslip", month, `生成 ${created} 张`);

  const payslips = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE month = ? ORDER BY employee_name ASC, id ASC`).all(month);
  return NextResponse.json({ created, payslips });
}

// PATCH /api/payslips — 修改奖金/佣金/加班费/预扣税（仅管理员）
export async function PATCH(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });

  const db = getDb();
  const body = await readJson(req);
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "缺少工资单" }, { status: 400 });

  const existing = db.prepare("SELECT id, month, status FROM payslips WHERE id = ?").get(id) as { id: number; month: string; status: string } | undefined;
  if (!existing) return NextResponse.json({ error: "工资单不存在" }, { status: 404 });
  // 第37轮：11 月及以前的工资条锁住，只有老板解锁中的那一张能改数字（状态不动）。
  if (payslipLockState(db, existing) === "locked") return NextResponse.json({ error: PAYSLIP_LOCKED_MESSAGE, locked: true }, { status: 423 });

  if (existing.month >= AUTO_COMMISSION_MONTH && !["草稿", "打回"].includes(existing.status)) return NextResponse.json({ error: "已锁定的工资单不能修改" }, { status: 400 });
  if (existing.month >= AUTO_COMMISSION_MONTH && body?.commission !== undefined) return NextResponse.json({ error: "佣金由返佣自动计算，不能手动修改" }, { status: 400 });

  const sets: string[] = [];
  const params: unknown[] = [];
  const numFields: [string, string][] = [["bonus", "奖金"], ["commission", "佣金"], ["overtime", "加班费"], ["withholding_tax", "预扣税"]];
  for (const [key, label] of numFields) {
    const v = body?.[key];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return NextResponse.json({ error: `${label}格式不正确` }, { status: 400 });
    sets.push(`${key} = ?`); params.push(n);
  }
  if (sets.length === 0) return NextResponse.json({ error: "无更新字段" }, { status: 400 });

  const result = db.transaction(() => {
    const before = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE id = ?`).get(id) as Record<string, unknown> & { id: number; month: string; employee_name: string } | undefined;
    if (!before) return "missing" as const;
    const lock = payslipLockState(db, before);
    if (lock === "locked") return "locked" as const; // 并发下有人刚锁上
    db.prepare(`UPDATE payslips SET ${sets.join(", ")} WHERE id = ? AND (month < '2026-12' OR status IN ('草稿', '打回'))`).run(...params, id);
    const after = db.prepare(`SELECT ${FIELDS} FROM payslips WHERE id = ?`).get(id) as Record<string, unknown>;
    if (lock === "unlocked") logPayslipAmountChanges(db, before, { id: auth.id, name: auth.name }, before, after);
    return after;
  }).immediate();
  if (result === "missing") return NextResponse.json({ error: "工资单不存在" }, { status: 404 });
  if (result === "locked") return NextResponse.json({ error: PAYSLIP_LOCKED_MESSAGE, locked: true }, { status: 423 });
  return NextResponse.json(result);
}

// DELETE /api/payslips — 删除草稿/打回状态的工资单（仅管理员）
export async function DELETE(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可操作" }, { status: 403 });

  const db = getDb();
  const body = await readJson(req);
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "缺少工资单" }, { status: 400 });

  const existing = db.prepare("SELECT id, month, status FROM payslips WHERE id = ?").get(id) as { id: number; month: string; status: string } | undefined;
  if (!existing) return NextResponse.json({ error: "工资单不存在" }, { status: 404 });
  // 第37轮：11 月及以前的工资条一律不能删（解锁中也不行）。
  if (isPayslipMonthLocked(existing.month)) return NextResponse.json({ error: PAYSLIP_LOCKED_STATUS_MESSAGE, locked: true }, { status: 423 });
  if (existing.status !== "草稿" && existing.status !== "打回") {
    return NextResponse.json({ error: "只有草稿或打回状态的工资单能删除" }, { status: 400 });
  }

  db.prepare("DELETE FROM payslips WHERE id = ?").run(id);
  logOperation(auth.name, "删除工资单", "payslip", String(id), `删除 ${existing.status} 状态工资单`);
  return NextResponse.json({ success: true, id });
}
