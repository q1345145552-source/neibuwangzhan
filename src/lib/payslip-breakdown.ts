import type { PayslipCommissionDetail } from "./commission-payslips";

/** Pure presentation model shared by the detail view and Excel. Never recalculates stored pay. */
export interface BreakdownPayslip {
  base_salary: number; diligence_bonus: number; skill_allowance: number;
  bonus: number | string; commission: number | string; overtime: number | string; merit_income: number;
  social_security: number; late_deduction: number; personal_leave_deduction: number;
  sick_leave_deduction: number; absence_deduction: number; demerit_deduction: number;
  withholding_tax: number | string; summary?: string; month?: string;
}

/** 第39轮：2026-12 起早退并入迟到扣款，工资条这一项显示「迟到早退扣款」；之前的月份保持「迟到扣款」。数据库列仍是 late_deduction。 */
export const LATE_EARLY_LABEL_MONTH = "2026-12";
export function lateDeductionLabel(month: string | undefined | null): string {
  return month && String(month) >= LATE_EARLY_LABEL_MONTH ? "迟到早退扣款" : "迟到扣款";
}
/** 第40轮：summary.missing_checkout（2026-12 起生成/刷新时写入）里的日期；没有或格式不对返回空。 */
export function missingCheckoutDates(summary: unknown): string[] {
  let s: unknown = summary;
  if (typeof s === "string") { try { s = JSON.parse(s || "{}"); } catch { return []; } }
  const list = s && typeof s === "object" ? (s as { missing_checkout?: unknown }).missing_checkout : undefined;
  return Array.isArray(list) ? list.filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) : [];
}
export type BreakdownLine = { label: string; formula: string; amount?: number };
const money = (n: number) => n.toFixed(2);
const round = (n: number) => Math.round(n * 100) / 100;
const quantity = (n: number) => Number(n.toFixed(6)).toString();
// 分钟数展示：保留到 0.1 分钟（计算仍用完整精度）
const minutesText = (n: number) => (Math.round(n * 10) / 10).toString();
const numeric = (v: unknown) => {
  const n = typeof v === "number" || typeof v === "string" ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
};

export function buildPayslipBreakdown(p: BreakdownPayslip) {
  const incomeFields = [["底薪", "base_salary"], ["勤奋奖", "diligence_bonus"], ["技能津贴", "skill_allowance"],
    ["奖金", "bonus"], ["佣金", "commission"], ["加班费", "overtime"], ["功过收入", "merit_income"]] as const;
  const deductionFields = ["social_security", "late_deduction", "personal_leave_deduction", "sick_leave_deduction",
    "absence_deduction", "demerit_deduction", "withholding_tax"] as const;
  const income = round(incomeFields.reduce((s, [, key]) => s + numeric(p[key]), 0));
  const deduction = round(deductionFields.reduce((s, key) => s + numeric(p[key]), 0));
  const net = round(income - deduction);
  let summary: Record<string, any> = {};
  try { const parsed = JSON.parse(p.summary || "{}"); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) summary = parsed; } catch { /* legacy missing snapshot */ }
  const c = summary.calculation;
  const hasSnapshot = c?.version === 1 && ["total_salary", "daily_rate", "hourly_rate", "late_minutes", "expected_days", "absence_days", "leave_days"].every(k => typeof c[k] === "number" && Number.isFinite(c[k]));
  // 第36轮：月中入职/离职按在职工作日折算（只有折算过的工资单才有 proration）
  type ProrationItem = { key: string; label: string; before: unknown; after: unknown };
  const pr = summary.proration as { version?: number; items?: ProrationItem[]; month_workdays: number; employed_workdays: number; ratio: number; employed_from: string; employed_to: string; rounding?: string } | undefined;
  const items: ProrationItem[] = Array.isArray(pr?.items) ? pr.items : [];
  const hasProration = !!pr && pr.version === 1 && Array.isArray(pr.items) && [pr.month_workdays, pr.employed_workdays, pr.ratio].every((n: unknown) => typeof n === "number" && Number.isFinite(n));
  const prorated = new Map<string, { before: number; after: number }>(hasProration ? items.map(i => [i.key, { before: numeric(i.before), after: numeric(i.after) }]) : []);
  const ratioText = hasProration && pr ? `${pr.employed_workdays}/${pr.month_workdays} = ${(pr.ratio * 100).toFixed(2)}%` : "";
  const sections: { title: string; lines: BreakdownLine[] }[] = [];
  if (hasProration && pr) sections.push({ title: "在职折算", lines: [
    { label: "本月工作日", formula: `${pr.month_workdays} 天（周一到周六，扣泰国法定假日）` },
    { label: "在职工作日", formula: `${pr.employed_workdays} 天（${pr.employed_from} 至 ${pr.employed_to}，入职/离职当天算在职）` },
    { label: "折算比例", formula: ratioText },
    ...items.map(i => ({ label: `${i.label}折算`, formula: `折算前 ${money(numeric(i.before))} × ${ratioText} → 折算后 ${money(numeric(i.after))}（${pr.rounding || "四舍五入到整数泰铢"}）`, amount: numeric(i.after) })),
  ] });
  sections.push({ title: "收入明细", lines: [...incomeFields.map(([label, key]) => {
    const item = prorated.get(key);
    return { label, formula: item ? `按在职工作日折算：${money(item.before)} × ${ratioText}` : "工资单金额", amount: numeric(p[key]) };
  }),
    { label: "收入合计", formula: "底薪 + 勤奋奖 + 技能津贴 + 奖金 + 佣金 + 加班费 + 功过收入", amount: income }] });
  if (Array.isArray(summary.commission_details)) {
    const details = summary.commission_details as PayslipCommissionDetail[];
    sections.push({ title: "返佣明细", lines: [
      ...details.map(d => ({ label: `${d.order_id} · ${d.record_type}`,
        formula: `${d.business_type_name}；币种 ${d.currency}；原始金额 ${money(d.commission_cents / 100)}；计入月份 ${d.month}；汇率月份 ${d.exchange_month}；${d.exchange_rate_units === null ? "待设汇率（暂不计入佣金）" : `汇率 ${d.exchange_rate_units / 10000}；换算后 ${money((d.thb_cents ?? 0) / 100)} THB`}`,
        ...(d.thb_cents === null ? {} : { amount: d.thb_cents / 100 }) })),
      { label: "佣金合计", formula: "逐笔换算四舍五入到分后合计；待设汇率的流水暂不计入", amount: numeric(p.commission) },
    ] });
  }
  const totalSalary = numeric(p.base_salary) + numeric(p.diligence_bonus) + numeric(p.skill_allowance);
  sections.push({ title: "计算基准", lines: hasSnapshot ? [
    { label: "总工资", formula: `底薪 + 勤奋奖 + 技能津贴 = ${money(c.total_salary)} 铢` },
    { label: "日薪", formula: `${money(c.total_salary)} ÷ 30 = ${quantity(c.daily_rate)} 铢/天` },
    { label: "时薪", formula: `${quantity(c.daily_rate)} ÷ 8 = ${quantity(c.hourly_rate)} 铢/时` },
    { label: "应出勤天数", formula: typeof c.employment_from === "string" ? `${c.expected_days} 天（只算在职 ${c.employment_from} 至 ${c.employment_to} 的工作日，不在职的日子不算缺勤）` : `${c.expected_days} 天` },
    { label: "实际出勤天数", formula: `${numeric(summary.attendance_days)} 天` },
    { label: "请假天数", formula: `${c.leave_days} 天（含带薪请假）` },
  ] : [
    { label: "基准参考", formula: `本单总工资 ${money(totalSalary)}；按现规则日薪 ${quantity(totalSalary / 30)} 铢，时薪 ${quantity(totalSalary / 30 / 8)} 铢。历史扣款依据未保存，不能据此倒推。` },
    { label: "实际出勤天数", formula: typeof summary.attendance_days === "number" ? `${summary.attendance_days} 天` : "历史未记录" },
    { label: "应出勤及请假天数", formula: "历史计算快照未记录" },
  ] });
  const lines: BreakdownLine[] = [];
  function formulaLine(label: string, formula: string, expected: number, actual: number) {
    lines.push({ label, formula: `${formula} = ${money(round(expected))} 铢`, amount: actual });
    if (round(expected) !== round(actual)) lines.push({ label: `${label}金额差异`, formula: `计算依据得出 ${money(round(expected))} 铢，工资单保存 ${money(actual)} 铢；以工资单金额为准，请核对原记录。` });
  }
  // 社保算法不变：按档案整月底薪算；折算过的工资单用折算前底薪展示公式
  const socialBase = prorated.get("base_salary")?.before ?? numeric(p.base_salary);
  formulaLine("社保", `${prorated.has("base_salary") ? "折算前底薪" : "底薪"} ${money(socialBase)} × 5%`, socialBase * .05, numeric(p.social_security));
  const lateLabel = lateDeductionLabel(p.month);
  const hasEarly = hasSnapshot && typeof c.early_minutes === "number" && Number.isFinite(c.early_minutes);
  if (hasEarly) {
    // 第39轮：迟到 + 早退合计，共用 30 分钟豁免
    const lateMin = c.late_minutes as number, earlyMin = c.early_minutes as number, total = lateMin + earlyMin;
    const earlies = Array.isArray(summary.early_details) ? summary.early_details : [];
    lines.push({ label: "迟到分钟", formula: `本月累计迟到 ${minutesText(lateMin)} 分钟（08:00 后打卡）` },
      { label: "早退分钟", formula: `本月累计早退 ${minutesText(earlyMin)} 分钟（工作日 17:00 前下班打卡；批准请假盖住的时段、非工作日、没有下班打卡的日子不算）` });
    for (const d of earlies) {
      if (!d || typeof d.date !== "string" || typeof d.minutes !== "number") continue;
      const covered = typeof d.leave_minutes === "number" && d.leave_minutes > 0 ? `，其中 ${quantity(d.leave_minutes)} 分钟有批准的请假，不算` : "";
      lines.push({ label: `${d.date} 早退`, formula: `${typeof d.check_out === "string" ? `${d.check_out} 下班打卡` : "下班打卡"}，早退 ${quantity(d.minutes)} 分钟${covered}` });
    }
    lines.push({ label: "迟到早退合计", formula: `迟到 ${minutesText(lateMin)} + 早退 ${minutesText(earlyMin)} = ${minutesText(total)} 分钟` });
    formulaLine(lateLabel, `max(0, ${minutesText(total)} − 30 分钟豁免) = 扣 ${minutesText(Math.max(0, total - 30))} 分钟 × 10`, Math.max(0, total - 30) * 10, numeric(p.late_deduction));
  } else if (hasSnapshot) {
    formulaLine(lateLabel, `累计迟到 ${quantity(c.late_minutes)} 分钟；max(0, ${quantity(c.late_minutes)} − 30 分钟豁免) × 10`, Math.max(0, c.late_minutes - 30) * 10, numeric(p.late_deduction));
  } else lines.push({ label: lateLabel, formula: "历史未保存精确累计分钟及适用规则，展示原工资单金额", amount: numeric(p.late_deduction) });
  const leaves = Array.isArray(summary.leave_details) ? summary.leave_details : [];
  for (const [sick, label, field] of [[false, "事假及其他请假扣款", "personal_leave_deduction"], [true, "病假扣款", "sick_leave_deduction"]] as const) {
    const records = leaves.filter((l: any) => l && (l.type === "病假") === sick);
    let sum = 0;
    let complete = hasSnapshot;
    for (const l of records) {
      if (!hasSnapshot || typeof l.start_date !== "string" || ![l.quantity, l.rate, l.amount].every(n => typeof n === "number" && Number.isFinite(n))) { complete = false; continue; }
      const dates = l.start_date === l.end_date ? l.start_date : `${l.start_date} 至 ${l.end_date}`;
      const paid = l.pay_status === "带薪";
      const formula = paid ? `${quantity(l.quantity)} ${l.unit}（带薪，不扣款）` : `${quantity(l.quantity)} ${l.unit}（不带薪） × ${l.unit === "小时" ? "时薪" : "日薪"} ${quantity(l.rate)} 铢/${l.unit === "小时" ? "时" : "天"}`;
      lines.push({ label: `${dates} ${l.type}`, formula, amount: l.amount });
      sum += l.amount;
    }
    const actual = numeric(p[field]);
    if (complete && round(sum) !== round(actual)) lines.push({ label: `${sick ? "病假" : "事假及其他请假"}尾差/差异`, formula: `逐条金额合计 ${money(round(sum))}；与工资单相差 ${money(round(actual - sum))}（逐项及汇总舍入可能产生尾差，请核对）`, amount: round(actual - sum) });
    lines.push({ label, formula: complete ? (records.length ? "以上逐条扣款合计（按工资单汇总舍入）" : "本月无此类已通过请假") : "历史未保存逐条日期、费率及扣款，展示原工资单金额", amount: actual });
  }
  if (hasSnapshot) formulaLine("缺勤扣款", `缺勤 ${c.absence_days} 天 × 日薪 ${quantity(c.daily_rate)}`, c.absence_days * c.daily_rate, numeric(p.absence_deduction));
  else lines.push({ label: "缺勤扣款", formula: "历史未保存缺勤天数及适用日薪，展示原工资单金额", amount: numeric(p.absence_deduction) });
  lines.push({ label: "功过扣款", formula: "工资单记录金额", amount: numeric(p.demerit_deduction) },
    { label: "预扣税", formula: "手动项，工资单记录金额", amount: numeric(p.withholding_tax) },
    { label: "扣除合计", formula: `社保 + ${lateLabel === "迟到扣款" ? "迟到" : "迟到早退"} + 事假及其他请假 + 病假 + 缺勤 + 功过扣款 + 预扣税`, amount: deduction });
  sections.push({ title: "扣除明细", lines });
  // 第40轮：下班没打卡、没补卡的日子，只标出来由老板决定，不扣钱（不计入任何金额）。
  const missingCheckout = missingCheckoutDates(summary);
  if (missingCheckout.length) sections.push({ title: "下班没打卡（未补卡）", lines: [
    ...missingCheckout.map(date => ({ label: `${date} 下班没打卡`, formula: "上班打了卡、下班没打卡，也没有批准的补卡" })),
    { label: "处理", formula: `共 ${missingCheckout.length} 天；系统不因此扣钱，由老板决定` },
  ] });
  sections.push({ title: "实发", lines: [{ label: "实发工资", formula: `收入合计 ${money(income)} − 扣除合计 ${money(deduction)}`, amount: net }] });
  return { sections, income, deduction, net, note: hasSnapshot ? "金额单位：泰铢。费率展示至6位小数，计算使用完整精度，金额保留2位小数。" : "历史工资单缺少完整计算快照，保留原金额，不按新规则重算；新生成或刷新草稿后会保存完整计算依据。" };
}
