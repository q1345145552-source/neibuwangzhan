import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { verifyAuth } from "@/lib/auth";
import { refreshCommissionPayslips } from "@/lib/commission-payslips";
import { buildPayslipBreakdown, lateDeductionLabel } from "@/lib/payslip-breakdown";
import * as XLSX from "xlsx";

const round2 = (n: number) => Math.round(n * 100) / 100;
// Split explanations into physical rows so even readers without wrapped-cell support show all text.
function textLines(text: string, width = 30): string[] {
  const lines: string[] = [];
  let line = "", size = 0;
  for (const char of text) {
    const next = char.codePointAt(0)! > 255 ? 2 : 1;
    if (size + next > width) { lines.push(line); line = ""; size = 0; }
    line += char; size += next;
  }
  if (line) lines.push(line);
  return lines;
}

// GET /api/payslips/export?month=YYYY-MM — 导出某月全部工资单（工资条模板，一人一个 Sheet）
export async function GET(req: NextRequest) {
  const auth = await verifyAuth(req);
  if (!auth) return NextResponse.json({ error: "未登录" }, { status: 401 });
  if (auth.role !== "admin") return NextResponse.json({ error: "仅管理员可导出" }, { status: 403 });

  const month = new URL(req.url).searchParams.get("month") || "";
  if (!/^\d{4}-\d{2}$/.test(month)) return NextResponse.json({ error: "月份格式不正确" }, { status: 400 });

  const db = getDb();
  if (month >= "2026-12") refreshCommissionPayslips(db);
  const rows = db.prepare(
    "SELECT id, employee_id, employee_name, month, base_salary, diligence_bonus, skill_allowance, bonus, commission, overtime, merit_income, social_security, late_deduction, personal_leave_deduction, sick_leave_deduction, absence_deduction, demerit_deduction, withholding_tax, summary FROM payslips WHERE month = ? ORDER BY employee_name ASC, id ASC"
  ).all(month) as any[];

  const wb = XLSX.utils.book_new();
  const usedNames = new Set<string>();

  for (const p of rows) {
    const base = p.base_salary ?? 0;
    const diligence = p.diligence_bonus ?? 0;
    const skill = p.skill_allowance ?? 0;
    const bonus = p.bonus ?? 0;
    const commission = p.commission ?? 0;
    const overtime = p.overtime ?? 0;
    const merit = p.merit_income ?? 0;
    const social = p.social_security ?? 0;
    const late = p.late_deduction ?? 0;
    const personal = p.personal_leave_deduction ?? 0;
    const sick = p.sick_leave_deduction ?? 0;
    const absence = p.absence_deduction ?? 0;
    const demerit = p.demerit_deduction ?? 0;
    const wht = p.withholding_tax ?? 0;

    const income = base + diligence + skill + bonus + commission + overtime + merit;
    const deduct = social + late + personal + sick + absence + demerit + wht;
    const net = income - deduct;

    const aoa: (string | number)[][] = [
      ["工资条"],
      [`员工：${p.employee_name}`],
      [`月份：${p.month}`],
      [],
      ["收入"],
      ["底薪", round2(base)],
      ["勤奋奖", round2(diligence)],
      ["技能津贴", round2(skill)],
      ["奖金", round2(bonus)],
      ["佣金", round2(commission)],
      ["加班费", round2(overtime)],
      ["功过收入", round2(merit)],
      ["收入合计", round2(income)],
      [],
      ["扣除"],
      ["社保", round2(social)],
      [lateDeductionLabel(p.month), round2(late)],
      ["事假及其他请假扣款", round2(personal)],
      ["病假扣款", round2(sick)],
      ["缺勤扣款", round2(absence)],
      ["功过扣款", round2(demerit)],
      ["预扣税", round2(wht)],
      ["扣除合计", round2(deduct)],
      [],
      ["净收入", round2(net)],
    ];

    const breakdown = buildPayslipBreakdown(p);
    aoa.push([], ["计算明细"]);
    for (const line of textLines(breakdown.note)) aoa.push(["说明", line]);
    for (const section of breakdown.sections) {
      aoa.push([section.title], ["项目", "计算依据 / 公式", "金额 (THB)"]);
      for (const line of section.lines) {
        textLines(line.formula).forEach((text, index) => aoa.push([index === 0 ? line.label : "", text, index === 0 ? line.amount ?? "" : ""]));
      }
      aoa.push([]);
    }

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = [{ wch: 24 }, { wch: 34 }, { wch: 14 }];
    ws["!margins"] = { left: 0.25, right: 0.25, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 };
    ws["!rows"] = aoa.map(() => ({ hpt: 22 }));
    for (const address of Object.keys(ws)) {
      if (address.startsWith("!")) continue;
      if (ws[address].t === "n") ws[address].z = "#,##0.00";
      ws[address].s = { alignment: { vertical: "top", wrapText: true } };
    }
    // 标题/员工/月份 三行跨两列合并
    ws["!merges"] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 1 } },
      { s: { r: 1, c: 0 }, e: { r: 1, c: 1 } },
      { s: { r: 2, c: 0 }, e: { r: 2, c: 1 } },
    ];

    // Sheet 名 = 员工名（去非法字符，超长截断，重名加后缀）
    let name = String(p.employee_name || "员工").replace(/[\\/*?:[\]]/g, "").trim() || "员工";
    if (name.length > 31) name = name.slice(0, 31);
    let finalName = name;
    let n = 2;
    while (usedNames.has(finalName)) finalName = `${name}_${n++}`;
    usedNames.add(finalName);

    XLSX.utils.book_append_sheet(wb, ws, finalName);
  }

  // 空月份兜底：避免空工作簿写入报错
  if (rows.length === 0) {
    const ws = XLSX.utils.aoa_to_sheet([["该月份还没有工资单"]]);
    XLSX.utils.book_append_sheet(wb, ws, "无数据");
  }

  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const body = new Uint8Array(buf);

  const filename = `payslips_${month}.xlsx`;
  return new NextResponse(body, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
