"use client";

import { PayslipBreakdown } from "@/components/payslip-breakdown";
import { lateDeductionLabel, LATE_EARLY_LABEL_MONTH, missingCheckoutDates } from "@/lib/payslip-breakdown";
import { useState, useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { fetchWithAuth } from "@/lib/api";
import { useAuth } from "@/components/auth-provider";
import { cn, fileUrl, toThaiTime } from "@/lib/utils";
import { ArrowLeft, Wallet, Calendar, ChevronLeft, ChevronRight, Download, X, Lock, LockOpen, Clock } from "lucide-react";

interface Payslip {
  id: number;
  employee_id: number;
  employee_name: string;
  month: string;
  base_salary: number;
  diligence_bonus: number;
  skill_allowance: number;
  bonus: number | string;
  commission: number | string;
  overtime: number | string;
  merit_income: number;
  social_security: number;
  late_deduction: number;
  personal_leave_deduction: number;
  sick_leave_deduction: number;
  absence_deduction: number;
  demerit_deduction: number;
  withholding_tax: number | string;
  status: string;
  reject_reason: string;
  summary: string;
  lock_state?: LockState;
}

// 第37轮：10 月及以前的工资条锁住；lock_state 由管理员列表接口带回，没带时按月份推断
type LockState = "open" | "locked" | "unlocked";
interface LockLog {
  id: number; action: "解锁" | "修改" | "锁上"; actor_name: string; reason: string;
  field_label: string; old_value: number | null; new_value: number | null; created_at: string;
}
const LOCK_BEFORE_MONTH = "2026-11";
function lockStateOf(p: Pick<Payslip, "month" | "lock_state">): LockState {
  if (p.lock_state) return p.lock_state; // 以接口为准
  return p.month < LOCK_BEFORE_MONTH ? "locked" : "open"; // 详情链接接口没带时按月份推断，打开详情后会拉真实状态
}
function LockBadge({ state }: { state: LockState }) {
  if (state === "open") return null;
  return state === "locked" ? (
    <span data-lock-badge="locked" title="10 月及以前的工资已经发过，锁住了" className="ml-1.5 inline-flex items-center gap-0.5 rounded-full bg-[var(--muted)] px-1.5 py-0.5 align-middle text-[0.65rem] font-medium text-[var(--muted-foreground)]">
      <Lock className="size-3" />已锁
    </span>
  ) : (
    <span data-lock-badge="unlocked" title="老板已解锁这一张，改完记得锁上" className="ml-1.5 inline-flex items-center gap-0.5 rounded-full border border-[var(--warning)] bg-[var(--warning)]/15 px-1.5 py-0.5 align-middle text-[0.65rem] font-medium text-[var(--foreground)]">
      <LockOpen className="size-3" />解锁中
    </span>
  );
}

// 第40轮：12 月起工资条 summary.missing_checkout 列出下班没打卡、没补卡的日子；列表上标出来，只提醒不扣钱。
function MissingCheckoutBadge({ summary }: { summary: string }) {
  const dates = missingCheckoutDates(summary);
  if (!dates.length) return null;
  return (
    <span data-missing-checkout={dates.join(",")} title={`下班没打卡、没补卡：${dates.join("、")}（不扣钱，由老板决定）`} className="ml-1.5 inline-flex items-center gap-0.5 rounded-full border border-[var(--warning)] bg-[var(--warning)]/15 px-1.5 py-0.5 align-middle text-[0.65rem] font-medium text-[var(--foreground)]">
      <Clock className="size-3" />{dates.length} 天没打下班卡
    </span>
  );
}

// 第38轮：12 月起有人民币返佣、对应汇率月份没设的工资条发不出去。判断和后端一致：返佣明细里人民币那笔汇率为空（待设汇率）。
const AUTO_COMMISSION_MONTH = "2026-12";
const RATE_SETTINGS_HREF = "/internal/commission-settings#commission-exchange-title";
function missingRateMonths(p: Pick<Payslip, "month" | "status" | "summary">): string[] {
  if (p.month < AUTO_COMMISSION_MONTH || (p.status !== "草稿" && p.status !== "打回")) return [];
  try {
    const details: unknown = JSON.parse(p.summary || "{}").commission_details;
    if (!Array.isArray(details)) return [];
    return [...new Set(details.filter(d => d && d.currency === "CNY" && d.exchange_rate_units === null).map(d => String(d.exchange_month)))].sort();
  } catch { return []; }
}
interface RateBlocked { id: number; employee_name: string; months: string[]; reason: string; }
interface SendAllResult { sent_count: number; blocked: RateBlocked[]; failed: { id: number; employee_name: string; reason: string }[]; }
function GoSetRate() {
  return <Link href={RATE_SETTINGS_HREF} className="ml-1 font-medium text-[var(--primary)] underline underline-offset-2">去设汇率</Link>;
}

interface LateDetail { date: string; minutes: number; exact_minutes?: number; check_out?: string; leave_minutes?: number; }

// 第39轮：2026-12 起早退并入迟到扣款（迟到 + 早退合计，前 30 分钟豁免，超出每分钟 10 铢），和后端 lib/payslips 一致
const EARLY_LEAVE_MONTH = LATE_EARLY_LABEL_MONTH;
function sumMinutes(list: LateDetail[]): number {
  return list.reduce((a, l) => a + (typeof l.exact_minutes === "number" ? l.exact_minutes : l.minutes || 0), 0);
}
const fmtMinutes = (m: number) => String(Math.round(m * 10) / 10);
function lateEarlyTotals(lates: LateDetail[], earlies: LateDetail[]) {
  const late = sumMinutes(lates), early = sumMinutes(earlies), total = late + early;
  const deduct = Math.round(Math.max(0, total - 30) * 10 * 100) / 100;
  return { late, early, total, deduct };
}
function earlyDayText(l: LateDetail): string {
  const covered = l.leave_minutes && l.leave_minutes > 0 ? `（请假盖住 ${l.leave_minutes} 分钟不算）` : "";
  return `${l.check_out ? `${l.check_out} 下班，` : ""}早退 ${l.minutes} 分钟${covered}`;
}
function LateEarlyTotals({ lates, earlies, attr }: { lates: LateDetail[]; earlies: LateDetail[]; attr: string }) {
  const t = lateEarlyTotals(lates, earlies);
  return (
    <div data-late-early-totals={attr} className="mt-2 grid grid-cols-4 gap-2 rounded-md border border-[var(--border)] bg-[var(--muted)]/30 px-2 py-2 text-center">
      <div><p className="text-xs text-[var(--muted-foreground)]">迟到</p><p className="text-sm font-semibold tabular-nums text-[var(--foreground)]">{fmtMinutes(t.late)} 分</p></div>
      <div><p className="text-xs text-[var(--muted-foreground)]">早退</p><p className="text-sm font-semibold tabular-nums text-[var(--foreground)]">{fmtMinutes(t.early)} 分</p></div>
      <div><p className="text-xs text-[var(--muted-foreground)]">合计</p><p className="text-sm font-semibold tabular-nums text-[var(--foreground)]">{fmtMinutes(t.total)} 分</p></div>
      <div><p className="text-xs text-[var(--muted-foreground)]">扣款</p><p className="text-sm font-semibold tabular-nums text-[var(--destructive)]">{t.deduct.toFixed(2)} 铢</p></div>
      <p className="col-span-4 text-xs text-[var(--muted-foreground)]">迟到 + 早退合计，前 30 分钟豁免，超出每分钟扣 10 铢</p>
    </div>
  );
}
interface LeaveDetail { type: string; days: number; hours: number; has_certificate: boolean; pay_status?: string; images: string[]; }
interface AttendanceSummary {
  id: number;
  employee_id: number;
  employee_name: string;
  month: string;
  attendance_days: number;
  expected_days: number;
  late_details: string;
  early_details: string;
  leave_details: string;
  work_hours: number;
  absence_days: number;
}

// 当前曼谷月份 YYYY-MM
function currentMonthKey(): string {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 7);
}

function parseJson<T>(s: string, fallback: T): T {
  try { return JSON.parse(s || "[]"); } catch { return fallback; }
}

export default function PayslipsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const payslipParam = useSearchParams().get("payslip");
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState("");
  const monthRequest = useRef(0);
  const payInFlight = useRef(false);
  const [payingId, setPayingId] = useState<number | null>(null);
  const [tab, setTab] = useState<"payslips" | "attendance" | "history">("payslips");
  const [month, setMonth] = useState(currentMonthKey());

  // ── 工资单 ──
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [savingId, setSavingId] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const [genMsg, setGenMsg] = useState("");
  const [rateErr, setRateErr] = useState(false); // 当前 err 是不是「缺汇率被拦」，是的话后面带「去设汇率」
  const [sendingAll, setSendingAll] = useState(false);
  const [sendAllResult, setSendAllResult] = useState<SendAllResult | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [detail, setDetail] = useState<Payslip | null>(null);
  // 解锁/锁上：当前详情里那张的记录、原因输入框
  // 都按工资单 id 记，换一张详情自然就是空的
  const [lockLogsFor, setLockLogsFor] = useState<{ id: number; logs: LockLog[] } | null>(null);
  const [lockReasonFor, setLockReasonFor] = useState<{ id: number; text: string } | null>(null);
  const [lockErrFor, setLockErrFor] = useState<{ id: number; msg: string } | null>(null);
  const [lockBusy, setLockBusy] = useState(false);
  const lockLogs = detail && lockLogsFor?.id === detail.id ? lockLogsFor.logs : [];
  const lockReason = detail && lockReasonFor?.id === detail.id ? lockReasonFor.text : "";
  const lockErr = detail && lockErrFor?.id === detail.id ? lockErrFor.msg : "";

  // ── 考勤汇总 ──
  const [summaries, setSummaries] = useState<AttendanceSummary[]>([]);
  const [attLoading, setAttLoading] = useState(false);
  const [attGenerating, setAttGenerating] = useState(false);
  const [attErr, setAttErr] = useState("");
  const [attDetail, setAttDetail] = useState<AttendanceSummary | null>(null);

  // ── 历史记录（所有月份工资单）──
  const [historyPayslips, setHistoryPayslips] = useState<Payslip[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyFilter, setHistoryFilter] = useState("全部");

  // 医院证明大图（工资单详情和考勤汇总详情共用）
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [detailViewport, setDetailViewport] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!detail || !viewport) { setDetailViewport(null); return; }
    const update = () => setDetailViewport({ left: viewport.offsetLeft, top: viewport.offsetTop, width: viewport.width, height: viewport.height });
    update(); viewport.addEventListener("resize", update); viewport.addEventListener("scroll", update);
    return () => { viewport.removeEventListener("resize", update); viewport.removeEventListener("scroll", update); };
  }, [detail]);

  // 打开 10 月及以前工资条的详情时，拉这张的锁状态和记录
  const detailId = detail?.id;
  const detailMonth = detail?.month;
  useEffect(() => {
    if (!isAdmin || !detailId || !detailMonth || detailMonth >= LOCK_BEFORE_MONTH) return;
    let active = true;
    fetchWithAuth(`/api/payslips/lock?id=${detailId}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!active || !d) return;
        setLockLogsFor({ id: detailId, logs: Array.isArray(d.logs) ? d.logs : [] });
        setDetail((cur) => (cur && cur.id === detailId ? { ...cur, lock_state: d.lock_state } : cur));
      })
      .catch(() => { if (active) setLockErrFor({ id: detailId, msg: "锁记录加载失败，请重试" }); });
    return () => { active = false; };
  }, [detailId, detailMonth, isAdmin]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setDetail(null); setAttDetail(null); setLightbox(null); setLinkError(""); setLinkLoading(false);
    if (payslipParam === null || !user) return;
    if (!isAdmin) { setLinkError("仅管理员可查看工资详情。"); return; }
    if (!/^[1-9]\d*$/.test(payslipParam) || !Number.isSafeInteger(Number(payslipParam))) { setLinkError("工资单编号无效，请返回工资单列表查看。"); return; }
    setTab("payslips"); setLinkLoading(true);
    fetchWithAuth(`/api/payslips/${payslipParam}`, { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(response.status === 403 || response.status === 404 ? "工资单不存在或你无权查看。" : "工资单加载失败，请重试。");
        const row: Payslip = await response.json();
        if (row.id !== Number(payslipParam) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(row.month)) throw new Error("工资单记录无效，请返回列表查看。");
        if (active) { setMonth(row.month); setDetail(row); }
      })
      .catch(error => { if (active) setLinkError(error instanceof Error ? error.message : "工资单加载失败，请重试。"); })
      .finally(() => { if (active) setLinkLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [payslipParam, user?.name, isAdmin]);

  useEffect(() => {
    if (!isAdmin || !month) return;
    const run = ++monthRequest.current;
    setLoading(true);
    setErr("");
    fetchWithAuth(`/api/payslips?month=${month}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (run === monthRequest.current) setPayslips(Array.isArray(d) ? d : []); })
      .catch(() => { if (run === monthRequest.current) setPayslips([]); })
      .finally(() => { if (run === monthRequest.current) setLoading(false); });
    return () => { ++monthRequest.current; };
  }, [month, isAdmin, user?.name, reloadKey]);

  useEffect(() => { setSendAllResult(null); setRateErr(false); }, [month]);

  // 第38轮：一次发出全部（只给管理员）。缺汇率的那几张会被拦下，其他照常发出。
  const sendAll = async () => {
    const waiting = payslips.filter(p => p.status === "草稿" || p.status === "打回");
    if (!waiting.length || sendingAll) return;
    if (!confirm(`把 ${month} 还没发出的 ${waiting.length} 张工资条一次发给员工确认？\n有人民币返佣但还没设汇率的会先拦下来。`)) return;
    setSendingAll(true); setErr(""); setRateErr(false); setSendAllResult(null);
    try {
      const r = await fetchWithAuth("/api/payslips/flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "send_all", month }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && typeof d?.sent_count === "number") setSendAllResult({ sent_count: d.sent_count, blocked: d.blocked || [], failed: d.failed || [] });
      else setErr(d?.error || "一次发出全部失败");
    } catch {
      setErr("一次发出全部失败");
    } finally {
      setSendingAll(false);
      setReloadKey(k => k + 1);
    }
  };

  useEffect(() => {
    if (!month) return;
    setAttLoading(true);
    setAttErr("");
    const url = isAdmin ? `/api/attendance/summaries?month=${month}` : "/api/attendance/summaries";
    fetchWithAuth(url, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setSummaries(Array.isArray(d) ? d : []))
      .catch(() => setSummaries([]))
      .finally(() => setAttLoading(false));
  }, [month, isAdmin]);

  useEffect(() => {
    if (!isAdmin || tab !== "history") return;
    setHistoryLoading(true);
    fetchWithAuth("/api/payslips?month=all", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setHistoryPayslips(Array.isArray(d) ? d : []))
      .catch(() => setHistoryPayslips([]))
      .finally(() => setHistoryLoading(false));
  }, [tab, isAdmin]);

  const shiftMonth = (offset: number) => {
    const [y, m] = month.split("-").map(Number);
    setMonth(new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 7));
  };

  // ── 工资单操作 ──
  const generate = async () => {
    if (!month) return;
    setGenerating(true);
    setErr("");
    setGenMsg("");
    try {
      const r = await fetchWithAuth("/api/payslips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ month }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        setPayslips(Array.isArray(d.payslips) ? d.payslips : payslips);
        const created = typeof d.created === "number" ? d.created : 0;
        setGenMsg(created > 0 ? `已生成 ${created} 张工资单` : "已刷新工资单（自动项已按最新工资档案更新）");
      } else {
        setErr(d?.error || "生成失败");
      }
    } catch {
      setErr("生成失败");
    } finally {
      setGenerating(false);
    }
  };

  const updateField = (id: number, field: string, value: string) => {
    setPayslips((prev) => prev.map((p) => (p.id === id ? { ...p, [field]: value } : p)));
  };

  const saveRow = async (id: number) => {
    const row = payslips.find((p) => p.id === id);
    if (!row) return;
    setSavingId(id);
    setErr("");
    try {
      const r = await fetchWithAuth("/api/payslips", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id,
          bonus: row.bonus === "" || row.bonus === null ? 0 : Number(row.bonus),
          ...(row.month < "2026-12" ? { commission: row.commission === "" || row.commission === null ? 0 : Number(row.commission) } : {}),
          overtime: row.overtime === "" || row.overtime === null ? 0 : Number(row.overtime),
          withholding_tax: row.withholding_tax === "" || row.withholding_tax === null ? 0 : Number(row.withholding_tax),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        setPayslips((prev) => prev.map((p) => (p.id === id ? { ...p, bonus: d.bonus, commission: d.commission, overtime: d.overtime, withholding_tax: d.withholding_tax } : p)));
      } else {
        setErr(d?.error || "保存失败");
      }
    } catch {
      setErr("保存失败");
    } finally {
      setSavingId(null);
    }
  };

  const n = (v: unknown) => (v === "" || v === null || v === undefined ? 0 : Number(v));
  const totalOf = (p: Payslip) => {
    return n(p.base_salary) + n(p.diligence_bonus) + n(p.skill_allowance) + n(p.bonus) + n(p.commission) + n(p.overtime) + n(p.merit_income);
  };
  const deductionOf = (p: Payslip) => {
    return n(p.social_security) + n(p.late_deduction) + n(p.personal_leave_deduction) + n(p.sick_leave_deduction) + n(p.absence_deduction) + n(p.demerit_deduction) + n(p.withholding_tax);
  };

  const statusClass: Record<string, string> = {
    "草稿": "bg-slate-500/15 text-slate-600",
    "待确认": "bg-blue-500/15 text-blue-600",
    "已确认": "bg-green-500/15 text-green-600",
    "已发放": "bg-emerald-500/15 text-emerald-600",
    "打回": "bg-red-500/15 text-red-600",
  };

  const flowAction = async (id: number, action: string, reason?: string) => {
    if (action === "pay") {
      if (payInFlight.current) return;
      payInFlight.current = true;
      const row = payslips.find(p => p.id === id);
      if (!confirm(`请确认已完成${row ? ` ${row.employee_name} ${row.month}` : "该工资单对应"}的实际工资付款。\n确认后只记录为已发放并通知员工，不会执行转账。`)) { payInFlight.current = false; return; }
      setPayingId(id);
    }
    setErr(""); setRateErr(false);
    try {
      const r = await fetchWithAuth("/api/payslips/flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, action, reason }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.id) {
        setPayslips((prev) => prev.map((p) => (p.id === id ? { ...p, status: d.status, reject_reason: d.reject_reason } : p)));
        setDetail(current => current?.id === id ? { ...current, status: d.status, reject_reason: d.reject_reason } : current);
      } else {
        setErr(d?.error || "操作失败");
        setRateErr(!!d?.rate_blocked);
      }
    } catch {
      setErr("操作失败");
    } finally { if (action === "pay") { payInFlight.current = false; setPayingId(null); } }
  };

  const lockAction = async (row: Payslip, action: "unlock" | "lock") => {
    const reason = lockReason.trim();
    if (action === "unlock" && !reason) { setLockErrFor({ id: row.id, msg: "解锁要先写原因" }); return; }
    setLockBusy(true); setLockErrFor(null);
    try {
      const r = await fetchWithAuth("/api/payslips/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: row.id, action, reason }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setLockErrFor({ id: row.id, msg: d?.error || "操作失败" }); return; }
      setLockLogsFor({ id: row.id, logs: Array.isArray(d.logs) ? d.logs : [] });
      setLockReasonFor(null);
      const apply = (p: Payslip) => (p.id === row.id ? { ...p, lock_state: d.lock_state } : p);
      setPayslips((prev) => prev.map(apply));
      setHistoryPayslips((prev) => prev.map(apply));
      setDetail((cur) => (cur && cur.id === row.id ? { ...cur, lock_state: d.lock_state } : cur));
    } catch {
      setLockErrFor({ id: row.id, msg: "操作失败" });
    } finally {
      setLockBusy(false);
    }
  };

  const deleteRow = async (id: number) => {
    if (!confirm("确定删除这份工资单？删除后可重新点「生成工资单」重新计算。")) return;
    setErr("");
    try {
      const r = await fetchWithAuth("/api/payslips", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        setPayslips((prev) => prev.filter((p) => p.id !== id));
      } else {
        alert(d?.error || "删除失败");
      }
    } catch {
      alert("删除失败");
    }
  };

  const exportExcel = async () => {
    if (!month) return;
    setErr("");
    try {
      const r = await fetchWithAuth(`/api/payslips/export?month=${month}`, {});
      if (r.ok) {
        const blob = await r.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `payslips_${month}.xlsx`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } else {
        setErr("导出失败");
      }
    } catch {
      setErr("导出失败");
    }
  };

  // ── 考勤汇总操作 ──
  const generateSummaries = async () => {
    if (!month) return;
    setAttGenerating(true);
    setAttErr("");
    try {
      const r = await fetchWithAuth("/api/attendance/summaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ month }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        setSummaries(Array.isArray(d.summaries) ? d.summaries : summaries);
      } else {
        setAttErr(d?.error || "生成失败");
      }
    } catch {
      setAttErr("生成失败");
    } finally {
      setAttGenerating(false);
    }
  };

  const attLates = attDetail ? parseJson<LateDetail[]>(attDetail.late_details, []) : [];
  const attEarlies = attDetail ? parseJson<LateDetail[]>(attDetail.early_details, []) : [];
  const attLeaves = attDetail ? parseJson<LeaveDetail[]>(attDetail.leave_details, []) : [];
  const attLeaveDays = attLeaves.reduce((a, l) => a + (l.days || 0), 0);

  // 考勤汇总详情跳转：出勤天数/迟到某天 → 打卡日历；请假 → 请假看板
  const goAttendanceRecords = (date?: string) => {
    if (!attDetail) return;
    const base = `/internal?att_emp=${encodeURIComponent(attDetail.employee_name)}&att_month=${attDetail.month}`;
    window.location.href = date ? `${base}&att_date=${encodeURIComponent(date)}` : base;
  };
  const goLeavePage = () => { window.location.href = "/internal/leave"; };

  return (
    <div className="flex min-w-0 flex-col gap-6 [contain:inline-size]">
      {linkLoading && <p role="status" className="text-sm text-[var(--muted-foreground)]">正在打开通知对应的工资单…</p>}
      {linkError && <p role="alert" className="break-words text-sm text-red-600">{linkError}</p>}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display text-2xl font-light tracking-tight text-[var(--foreground)]">工资单</h1>
          <p className="mt-1 text-sm text-[var(--muted-foreground)]">月度工资核算 · 考勤汇总</p>
        </div>
        <Link href="/internal">
          <Button variant="outline" size="sm" className="h-8 text-xs"><ArrowLeft className="size-3.5" /> 返回内部管理</Button>
        </Link>
      </div>

      {/* 标签页：工资单 / 考勤汇总 / 历史记录 */}
      <div className="flex items-center gap-4 border-b border-[var(--border)]">
        <button
          onClick={() => setTab("payslips")}
          className={cn("pb-2 text-sm font-medium transition-colors border-b-2 -mb-px", tab === "payslips" ? "border-[var(--foreground)] text-[var(--foreground)]" : "border-transparent text-[var(--muted-foreground)] hover:text-[var(--foreground)]")}
        >
          工资单
        </button>
        <button
          onClick={() => setTab("attendance")}
          className={cn("pb-2 text-sm font-medium transition-colors border-b-2 -mb-px", tab === "attendance" ? "border-[var(--foreground)] text-[var(--foreground)]" : "border-transparent text-[var(--muted-foreground)] hover:text-[var(--foreground)]")}
        >
          考勤汇总
        </button>
        <button
          onClick={() => setTab("history")}
          className={cn("pb-2 text-sm font-medium transition-colors border-b-2 -mb-px", tab === "history" ? "border-[var(--foreground)] text-[var(--foreground)]" : "border-transparent text-[var(--muted-foreground)] hover:text-[var(--foreground)]")}
        >
          历史记录
        </button>
      </div>

      {tab === "payslips" ? (
        !isAdmin ? (
          <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">仅管理员可查看工资单</div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1">
                <Button size="sm" variant="outline" className="h-9 px-2" onClick={() => shiftMonth(-1)}>
                  <ChevronLeft className="size-4" />
                </Button>
                <input
                  type="month"
                  value={month}
                  onChange={(e) => setMonth(e.target.value)}
                  className="h-9 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]"
                />
                <Button size="sm" variant="outline" className="h-9 px-2" onClick={() => shiftMonth(1)}>
                  <ChevronRight className="size-4" />
                </Button>
              </div>
              <Button size="sm" className="h-9" onClick={generate} disabled={generating || !month}>
                <Wallet className="size-3.5" />
                {generating ? "生成中…" : "生成工资单"}
              </Button>
              <Button size="sm" variant="outline" className="h-9" onClick={exportExcel} disabled={!month || payslips.length === 0}>
                <Download className="size-3.5" />
                导出 Excel
              </Button>
              {month >= AUTO_COMMISSION_MONTH && (
                <Button size="sm" variant="outline" className="h-9" data-send-all onClick={sendAll} disabled={sendingAll || !payslips.some(p => p.status === "草稿" || p.status === "打回")}>
                  {sendingAll ? "发出中…" : "一次发出全部"}
                </Button>
              )}
              {genMsg && <span className="text-xs text-emerald-600 dark:text-emerald-400">{genMsg}</span>}
              {err && <span role="alert" data-flow-error className="text-xs text-[var(--destructive)]">{err}{rateErr && <GoSetRate />}</span>}
            </div>
            {sendAllResult && (
              <div role="status" data-send-all-result className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/40 px-3 py-2.5 text-sm text-[var(--foreground)]">
                <p>发出了 {sendAllResult.sent_count} 张{sendAllResult.blocked.length ? `，拦下了 ${sendAllResult.blocked.length} 个人` : "，没有人被拦"}{sendAllResult.failed.length ? `，另有 ${sendAllResult.failed.length} 张没发成` : ""}。</p>
                {sendAllResult.blocked.length > 0 && (
                  <ul className="mt-1.5 space-y-1">
                    {sendAllResult.blocked.map(b => <li key={b.id} data-blocked-name={b.employee_name} className="text-[var(--warning)]"><span className="text-[var(--foreground)]">{b.reason}</span><GoSetRate /></li>)}
                  </ul>
                )}
                {sendAllResult.failed.length > 0 && (
                  <ul className="mt-1.5 space-y-1 text-[var(--destructive)]">
                    {sendAllResult.failed.map(f => <li key={f.id}>{f.employee_name}：{f.reason}</li>)}
                  </ul>
                )}
              </div>
            )}
            <p className="text-xs text-[var(--muted-foreground)]">{month < "2026-12" ? "保存「工资设置」后，该员工所有月份的草稿 / 打回工资单会自动刷新自动项，无需重新生成。奖金、佣金、加班费、预扣税不变；待确认 / 已确认 / 已发放的工资单不变。" : "保存「工资设置」后，草稿 / 打回工资单会自动刷新自动项。佣金由返佣自动计算，缺少汇率的流水暂不计入。奖金、加班费、预扣税不变；待确认 / 已确认 / 已发放的工资单不变。"}</p>
            <p className="text-xs text-[var(--muted-foreground)]">日薪＝总工资÷30，时薪＝日薪÷8；{month >= EARLY_LEAVE_MONTH ? "每月迟到分钟和早退分钟（工作日 17:00 前下班打卡，批准请假盖住的时段不算）加在一起，前30分钟豁免，超出部分每分钟扣10铢。" : "每月迟到前30分钟豁免，超出部分每分钟扣10铢。"}请假是否扣款以审批的带薪标记为准，病假证明仅作核查留档。</p>

            {loading ? (
              <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">加载中…</div>
            ) : payslips.length === 0 ? (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-10 text-center text-sm text-[var(--muted-foreground)]">
                该月份还没有工资单，点上方「生成工资单」生成。
              </div>
            ) : (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-[var(--border)] bg-[var(--muted)]/30">
                        <th className="py-3 px-4 text-left text-xs font-medium">员工</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">底薪</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">勤奋奖</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">技能津贴</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">奖金</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">佣金</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">加班费</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">功过收入</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">收入合计</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">社保</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">{month >= EARLY_LEAVE_MONTH ? "迟到早退" : "迟到"}</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">事假及其他请假</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">病假</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">缺勤</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">功过扣款</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">预扣税</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">净收入</th>
                        <th className="py-3 px-3 text-center text-xs font-medium">状态</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payslips.map((p) => { const lock = lockStateOf(p); const frozen = lock === "locked"; const old = lock !== "open"; return (
                        <tr key={p.id} data-payslip-id={p.id} data-lock-state={lock} className={cn("border-b border-[var(--border)] last:border-0 hover:bg-[var(--muted)]/20", p.status === "打回" && "bg-red-500/[0.06]")}>
                          <td className="py-2.5 px-4 font-medium whitespace-nowrap text-[var(--foreground)]">{p.employee_name}<LockBadge state={lock} /><MissingCheckoutBadge summary={p.summary} /></td>
                          <td className="py-2.5 px-3 text-right tabular-nums">{p.base_salary}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums">{p.diligence_bonus}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums">{p.skill_allowance}</td>
                          <td className="py-2.5 px-3 text-right">
                            <input type="number" min="0" step="0.01" value={p.bonus ?? ""} disabled={frozen} onChange={(e) => updateField(p.id, "bonus", e.target.value)} className="h-8 disabled:cursor-not-allowed disabled:opacity-60 w-24 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-right text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]" />
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            {p.month >= "2026-12" ? <span title="返佣自动计算" className="tabular-nums">{Number(p.commission || 0).toFixed(2)}</span> : <input type="number" min="0" step="0.01" value={p.commission ?? ""} disabled={frozen} onChange={(e) => updateField(p.id, "commission", e.target.value)} className="h-8 disabled:cursor-not-allowed disabled:opacity-60 w-24 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-right text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]" />}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <input type="number" min="0" step="0.01" value={p.overtime ?? ""} disabled={frozen} onChange={(e) => updateField(p.id, "overtime", e.target.value)} className="h-8 disabled:cursor-not-allowed disabled:opacity-60 w-24 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-right text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]" />
                          </td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-emerald-600">{(p.merit_income || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums font-semibold">{totalOf(p).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-[var(--muted-foreground)]">{(p.social_security || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-[var(--muted-foreground)]">{(p.late_deduction || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-[var(--muted-foreground)]">{(p.personal_leave_deduction || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-[var(--muted-foreground)]">{(p.sick_leave_deduction || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-[var(--muted-foreground)]">{(p.absence_deduction || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-red-500">{(p.demerit_deduction || 0).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right">
                            <input type="number" min="0" step="0.01" value={p.withholding_tax ?? ""} disabled={frozen} onChange={(e) => updateField(p.id, "withholding_tax", e.target.value)} className="h-8 disabled:cursor-not-allowed disabled:opacity-60 w-24 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 text-right text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]" />
                          </td>
                          <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-emerald-600">{(totalOf(p) - deductionOf(p)).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            <span className={cn("rounded-full px-2 py-0.5 text-[0.65rem] font-medium", statusClass[p.status] || "bg-slate-500/15 text-slate-600")} title={p.reject_reason || ""}>
                              {p.status}
                            </span>
                            {(() => { const months = missingRateMonths(p); return months.length > 0 && (
                              <Link href={RATE_SETTINGS_HREF} data-rate-pending={months.join(",")} title={`有人民币返佣，要先设 ${months.join("、")} 的汇率才能发出`} className="ml-1 rounded-full border border-[var(--warning)] bg-[var(--warning)]/15 px-2 py-0.5 text-[0.65rem] font-medium text-[var(--foreground)]">
                                待设汇率
                              </Link>
                            ); })()}
                            {p.status === "打回" && p.reject_reason && (
                              <p className="mt-1 text-xs font-medium text-red-500">意见：{p.reject_reason}</p>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right whitespace-nowrap">
                            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setDetail(p)}>详情</Button>
                            {!frozen && (
                              <Button size="sm" className="h-7 text-xs ml-1" onClick={() => saveRow(p.id)} disabled={savingId === p.id}>
                                {savingId === p.id ? "保存中…" : "保存"}
                              </Button>
                            )}
                            {old && (
                              <Button size="sm" variant="outline" className="h-7 text-xs ml-1" onClick={() => setDetail(p)}>{frozen ? "解锁/记录" : "锁上/记录"}</Button>
                            )}
                            {!old && p.status === "草稿" && (
                              <Button size="sm" variant="outline" className="h-7 text-xs ml-1" onClick={() => flowAction(p.id, "send")}>发送</Button>
                            )}
                            {!old && p.status === "打回" && (
                              <Button size="sm" className="h-7 text-xs ml-1" onClick={() => flowAction(p.id, "send")}>重发</Button>
                            )}
                            {!old && p.status === "已确认" && (
                              <Button size="sm" disabled={payingId !== null} className="min-h-11 text-xs ml-1" onClick={() => flowAction(p.id, "pay")}>{payingId === p.id ? "记录中…" : "确认已付款"}</Button>
                            )}
                            {!old && (p.status === "草稿" || p.status === "打回") && (
                              <Button size="sm" variant="outline" className="h-7 text-xs ml-1 text-red-500" onClick={() => deleteRow(p.id)}>删除</Button>
                            )}
                          </td>
                        </tr>
                      ); })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 工资单详情：底部显示考勤汇总 */}
            {detail && (() => {
              const s = (() => { try { return JSON.parse(detail.summary || "{}"); } catch { return {}; } })();
              const lates: { date: string; minutes: number }[] = Array.isArray(s.late_details) ? s.late_details : [];
              const slipEarlies: LateDetail[] | null = Array.isArray(s.early_details) ? s.early_details : null;
              const leaves: LeaveDetail[] = Array.isArray(s.leave_details) ? s.leave_details : [];
              return (
                <div style={detailViewport ? { left: detailViewport.left, top: detailViewport.top, width: detailViewport.width, height: detailViewport.height, right: "auto", bottom: "auto" } : undefined} className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setDetail(null)}>
                  <div role="dialog" aria-modal="true" aria-label={`工资单详情：${detail.employee_name} ${detail.month}`} data-payslip-detail={detail.id} style={detailViewport ? { maxHeight: Math.max(0, detailViewport.height - 32) } : undefined} className="max-h-[85dvh] w-full min-w-0 max-w-lg overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--background)] p-5 shadow-2xl [overflow-wrap:anywhere]" onClick={(e) => e.stopPropagation()}>
                    <div className="mb-3 flex items-center justify-between gap-3">
                      <h3 className="min-w-0 font-semibold text-[var(--foreground)]">{detail.employee_name} · {detail.month} 工资单</h3>
                      <button aria-label="关闭工资单详情" className="flex size-11 shrink-0 items-center justify-center" onClick={() => setDetail(null)}><X className="size-5" /></button>
                    </div>
                    <p className="mb-3 text-sm">当前状态：{detail.status}<LockBadge state={lockStateOf(detail)} /></p>
                    {isAdmin && lockStateOf(detail) !== "open" && (
                      <div data-payslip-lock-panel={detail.id} className="mb-4 rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 p-3">
                        {lockStateOf(detail) === "locked" ? (
                          <>
                            <p className="text-sm text-[var(--foreground)]">这张是 10 月及以前的工资，已经发过了，锁住不能改。真要改，写清原因再解锁这一张。</p>
                            <textarea value={lockReason} onChange={(e) => setLockReasonFor({ id: detail.id, text: e.target.value })} maxLength={500} rows={2} placeholder="为什么要改？比如：奖金当时漏算了 500" aria-label="解锁原因" className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-1.5 text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]" />
                            <Button size="sm" className="mt-2" disabled={lockBusy || !lockReason.trim()} onClick={() => lockAction(detail, "unlock")}>{lockBusy ? "处理中…" : "解锁这一张"}</Button>
                          </>
                        ) : (
                          <>
                            <p className="text-sm text-[var(--foreground)]">这张正在解锁中，只能改奖金、佣金、加班费、预扣税（在列表里改完点保存），状态不能动。改完记得锁上。</p>
                            <Button size="sm" className="mt-2" disabled={lockBusy} onClick={() => lockAction(detail, "lock")}>{lockBusy ? "处理中…" : "改完了，锁上"}</Button>
                          </>
                        )}
                        {lockErr && <p className="mt-2 text-xs text-[var(--destructive)]">{lockErr}</p>}
                        <p className="mt-3 text-xs font-medium text-[var(--muted-foreground)]">解锁/修改记录（不能删）</p>
                        {lockLogs.length === 0 ? (
                          <p className="text-xs text-[var(--muted-foreground)]">还没有记录</p>
                        ) : (
                          <ul data-payslip-lock-logs={detail.id} className="mt-1 space-y-1">
                            {lockLogs.map((l) => (
                              <li key={l.id} className="text-xs text-[var(--foreground)]">
                                <span className="tabular-nums text-[var(--muted-foreground)]">{toThaiTime(l.created_at)}</span>{" "}
                                {l.actor_name} {l.action}
                                {l.action === "修改" && <>：{l.field_label} {n(l.old_value).toFixed(2)} → {n(l.new_value).toFixed(2)}</>}
                                {l.reason && <span className="text-[var(--muted-foreground)]">（原因：{l.reason}）</span>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                    {(detail.status === "打回" || detail.reject_reason) && <p className="mb-4 whitespace-pre-wrap rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">{detail.status === "打回" ? "修改意见" : "上次修改意见"}：{detail.reject_reason || "历史记录未保存修改意见"}</p>}

                    {/* 工资条：收入 / 扣除 / 净收入 */}
                    <div className="mb-4 rounded-lg border border-[var(--border)] p-3">
                      <p className="mb-2 text-center text-sm font-semibold text-[var(--foreground)]">工资条</p>

                      <div className="space-y-1">
                        {[["底薪", detail.base_salary], ["勤奋奖", detail.diligence_bonus], ["技能津贴", detail.skill_allowance], ["奖金", detail.bonus], ["佣金", detail.commission], ["加班费", detail.overtime], ["功过收入", detail.merit_income]].map(([label, val]) => (
                          <div key={String(label)} className="flex justify-between text-sm">
                            <span className="text-[var(--muted-foreground)]">{label}</span>
                            <span className="tabular-nums text-[var(--foreground)]">{n(val).toFixed(2)}</span>
                          </div>
                        ))}
                      </div>
                      <div className="mt-1 flex justify-between border-t border-[var(--border)] pt-1 text-sm font-medium">
                        <span>收入合计</span>
                        <span className="tabular-nums">{totalOf(detail).toFixed(2)}</span>
                      </div>

                      <div className="mt-3 space-y-1">
                        {[["社保", detail.social_security], [lateDeductionLabel(detail.month), detail.late_deduction], ["事假及其他请假扣款", detail.personal_leave_deduction], ["病假扣款", detail.sick_leave_deduction], ["缺勤扣款", detail.absence_deduction], ["功过扣款", detail.demerit_deduction], ["预扣税", detail.withholding_tax]].map(([label, val]) => (
                          <div key={String(label)} className="flex justify-between text-sm">
                            <span className="text-[var(--muted-foreground)]">{label}</span>
                            <span className="tabular-nums text-[var(--foreground)]">{n(val).toFixed(2)}</span>
                          </div>
                        ))}
                      </div>
                      <div className="mt-1 flex justify-between border-t border-[var(--border)] pt-1 text-sm font-medium">
                        <span>扣除合计</span>
                        <span className="tabular-nums">{deductionOf(detail).toFixed(2)}</span>
                      </div>

                      <div className="mt-3 flex items-center justify-between rounded-md bg-[var(--muted)]/40 px-3 py-2">
                        <span className="text-sm font-semibold text-[var(--foreground)]">净收入</span>
                        <span className="text-xl font-bold tabular-nums text-emerald-600">{(totalOf(detail) - deductionOf(detail)).toFixed(2)}</span>
                      </div>
                    </div>

                    <PayslipBreakdown payslip={detail} />

                    <p className="mb-1 text-xs font-medium text-[var(--muted-foreground)]">考勤汇总</p>
                    <div className="rounded-md border border-[var(--border)] p-3">
                      <p className="text-sm text-[var(--foreground)]">出勤天数：<span className="font-semibold">{s.attendance_days ?? 0}</span></p>

                      <p className="mt-2 text-xs font-medium text-[var(--muted-foreground)]">迟到明细</p>
                      {lates.length === 0 ? (
                        <p className="text-xs text-[var(--muted-foreground)]">无迟到</p>
                      ) : (
                        <div className="space-y-0.5">
                          {lates.map((l, i) => (
                            <p key={i} className="text-xs text-[var(--foreground)]"><span className="text-amber-600">{l.date}</span> 迟到 {l.minutes} 分钟</p>
                          ))}
                        </div>
                      )}

                      {slipEarlies && (
                        <>
                          <p className="mt-2 text-xs font-medium text-[var(--muted-foreground)]">早退明细</p>
                          {slipEarlies.length === 0 ? (
                            <p className="text-xs text-[var(--muted-foreground)]">无早退</p>
                          ) : (
                            <div data-payslip-early-details className="space-y-0.5">
                              {slipEarlies.map((l, i) => (
                                <p key={i} className="text-xs text-[var(--foreground)]"><span className="text-[var(--warning)]">{l.date}</span> {earlyDayText(l)}</p>
                              ))}
                            </div>
                          )}
                          {typeof s.calculation?.early_minutes === "number" && typeof s.calculation?.late_minutes === "number" && (
                            <LateEarlyTotals attr="payslip" lates={[{ date: "", minutes: s.calculation.late_minutes, exact_minutes: s.calculation.late_minutes }]} earlies={[{ date: "", minutes: s.calculation.early_minutes, exact_minutes: s.calculation.early_minutes }]} />
                          )}
                        </>
                      )}

                      <p className="mt-2 text-xs font-medium text-[var(--muted-foreground)]">请假明细</p>
                      {leaves.length === 0 ? (
                        <p className="text-xs text-[var(--muted-foreground)]">无请假</p>
                      ) : (
                        <div className="space-y-1.5">
                          {leaves.map((l, i) => (
                            <div key={i}>
                              <p className="text-xs text-[var(--foreground)]">
                                {l.type} {l.days} 天
                                {l.type === "事假" && l.days === 1 ? `（${l.hours} 小时）` : ""}
                                {` · ${l.pay_status === undefined ? "历史未记录薪资标记" : l.pay_status === "带薪" ? "带薪" : "不带薪"}`}
                                {l.type === "病假" && (l.has_certificate ? "（证明核查通过）" : "（证明未核查通过）")}
                              </p>
                              {l.images?.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-2">
                                  {l.images.map((img, j) => (
                                    <button key={j} onClick={() => setLightbox(img)} className="overflow-hidden rounded-md border border-[var(--border)]">
                                      <img src={fileUrl(img)} alt="医院证明" className="h-16 w-16 object-cover" />
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}
          </>
        )
      ) : tab === "attendance" ? (
        <>
          {isAdmin && (
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-1">
                <Button size="sm" variant="outline" className="h-9 px-2" onClick={() => shiftMonth(-1)}><ChevronLeft className="size-4" /></Button>
                <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="h-9 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 text-base text-[var(--foreground)] outline-none focus:border-[var(--ring)]" />
                <Button size="sm" variant="outline" className="h-9 px-2" onClick={() => shiftMonth(1)}><ChevronRight className="size-4" /></Button>
              </div>
              <Button size="sm" className="h-9" onClick={generateSummaries} disabled={attGenerating || !month}>
                <Calendar className="size-3.5" />
                {attGenerating ? "生成中…" : "生成考勤汇总"}
              </Button>
              {attErr && <span className="text-xs text-red-500">{attErr}</span>}
            </div>
          )}

          {attLoading ? (
            <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">加载中…</div>
          ) : summaries.length === 0 ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-10 text-center text-sm text-[var(--muted-foreground)]">
              {isAdmin ? "该月份还没有考勤汇总，点上方「生成考勤汇总」生成。" : "暂无考勤汇总"}
            </div>
          ) : (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[var(--muted)]/30">
                      <th className="py-3 px-4 text-left text-xs font-medium">员工</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">月份</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">应出勤</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">实际出勤</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">请假</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">缺勤</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">迟到</th>
                      <th className="py-3 px-4 text-center text-xs font-medium">早退</th>
                      {month >= EARLY_LEAVE_MONTH && <th className="py-3 px-4 text-center text-xs font-medium">迟到早退合计 / 扣款</th>}
                      <th className="py-3 px-4 text-center text-xs font-medium">工作时间</th>
                      <th className="py-3 px-4 text-right text-xs font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summaries.map((s) => {
                      const lates = parseJson<LateDetail[]>(s.late_details, []);
                      const earlies = parseJson<LateDetail[]>(s.early_details, []);
                      const leaves = parseJson<LeaveDetail[]>(s.leave_details, []);
                      const newRule = s.month >= EARLY_LEAVE_MONTH;
                      const totals = lateEarlyTotals(lates, earlies);
                      const lateMins = newRule ? fmtMinutes(totals.late) : lates.reduce((a, l) => a + l.minutes, 0);
                      const earlyMins = newRule ? fmtMinutes(totals.early) : earlies.reduce((a, l) => a + l.minutes, 0);
                      const leaveDays = leaves.reduce((a, l) => a + (l.days || 0), 0);
                      return (
                        <tr key={s.id} className="border-b border-[var(--border)] last:border-0 hover:bg-[var(--muted)]/20">
                          <td className="py-3 px-4 font-medium whitespace-nowrap text-[var(--foreground)]">{s.employee_name}</td>
                          <td className="py-3 px-4 text-center tabular-nums">{s.month}</td>
                          <td className="py-3 px-4 text-center tabular-nums">{s.expected_days ?? 0} 天</td>
                          <td className="py-3 px-4 text-center tabular-nums font-semibold">{s.attendance_days} 天</td>
                          <td className={cn("py-3 px-4 text-center tabular-nums", leaveDays > 0 ? "text-blue-600" : "text-[var(--muted-foreground)]")}>
                            {leaveDays > 0 ? `${leaveDays} 天` : "0 天"}
                          </td>
                          <td className={cn("py-3 px-4 text-center tabular-nums", (s.absence_days || 0) > 0 ? "text-red-600 font-semibold" : "text-[var(--muted-foreground)]")}>
                            {(s.absence_days || 0)} 天
                          </td>
                          <td className={cn("py-3 px-4 text-center tabular-nums", lates.length > 0 ? "text-amber-600" : "text-[var(--muted-foreground)]")}>
                            {lates.length > 0 ? `${lates.length} 次 · ${lateMins} 分` : "—"}
                          </td>
                          <td className={cn("py-3 px-4 text-center tabular-nums", earlies.length > 0 ? "text-orange-600" : "text-[var(--muted-foreground)]")}>
                            {earlies.length > 0 ? `${earlies.length} 次 · ${earlyMins} 分` : "—"}
                          </td>
                          {month >= EARLY_LEAVE_MONTH && (
                            <td data-late-early-cell={s.employee_name} className="py-3 px-4 text-center tabular-nums text-[var(--foreground)]">
                              {newRule ? `${fmtMinutes(totals.total)} 分 · 扣 ${totals.deduct.toFixed(2)} 铢` : "—"}
                            </td>
                          )}
                          <td className="py-3 px-4 text-center tabular-nums">{(s.work_hours || 0)} 小时</td>
                          <td className="py-3 px-4 text-right">
                            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAttDetail(s)}>查看详情</Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 考勤汇总详情弹窗 */}
          {attDetail && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setAttDetail(null)}>
              <div className="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--background)] p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="font-semibold text-[var(--foreground)]">{attDetail.employee_name} · {attDetail.month} 考勤汇总</h3>
                  <button onClick={() => setAttDetail(null)} className="text-[var(--muted-foreground)] hover:text-[var(--foreground)]"><X className="size-5" /></button>
                </div>

                <div className="mb-3 rounded-md bg-[var(--muted)]/40 px-3 py-3">
                  <div className="grid grid-cols-4 gap-2 text-center">
                    <div>
                      <p className="text-xs text-[var(--muted-foreground)]">应出勤</p>
                      <p className="text-lg font-semibold tabular-nums text-[var(--foreground)]">{attDetail.expected_days ?? 0}</p>
                    </div>
                    <button onClick={() => goAttendanceRecords()} className="group text-center">
                      <p className="text-xs text-[var(--muted-foreground)]">实际出勤</p>
                      <p className="text-lg font-semibold tabular-nums text-[var(--foreground)] underline decoration-dotted underline-offset-2 group-hover:text-blue-600">{attDetail.attendance_days}</p>
                    </button>
                    <div>
                      <p className="text-xs text-[var(--muted-foreground)]">请假</p>
                      <p className="text-lg font-semibold tabular-nums text-blue-600">{attLeaveDays}</p>
                    </div>
                    <div>
                      <p className="text-xs text-[var(--muted-foreground)]">缺勤</p>
                      <p className={cn("text-lg font-semibold tabular-nums", (attDetail.absence_days || 0) > 0 ? "text-red-600" : "text-[var(--foreground)]")}>{attDetail.absence_days || 0}</p>
                    </div>
                  </div>
                  <p className="mt-2 text-center text-xs text-[var(--muted-foreground)]">工作时间 {(attDetail.work_hours || 0)} 小时</p>
                  {attDetail.month >= EARLY_LEAVE_MONTH && <LateEarlyTotals attr="summary" lates={attLates} earlies={attEarlies} />}
                </div>

                <div className="mb-3">
                  <p className="mb-1 text-xs font-medium text-[var(--muted-foreground)]">迟到明细</p>
                  {attLates.length === 0 ? (
                    <p className="text-xs text-[var(--muted-foreground)]">无迟到</p>
                  ) : (
                    <div className="space-y-1">
                      {attLates.map((l, i) => (
                        <p key={i} className="text-sm text-[var(--foreground)]">
                          <button onClick={() => goAttendanceRecords(l.date)} className="text-amber-600 underline decoration-dotted underline-offset-2 hover:text-blue-600">{l.date}</button> 迟到 {l.minutes} 分钟
                        </p>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mb-3">
                  <p className="mb-1 text-xs font-medium text-[var(--muted-foreground)]">早退明细</p>
                  {attEarlies.length === 0 ? (
                    <p className="text-xs text-[var(--muted-foreground)]">无早退</p>
                  ) : (
                    <div className="space-y-1">
                      {attEarlies.map((l, i) => (
                        <p key={i} className="text-sm text-[var(--foreground)]">
                          <span className="text-orange-600">{l.date}</span> {attDetail.month >= EARLY_LEAVE_MONTH ? earlyDayText(l) : `早退 ${l.minutes} 分钟`}
                        </p>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <button onClick={goLeavePage} className="mb-1 text-xs font-medium text-[var(--muted-foreground)] underline decoration-dotted underline-offset-2 hover:text-blue-600">请假明细 →</button>
                  {attLeaves.length === 0 ? (
                    <p className="text-xs text-[var(--muted-foreground)]">无请假</p>
                  ) : (
                    <div className="space-y-2">
                      {attLeaves.map((l, i) => (
                        <div key={i} className="rounded-md border border-[var(--border)] px-3 py-2">
                          <p className="text-sm text-[var(--foreground)]">
                            {l.type} {l.days} 天
                            {l.type === "事假" && l.days === 1 ? `（${l.hours} 小时）` : ""}
                            {` · ${l.pay_status === undefined ? "历史未记录薪资标记" : l.pay_status === "带薪" ? "带薪" : "不带薪"}`}
                            {l.type === "病假" && (l.has_certificate ? "（有医院证明）" : "（证明状态仅作留档）")}
                          </p>
                          {l.images.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-2">
                              {l.images.map((img, j) => (
                                <button key={j} onClick={() => setLightbox(img)} className="overflow-hidden rounded-md border border-[var(--border)]">
                                  <img src={fileUrl(img)} alt="医院证明" className="h-16 w-16 object-cover transition-transform hover:scale-105" />
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {["全部", "草稿", "待确认", "已确认", "打回", "已发放"].map((s) => (
              <button
                key={s}
                onClick={() => setHistoryFilter(s)}
                className={cn("h-8 px-3 rounded-full text-xs border transition-colors", historyFilter === s ? "bg-[var(--primary)] text-white border-transparent" : "border-[var(--border)] text-[var(--muted-foreground)] hover:bg-[var(--muted)]")}
              >
                {s}
              </button>
            ))}
          </div>

          {historyLoading ? (
            <div className="py-12 text-center text-sm text-[var(--muted-foreground)]">加载中…</div>
          ) : (() => {
            const filtered = historyFilter === "全部" ? historyPayslips : historyPayslips.filter((p) => p.status === historyFilter);
            if (filtered.length === 0) {
              return <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-10 text-center text-sm text-[var(--muted-foreground)]">暂无工资单记录</div>;
            }
            return (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--background)] overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-[var(--border)] bg-[var(--muted)]/30">
                        <th className="py-3 px-4 text-left text-xs font-medium">月份</th>
                        <th className="py-3 px-4 text-left text-xs font-medium">员工</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">收入</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">扣除</th>
                        <th className="py-3 px-3 text-right text-xs font-medium">净收入</th>
                        <th className="py-3 px-3 text-center text-xs font-medium">状态</th>
                        <th className="py-3 px-4 text-left text-xs font-medium">打回意见</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((p) => (
                        <tr key={p.id} className={cn("border-b border-[var(--border)] last:border-0", p.status === "打回" && "bg-red-500/[0.06]")}>
                          <td className="py-2.5 px-4 whitespace-nowrap tabular-nums text-[var(--foreground)]">{p.month}</td>
                          <td className="py-2.5 px-4 font-medium whitespace-nowrap text-[var(--foreground)]">{p.employee_name}<MissingCheckoutBadge summary={p.summary} /></td>
                          <td className="py-2.5 px-3 text-right tabular-nums">{totalOf(p).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums text-[var(--muted-foreground)]">{deductionOf(p).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-emerald-600">{(totalOf(p) - deductionOf(p)).toFixed(2)}</td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            <span className={cn("rounded-full px-2 py-0.5 text-[0.65rem] font-medium", statusClass[p.status] || "bg-slate-500/15 text-slate-600")}>{p.status}</span>
                            <LockBadge state={lockStateOf(p)} />
                          </td>
                          <td className="py-2.5 px-4 text-left">
                            {p.status === "打回" ? (
                              <span className="text-xs text-red-500">{p.reject_reason || "—"}</span>
                            ) : (
                              <span className="text-xs text-[var(--muted-foreground)]">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}
        </>
      )}

      {/* 医院证明大图（工资单详情 / 考勤汇总详情共用） */}
      {lightbox && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4" onClick={() => setLightbox(null)}>
          <img src={fileUrl(lightbox)} alt="医院证明大图" className="max-h-[90vh] max-w-full rounded-lg object-contain" />
          <button onClick={() => setLightbox(null)} className="absolute right-4 top-4 text-white/80 hover:text-white"><X className="size-6" /></button>
        </div>
      )}
    </div>
  );
}
