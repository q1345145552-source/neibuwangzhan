"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { fetchWithAuth } from "@/lib/api";
import { bangkokMonthKey, toThaiTime } from "@/lib/time";
import { parseCommissionUnits } from "@/lib/commission-settings-values";
import type { CommissionDetail, CommissionOverview } from "@/lib/commission-overview";

const endpoint = "/api/internal/commissions";
const inputClass = "rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm";
const cellClass = "px-4 py-3 text-left whitespace-nowrap";
const sectionClass = "min-w-0 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--card)]";
const money = (cents: number) => (cents / 100).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type Action = { pendingId: number; kind: "assign" | "decline"; orderId: string } | { target: CommissionDetail; kind: "amount" | "transfer"; orderId: string }
  | { reviewId: number; kind: "resolve-review"; orderId: string };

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
  return <section className={`${sectionClass} p-5`} aria-label="返佣处理">
    <h2 className="font-medium">{action.orderId} · {"pendingId" in action ? kind === "assign" ? "指定返佣" : "确认不返" : "reviewId" in action ? "已处理" : "调整返佣"}</h2>
    {"reviewId" in action && <p className="mt-2 text-sm text-[var(--muted-foreground)]">如需变动，请先在每笔明细中使用“调整”记好金额，再标记已处理；不需要变动也可以直接填写原因后确认。</p>}
    {"target" in action && <p className="mt-2 text-sm text-[var(--muted-foreground)]">本笔当前归属：{action.target.effective_employee_name}；调整后累计金额：{money(action.target.effective_cents)} {action.target.currency}。本次调整计入当前月份。</p>}
    <form className="mt-4 flex flex-wrap items-end gap-4" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {"target" in action && <label className="flex flex-col gap-2 text-sm">调整方式<select className={inputClass} value={kind} disabled={busy} onChange={e => { setKind(e.target.value as "amount" | "transfer"); setError(""); }}><option value="amount">改金额</option><option value="transfer">改给别人</option></select></label>}
      {(kind === "assign" || kind === "transfer") && <label className="flex flex-col gap-2 text-sm">拿返佣的人<select className={inputClass} value={employeeId} disabled={busy} onChange={e => setEmployeeId(e.target.value)} required><option value="">请选择</option>{participants.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
      {(kind === "assign" || kind === "amount") && <label className="flex flex-col gap-2 text-sm">{kind === "assign" ? "比例（%）" : "调整后金额（原币种）"}<input className={inputClass} inputMode="decimal" value={value} disabled={busy} onChange={e => setValue(e.target.value)} required /></label>}
      <label className="flex flex-col gap-2 text-sm">原因{kind === "assign" ? "（可选）" : "（必填）"}<textarea className={`${inputClass} min-w-60`} value={reason} maxLength={2000} disabled={busy} required={kind !== "assign"} onChange={e => setReason(e.target.value)} /></label>
      <Button size="sm" type="submit" disabled={busy}>{busy ? "保存中…" : "确认"}</Button><Button size="sm" variant="outline" type="button" disabled={busy} onClick={onCancel}>取消</Button>
    </form>
    {error && <p role="alert" className="mt-3 text-sm text-[var(--destructive)]">{error}</p>}
  </section>;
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
  const actionArea = useRef<HTMLDivElement>(null), checkLock = useRef(false);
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
  function openAction(next: Action) { setAction(next); setTimeout(() => actionArea.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 0); }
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
  return <div className="flex min-w-0 flex-col gap-6 text-[var(--foreground)] [contain:inline-size]">
    <div className="flex flex-wrap items-center gap-3"><Button size="sm" disabled={busy || !!action} onClick={() => void checkDeals()}>{busy ? "检查中…" : "立即检查成交"}</Button><span role="status" className="text-sm text-[var(--muted-foreground)]">{message}</span></div>
    <header><h1 className="text-2xl font-medium">返佣</h1><p className="mt-2 text-sm text-[var(--muted-foreground)]">按曼谷时间查看每月返佣和处理待处理单。</p></header>
    <div className="flex flex-wrap items-center gap-4">
      <label className="flex items-center gap-2 text-sm">月份<input type="month" className={inputClass} value={month} disabled={!!action} onChange={e => { if (e.target.value) { setMonth(e.target.value); setError(""); } }} /></label>
      <label className="flex items-center gap-2 text-sm">按人筛选<select className={inputClass} value={employeeId} disabled={!!action} onChange={e => setEmployeeId(e.target.value)}><option value="">全部人员</option>{(data ?? loaded?.data)?.filterPeople.map(p => <option key={`${p.id}:${p.name}`} value={p.id}>{p.name}</option>)}</select></label>
      <Button size="sm" variant="outline" disabled={!data || exportBusy || !!action} onClick={() => void exportExcel()}>{exportBusy ? "导出中…" : "导出 Excel"}</Button>
      <Link href="/internal/commission-settings" className="text-sm underline">返佣设置</Link>
    </div>
    {error && <div role="alert" className="text-sm text-[var(--destructive)]">{error} <Button size="sm" variant="outline" onClick={() => setRetry(n => n + 1)}>重试</Button></div>}
    {!data && !error && <p role="status">加载中…</p>}
    {action && data && <div ref={actionArea}><ActionForm key={JSON.stringify(action)} action={action} participants={data.participants} onCancel={() => setAction(null)} onDone={() => { setAction(null); setLoaded(null); setRetry(n => n + 1); setMessage(action.kind === "resolve-review" ? "已标记处理完成。" : "已保存，计入当前月份；原记录保持不变。"); }} /></div>}
    {data && <>
      <section className={sectionClass} aria-label="每月汇总"><div className="p-5"><h2 className="font-medium">{data.month} 每月汇总</h2>
        {data.exchange_rate_units === null ? <p role="status" className="mt-2 text-sm">本月汇率未设置，人民币返佣暂时无法换成泰铢。<Link href="/internal/commission-settings" className="underline">去返佣设置页</Link></p> : <p className="mt-2 text-sm text-[var(--muted-foreground)]">本月已设汇率：1 CNY = {data.exchange_rate_units / 10000} THB</p>}
        <p className="mt-2 text-sm text-[var(--muted-foreground)]">笔数为流水笔数，包含扣回、补回和手动调整。人民币、泰铢各按原币种合计。</p></div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{["姓名", "笔数", "人民币返佣合计", "泰铢返佣合计", "人民币折泰铢"].map(t => <th key={t} className={cellClass}>{t}</th>)}</tr></thead><tbody>
          {data.summary.map(s => <tr key={s.employee_id} className="border-t border-[var(--border)]"><th className={cellClass}>{s.employee_name}</th><td className={cellClass}>{s.count}</td><td className={cellClass}>{money(s.cny_cents)} CNY</td><td className={cellClass}>{money(s.thb_cents)} THB</td><td className={cellClass}>{s.converted_thb_cents === null ? "未设置汇率" : `${money(s.converted_thb_cents)} THB`}</td></tr>)}
        </tbody><tfoot><tr className="border-t border-[var(--border)] font-medium"><th className={cellClass}>合计</th><td className={cellClass}>{data.details.length}</td><td className={cellClass}>{money(data.summary.reduce((s, r) => s + r.cny_cents, 0))} CNY</td><td className={cellClass}>{money(data.summary.reduce((s, r) => s + r.thb_cents, 0))} THB</td><td className={cellClass}>{data.exchange_rate_units === null ? "未设置汇率" : `${money(data.summary.reduce((s, r) => s + (r.converted_thb_cents ?? 0), 0))} THB`}</td></tr></tfoot></table></div>
        {!data.summary.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">本月暂无返佣流水</p>}
      </section>
      <section className={sectionClass} aria-label="每笔明细"><h2 className="p-5 font-medium">每笔明细</h2><div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{["订单号", "客户", "业务线 / 子服务", "拿返佣的人", "币种", "实收", "比例", "返佣金额", "成交时间（曼谷）", "类型", "操作 / 调整历史"].map(t => <th key={t} className={cellClass}>{t}</th>)}</tr></thead><tbody>
        {data.details.map(d => <tr key={d.key} className="border-t border-[var(--border)]"><td className={cellClass}><Link className="underline" href={`/orders/${encodeURIComponent(d.order_id)}`}>{d.order_id}</Link></td><td className={cellClass}>{d.customer_name}</td><td className={cellClass}>{d.business_type_name}<br /><span className="text-[var(--muted-foreground)]">{d.sub_service_name || "—"}</span></td><td className={cellClass}>{d.employee_name}</td><td className={cellClass}>{d.currency}</td><td className={cellClass}>{money(d.received_cents)}</td><td className={cellClass}>{d.rate_units === null ? "—" : `${d.rate_units / 100}%`}</td><td className={cellClass}>{money(d.commission_cents)}</td><td className={cellClass}>{toThaiTime(d.deal_at) || "待人工确认"}</td><td className={cellClass}>{d.record_type}<p className="text-xs">{d.payroll_status}</p><p className="text-xs text-[var(--muted-foreground)]">记账 {toThaiTime(d.created_at)}</p></td><td className={cellClass}>
          {d.record_type !== "手动调整" && <Button size="sm" variant="outline" disabled={!!action || busy} onClick={() => openAction({ target: d, kind: "amount", orderId: d.order_id })}>调整</Button>}
          <details className="mt-2"><summary className="cursor-pointer">调整历史（{d.history.length}）</summary>{d.history.length ? <ul className="mt-2 space-y-2">{d.history.map(h => <li key={h.id} className="max-w-80 whitespace-normal">{h.actor} · {toThaiTime(h.created_at)}<br />{h.employee_name}：{money(h.commission_cents)} {d.currency}<br />原因：{h.reason}</li>)}</ul> : <p className="mt-2 text-[var(--muted-foreground)]">暂无手动调整</p>}</details>
        </td></tr>)}
      </tbody></table></div>{!data.details.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">本月暂无明细</p>}</section>
      <section className={sectionClass} aria-label="待处理"><div className="p-5"><h2 className="font-medium">待处理（{data.pending.length + data.manualReviews.length}）</h2><p className="mt-2 text-sm text-[var(--muted-foreground)]">包含所有月份，不受月份和人员筛选影响。指定返佣计入当前月份。</p></div>
        {!!data.manualReviews.length && <><div className="px-5 pb-3"><h3 className="font-medium">需要人工核对</h3><p className="mt-2 text-sm text-[var(--muted-foreground)]">请先在每笔明细中用“调整”记好需要的金额，再点“已处理”并填原因；无需变动时也可直接处理。</p></div>
          <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{["订单号", "客户", "原来实收", "现在实收", "建议变动金额", "这单每人返佣合计", "原因", "处理"].map(t => <th key={t} className={cellClass}>{t}</th>)}</tr></thead><tbody>
            {data.manualReviews.map(p => <tr key={p.id} className="border-t border-[var(--border)]"><td className={cellClass}><Link className="underline" href={`/orders/${encodeURIComponent(p.order_id)}`}>{p.order_id}</Link></td><td className={cellClass}>{p.customer_name}</td><td className={cellClass}>{money(p.previous_received_cents)} {p.currency}</td><td className={cellClass}>{money(p.received_cents)} {p.currency}</td><td className={cellClass}>{p.suggested_cents > 0 ? "+" : ""}{money(p.suggested_cents)} {p.currency}</td><td className={cellClass}>{p.balances.map(b => <div key={`${b.employee_id}:${b.currency}`}>{b.employee_name}：{money(b.commission_cents)} {b.currency}</div>)}</td><td className="max-w-96 px-4 py-3">{p.reason}</td><td className={cellClass}><Button size="sm" disabled={!!action || busy} onClick={() => openAction({ reviewId: p.id, orderId: p.order_id, kind: "resolve-review" })}>已处理</Button></td></tr>)}
          </tbody></table></div></>}
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{["订单号", "客户", "实收", "原因", "处理"].map(t => <th key={t} className={cellClass}>{t}</th>)}</tr></thead><tbody>
        {data.pending.map(p => <tr key={p.id} className="border-t border-[var(--border)]"><td className={cellClass}><Link className="underline" href={`/orders/${encodeURIComponent(p.order_id)}`}>{p.order_id}</Link></td><td className={cellClass}>{p.customer_name}</td><td className={cellClass}>{money(p.received_cents)} {p.currency}</td><td className="max-w-96 px-4 py-3">{p.reason}</td><td className={cellClass}><div className="flex gap-2"><Button size="sm" disabled={!!action || busy} onClick={() => openAction({ pendingId: p.id, orderId: p.order_id, kind: "assign" })}>指定返佣</Button><Button size="sm" variant="outline" disabled={!!action || busy} onClick={() => openAction({ pendingId: p.id, orderId: p.order_id, kind: "decline" })}>确认不返</Button></div></td></tr>)}
      </tbody></table></div>{!data.pending.length && !data.manualReviews.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">暂无待处理单</p>}</section>
    </>}
  </div>;
}
