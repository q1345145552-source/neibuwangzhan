import type Database from "better-sqlite3";

type Db = Database.Database;

/**
 * 第37轮：2026-10 及以前的工资条一律锁住（线下已经实发过；老板定：11 月照旧规则在系统里发，12 月起新规则）。
 * - 锁住：不能改任何数字/状态，不能删，重新生成不动。
 * - 老板对某一张点「解锁」（必须写原因）后，只能改这一张的奖金/佣金/加班费/预扣税，状态仍不能动；改完手动「锁上」。
 * - 解锁、修改、锁上都记进 payslip_lock_logs（只增不删，库里有触发器挡住改/删）。
 * - 是否解锁中不另存：看这张工资条最后一条「解锁/锁上」记录是哪个。
 * 数据库里另有触发器兜底（见 db.ts「工资条锁」），就算有漏掉的入口也写不进去。
 */
export const PAYSLIP_LOCK_BEFORE_MONTH = "2026-11";

/** 解锁后允许改的数字（和 PATCH 能改的字段一致）。 */
export const PAYSLIP_UNLOCKED_FIELDS: readonly [string, string][] = [
  ["bonus", "奖金"], ["commission", "佣金"], ["overtime", "加班费"], ["withholding_tax", "预扣税"],
];

export type PayslipLockState = "open" | "locked" | "unlocked";

export function isPayslipMonthLocked(month: string): boolean {
  return String(month) < PAYSLIP_LOCK_BEFORE_MONTH;
}

/** 系统里管理员都是 role='admin'，分不出老板本人，按所有管理员都能解锁处理。 */
export function canUnlockPayslip(auth: { role: string }): boolean {
  return auth.role === "admin";
}

export function isPayslipUnlocked(db: Db, payslipId: number): boolean {
  const last = db.prepare("SELECT action FROM payslip_lock_logs WHERE payslip_id = ? AND action IN ('解锁','锁上') ORDER BY id DESC LIMIT 1")
    .get(payslipId) as { action: string } | undefined;
  return last?.action === "解锁";
}

/** 判断这张工资条现在是否锁住：open = 12月起照旧；locked = 锁住；unlocked = 老板已解锁（只能改数字）。 */
export function payslipLockState(db: Db, slip: { id: number; month: string }): PayslipLockState {
  if (!isPayslipMonthLocked(slip.month)) return "open";
  return isPayslipUnlocked(db, slip.id) ? "unlocked" : "locked";
}

/** 能不能改数字：11月起照旧规则（由调用方再判断状态），10月及以前只有解锁中的那一张能改。 */
export function canEditPayslipAmounts(db: Db, slip: { id: number; month: string }): boolean {
  return payslipLockState(db, slip) !== "locked";
}

/** 状态、删除、重新生成：10月及以前一律不行，解锁中也不行。 */
export function canChangePayslipStatus(slip: { month: string }): boolean {
  return !isPayslipMonthLocked(slip.month);
}

export const PAYSLIP_LOCKED_MESSAGE = "这张工资条是 10 月及以前的，已经发过工资，锁住了，不能改。要改请老板先解锁这一张";
export const PAYSLIP_LOCKED_STATUS_MESSAGE = "10 月及以前的工资条已锁住，状态不能改，也不能删";
export const PAYSLIP_LOCKED_MONTH_MESSAGE = "10 月及以前的工资条已锁住，不能重新生成";

export type PayslipLockLog = {
  id: number; payslip_id: number; month: string; employee_name: string;
  action: "解锁" | "修改" | "锁上"; actor_id: number | null; actor_name: string; reason: string;
  field: string; field_label: string; old_value: number | null; new_value: number | null; created_at: string;
};

export function payslipLockLogs(db: Db, payslipId: number): PayslipLockLog[] {
  return db.prepare("SELECT * FROM payslip_lock_logs WHERE payslip_id = ? ORDER BY id ASC").all(payslipId) as PayslipLockLog[];
}

function currentUnlockReason(db: Db, payslipId: number): string {
  const row = db.prepare("SELECT reason FROM payslip_lock_logs WHERE payslip_id = ? AND action = '解锁' ORDER BY id DESC LIMIT 1").get(payslipId) as { reason: string } | undefined;
  return row?.reason || "";
}

type Actor = { id: number; name: string };
type SlipRef = { id: number; month: string; employee_name: string };

function insertLog(db: Db, slip: SlipRef, actor: Actor, action: PayslipLockLog["action"], reason: string, field = "", label = "", oldValue: number | null = null, newValue: number | null = null) {
  db.prepare(`INSERT INTO payslip_lock_logs (payslip_id, month, employee_name, action, actor_id, actor_name, reason, field, field_label, old_value, new_value, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(slip.id, slip.month, slip.employee_name || "", action, actor.id, actor.name, reason, field, label, oldValue, newValue, new Date().toISOString());
}

export function logPayslipUnlock(db: Db, slip: SlipRef, actor: Actor, reason: string) {
  insertLog(db, slip, actor, "解锁", reason);
}

export function logPayslipLock(db: Db, slip: SlipRef, actor: Actor, note: string) {
  insertLog(db, slip, actor, "锁上", note || currentUnlockReason(db, slip.id));
}

/** 解锁中改了数字：每个真的变了的数字记一笔，原因沿用这次解锁写的原因。 */
export function logPayslipAmountChanges(db: Db, slip: SlipRef, actor: Actor, before: Record<string, unknown>, after: Record<string, unknown>) {
  const reason = currentUnlockReason(db, slip.id);
  for (const [field, label] of PAYSLIP_UNLOCKED_FIELDS) {
    const oldValue = Number(before[field] ?? 0), newValue = Number(after[field] ?? 0);
    if (oldValue !== newValue) insertLog(db, slip, actor, "修改", reason, field, label, oldValue, newValue);
  }
}
