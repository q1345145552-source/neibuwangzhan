"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CalendarCheck, ChevronRight, CircleCheck, ClipboardList, Clock, Eye, FileClock, FileText, Repeat, ScrollText, TriangleAlert, Wallet, type LucideIcon } from "lucide-react";
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import type { MyToday } from "@/lib/my-today";
import type { ViewedMyToday } from "@/lib/boss-today-staff";
import { myTodayLabels as t } from "@/lib/my-today-labels";
import { toThaiTimeOnly } from "@/lib/time";

const sectionNames = ["overdue", "must_do", "followed", "other_steps", "certificates"] as const;
type SectionName = typeof sectionNames[number];
const categories = {
  overdue: { color: "var(--destructive)", icon: TriangleAlert },
  must_do: { color: "var(--primary)", icon: CalendarCheck },
  followed: { color: "var(--info)", icon: Eye },
  other_steps: { color: "var(--muted-foreground)", icon: ClipboardList },
  certificates: { color: "var(--warning)", icon: ScrollText },
} as const;
const requiredKinds = {
  attendance: { icon: Clock, action: t.goAttendance },
  report: { icon: FileText, action: t.goReport },
  makeup: { icon: FileClock, action: t.goMakeup },
  payslip: { icon: Wallet, action: t.goPayslip },
  checkout: { icon: Clock, action: t.goCheckout },
} as const;

// 文字向正文色混合：浅色模式更沉稳，深色模式更明亮；饱和标签仍使用原分类色。
const readableColor = (color: string) => `color-mix(in oklch, ${color} 75%, var(--foreground))`;

function Badge({ children, urgent = false }: { children: ReactNode; urgent?: boolean }) {
  return <span className={`ml-2 inline-block rounded px-1.5 py-0.5 align-middle text-xs font-medium ${urgent ? "bg-[var(--destructive)] text-[var(--destructive-foreground)]" : "bg-[var(--warning)] text-[var(--destructive-foreground)]"}`}>{children}</span>;
}
function Section({ name, count, children, keepVisible = false }: { name: SectionName; count: number; children: ReactNode; keepVisible?: boolean }) {
  if (!count && !keepVisible) return null;
  const { color, icon: Icon } = categories[name];
  return <section id={`section-${name}`} data-section={name} aria-labelledby={`heading-${name}`} className="min-w-0 scroll-mt-6 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--card)] text-[var(--card-foreground)]">
    <header data-section-header className="flex items-center gap-3 border-b border-[var(--border)] px-4 py-4 sm:px-5" style={{ backgroundColor: `color-mix(in oklch, ${color} 9%, var(--card))` }}>
      <span data-section-icon className="flex size-10 shrink-0 items-center justify-center rounded-full" style={{ backgroundColor: `color-mix(in oklch, ${color} 15%, var(--card))`, color: readableColor(color) }}><Icon aria-hidden="true" className="size-5" /></span>
      <h2 id={`heading-${name}`} className="min-w-0 flex-1 text-base font-medium leading-7">{t[name]}</h2>
      <span data-count className="shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums text-[var(--destructive-foreground)]" style={{ backgroundColor: color }}>{count}</span>
    </header>
    <div className="min-w-0 px-3 py-2 sm:px-4">{children}</div>
  </section>;
}
function RowList({ children }: { children: ReactNode }) {
  return <ul className="min-w-0 divide-y divide-[var(--border)]">{children}</ul>;
}
function GroupTitle({ children, count }: { children: ReactNode; count: number }) {
  return <h3 data-group-heading className="flex min-w-0 items-center gap-3 rounded-md bg-[var(--muted)] px-3 py-2 text-sm font-medium text-[var(--foreground)]">
    <span className="min-w-0 flex-1">{children}</span><span data-group-count className="shrink-0 tabular-nums text-[var(--muted-foreground)]">{count}</span>
  </h3>;
}
function Row({ href, rowKey, title, detail, overdue = false, icon: Icon, action }: { href: string; rowKey: string; title: ReactNode; detail?: ReactNode; overdue?: boolean; icon?: LucideIcon; action?: string }) {
  return <li data-item={rowKey} className="min-w-0">
    <Link href={href} prefetch={false} style={overdue ? { borderLeftColor: readableColor(categories.overdue.color) } : undefined} className={`${action ? "grid grid-cols-[auto_minmax(0,1fr)] gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)_auto]" : "flex"} min-h-14 min-w-0 items-center gap-x-3 rounded px-2 py-3 text-sm hover:bg-[var(--muted)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] active:bg-[var(--muted)] ${overdue ? "border-l-3" : ""}`}>
      {Icon && <span data-required-icon className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--muted)]" style={{ color: readableColor(categories.must_do.color) }}><Icon aria-hidden="true" className="size-4" /></span>}
      <span className="min-w-0 flex-1">
        <span className="block font-medium leading-6">{title}</span>
        {detail && <span data-detail className="block text-xs leading-5 tabular-nums text-[var(--muted-foreground)]">{detail}</span>}
      </span>
      {action ? <span data-row-action className="col-start-2 inline-flex min-h-11 w-max shrink-0 items-center justify-self-start whitespace-nowrap rounded-lg border px-3 text-xs font-medium leading-5 [overflow-wrap:normal] sm:col-start-3 sm:row-start-1 sm:min-h-9 sm:justify-self-end" style={{ color: readableColor(categories.must_do.color), borderColor: `color-mix(in oklch, ${categories.must_do.color} 30%, var(--border))`, backgroundColor: `color-mix(in oklch, ${categories.must_do.color} 9%, var(--card))` }}>{action}</span> : <ChevronRight data-row-arrow aria-hidden="true" className="size-4 shrink-0 text-[var(--muted-foreground)]" />}
    </Link>
  </li>;
}

function RecurringTitle({ task }: { task: { content: string; thai_content: string } }) {
  return <>{task.thai_content && <><span lang="th">{task.thai_content}</span> / </>}<span>{task.content}</span></>;
}

function RecurringRow({ task, pending, processing, onDone }: {
  task: Extract<MyToday["must_do"][number], { kind: "recurring" }>;
  pending: boolean; processing: boolean; onDone?: () => void;
}) {
  return <li data-item={task.key} className="min-w-0">
    <div className="grid min-h-14 min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded px-2 py-3 text-sm sm:grid-cols-[auto_minmax(0,1fr)_auto]">
      <span data-required-icon className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--muted)]" style={{ color: readableColor(categories.must_do.color) }}><Repeat aria-hidden="true" className="size-4" /></span>
      <span className="min-w-0">
        <span data-recurring-title className="block font-medium leading-6"><RecurringTitle task={task} /></span>
        <span data-detail className="block text-xs leading-5 text-[var(--muted-foreground)]">{task.frequency === "workday" ? t.recurringWorkday : task.frequency === "weekly" ? t.recurringWeekly(task.weekdays) : t.recurringMonthly(task.month_day)}</span>
      </span>
      {onDone && <Button data-recurring-done={task.task_id} data-row-action type="button" size="sm" variant="outline" disabled={pending} aria-busy={processing} onClick={onDone}
        className="col-start-2 min-h-11 w-max justify-self-start text-xs sm:col-start-3 sm:row-start-1 sm:min-h-9 sm:justify-self-end"
        style={{ color: readableColor(categories.must_do.color), borderColor: `color-mix(in oklch, ${categories.must_do.color} 30%, var(--border))`, backgroundColor: `color-mix(in oklch, ${categories.must_do.color} 9%, var(--card))` }}>{processing ? t.recurringProcessing : t.recurringDone}</Button>}
    </div>
  </li>;
}

function FollowedItems({ items }: { items: MyToday["followed"] }) {
  const groups = (["todo", "issue"] as const).map(kind => ({ kind, items: items.filter(item => item.kind === kind).sort((a, b) => Number(b.urgent) - Number(a.urgent)) })).filter(group => group.items.length);
  return <div className="space-y-4 py-1">{groups.map(group => <div key={group.kind} data-followed-group={group.kind}>
    {groups.length > 1 && <GroupTitle count={group.items.length}>{group.kind === "todo" ? t.todos : t.issues}</GroupTitle>}
    <RowList>{group.items.map(item => <Row key={item.key} rowKey={item.key} href={item.href}
      title={<>{item.kind === "issue" && <>{t.issue} · </>}{item.content}{item.content_zh && item.content_zh !== item.content && <> / {item.content_zh}</>}{item.urgent && <Badge urgent>{t.urgent}</Badge>}</>}
      detail={<>{t.assignedBy}: {item.created_by || "—"} · {item.age_days} {t.age}</>} />)}</RowList>
  </div>)}</div>;
}

function OtherSteps({ items }: { items: MyToday["other_steps"] }) {
  const [expanded, setExpanded] = useState(false);
  const byBusiness = new Map<string, MyToday["other_steps"]>();
  for (const step of [...items].sort((a, b) => b.idle_days - a.idle_days || a.step_id - b.step_id)) {
    const business = step.business.trim();
    const group = byBusiness.get(business) ?? [];
    group.push(step);
    byBusiness.set(business, group);
  }
  // 输入已按闲置时长排序；首次出现即为该业务线最久未动的一条。空业务线固定最后。
  const groups = [...byBusiness].sort(([a], [b]) => Number(!a) - Number(!b));
  const visibleIds = new Set(groups.flatMap(([, steps]) => steps).slice(0, expanded ? items.length : 8).map(step => step.step_id));
  return <>
    <div id="other-step-list" className="space-y-4 py-1">{groups.map(([business, steps]) => {
      const visible = steps.filter(step => visibleIds.has(step.step_id));
      if (!visible.length) return null;
      return <div key={business} data-business-group={business}>
        <GroupTitle count={steps.length}>{business || t.otherBusiness}</GroupTitle>
        <RowList>{visible.map(s => <Row key={s.step_id} rowKey={`step:${s.step_id}`} href={s.href}
          title={<>{s.customer} · {s.step}{s.stale && <Badge>{s.idle_days} {t.idle}</Badge>}</>}
          detail={!s.stale && <>{s.idle_days} {t.idle}</>} />)}</RowList>
      </div>;
    })}</div>
    {items.length > 8 && <div className="mt-2 border-t border-[var(--border)] py-3 text-center">
      <Button data-expand-steps size="sm" variant="outline" className="min-h-11 max-w-full whitespace-normal" aria-expanded={expanded} aria-controls="other-step-list" onClick={() => setExpanded(value => !value)}>{expanded ? t.collapseSteps : t.expandSteps(items.length - 8)}</Button>
    </div>}
  </>;
}

export default function MyTodayPage() {
  return <Suspense fallback={<p role="status">{t.loading}</p>}><MyTodayContent /></Suspense>;
}

function MyTodayContent() {
  const { user, token } = useAuth();
  const searchParams = useSearchParams();
  const employeeId = user?.role === "admin" ? searchParams.get("employee_id") : null;
  const endpoint = employeeId === null ? "/api/my-today" : `/api/my-today?employee_id=${encodeURIComponent(employeeId)}`;
  const staff = user?.role === "employee" || user?.role === "admin";
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{ token: string; endpoint: string; revision: number; data?: ViewedMyToday; error?: string } | null>(null);
  const busy = useRef(false);
  const [pendingTask, setPendingTask] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (!staff || !token) return;
    const controller = new AbortController();
    async function load() {
      try {
        const res = await fetch(endpoint, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: controller.signal });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || (res.status === 403 ? t.denied : t.error));
        if (!controller.signal.aborted) setLoaded({ token: token!, endpoint, revision, data });
      } catch (error) {
        if (!controller.signal.aborted) setLoaded({ token: token!, endpoint, revision, error: error instanceof Error ? error.message : t.error });
      }
    }
    void load();
    return () => controller.abort();
  }, [staff, token, revision, endpoint]);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible" && !busy.current) setRevision(r => r + 1); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);
  if (!staff) return <p role="alert">{t.denied}</p>;
  const result = loaded?.token === token && loaded.endpoint === endpoint && loaded.revision === revision ? loaded : null;
  const data = result?.data;
  const loading = !result;
  const total = data ? data.overdue.length + data.must_do.length + data.followed.length + data.other_steps.length + data.certificates.length : 0;
  const hasCompletedRecurring = !!data?.recurring_done.length;
  const canComplete = user?.role === "employee" && !searchParams.has("employee_id");
  async function changeRecurring(taskId: number, done: boolean) {
    if (!canComplete || !token || busy.current) return;
    busy.current = true;
    setPendingTask(taskId);
    setActionError(null);
    try {
      const res = await fetch("/api/recurring-tasks/done", { method: done ? "POST" : "DELETE", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ task_id: taskId }) });
      const updated = await res.json();
      if (!res.ok) throw new Error(updated.error || t.recurringError);
      setLoaded(current => current?.token === token && current.endpoint === endpoint && current.revision === revision ? { ...current, data: updated } : current);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t.recurringError);
    } finally {
      busy.current = false;
      setPendingTask(null);
    }
  }
  return <div data-my-today className="min-w-0 space-y-7 [contain:inline-size] [overflow-wrap:anywhere]">
    <header className="min-w-0 space-y-3">
      {employeeId !== null && <div data-viewing-employee className="flex min-w-0 flex-wrap items-center justify-between gap-3 text-sm">
        <p>{data?.viewing_employee ? `正在看：${data.viewing_employee.name}的今日` : "正在查看员工的今日"}</p>
        <Button size="sm" variant="outline" className="min-h-11" render={<Link href="/boss-today" />}>返回老板今日</Button>
      </div>}
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <h1 className="min-w-0 font-display text-2xl font-light tracking-tight">{t.title}</h1>
        <Button size="sm" variant="outline" className="min-h-11 shrink-0" disabled={loading || pendingTask !== null} onClick={() => setRevision(r => r + 1)}>{loading ? t.loading : t.refresh}</Button>
      </div>
      {data && <div className="space-y-2 text-sm text-[var(--muted-foreground)]">
        <p><time dateTime={data.today} className="tabular-nums">{data.today}</time> · {t.bangkok}</p>
        {(total > 0 || hasCompletedRecurring) && <nav data-summary aria-label={t.title} className="flex min-w-0 gap-3 overflow-x-auto pb-2 pt-2">
          {sectionNames.map(name => {
            const [thai, chinese] = t[name].split(" / ");
            const count = name === "other_steps" || name === "certificates" ? data[name].length : data.summary[name];
            const Tag = count ? "a" : "span";
            return <Tag key={name} data-summary-link={name} href={count ? `#section-${name}` : undefined} aria-disabled={!count || undefined} onClick={count ? event => {
              event.preventDefault();
              document.getElementById(`section-${name}`)?.scrollIntoView({ block: "start", behavior: "instant" });
            } : undefined} style={{ borderTopColor: categories[name].color }} className={`min-w-32 flex-1 rounded-lg border border-t-3 border-[var(--border)] bg-[var(--card)] px-3 py-3 ${count ? "hover:bg-[var(--muted)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] active:bg-[var(--muted)]" : "opacity-45"}`}>
              <span data-summary-number className="block text-3xl font-semibold leading-none tabular-nums" style={{ color: readableColor(categories[name].color) }}>{count}</span>
              <span className="mt-2 block text-xs leading-5 text-[var(--foreground)] sm:text-sm" lang="th">{thai}</span>
              <span className="block text-xs leading-5" lang="zh">{chinese}</span>
            </Tag>;
          })}
        </nav>}
      </div>}
    </header>
    {loading && <p role="status">{t.loading}</p>}
    {result?.error && <p role="alert" className="text-sm" style={{ color: readableColor(categories.overdue.color) }}>{result.error}</p>}
    {actionError && <p role="alert" className="text-sm text-[var(--destructive)]">{actionError}</p>}
    {data && <div className="min-w-0 space-y-7" aria-live="polite">
      {!total && !hasCompletedRecurring && <div data-empty-card className="min-w-0 rounded-xl border border-[var(--border)] bg-[var(--card)] text-[var(--card-foreground)]">
        <div className="flex justify-center border-b border-[var(--border)] py-4" style={{ backgroundColor: "color-mix(in oklch, var(--success) 9%, var(--card))" }}>
          <span className="flex size-10 items-center justify-center rounded-full text-[var(--success)]" style={{ backgroundColor: "color-mix(in oklch, var(--success) 15%, var(--card))" }}><CircleCheck aria-hidden="true" className="size-5" /></span>
        </div>
        <p data-empty className="px-4 py-10 text-center text-sm text-[var(--muted-foreground)]">{t.empty}</p>
      </div>}
      <Section name="overdue" count={data.overdue.length}><RowList>{data.overdue.map(s => <Row key={s.step_id} rowKey={`step:${s.step_id}`} href={s.href} overdue
        title={<>{s.business} · {s.customer} · {s.step}{s.escalated && <Badge urgent>{t.escalated}</Badge>}{s.follow_up && <Badge>{t.chase}</Badge>}</>}
        detail={<span className="flex flex-wrap gap-x-3" style={s.escalated ? { color: readableColor(categories.overdue.color) } : undefined}>
          <span>{t.elapsedWorkdays(s.elapsed_days)}</span>
          <span>{t.expectedDays(s.expected_days)}</span>
          <span data-overdue-days className="font-medium" style={{ color: readableColor(categories.overdue.color) }}>{t.overdueDays(s.elapsed_days - s.expected_days)}</span>
          {s.escalated && <span data-escalation-notice className="w-full font-medium" style={{ color: readableColor(categories.overdue.color) }}>หัวหน้าเห็นแล้ว / 老板已经看到</span>}
        </span>} />)}</RowList></Section>
      <Section name="must_do" count={data.must_do.length} keepVisible={hasCompletedRecurring}><RowList>{data.must_do.map(item => item.kind === "recurring" ?
        <RecurringRow key={item.key} task={item} pending={pendingTask !== null} processing={pendingTask === item.task_id} onDone={canComplete ? () => void changeRecurring(item.task_id, true) : undefined} /> :
        <Row key={item.key} rowKey={item.key} href={item.href} icon={requiredKinds[item.kind].icon} action={requiredKinds[item.kind].action}
          title={item.kind === "checkout" ? (item.yesterday ? t.checkoutYesterday : t.checkoutOn(item.date)) : item.kind === "attendance" || item.kind === "report" ? t[item.kind] : <>{t[item.kind]} · {item.date}</>}
          detail={item.kind === "checkout" && item.pending ? <span data-checkout-pending>{t.checkoutPending}</span> : undefined} />)}</RowList>
        {hasCompletedRecurring && <div data-recurring-completed className="flex min-w-0 flex-wrap items-center gap-x-3 border-t border-[var(--border)] px-2 py-2 text-xs leading-5 text-[var(--muted-foreground)]">
          <span>{t.recurringCompleted}：</span>
          {data.recurring_done.map(task => <span key={task.task_id} data-completed-task={task.task_id} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2">
            <span className="min-w-0"><RecurringTitle task={task} /> · <time dateTime={task.completed_at} className="tabular-nums">{toThaiTimeOnly(task.completed_at)}</time></span>
            {canComplete && <Button data-recurring-undo={task.task_id} size="sm" variant="ghost" className="min-h-11 text-xs text-[var(--muted-foreground)]" disabled={pendingTask !== null} aria-busy={pendingTask === task.task_id} onClick={() => void changeRecurring(task.task_id, false)}>{pendingTask === task.task_id ? t.recurringProcessing : t.recurringUndo}</Button>}
          </span>)}
        </div>}
      </Section>
      <Section name="followed" count={data.followed.length}><FollowedItems items={data.followed} /></Section>
      <Section name="other_steps" count={data.other_steps.length}><OtherSteps key={`${token}:${endpoint}`} items={data.other_steps} /></Section>
      <Section name="certificates" count={data.certificates.length}><RowList>{data.certificates.map(c => <Row key={c.id} rowKey={`certificate:${c.id}`} href={c.href}
        title={<>{c.customer} · {c.number || "—"}</>} detail={<>{t.expiry} {c.expiry_date} · {c.days_left} {t.left}</>} />)}</RowList></Section>
    </div>}
  </div>;
}
