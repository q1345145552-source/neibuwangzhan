"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchWithAuth } from "@/lib/api";
import { toThaiTime } from "@/lib/utils";
import { toThaiDate } from "@/lib/time";
import type { RecurringTaskListItem, RecurringSchedule, RecurringTaskReport } from "@/lib/recurring-tasks";

const endpoint = "/api/recurring-tasks";
const days = ["周一", "周二", "周三", "周四", "周五", "周六"];
const field = "w-full rounded-md border border-[var(--border)] bg-[var(--background)] p-2 text-sm focus-visible:outline-2 focus-visible:outline-[var(--primary)] disabled:opacity-50";
type ReportedTask = RecurringTaskListItem & { report: RecurringTaskReport };
type Employee = { id: number; name: string };
type Draft = { id?: number; content: string; thai_content: string; employee_ids: number[]; frequency: RecurringSchedule["frequency"]; weekdays: number[]; month_day: string; idempotency_key: string };
const blank = (): Draft => ({ content: "", thai_content: "", employee_ids: [], frequency: "workday", weekdays: [], month_day: "1", idempotency_key: crypto.randomUUID() });
function frequencyText(t: RecurringSchedule) {
  return t.frequency === "workday" ? "每个工作日（周一至周六）" : t.frequency === "weekly" ? `每${t.weekdays.map(d => days[d - 1]).join("、")}` : `每月 ${t.month_day} 号`;
}
async function request(body: Record<string, unknown>, method: "POST" | "PATCH") {
  const res = await fetchWithAuth(endpoint, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "保存失败，请重试");
}

export default function RecurringTasksPage() {
  const { user, token } = useAuth();
  const [tasks, setTasks] = useState<ReportedTask[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [historyId, setHistoryId] = useState<number | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const load = useCallback(async () => {
    const res = await fetchWithAuth(endpoint);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "读取失败，请重试");
    setTasks(data.tasks); setEmployees(data.employees);
  }, []);
  useEffect(() => {
    if (user?.role !== "admin") return;
    let active = true;
    void Promise.resolve().then(load).catch(e => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    const refresh = () => { if (document.visibilityState === "visible") void load().catch(e => { if (active) setError(e.message); }); };
    const interval = setInterval(refresh, 5000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; clearInterval(interval); window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [user?.role, token, load]);
  if (!user) return <p>请先登录</p>;
  if (user.role !== "admin") return <p role="alert" className="py-12 text-center text-[var(--muted-foreground)]">没有权限，只有管理员可以使用固定任务</p>;

  function edit(t: RecurringTaskListItem) {
    setError(""); setMessage("");
    setDraft({ id: t.id, content: t.content, thai_content: t.thai_content, employee_ids: t.assignees.map(e => e.id), frequency: t.frequency, weekdays: t.weekdays, month_day: String(t.month_day || 1), idempotency_key: "" });
    window.scrollTo({ top: 0 });
  }
  async function save() {
    if (!draft || saving.current) return;
    setError(""); setMessage("");
    if (!draft.content.trim() || [...draft.content.trim()].length > 200) { setError("任务内容必填，不能只有空格，最多 200 个字"); return; }
    if ([...draft.thai_content.trim()].length > 200) { setError("泰语说明最多 200 个字"); return; }
    if (!draft.employee_ids.length) { setError("请至少选择一位在岗普通员工"); return; }
    if (draft.frequency === "weekly" && !draft.weekdays.length) { setError("每周至少选择一天"); return; }
    const monthly = Number(draft.month_day);
    if (draft.frequency === "monthly" && (!/^\d+$/.test(draft.month_day) || !Number.isInteger(monthly) || monthly < 1 || monthly > 31)) { setError("每月日期必须是 1 到 31 的整数"); return; }
    saving.current = true; setBusy(true);
    try {
      await request({ ...draft, action: "edit", month_day: monthly }, draft.id ? "PATCH" : "POST");
      setDraft(null); setMessage("已保存"); await load();
    } catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { saving.current = false; setBusy(false); }
  }
  async function toggle(t: RecurringTaskListItem) {
    if (saving.current) return;
    saving.current = true; setBusy(true); setError(""); setMessage("");
    try {
      await request({ id: t.id, action: "set_enabled", enabled: !t.enabled }, "PATCH");
      setMessage(t.enabled ? "已停用，从明天起不再要求完成；以前的完成记录保留" : "已启用，从今天起按频率执行"); await load();
    } catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { saving.current = false; setBusy(false); }
  }
  const choices = [...employees];
  if (draft?.id) for (const p of tasks.find(t => t.id === draft.id)?.assignees || []) if (!choices.some(e => e.id === p.id)) choices.push(p);
  const actions = (t: RecurringTaskListItem) => <div className="flex flex-wrap gap-2"><Button data-action="edit" size="sm" variant="outline" disabled={busy || !!draft} onClick={() => edit(t)}>修改</Button><Button data-action="toggle" size="sm" variant="ghost" disabled={busy || !!draft} onClick={() => void toggle(t)}>{t.enabled ? "停用" : "启用"}</Button></div>;
  const state = (t: RecurringTaskListItem) => <span className={t.enabled ? "text-[var(--success)]" : "text-[var(--muted-foreground)]"}>{t.enabled ? "启用" : "停用"}</span>;
  const history = tasks.find(t => t.id === historyId);
  const todayStatus = (t: ReportedTask) => <div data-task-today={t.id} className="space-y-1 break-words text-xs tabular-nums">
    <p>{t.report.today.due ? `今天轮到 ${t.report.today.due} 人，已做完 ${t.report.today.done} 人` : "今天不用做"}</p>
    {t.report.today.pending.length > 0 && <p>还没做：{t.report.today.pending.map(p => p.name).join("、")}</p>}
    <p data-task-missed-count={t.id}>最近 7 天没做：{t.report.missed_7_days} 次</p>
    <Button size="sm" variant="ghost" onClick={() => setHistoryId(t.id)} data-task-history={t.id}>查看 30 天记录</Button>
  </div>;
  return <div data-recurring-tasks className="min-w-0 space-y-6 text-[var(--foreground)]">
    <div className="flex flex-wrap items-start justify-between gap-4"><div><h1 className="font-display text-2xl font-light tracking-tight">固定任务</h1><p className="mt-2 text-sm text-[var(--muted-foreground)]">设好固定要做的事，按频率派给在岗员工。</p></div><Button data-new-recurring size="sm" disabled={busy || !!draft || loading} onClick={() => { setDraft(blank()); setError(""); setMessage(""); }}>新建固定任务</Button></div>
    {error && <p role="alert" className="break-words text-sm text-[var(--destructive)]">{error} <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setError(""); void load().catch(e => setError(e.message)).finally(() => setLoading(false)); }}>重新读取</Button></p>}
    {message && <p role="status" className="text-sm text-[var(--success)]">{message}</p>}
    {draft && <form aria-label={draft.id ? "修改固定任务" : "新建固定任务"} className="space-y-5 rounded-xl border border-[var(--border)] bg-[var(--card)] p-4 sm:p-6" onSubmit={e => { e.preventDefault(); void save(); }}>
      <h2 className="font-medium">{draft.id ? "修改固定任务" : "新建固定任务"}</h2>
      <fieldset disabled={busy} className="min-w-0 space-y-5">
        <div><label htmlFor="task-content" className="mb-2 block text-sm">任务内容（必填，最多 200 字）</label><textarea id="task-content" required rows={3} className={field} value={draft.content} onChange={e => setDraft({ ...draft, content: e.target.value })} /><p className="text-xs text-[var(--muted-foreground)]">{[...draft.content].length} / 200</p></div>
        <div><label htmlFor="task-thai" className="mb-2 block text-sm">泰语说明（选填，最多 200 字）</label><textarea id="task-thai" rows={2} lang="th" className={field} value={draft.thai_content} onChange={e => setDraft({ ...draft, thai_content: e.target.value })} /></div>
        <fieldset className="min-w-0"><legend className="mb-2 text-sm">派给谁（至少选一位在岗普通员工）</legend><div className="flex max-h-64 flex-wrap gap-x-5 gap-y-1 overflow-y-auto">{choices.map(p => <label key={p.id} className="flex min-h-11 max-w-full items-center gap-2 break-all text-sm"><input type="checkbox" data-employee-id={p.id} className="shrink-0 accent-[var(--primary)]" checked={draft.employee_ids.includes(p.id)} disabled={!employees.some(e => e.id === p.id) && !draft.employee_ids.includes(p.id)} onChange={e => setDraft({ ...draft, employee_ids: e.target.checked ? [...draft.employee_ids, p.id] : draft.employee_ids.filter(id => id !== p.id) })} />{p.name}{!employees.some(e => e.id === p.id) && "（已不在可指派名单，请取消）"}</label>)}</div>{!choices.length && <p className="text-sm text-[var(--muted-foreground)]">暂无在岗普通员工，请先设置员工账号。</p>}</fieldset>
        <div><label htmlFor="task-frequency" className="mb-2 block text-sm">多久一次</label><select id="task-frequency" className={field} value={draft.frequency} onChange={e => setDraft({ ...draft, frequency: e.target.value as Draft["frequency"] })}><option value="workday">每个工作日</option><option value="weekly">每周固定几天</option><option value="monthly">每月固定一天</option></select></div>
        {draft.frequency === "weekly" && <fieldset><legend className="text-sm">每周几（至少一天）</legend><div className="flex flex-wrap gap-x-5">{days.map((d, i) => <label key={d} className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="accent-[var(--primary)]" checked={draft.weekdays.includes(i + 1)} onChange={e => setDraft({ ...draft, weekdays: e.target.checked ? [...draft.weekdays, i + 1].sort() : draft.weekdays.filter(day => day !== i + 1) })} />{d}</label>)}</div></fieldset>}
        {draft.frequency === "monthly" && <div><label htmlFor="task-month-day" className="mb-2 block text-sm">每月几号（1 到 31）</label><Input id="task-month-day" className="max-w-32" type="text" inputMode="numeric" value={draft.month_day} onChange={e => setDraft({ ...draft, month_day: e.target.value })} /></div>}
        <p className="text-sm leading-6 text-[var(--muted-foreground)]">工作日为周一至周六，泰国假日除外。每周任务遇假日跳过；每月任务当月没有这一天时取月末，遇周日或假日顺延至下一个工作日。新加入的人从加入当天起执行，移除当天起不再执行。</p>
      </fieldset>
      <div className="flex gap-2"><Button size="sm" type="submit" disabled={busy}>{busy ? "保存中…" : "保存"}</Button><Button data-cancel-recurring size="sm" type="button" variant="outline" disabled={busy} onClick={() => { setDraft(null); setError(""); }}>取消</Button></div>
    </form>}
    {history && <section data-recurring-history={history.id} className="min-w-0 rounded-xl border border-[var(--border)] p-4 [overflow-wrap:anywhere]">
      <div className="flex items-start justify-between gap-3"><h2 className="min-w-0 text-base font-semibold">{history.content} · 最近 30 天记录</h2><Button size="sm" variant="outline" onClick={() => setHistoryId(null)}>关闭记录</Button></div>
      <p className="mt-2 text-xs text-[var(--muted-foreground)]">按曼谷日期。今天还没过完的只显示还没做；请假和没轮到的人不列出。最近 7 天次数为之前 7 个已过完的日历日。</p>
      {history.report.records.length ? <ul className="mt-3 divide-y divide-[var(--border)]">{history.report.records.map(row => <li key={row.date} data-history-date={row.date} className="space-y-1 py-3 text-sm">
        <p className="font-medium tabular-nums">{row.date}</p>
        {row.done.length > 0 && <p data-history-done className="text-[var(--success)]">已做完：{row.done.map(p => `${p.name}（${toThaiTime(p.completed_at!)}）`).join("、")}</p>}
        {row.missed.length > 0 && <p data-history-missed>没做：{row.missed.map(p => p.name).join("、")}</p>}
        {row.pending.length > 0 && <p>还没做：{row.pending.map(p => p.name).join("、")}</p>}
      </li>)}</ul> : <p className="mt-3 text-sm text-[var(--muted-foreground)]">最近 30 天没有轮到的记录</p>}
    </section>}
    {loading ? <p className="text-sm text-[var(--muted-foreground)]">读取中…</p> : !tasks.length ? <p className="rounded-xl border border-[var(--border)] p-6 text-sm text-[var(--muted-foreground)]">还没有固定任务，点击「新建固定任务」开始设置。</p> : <>
      <div className="hidden overflow-x-auto rounded-xl border border-[var(--border)] md:block"><table className="w-full table-fixed text-left text-sm"><thead className="bg-[var(--muted)] text-[var(--muted-foreground)]"><tr>{["任务内容 / 泰语说明", "派给谁", "多久一次", "状态 / 建立日期", "今天情况 / 近 7 天", "操作"].map(t => <th key={t} className="p-4 font-medium">{t}</th>)}</tr></thead><tbody>{tasks.map(t => <tr key={t.id} data-task-id={t.id} className="border-t border-[var(--border)] hover:bg-[var(--muted)]/40"><td className="break-all p-4"><p className="whitespace-pre-wrap">{t.content}</p><p lang="th" className="mt-1 whitespace-pre-wrap text-[var(--muted-foreground)]">{t.thai_content || "—"}</p></td><td className="break-all p-4">{t.assignees.map(p => `${p.name}${["离职", "停薪留职"].includes(p.status) ? `（${p.status}）` : ""}`).join("、")}</td><td className="p-4">{frequencyText(t)}</td><td className="p-4">{state(t)}<p className="mt-1 tabular-nums text-[var(--muted-foreground)]">{toThaiDate(t.created_at)}</p></td><td className="p-4">{todayStatus(t)}</td><td className="p-4">{actions(t)}</td></tr>)}</tbody></table></div>
      <div className="space-y-3 md:hidden">{tasks.map(t => <article key={t.id} data-mobile-task-id={t.id} className="space-y-3 rounded-xl border border-[var(--border)] p-4 text-sm"><div className="flex items-start justify-between gap-3"><p className="min-w-0 flex-1 whitespace-pre-wrap break-all font-medium">{t.content}</p>{state(t)}</div><p lang="th" className="whitespace-pre-wrap break-all text-[var(--muted-foreground)]">{t.thai_content || "无泰语说明"}</p><p className="break-all">派给：{t.assignees.map(p => `${p.name}${["离职", "停薪留职"].includes(p.status) ? `（${p.status}）` : ""}`).join("、")}</p><p>{frequencyText(t)}</p><p className="tabular-nums text-[var(--muted-foreground)]">建立于 {toThaiDate(t.created_at)}</p>{todayStatus(t)}{actions(t)}</article>)}</div>
    </>}
    <p className="text-xs leading-5 text-[var(--muted-foreground)]">停用从第二天起生效，重新启用从当天起生效。任务和以前的完成记录都会保留。</p>
  </div>;
}
