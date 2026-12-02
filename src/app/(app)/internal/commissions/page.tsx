"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { fetchWithAuth } from "@/lib/api";
import { bangkokMonthKey, toThaiTime } from "@/lib/time";
import { parseCommissionUnits } from "@/lib/commission-settings-values";
import type { CommissionDetail, CommissionOverview } from "@/lib/commission-overview";

const endpoint = "/api/internal/commissions";
const inputClass = "min-w-0 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm outline-none focus-visible:border-[var(--primary)] focus-visible:ring-2 focus-visible:ring-[var(--ring)] disabled:opacity-50";
const cellClass = "px-4 py-2.5 text-left whitespace-nowrap";
const numberClass = "px-4 py-2.5 text-right whitespace-nowrap tabular-nums";
const stickyClass = `${cellClass} sticky left-0 z-10 bg-inherit`;
const rowClass = "group border-t border-[var(--border)] bg-[var(--card)] hover:bg-[var(--muted)]";
const tableClass = "w-full text-sm [&_th]:font-medium [&_thead]:bg-[var(--muted)] [&_thead_tr]:bg-inherit [&_thead_th]:bg-inherit [&_thead]:text-[var(--muted-foreground)]";
const sectionClass = "min-w-0 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--card)]";
const money = (cents: number) => (cents / 100).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amountClass = (cents: number) => cents < 0 ? "text-[var(--destructive)]" : "";
const badgeClass = "inline-flex rounded-md px-1 py-0.5 text-xs font-medium whitespace-nowrap";
const badgeTone = {
  success: "bg-[var(--success)] text-[var(--success-foreground)]",
  warning: "bg-[var(--warning)] text-[var(--warning-foreground)]",
  destructive: "bg-[var(--destructive)] text-[var(--destructive-foreground)]",
  neutral: "bg-[var(--muted)] text-[var(--muted-foreground)]",
};
type Action = { pendingId: number; kind: "assign" | "decline"; orderId: string } | { target: CommissionDetail; kind: "amount" | "transfer"; orderId: string }
  | { reviewId: number; kind: "resolve-review"; orderId: string };

const orderCellClass = `${stickyClass} w-[200px] min-w-[200px]`;
const orderLinkClass = "block font-mono text-xs font-normal whitespace-normal [overflow-wrap:normal] text-[var(--primary)] hover:underline";

function TableScroll({ children, label }: { children: ReactNode; label: string }) {
  const scrollArea = useRef<HTMLDivElement>(null);
  const [hasMoreRight, setHasMoreRight] = useState(false);
  useEffect(() => {
    const area = scrollArea.current;
    if (!area) return;
    const update = () => setHasMoreRight(area.scrollWidth - area.clientWidth - area.scrollLeft > 1);
    const observer = new ResizeObserver(update);
    observer.observe(area);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    area.addEventListener("scroll", update, { passive: true });
    update();
    return () => { observer.disconnect(); area.removeEventListener("scroll", update); };
  }, []);
  return <div className="relative">
    <div ref={scrollArea} className="overflow-x-auto" role="region" aria-label={label} tabIndex={0}>{children}</div>
    {hasMoreRight && <div data-scroll-hint="right" aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 z-20 w-5 bg-[linear-gradient(to_right,transparent,color-mix(in_oklch,var(--foreground)_14%,transparent))]" />}
  </div>;
}

function ActionForm({ action, participants, onDone, onCancel }: {
  action: Action; participants: CommissionOverview["participants"]; onDone: () => void; onCancel: () => void;
}) {
  const [kind, setKind] = useState(action.kind);
  const [employeeId, setEmployeeId] = useState("");
  const [value, setValue] = useState("target" in action ? (action.target.effective_cents / 100).toFixed(2) : "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false), request = useRef({ fingerprint: "", key: "" });
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId(), descriptionId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { element?.close(); document.body.style.overflow = previousOverflow; };
  }, []);
  async function submit() {
    if (lock.current) return;
    if (kind !== "assign" && !reason.trim()) { setError("必须填写原因"); return; }
    if ((kind === "assign" || kind === "transfer") && !employeeId) { setError("请选择参与返佣的人"); return; }
    if (kind === "assign") {
      const rate = parseCommissionUnits(value, 2, 10000);
      if (rate === undefined || rate <= 0) { setError("比例要大于 0、不超过 100，最多两位小数"); return; }
    }
    if (kind === "amount" && !/^-?\d+(?:\.\d{1,2})?$/.test(value)) { setError("金额必须是数字，最多两位小数"); return; }
    if (kind === "transfer" && "target" in action && Number(employeeId) === action.target.effective_employee_id) { setError("还是原来的人，不需要调整"); return; }
    const body = { kind, reason, ...(kind === "assign" || kind === "transfer" ? { employeeId: Number(employeeId) } : {}),
      ...(kind === "assign" ? { rate: value } : kind === "amount" ? { amount: value } : {}),
      ...("pendingId" in action ? { pendingId: action.pendingId } : "reviewId" in action ? { reviewId: action.reviewId } : { targetKey: action.target.key, version: action.target.version }) };
    const fingerprint = JSON.stringify(body);
    if (request.current.fingerprint !== fingerprint) request.current = { fingerprint, key: crypto.randomUUID() };
    lock.current = true; setBusy(true); setError("");
    try {
      const response = await fetchWithAuth(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, requestKey: request.current.key }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "保存失败，请重试");
      onDone();
    } catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { lock.current = false; setBusy(false); }
  }
  return <dialog ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId} onCancel={e => { e.preventDefault(); if (!lock.current) onCancel(); }} className="m-auto max-h-[85dvh] w-[calc(100%_-_2rem)] max-w-lg overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--card)] p-6 text-[var(--foreground)] backdrop:bg-[color-mix(in_oklch,var(--foreground),transparent_50%)]">
    <section aria-label="返佣处理">
    <h2 id={titleId} className="text-lg font-medium">{action.orderId} · {"pendingId" in action ? kind === "assign" ? "指定返佣" : "确认不返" : "reviewId" in action ? "已处理" : "调整返佣"}</h2>
    <p id={descriptionId} className="mt-2 text-sm text-[var(--muted-foreground)]">{"reviewId" in action ? "如需变动，请先在每笔明细中使用“调整”记好金额，再标记已处理；不需要变动也可以直接填写原因后确认。" : "target" in action ? `本笔当前归属：${action.target.effective_employee_name}；调整后累计金额：${money(action.target.effective_cents)} ${action.target.currency}。本次调整计入当前月份。` : kind === "assign" ? "请选择拿返佣的人和比例。指定返佣计入当前月份。" : "请填写这张单不返佣的原因，确认后将移出待处理。"}</p>
    <form className="mt-5 flex flex-col gap-4" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {"target" in action && <label className="flex flex-col gap-2 text-sm">调整方式<select className={inputClass} value={kind} disabled={busy} onChange={e => { setKind(e.target.value as "amount" | "transfer"); setError(""); }}><option value="amount">改金额</option><option value="transfer">改给别人</option></select></label>}
      {(kind === "assign" || kind === "transfer") && <label className="flex flex-col gap-2 text-sm">拿返佣的人<select className={inputClass} value={employeeId} disabled={busy} onChange={e => setEmployeeId(e.target.value)} required><option value="">请选择</option>{participants.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
      {(kind === "assign" || kind === "amount") && <label className="flex flex-col gap-2 text-sm">{kind === "assign" ? "比例（%）" : "调整后金额（原币种）"}<input className={inputClass} inputMode="decimal" value={value} disabled={busy} onChange={e => setValue(e.target.value)} required /></label>}
      <label className="flex flex-col gap-2 text-sm">原因{kind === "assign" ? "（可选）" : "（必填）"}<textarea className={`${inputClass} min-h-24 resize-y`} value={reason} maxLength={2000} disabled={busy} required={kind !== "assign"} onChange={e => setReason(e.target.value)} /></label>
      {error && <p role="alert" className="text-sm text-[var(--destructive)]">{error}</p>}
      <div className="flex justify-end gap-2 border-t border-[var(--border)] pt-4"><Button size="sm" variant="outline" type="button" disabled={busy} onClick={onCancel}>取消</Button><Button size="sm" type="submit" disabled={busy}>{busy ? "保存中…" : "确认"}</Button></div>
    </form>
    </section>
  </dialog>;
}

export default function CommissionsPage() {
  const { user, token } = useAuth();
  const [month, setMonth] = useState(bangkokMonthKey);
  const [employeeId, setEmployeeId] = useState("");
  const [loaded, setLoaded] = useState<{ query: string; token: string | null; data: CommissionOverview } | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const pendingArea = useRef<HTMLElement>(null), checkLock = useRef(false);
  const query = new URLSearchParams({ month, ...(employeeId ? { employeeId } : {}) }).toString();
  const data = loaded?.token === token && loaded.query === query ? loaded.data : null;
  useEffect(() => {
    if (user?.role !== "admin") return;
    let cancelled = false;
    fetchWithAuth(`${endpoint}?${query}`, { cache: "no-store" }).then(async response => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "加载失败，请重试");
      if (!cancelled) { setLoaded({ token, query, data: result }); setError(""); }
    }).catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : "加载失败，请重试"); });
    return () => { cancelled = true; };
  }, [user?.role, token, query, retry]);
  function openAction(next: Action) { setAction(next); }
  async function checkDeals() {
    if (checkLock.current) return;
    checkLock.current = true; setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetchWithAuth("/api/internal/commission-settings/check", { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "检查失败，请重试");
      setMessage(`检查完成：新记 ${result.commissions} 笔返佣，${result.pending} 笔待处理；已核对扣回和补回。`); setRetry(n => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : "检查失败，请重试"); }
    finally { checkLock.current = false; setBusy(false); }
  }
  async function exportExcel() {
    setExportBusy(true); setError("");
    try {
      const response = await fetchWithAuth(`${endpoint}/export?${query}`, { cache: "no-store" });
      if (!response.ok) throw new Error((await response.json()).error || "导出失败");
      const url = URL.createObjectURL(await response.blob()), a = document.createElement("a");
      a.href = url; a.download = `commissions-${month}.xlsx`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setError(e instanceof Error ? e.message : "导出失败，请重试"); }
    finally { setExportBusy(false); }
  }
  if (!user) return <p>请先登录</p>;
  if (user.role !== "admin") return <p role="alert" className="py-12 text-center text-[var(--muted-foreground)]">没有权限，只有管理员可以打开返佣</p>;
  const totals = data?.summary.reduce((sum, row) => ({
    cny: sum.cny + row.cny_cents, thb: sum.thb + row.thb_cents,
    converted: sum.converted + (row.converted_thb_cents ?? 0) + row.thb_cents,
  }), { cny: 0, thb: 0, converted: 0 });
  const pendingCount = data ? data.pending.length + data.manualReviews.length : 0;
  return <div className="flex min-w-0 flex-col gap-6 text-[var(--foreground)] [contain:inline-size]">
    <header className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
      <div className="shrink-0"><h1 className="font-display text-2xl font-light tracking-tight text-[var(--foreground)]">返佣</h1><p className="mt-0.5 text-sm text-[var(--muted-foreground)]">按曼谷时间查看每月返佣，处理需要你确认的单。</p></div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 xl:justify-end">
        <label className="flex min-w-0 items-center gap-2 text-sm"><span className="sr-only">月份</span><input aria-label="月份" type="month" className={`${inputClass} h-9 w-39`} value={month} disabled={!!action} onChange={e => { if (e.target.value) { setMonth(e.target.value); setError(""); } }} /></label>
        <label className="flex min-w-0 items-center gap-2 text-sm"><span className="sr-only">按人筛选</span><select aria-label="按人筛选" className={`${inputClass} h-9 max-w-44`} value={employeeId} disabled={!!action} onChange={e => setEmployeeId(e.target.value)}><option value="">全部人员</option>{(data ?? loaded?.data)?.filterPeople.map(p => <option key={`${p.id}:${p.name}`} value={p.id}>{p.name}</option>)}</select></label>
        <Button size="sm" variant="outline" disabled={!data || exportBusy || !!action} onClick={() => void exportExcel()}>{exportBusy ? "导出中…" : "导出 Excel"}</Button>
        <Button size="sm" variant="outline" disabled={busy || !!action} onClick={() => void checkDeals()}>{busy ? "检查中…" : "立即检查成交"}</Button>
        <Link href="/internal/commission-settings" className="px-1 py-2 text-sm text-[var(--primary)] underline-offset-4 hover:underline">返佣设置</Link>
      </div>
    </header>
    {message && <p role="status" className="text-sm text-[var(--muted-foreground)]">{message}</p>}
    {error && <div role="alert" className="text-sm text-[var(--destructive)]">{error} <Button size="sm" variant="outline" onClick={() => setRetry(n => n + 1)}>重试</Button></div>}
    {!data && !error && <p role="status">加载中…</p>}
    {action && data && <ActionForm key={JSON.stringify(action)} action={action} participants={data.participants} onCancel={() => setAction(null)} onDone={() => { setAction(null); setLoaded(null); setRetry(n => n + 1); setMessage(action.kind === "resolve-review" ? "已标记处理完成。" : "已保存，计入当前月份；原记录保持不变。"); }} />}
    {data && totals && <>
      <section aria-label="关键数字" className="border-y border-[var(--border)] py-5">
        <dl className="grid grid-cols-2 gap-x-5 gap-y-6 md:grid-cols-[1.3fr_1fr_1fr_1fr]">
          <div className="min-w-0"><dt className="text-sm text-[var(--muted-foreground)]">本月应发返佣（泰铢）</dt><dd data-metric="payable" className={`mt-2 text-3xl font-semibold tracking-tight tabular-nums ${amountClass(totals.converted)}`}>{data.exchange_rate_units === null ? "待设汇率" : money(totals.converted)}</dd></div>
          <div className="min-w-0"><dt className="text-sm text-[var(--muted-foreground)]">人民币返佣合计</dt><dd data-metric="cny" className={`mt-2 text-2xl font-medium tabular-nums ${amountClass(totals.cny)}`}>{money(totals.cny)}</dd></div>
          <div className="min-w-0"><dt className="text-sm text-[var(--muted-foreground)]">泰铢返佣合计</dt><dd data-metric="thb" className={`mt-2 text-2xl font-medium tabular-nums ${amountClass(totals.thb)}`}>{money(totals.thb)}</dd></div>
          <div className="min-w-0"><dt className="text-sm text-[var(--muted-foreground)]">待处理件数</dt><dd data-metric="pending" className="mt-2 text-2xl font-medium tabular-nums">{pendingCount > 0 ? <Button size="sm" variant="ghost" className="h-auto px-0 py-0 text-2xl text-[var(--warning)] hover:text-[var(--warning)]" onClick={() => { pendingArea.current?.scrollIntoView({ block: "start" }); pendingArea.current?.focus({ preventScroll: true }); }}>{pendingCount}<span className="ml-2 text-xs">去处理 →</span></Button> : 0}</dd></div>
        </dl>
        {data.exchange_rate_units !== null && <p className="mt-4 text-xs text-[var(--muted-foreground)] tabular-nums">本月汇率 1 元人民币 = {data.exchange_rate_units / 10000} 泰铢</p>}
      </section>
      {data.exchange_rate_units === null && <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),var(--background)_90%)] px-4 py-3 text-sm"><p>本月汇率未设置，人民币返佣暂时无法换成泰铢</p><Link href="/internal/commission-settings" className="font-medium text-[var(--primary)] underline underline-offset-4">去设置</Link></div>}
      <section ref={pendingArea} tabIndex={-1} className={`${sectionClass} scroll-mt-4 focus-visible:outline-2 focus-visible:outline-[var(--ring)]`} aria-label="待处理">
        <div className="p-5"><h2 className="font-medium">待处理（{pendingCount}）</h2><p className="mt-1 text-xs text-[var(--muted-foreground)]">包含所有月份，不受月份和人员筛选影响。指定返佣计入当前月份。</p></div>
        {!pendingCount ? <p className="px-5 pb-5 text-sm text-[var(--muted-foreground)]">没有待处理的单</p> : <>
          <h3 className="border-t border-[var(--border)] px-5 py-3 text-sm font-medium">要你指定给谁（{data.pending.length}）</h3>
          {!!data.pending.length && <div className="overflow-x-auto" role="region" aria-label="要你指定给谁表格" tabIndex={0}><table className={tableClass}><thead><tr>{["订单号", "客户", "实收", "原因", "处理"].map((t, i) => <th key={t} className={i === 0 ? orderCellClass : i === 2 ? numberClass : cellClass}>{t}</th>)}</tr></thead><tbody>
            {data.pending.map(p => <tr key={p.id} className={rowClass}><td className={orderCellClass}><Link className={orderLinkClass} href={`/orders/${encodeURIComponent(p.order_id)}`}>{p.order_id}</Link></td><td className={cellClass}>{p.customer_name}</td><td className={`${numberClass} ${amountClass(p.received_cents)}`}>{money(p.received_cents)} {p.currency}</td><td className={cellClass}>{p.reason}</td><td className={cellClass}><div className="flex gap-2"><Button size="sm" disabled={!!action || busy} onClick={() => openAction({ pendingId: p.id, orderId: p.order_id, kind: "assign" })}>指定返佣</Button><Button size="sm" variant="outline" disabled={!!action || busy} onClick={() => openAction({ pendingId: p.id, orderId: p.order_id, kind: "decline" })}>确认不返</Button></div></td></tr>)}
          </tbody></table></div>}
          <div className="border-t border-[var(--border)] px-5 py-3"><h3 className="text-sm font-medium">要你人工核对（{data.manualReviews.length}）</h3><p className="mt-1 text-xs text-[var(--muted-foreground)]">请先在每笔明细中用“调整”记好需要的金额，再点“已处理”并填原因；无需变动时也可直接处理。</p></div>
          {!!data.manualReviews.length && <TableScroll label="要你人工核对表格"><table className={`${tableClass} min-w-[1060px] table-fixed [&_td]:px-2 [&_th]:px-2`}>
            <colgroup>{[184, 112, 88, 192, 112, 112, 100, 160].map((width, i) => <col key={i} style={{ width: `${width / 1060 * 100}%` }} />)}</colgroup>
            <thead><tr>{["订单号", "建议变动", "已处理", "每人合计", "原来实收", "现在实收", "客户", "原因"].map((t, i) => <th key={t} className={i === 0 ? stickyClass : [1, 3, 4, 5].includes(i) ? numberClass : cellClass}>{t}</th>)}</tr></thead><tbody>
            {data.manualReviews.map(p => <tr key={p.id} className={rowClass}>
              <td className={stickyClass}><Link className={orderLinkClass} href={`/orders/${encodeURIComponent(p.order_id)}`}>{p.order_id}</Link></td>
              <td className={`${numberClass} ${amountClass(p.suggested_cents)}`}>{p.suggested_cents > 0 ? "+" : ""}{money(p.suggested_cents)} {p.currency}</td>
              <td className={cellClass}><Button size="sm" variant="outline" disabled={!!action || busy} onClick={() => openAction({ reviewId: p.id, orderId: p.order_id, kind: "resolve-review" })}>已处理</Button></td>
              <td className={numberClass}>{p.balances.map(b => <span className={`block ${amountClass(b.commission_cents)}`} key={`${b.employee_id}:${b.currency}`}>{b.employee_name}：{money(b.commission_cents)} {b.currency}</span>)}</td>
              <td className={`${numberClass} ${amountClass(p.previous_received_cents)}`}>{money(p.previous_received_cents)} {p.currency}</td>
              <td className={`${numberClass} ${amountClass(p.received_cents)}`}>{money(p.received_cents)} {p.currency}</td>
              <td className={cellClass}><span className="block truncate" title={p.customer_name}>{p.customer_name}</span></td>
              <td className={cellClass}><span className="block truncate" title={p.reason}>{p.reason}</span></td>
            </tr>)}
          </tbody></table></TableScroll>}
        </>}
      </section>
      <section className={sectionClass} aria-label="每月汇总"><div className="p-5"><h2 className="font-medium">每人汇总</h2><p className="mt-1 text-xs text-[var(--muted-foreground)]">{data.month} 每月汇总 · 笔数包含扣回、补回和手动调整，换算后合计包含原泰铢返佣。</p></div>
        <div className="overflow-x-auto" role="region" aria-label="每人汇总表格" tabIndex={0}><table className={tableClass}><thead><tr>{["姓名", "笔数", "人民币合计", "泰铢合计", "换算后泰铢合计"].map((t, i) => <th key={t} className={i === 0 ? stickyClass : numberClass}>{t}</th>)}</tr></thead><tbody>
          {data.summary.map(s => <tr key={s.employee_id} className={rowClass}><th className={stickyClass}>{s.employee_name}</th><td className={numberClass}>{s.count}</td><td className={`${numberClass} ${amountClass(s.cny_cents)}`}>{money(s.cny_cents)} CNY</td><td className={`${numberClass} ${amountClass(s.thb_cents)}`}>{money(s.thb_cents)} THB</td><td className={`${numberClass} ${amountClass((s.converted_thb_cents ?? 0) + s.thb_cents)}`}>{s.converted_thb_cents === null ? "待设汇率" : `${money(s.converted_thb_cents + s.thb_cents)} THB`}</td></tr>)}
        </tbody><tfoot><tr className="border-t border-[var(--border)] bg-[var(--card)] font-semibold [&_th]:font-semibold"><th className={stickyClass}>合计</th><td className={numberClass}>{data.details.length}</td><td className={`${numberClass} ${amountClass(totals.cny)}`}>{money(totals.cny)} CNY</td><td className={`${numberClass} ${amountClass(totals.thb)}`}>{money(totals.thb)} THB</td><td className={`${numberClass} ${amountClass(totals.converted)}`}>{data.exchange_rate_units === null ? "待设汇率" : `${money(totals.converted)} THB`}</td></tr></tfoot></table></div>
        {!data.summary.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">本月暂无返佣流水</p>}
      </section>
      <section className={sectionClass} aria-label="每笔明细"><div className="p-5"><h2 className="font-medium">每笔明细</h2><p className="mt-1 text-xs text-[var(--muted-foreground)]">保留每笔返佣和调整记录，点击订单号查看订单。</p></div><TableScroll label="每笔明细表格"><table className={`${tableClass} min-w-[972px] table-fixed [&_td]:px-2 [&_th]:px-2`}>
        <colgroup>{[184, 76, 72, 76, 128, 88, 44, 50, 44, 76, 48, 86].map((width, i) => <col key={i} style={{ width: `${width / 972 * 100}%` }} />)}</colgroup>
        <thead><tr>{["订单号", "拿返佣的人", "类型", "返佣金额", "工资单状态", "调整", "客户", "业务线 · 子服务", "币种", "实收", "比例", "成交时间（曼谷）"].map((t, i) => <th key={t} className={i === 0 ? stickyClass : [3, 9, 10].includes(i) ? numberClass : [7, 11].includes(i) ? "px-2 py-2.5 text-left whitespace-normal" : cellClass}>{t}</th>)}</tr></thead><tbody>
        {data.details.map(d => <tr key={d.key} className={rowClass}>
          <td className={stickyClass}><Link className={orderLinkClass} href={`/orders/${encodeURIComponent(d.order_id)}`}>{d.order_id}</Link></td>
          <td className={cellClass}><span className="block truncate" title={d.employee_name}>{d.employee_name}</span></td>
          <td className={cellClass}><span className={`${badgeClass} ${badgeTone[d.record_type === "扣回" ? "destructive" : d.record_type === "手动调整" ? "neutral" : "success"]}`}>{d.record_type}</span></td>
          <td className={`${numberClass} ${amountClass(d.commission_cents)}`}>{money(d.commission_cents)}</td>
          <td className={cellClass}><span className={`${badgeClass} ${badgeTone[d.payroll_status.startsWith("已进") ? "success" : d.payroll_status === "待设汇率" ? "warning" : "neutral"]}`}>{d.payroll_status === "未进工资单" ? "待进工资单" : d.payroll_status}</span></td>
          <td className={cellClass}>
            {d.record_type !== "手动调整" && <Button size="sm" variant="outline" disabled={!!action || busy} onClick={() => openAction({ target: d, kind: "amount", orderId: d.order_id })}>调整</Button>}
            <details className="mt-1 whitespace-normal"><summary className="cursor-pointer text-xs text-[var(--muted-foreground)]">调整历史（{d.history.length}）</summary><p className="mt-2 text-xs text-[var(--muted-foreground)]">记账时间（曼谷）：{toThaiTime(d.created_at)}</p>{d.history.length ? <ul className="mt-2 space-y-2 text-xs">{d.history.map(h => <li key={h.id}>{h.actor} · {toThaiTime(h.created_at)}<br />{h.employee_name}：<span className={`tabular-nums ${amountClass(h.commission_cents)}`}>{money(h.commission_cents)} {d.currency}</span><br />原因：{h.reason}</li>)}</ul> : <p className="mt-2 text-xs text-[var(--muted-foreground)]">暂无手动调整</p>}</details>
          </td>
          <td className={cellClass}><span className="block truncate" title={d.customer_name}>{d.customer_name}</span></td>
          <td className={cellClass}><span className="block truncate" title={`${d.business_type_name}${d.sub_service_name ? ` · ${d.sub_service_name}` : ""}`}>{d.business_type_name}{d.sub_service_name ? ` · ${d.sub_service_name}` : ""}</span></td>
          <td className={cellClass}>{d.currency}</td>
          <td className={`${numberClass} ${amountClass(d.received_cents)}`}>{money(d.received_cents)}</td>
          <td className={numberClass}>{d.rate_units === null ? "—" : `${d.rate_units / 100}%`}</td>
          <td className={`${cellClass} text-xs tabular-nums`}>{d.deal_at ? toThaiTime(d.deal_at).split(" ").map((part, i) => <span key={i} className="block">{part}</span>) : "待人工确认"}</td>
        </tr>)}
      </tbody></table></TableScroll>{!data.details.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">本月暂无明细</p>}</section>
    </>}
  </div>;
}
