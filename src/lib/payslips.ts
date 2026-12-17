import { refreshCommissionPayslips } from "./commission-payslips";
import { isPayslipMonthLocked } from "./payslip-lock";
/**
 * 工资单自动项计算与刷新的共享逻辑。
 * 生成工资单（POST /api/payslips）和工资设置保存后的草稿工资单自动刷新都复用这里，
 * 保证「自动项怎么算」只有一份代码，不会两边算出来不一致。
 */
import type { getDb } from "@/lib/db";
import { isWorkday } from "./workday";

type Db = ReturnType<typeof getDb>;

const round2 = (n: number) => Math.round(n * 100) / 100;

// 曼谷时间 08:00 后打卡算迟到，返回迟到的分钟数（浮点）
function lateMinutesFromUtc(utcStr: string): number {
  const m = (utcStr || "").match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return 0;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, s);
  const bkk = new Date(utcMs + 7 * 3600 * 1000);
  const bkkMinutes = bkk.getUTCHours() * 60 + bkk.getUTCMinutes() + bkk.getUTCSeconds() / 60;
  const late = bkkMinutes - 8 * 60;
  return late > 0 ? late : 0;
}

// HH:MM 之间的小时数（跨天自动加 24h）
function hoursBetween(start: string, end: string): number {
  const [sh, sm] = (start || "09:00").split(":").map(Number);
  const [eh, em] = (end || "17:00").split(":").map(Number);
  let mins = (eh * 60 + em) - (sh * 60 + sm);
  if (mins < 0) mins += 24 * 60;
  return mins / 60;
}

// 两个日期之间的天数（含头尾）
function daysBetween(start: string, end: string): number {
  const s = new Date(`${start}T00:00:00Z`).getTime();
  const e = new Date(`${end}T00:00:00Z`).getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) return 1;
  return Math.round((e - s) / 86400000) + 1;
}

function parseImages(imagesJson: string): string[] {
  try {
    const arr = JSON.parse(imagesJson || "[]");
    return Array.isArray(arr) ? arr.filter((x: unknown) => x && String(x).trim()) : [];
  } catch {
    return [];
  }
}

// 法定假日额度（每月固定天数，用于算应出勤）
const HOLIDAY_QUOTA: Record<number, number> = {
  1: 1, 2: 1, 3: 0, 4: 3, 5: 2, 6: 0, 7: 2, 8: 1, 9: 0, 10: 1, 11: 0, 12: 1,
};

// 当月天数（YYYY-MM → 该月有多少天）
function daysInMonth(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// 当月周日（单休日）的天数
function sundayCount(month: string): number {
  const [y, m] = month.split("-").map(Number);
  const total = new Date(Date.UTC(y, m, 0)).getUTCDate();
  let count = 0;
  for (let d = 1; d <= total; d++) {
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0) count++;
  }
  return count;
}

// 应出勤天数 = 当月天数 - 周日数 - 法定假日额度
export function expectedAttendanceDays(month: string): number {
  const monthNumber = Number(month.split("-")[1]);
  return daysInMonth(month) - sundayCount(month) - (HOLIDAY_QUOTA[monthNumber] ?? 0);
}

// ── 月中入职/离职按在职工作日折算（第36轮，老板定）─────────────────────────────
// 从 2026-12 的工资起：底薪、勤奋奖、技能津贴 × 本月在职工作日 ÷ 本月全部工作日，四舍五入到整数泰铢。
// 工作日沿用系统现有算法 isWorkday（周一到周六，扣 thai_holidays）。入职当天、离职当天都算在职。
// 不在职的日子不算出勤、不算缺勤、不算请假、不算迟到。整月在职的人完全不走这里，金额和以前一样。
export const PRORATE_MONTH = "2026-12";

export interface EmploymentWindow {
  from: string;            // 本月在职第一天（含）
  to: string;              // 本月在职最后一天（含）
  month_workdays: number;  // 本月全部工作日
  employed_workdays: number; // 本月在职期间的工作日
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function nextDate(date: string): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/** from～to（含头尾）之间的工作日数，逐天用系统的 isWorkday 判断。 */
export function countWorkdays(db: Db, from: string, to: string): number {
  let n = 0;
  for (let d = from; d <= to; d = nextDate(d)) if (isWorkday(db, d)) n++;
  return n;
}

/**
 * 本月在职区间。2026-11 及以前、或整月在职，返回 null（不折算，一切照旧）。
 * 入职日期晚于 1 号 → 从入职当天起算；离职日期落在本月且早于月底 → 算到离职当天。
 * 离职日期早于本月（脏数据）按没填处理，不折成 0。
 */
export function employmentWindow(db: Db, employeeId: number, month: string): EmploymentWindow | null {
  if (month < PRORATE_MONTH) return null;
  const row = db.prepare("SELECT hire_date, resignation_date FROM employees WHERE id = ?").get(employeeId) as
    { hire_date: string | null; resignation_date: string | null } | undefined;
  if (!row) return null;
  const monthFrom = `${month}-01`;
  const monthTo = `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
  const hire = DATE_RE.test(row.hire_date || "") ? row.hire_date! : "";
  const resign = DATE_RE.test(row.resignation_date || "") ? row.resignation_date! : "";
  const from = hire && hire > monthFrom ? hire : monthFrom;
  const to = resign && resign >= monthFrom && resign < monthTo ? resign : monthTo;
  if (from === monthFrom && to === monthTo) return null;
  return { from, to, month_workdays: countWorkdays(db, monthFrom, monthTo), employed_workdays: from <= to ? countWorkdays(db, from, to) : 0 };
}

/** 按员工姓名找在职区间（考勤导出只有姓名）。同名取最早建档的那位。 */
export function employmentWindowByName(db: Db, name: string, month: string): EmploymentWindow | null {
  if (month < PRORATE_MONTH) return null;
  const row = db.prepare("SELECT id FROM employees WHERE name = ? ORDER BY id LIMIT 1").get(name) as { id: number } | undefined;
  return row ? employmentWindow(db, row.id, month) : null;
}

/** 折算一项金额：整月金额 × 在职工作日 ÷ 本月工作日，四舍五入到整数泰铢。 */
export function prorateAmount(full: number, w: EmploymentWindow): number {
  if (w.month_workdays <= 0) return full;
  return Math.round((full * w.employed_workdays) / w.month_workdays);
}

// ── 早退并入迟到扣款（第39轮，老板定）──────────────────────────────────────────
// 从 2026-12 的工资起：工作日下班打卡早于曼谷 17:00，早了多少分钟记多少早退分钟；
// 当月迟到分钟 + 早退分钟合在一起，共用前 30 分钟豁免，超出每分钟扣 10 泰铢（工资条显示「迟到早退扣款」）。
// 不算早退：非工作日（isWorkday）、没有下班打卡、17:00 整或之后、不在职的日子、批准的请假盖住的那段。
// 请假只盖住 [下班打卡, 17:00] 的一部分时，只算没盖住的分钟。2026-11 及以前完全不走这里。
export const EARLY_LEAVE_MONTH = "2026-12";
export const LATE_EARLY_EXEMPT_MINUTES = 30;
export const LATE_EARLY_RATE_PER_MINUTE = 10;

export interface LateDay { date: string; minutes: number; exact_minutes: number }
export interface EarlyDay { date: string; check_out: string; minutes: number; exact_minutes: number; leave_minutes: number }

const UTC_TS_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** 迟到早退合计扣款：max(0, 迟到 + 早退 − 30) × 10，保留 2 位。迟到的算法、豁免、单价都不变。 */
export function lateEarlyDeduction(lateMinutes: number, earlyMinutes: number): number {
  return round2(Math.max(0, lateMinutes + earlyMinutes - LATE_EARLY_EXEMPT_MINUTES) * LATE_EARLY_RATE_PER_MINUTE);
}

/** HH:MM → 当天第几分钟；空或格式不对返回 fallback。 */
function clockMinutes(hhmm: string | null | undefined, fallback: number): number {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : fallback;
}

/** 这条已批准请假在 date 这一天盖住的时段（曼谷时间，当天第几分钟）。全天 = [0, 1440]。 */
function leaveIntervalOn(l: { start_date: string; end_date: string; start_time: string; end_time: string }, date: string): [number, number] | null {
  if (date < l.start_date || date > l.end_date) return null;
  const from = date === l.start_date ? clockMinutes(l.start_time, 0) : 0;
  let to = date === l.end_date ? clockMinutes(l.end_time, 24 * 60) : 24 * 60;
  if (to <= from) to = 24 * 60; // 结束不晚于开始（脏数据/跨夜）按盖到当天结束
  return [from, to];
}

/** [start, end] 里没被 intervals 盖住的分钟数。 */
function uncoveredMinutes(start: number, end: number, intervals: [number, number][]): number {
  const parts = intervals.map(([a, b]) => [Math.max(a, start), Math.min(b, end)] as [number, number]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let covered = 0, cursor = start;
  for (const [a, b] of parts) {
    if (b <= cursor) continue;
    covered += b - Math.max(a, cursor);
    cursor = b;
  }
  return end - start - covered;
}

/**
 * 迟到明细：和工资条原来的迟到算法完全一样（08:00 后的分钟、排除「请假」类型的考勤行、只看在职区间）。
 * 工资条和 2026-12 起的考勤汇总共用。
 */
export function lateMinutesForMonth(db: Db, name: string, month: string, employment: EmploymentWindow | null) {
  const allRows = db.prepare(
    "SELECT date, check_in FROM attendance WHERE employee_name = ? AND date LIKE ? AND check_in != '' AND type != '请假' ORDER BY date"
  ).all(name, `${month}%`) as { date: string; check_in: string }[];
  const rows = employment ? allRows.filter(a => a.date >= employment.from && a.date <= employment.to) : allRows;
  let total = 0;
  const days: LateDay[] = [];
  for (const a of rows) {
    const minutes = lateMinutesFromUtc(a.check_in);
    if (minutes > 0) {
      total += minutes;
      days.push({ date: a.date, minutes: round1(minutes), exact_minutes: minutes });
    }
  }
  return { total, days, attendanceDays: rows.length };
}

/**
 * 早退明细（2026-12 起）：工资条和考勤汇总共用同一套口径。
 * 下班打卡存的是 UTC，和考勤日期当天曼谷 17:00 比；早退 = [下班打卡, 17:00] 里没被已批准请假盖住的分钟。
 */
export function earlyLeaveForMonth(db: Db, name: string, month: string, employment: EmploymentWindow | null) {
  const days: EarlyDay[] = [];
  let total = 0;
  if (month < EARLY_LEAVE_MONTH) return { total, days };
  const monthFrom = employment ? employment.from : `${month}-01`;
  const monthTo = employment ? employment.to : `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
  if (monthFrom > monthTo) return { total, days };
  const rows = db.prepare(
    "SELECT date, check_out FROM attendance WHERE employee_name = ? AND date >= ? AND date <= ? AND check_out IS NOT NULL AND check_out != '' ORDER BY date"
  ).all(name, monthFrom, monthTo) as { date: string; check_out: string }[];
  if (rows.length === 0) return { total, days };
  const leaves = db.prepare(
    "SELECT start_date, end_date, COALESCE(start_time,'') start_time, COALESCE(end_time,'') end_time FROM leave_requests WHERE employee_name = ? AND status = '已通过' AND start_date <= ? AND end_date >= ?"
  ).all(name, monthTo, monthFrom) as { start_date: string; end_date: string; start_time: string; end_time: string }[];
  for (const a of rows) {
    if (!isWorkday(db, a.date)) continue;
    const m = a.check_out.match(UTC_TS_RE);
    const d = a.date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m || !d) continue;
    const [y, mo, day, h, mi, s] = m.slice(1).map(Number);
    const outMs = Date.UTC(y, mo - 1, day, h, mi, s);
    const dayStartMs = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), -7, 0, 0); // 考勤日期曼谷 00:00
    const outMinute = (outMs - dayStartMs) / 60000; // 曼谷当天第几分钟（含秒）
    const offMinute = 17 * 60;
    if (!(outMinute < offMinute)) continue; // 17:00 整或之后不算
    const start = Math.max(0, outMinute);
    const intervals = leaves.map(l => leaveIntervalOn(l, a.date)).filter((x): x is [number, number] => !!x);
    const exact = uncoveredMinutes(start, offMinute, intervals);
    if (exact <= 0) continue;
    const bkk = new Date(outMs + 7 * 3600 * 1000);
    total += exact;
    days.push({
      date: a.date,
      check_out: `${String(bkk.getUTCHours()).padStart(2, "0")}:${String(bkk.getUTCMinutes()).padStart(2, "0")}`,
      minutes: round1(exact),
      exact_minutes: exact,
      leave_minutes: round1(offMinute - start - exact),
    });
  }
  return { total, days };
}

// ── 下班没打卡提醒补卡（第40轮）────────────────────────────────────────────────
/**
 * 第40轮：下班没打卡提醒补卡（老板定：不扣钱，只提醒、在工资条草稿上标出来）。
 * 放在这里（只依赖 ./workday）是为了工资单和我的今日共用一份判断；我的今日的提醒范围在 src/lib/missing-checkout.ts。
 * 只从 2026-12-01 起算，11 月及以前完全不受影响。
 *
 * 「下班没打卡、没补卡」的一天 =
 *   工作日（isWorkday：周一到周六，扣 thai_holidays）
 *   且有上班打卡（check_in 非空，type 不是「请假」）、下班打卡为空
 *   且当天没有已批准的全天假（覆盖整天，或至少盖住 09:00～17:00）
 *   且当天没有已批准（已通过）的补卡申请。
 * 注：现有补卡审批在已有上班打卡时不会改写考勤（不写 check_out），所以「补卡批准」以 attendance_requests 里
 * 该员工该日期有一条「已通过」为准；不改补卡申请/审批流程。待审批的照样算没补（只在提醒里注明已提交）。
 */
export const MISSING_CHECKOUT_FROM = "2026-12-01";
export const MISSING_CHECKOUT_MONTH = "2026-12";

export type MissingCheckoutDay = { date: string; pending: boolean };

/** 这条已批准请假是否盖住 date 整个工作日（至少 09:00～17:00，与请假默认时段一致）；时段算法同早退的 leaveIntervalOn。 */
function coversWholeDay(l: { start_date: string; end_date: string; start_time: string; end_time: string }, date: string): boolean {
  const iv = leaveIntervalOn(l, date);
  return !!iv && iv[0] <= 9 * 60 && iv[1] >= 17 * 60;
}

/** from～to（含头尾，都会被夹到 2026-12-01 之后）之间下班没打卡且没补卡的日子。 */
export function missingCheckoutDays(db: Pick<Db, "prepare">, name: string, from: string, to: string): MissingCheckoutDay[] {
  const start = from < MISSING_CHECKOUT_FROM ? MISSING_CHECKOUT_FROM : from;
  if (!name || start > to) return [];
  const rows = db.prepare(`SELECT DISTINCT date FROM attendance WHERE employee_name = ? AND date >= ? AND date <= ?
      AND COALESCE(check_in,'') <> '' AND COALESCE(check_out,'') = '' AND COALESCE(type,'') <> '请假'
      AND date NOT IN (SELECT date FROM attendance WHERE employee_name = ? AND date >= ? AND date <= ? AND COALESCE(check_out,'') <> '')
    ORDER BY date`).all(name, start, to, name, start, to) as { date: string }[];
  if (!rows.length) return [];
  const leaves = db.prepare(`SELECT start_date, end_date, COALESCE(start_time,'') start_time, COALESCE(end_time,'') end_time
    FROM leave_requests WHERE employee_name = ? AND status = '已通过' AND start_date <= ? AND end_date >= ?`).all(name, to, start) as
    { start_date: string; end_date: string; start_time: string; end_time: string }[];
  let requests: { date: string; status: string }[] = [];
  // 老库/精简测试库没有补卡申请表时按「没有补卡申请」处理（同 isWorkday 对假日表的处理）。
  try { requests = db.prepare(`SELECT date, status FROM attendance_requests WHERE employee_name = ? AND date >= ? AND date <= ?`).all(name, start, to) as typeof requests; } catch { requests = []; }
  const approved = new Set(requests.filter(r => r.status === "已通过").map(r => r.date));
  const pending = new Set(requests.filter(r => r.status === "待审批").map(r => r.date));
  return rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date) && isWorkday(db, r.date) && !approved.has(r.date)
    && !leaves.some(l => coversWholeDay(l, r.date))).map(r => ({ date: r.date, pending: pending.has(r.date) }));
}

// 计算某员工某月的扣除：社保 / 迟到 / 事假 / 病假 / 缺勤；同时返回考勤汇总明细（出勤天数/迟到明细/请假明细）
// employment 不为空（2026-12 起月中入职/离职）时，只看在职区间内的打卡和请假，应出勤 = 在职工作日。
export function computeDeductions(db: Db, name: string, month: string, totalSalary: number, employment: EmploymentWindow | null = null) {
  const base = (db.prepare("SELECT base_salary FROM employees WHERE name = ?").get(name) as { base_salary: number | null } | undefined)?.base_salary ?? 0;

  // 社保 = 底薪 * 5%
  const social = round2(base * 0.05);

  // 迟到：08:00 后的分钟数按月累计，前 30 分钟豁免，只扣超出部分。
  const lateResult = lateMinutesForMonth(db, name, month, employment);
  const lateMinutes = lateResult.total;
  const lateDetails: { date: string; minutes: number }[] = lateResult.days.map(d => ({ date: d.date, minutes: d.minutes }));
  // 第39轮：2026-12 起早退分钟并入，和迟到共用 30 分钟豁免；2026-11 及以前只算迟到（原样）。
  const withEarly = month >= EARLY_LEAVE_MONTH;
  const early = withEarly ? earlyLeaveForMonth(db, name, month, employment) : null;
  const earlyMinutes = early ? early.total : 0;
  const earlyDetails = early ? early.days.map(d => ({ date: d.date, check_out: d.check_out, minutes: d.minutes, leave_minutes: d.leave_minutes })) : [];
  const late = withEarly ? lateEarlyDeduction(lateMinutes, earlyMinutes) : round2(Math.max(0, lateMinutes - 30) * 10);
  const attendanceDays = lateResult.attendanceDays;
  const dailyRate = totalSalary / 30;
  const hourlyRate = dailyRate / 8;

  // 所有已通过请假按本月交集计天；带薪同样记入请假天数，避免再被算成缺勤。
  let personalLeave = 0;
  let sickLeave = 0;
  // 折算时请假也只算在职区间内的部分
  const monthFrom = employment ? employment.from : `${month}-01`;
  const monthTo = employment ? employment.to : `${month}-${String(daysInMonth(month)).padStart(2, "0")}`;
  const leaveDetails: { type: string; days: number; hours: number; has_certificate: boolean; review_status: string; pay_status: string; images: string[]; start_date: string; end_date: string; quantity: number; unit: string; rate: number; amount: number }[] = [];
  const leaveRows = (monthFrom > monthTo ? [] : db.prepare(
    "SELECT id, leave_type, start_date, end_date, start_time, end_time, images, COALESCE(pay_status,'不带薪') pay_status FROM leave_requests WHERE employee_name = ? AND status = '已通过' AND start_date <= ? AND end_date >= ? ORDER BY start_date"
  ).all(name, monthTo, monthFrom)) as { id: number; leave_type: string; start_date: string; end_date: string; start_time: string; end_time: string; images: string; pay_status: string }[];
  for (const l of leaveRows) {
    const first = l.start_date < monthFrom ? monthFrom : l.start_date;
    const days = daysBetween(first, l.end_date > monthTo ? monthTo : l.end_date);
    const singleDay = l.start_date === l.end_date;
    const hours = singleDay ? hoursBetween(l.start_time, l.end_time) : days * 8;
    const images = parseImages(l.images);
    // 病假证明只用于留档展示，核查结果不再参与扣款判断。
    const proof = l.leave_type === "病假"
      ? (db.prepare("SELECT review_status FROM leave_medical_proofs WHERE leave_id = ?").get(l.id) as { review_status: string } | undefined)
      : undefined;
    const reviewStatus = proof?.review_status || "";
    const hourly = l.leave_type === "事假" && singleDay && hours <= 5;
    const quantity = hourly ? hours : days;
    const rate = hourly ? hourlyRate : dailyRate;
    leaveDetails.push({
      type: l.leave_type,
      days,
      hours: Math.round(hours * 10) / 10,
      has_certificate: l.leave_type === "病假" && reviewStatus === "已通过",
      review_status: reviewStatus,
      pay_status: l.pay_status === "带薪" ? "带薪" : "不带薪",
      images,
      start_date: first,
      end_date: l.end_date > monthTo ? monthTo : l.end_date,
      quantity,
      unit: hourly ? "小时" : "天",
      rate,
      amount: l.pay_status === "带薪" ? 0 : round2(quantity * rate),
    });
    if (l.pay_status === "带薪") continue;
    if (l.leave_type !== "病假") {
      if (l.leave_type === "事假" && singleDay) {
        // 单日不超过 5 小时按个人时薪扣；超过 5 小时或跨天按日薪扣。
        personalLeave += hours <= 5 ? hours * hourlyRate : dailyRate;
      } else {
        personalLeave += days * dailyRate;
      }
    } else {
      sickLeave += days * dailyRate;
    }
  }
  personalLeave = round2(personalLeave);
  sickLeave = round2(sickLeave);

  // 缺勤 = 应出勤 - 实际出勤 - 请假天数；负数按 0
  // 缺勤扣款与请假日薪统一使用总工资 / 30。
  // 折算的人：应出勤 = 在职期间的工作日（不在职的日子不算缺勤）
  const expectedDays = employment ? employment.employed_workdays : expectedAttendanceDays(month);
  const leaveDays = leaveDetails.reduce((s, l) => s + l.days, 0);
  const absenceDays = Math.max(0, expectedDays - attendanceDays - leaveDays);
  const absenceDeduction = round2(absenceDays * dailyRate);

  // 保存当次计算依据；查看/导出不重新读取后来变动的考勤或工资设置。
  const calculation = { version: 1, total_salary: totalSalary, daily_rate: dailyRate, hourly_rate: hourlyRate,
    late_minutes: lateMinutes, expected_days: expectedDays, absence_days: absenceDays, leave_days: leaveDays,
    social, late, personal_leave: personalLeave, sick_leave: sickLeave, absence: absenceDeduction,
    ...(employment ? { employment_from: employment.from, employment_to: employment.to } : {}),
    ...(withEarly ? { early_minutes: earlyMinutes, late_early_minutes: lateMinutes + earlyMinutes, late_early_rule: "迟到早退合计，前30分钟豁免，超出每分钟10铢" } : {}) };
  return { social, late, personalLeave, sickLeave, absenceDeduction, expectedDays, absenceDays, attendanceDays, lateDetails, leaveDetails, calculation,
    ...(withEarly ? { earlyDetails } : {}) };
}

type SalaryEmployee = { id: number; name: string; base_salary: number | null; diligence_bonus: number | null; skill_allowance: number | null };

/**
 * 某员工某月工资单的自动项：底薪/勤奋奖/技能津贴（必要时折算）+ 扣除 + summary。
 * 生成（POST）和工资设置后的草稿刷新共用。扣除里的日薪/时薪、社保仍按档案里的整月工资算（算法不变）。
 */
export function computePayslipAutoItems(db: Db, e: SalaryEmployee, month: string) {
  const fullBase = e.base_salary ?? 0;
  const fullDiligence = e.diligence_bonus ?? 0;
  const fullSkill = e.skill_allowance ?? 0;
  const totalSalary = fullBase + fullDiligence + fullSkill; // 用于事假/病假/缺勤按天扣
  const employment = employmentWindow(db, e.id, month);
  const ded = computeDeductions(db, e.name, month, totalSalary, employment);
  const base = employment ? prorateAmount(fullBase, employment) : fullBase;
  const diligence = employment ? prorateAmount(fullDiligence, employment) : fullDiligence;
  const skill = employment ? prorateAmount(fullSkill, employment) : fullSkill;
  const proration = employment ? {
    version: 1,
    month_workdays: employment.month_workdays,
    employed_workdays: employment.employed_workdays,
    employed_from: employment.from,
    employed_to: employment.to,
    ratio: employment.month_workdays > 0 ? employment.employed_workdays / employment.month_workdays : 1,
    rounding: "四舍五入到整数泰铢",
    items: [
      { key: "base_salary", label: "底薪", before: fullBase, after: base },
      { key: "diligence_bonus", label: "勤奋奖", before: fullDiligence, after: diligence },
      { key: "skill_allowance", label: "技能津贴", before: fullSkill, after: skill },
    ],
  } : undefined;
  // 第40轮：2026-12 起把「下班没打卡、又没补卡（批准）」的日子列进 summary.missing_checkout，只标记不扣钱；没有这种日子、或 11 月及以前，不加这个字段（summary 和以前一字不差）。
  const missingCheckout = month >= MISSING_CHECKOUT_MONTH
    ? missingCheckoutDays(db, e.name, employment ? employment.from : `${month}-01`, employment ? employment.to : `${month}-${String(daysInMonth(month)).padStart(2, "0")}`).map(d => d.date)
    : null;
  const summary = JSON.stringify({ attendance_days: ded.attendanceDays, late_details: ded.lateDetails, leave_details: ded.leaveDetails, calculation: ded.calculation,
    ...(proration ? { proration } : {}), ...(ded.earlyDetails ? { early_details: ded.earlyDetails } : {}),
    ...(missingCheckout && missingCheckout.length ? { missing_checkout: missingCheckout } : {}) });
  return { base, diligence, skill, ded, summary };
}

/**
 * 刷新某员工某月的工资单自动项（底薪/勤奋奖/技能津贴 + 社保/迟到/事假/病假 + 考勤汇总）。
 * 只对「草稿」「打回」状态的工资单生效；待确认/已确认/已发放一律不动，保留原样。
 * 奖金/加班费/预扣税保持原值；2026-12起另外刷新佣金，之前月份的手填佣金保持原值。
 * @returns 是否真的刷新了（true = 存在草稿/打回工资单并已更新）
 */
export function refreshPayslipAutoFields(db: Db, employeeId: number, month: string): boolean {
  const e = db.prepare(
    "SELECT id, name, base_salary, diligence_bonus, skill_allowance FROM employees WHERE id = ?"
  ).get(employeeId) as { id: number; name: string; base_salary: number | null; diligence_bonus: number | null; skill_allowance: number | null } | undefined;
  if (!e) return false;
  // 第37轮：10 月及以前的工资条已锁住，员工资料/工资设置变了也不刷新。
  if (isPayslipMonthLocked(month)) return false;

  const ps = db.prepare("SELECT id, status FROM payslips WHERE employee_id = ? AND month = ?").get(employeeId, month) as
    { id: number; status: string } | undefined;
  if (!ps || (ps.status !== "草稿" && ps.status !== "打回")) return false;

  const { base, diligence, skill, ded, summary } = computePayslipAutoItems(db, e, month);

  db.prepare(
    `UPDATE payslips SET employee_name = ?, base_salary = ?, diligence_bonus = ?, skill_allowance = ?, social_security = ?, late_deduction = ?, personal_leave_deduction = ?, sick_leave_deduction = ?, absence_deduction = ?, summary = ? WHERE employee_id = ? AND month = ?`
  ).run(e.name, base, diligence, skill, ded.social, ded.late, ded.personalLeave, ded.sickLeave, ded.absenceDeduction, summary, employeeId, month);

  if (month >= "2026-12") refreshCommissionPayslips(db, employeeId);
  return true;
}
