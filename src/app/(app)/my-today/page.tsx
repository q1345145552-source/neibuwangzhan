"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { Suspense, useEffect, useState, type ReactNode } from "react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import type { MyToday } from "@/lib/my-today";
import type { ViewedMyToday } from "@/lib/boss-today-staff";
import { myTodayLabels as t } from "@/lib/my-today-labels";

function Badge({ children, urgent = false }: { children: ReactNode; urgent?: boolean }) {
  return <span className={`ml-2 inline-block rounded px-1.5 py-0.5 align-middle text-xs font-medium ${urgent ? "bg-[var(--destructive)] text-[var(--destructive-foreground)]" : "bg-[var(--warning)] text-[var(--destructive-foreground)]"}`}>{children}</span>;
}
function Section({ name, count, children }: { name: keyof Pick<MyToday, "overdue" | "must_do" | "followed" | "other_steps" | "certificates">; count: number; children: ReactNode }) {
  if (!count) return null;
  return <section id={`section-${name}`} data-section={name} aria-labelledby={`heading-${name}`} className="min-w-0 scroll-mt-6">
    <h2 id={`heading-${name}`} className="mb-2 text-base font-medium">{t[name]} <span data-count className="ml-1 tabular-nums text-[var(--muted-foreground)]">({count})</span></h2>
    <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">{children}</ul>
  </section>;
}
function Row({ href, rowKey, title, detail, overdue = false }: { href: string; rowKey: string; title: ReactNode; detail?: ReactNode; overdue?: boolean }) {
  return <li data-item={rowKey} className="min-w-0">
    <Link href={href} prefetch={false} className={`flex min-h-14 min-w-0 items-center gap-3 rounded px-2 py-3 text-sm hover:bg-[var(--muted)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] active:bg-[var(--muted)] ${overdue ? "border-l-3 border-[var(--destructive)]" : ""}`}>
      <span className="min-w-0 flex-1">
        <span className="block font-medium leading-6">{title}</span>
        {detail && <span data-detail className="block text-xs leading-5 tabular-nums text-[var(--muted-foreground)]">{detail}</span>}
      </span>
      <ChevronRight data-row-arrow aria-hidden="true" className="size-4 shrink-0 text-[var(--muted-foreground)]" />
    </Link>
  </li>;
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
    const refresh = () => { if (document.visibilityState === "visible") setRevision(r => r + 1); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, []);
  if (!staff) return <p role="alert">{t.denied}</p>;
  const result = loaded?.token === token && loaded.endpoint === endpoint && loaded.revision === revision ? loaded : null;
  const data = result?.data;
  const loading = !result;
  const total = data ? data.overdue.length + data.must_do.length + data.followed.length + data.other_steps.length + data.certificates.length : 0;
  return <div data-my-today className="min-w-0 space-y-7 [overflow-wrap:anywhere]">
    <header className="min-w-0 space-y-3">
      {employeeId !== null && <div data-viewing-employee className="flex min-w-0 flex-wrap items-center justify-between gap-3 text-sm">
        <p>{data?.viewing_employee ? `正在看：${data.viewing_employee.name}的今日` : "正在查看员工的今日"}</p>
        <Button size="sm" variant="outline" className="min-h-11" render={<Link href="/boss-today" />}>返回老板今日</Button>
      </div>}
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <h1 className="min-w-0 font-display text-2xl font-light tracking-tight">{t.title}</h1>
        <Button size="sm" variant="outline" className="min-h-11 shrink-0" disabled={loading} onClick={() => setRevision(r => r + 1)}>{loading ? t.loading : t.refresh}</Button>
      </div>
      {data && <div className="space-y-2 text-sm text-[var(--muted-foreground)]">
        <p><time dateTime={data.today} className="tabular-nums">{data.today}</time> · {t.bangkok}</p>
        <nav data-summary aria-label={t.title} className="grid grid-cols-3 gap-2 pt-2 sm:gap-4">
          {(["overdue", "must_do", "followed"] as const).map(name => {
            const [thai, chinese] = t[name].split(" / ");
            return <a key={name} data-summary-link={name} href={`#section-${name}`} onClick={event => {
              event.preventDefault();
              document.getElementById(`section-${name}`)?.scrollIntoView({ block: "start", behavior: "instant" });
            }} className="min-w-0 rounded border border-[var(--border)] px-2 py-3 hover:bg-[var(--muted)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] active:bg-[var(--muted)] sm:px-4">
              <span data-summary-number className={`block text-3xl font-semibold leading-none tabular-nums ${name === "overdue" && data.summary.overdue > 0 ? "text-[var(--destructive)]" : "text-[var(--foreground)]"}`}>{data.summary[name]}</span>
              <span className="mt-2 block text-xs leading-5 text-[var(--foreground)] sm:text-sm" lang="th">{thai}</span>
              <span className="block text-xs leading-5" lang="zh">{chinese}</span>
            </a>;
          })}
        </nav>
      </div>}
    </header>
    {loading && <p role="status">{t.loading}</p>}
    {result?.error && <p role="alert" className="text-sm text-[var(--destructive)]">{result.error}</p>}
    {data && <div className="min-w-0 space-y-7" aria-live="polite">
      {!total && <p data-empty className="py-12 text-center text-sm text-[var(--muted-foreground)]">{t.empty}</p>}
      <Section name="overdue" count={data.overdue.length}>{data.overdue.map(s => <Row key={s.step_id} rowKey={`step:${s.step_id}`} href={s.href} overdue
        title={<>{s.business} · {s.customer} · {s.step}{s.escalated && <Badge urgent>{t.escalated}</Badge>}{s.follow_up && <Badge>{t.chase}</Badge>}</>}
        detail={<span className={`flex flex-wrap gap-x-3 ${s.escalated ? "text-[var(--destructive)]" : ""}`}>
          <span>{t.elapsedWorkdays(s.elapsed_days)}</span>
          <span>{t.expectedDays(s.expected_days)}</span>
          <span data-overdue-days className="font-medium text-[var(--destructive)]">{t.overdueDays(s.elapsed_days - s.expected_days)}</span>
          {s.escalated && <span data-escalation-notice className="w-full font-medium text-[var(--destructive)]">หัวหน้าเห็นแล้ว / 老板已经看到</span>}
        </span>} />)}</Section>
      <Section name="must_do" count={data.must_do.length}>{data.must_do.map(item => <Row key={item.key} rowKey={item.key} href={item.href}
        title={item.kind === "attendance" || item.kind === "report" ? t[item.kind] : <>{t[item.kind]} · {item.date}</>} />)}</Section>
      <Section name="followed" count={data.followed.length}>{data.followed.map(item => <Row key={item.key} rowKey={item.key} href={item.href}
        title={<>{item.kind === "issue" && <>{t.issue} · </>}{item.content}{item.content_zh && item.content_zh !== item.content && <> / {item.content_zh}</>}{item.urgent && <Badge urgent>{t.urgent}</Badge>}</>}
        detail={<>{t.assignedBy}: {item.created_by || "—"} · {item.age_days} {t.age}</>} />)}</Section>
      <Section name="other_steps" count={data.other_steps.length}>{data.other_steps.map(s => <Row key={s.step_id} rowKey={`step:${s.step_id}`} href={s.href}
        title={<>{s.business} · {s.customer} · {s.step}{s.stale && <Badge>{s.idle_days} {t.idle}</Badge>}</>}
        detail={!s.stale && <>{s.idle_days} {t.idle}</>} />)}</Section>
      <Section name="certificates" count={data.certificates.length}>{data.certificates.map(c => <Row key={c.id} rowKey={`certificate:${c.id}`} href={c.href}
        title={<>{c.customer} · {c.number || "—"}</>} detail={<>{t.expiry} {c.expiry_date} · {c.days_left} {t.left}</>} />)}</Section>
    </div>}
  </div>;
}
