"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchWithAuth } from "@/lib/api";
import { toThaiDate, toThaiTime, cn } from "@/lib/utils";
import type { ReceivableOrder, ReceivableSettlement, SettlementKind } from "@/lib/receivables";

type Data = {
  remind_from: string;
  summary: { total: number; missing_cents: { CNY: number; THB: number }; count: { CNY: number; THB: number }; currency_mismatch: number };
  items: ReceivableOrder[];
  settlements: ReceivableSettlement[];
};

const SHOW_FIRST = 20;
const money = (cents: number, currency: string) =>
  `${currency === "THB" ? "฿" : "¥"}${(cents / 100).toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;
const md = (date: string) => { const [y, m, d] = date.split("-").map(Number); return `${y}年${m}月${d}日`; };

/** 财务页「待核对收款」：上线前就办完、按系统记录没收齐的老订单（第41轮）。 */
export function FinanceReceivables({ isAdmin }: { isAdmin: boolean }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [target, setTarget] = useState<ReceivableOrder | null>(null);
  const [kind, setKind] = useState<SettlementKind>("已收齐");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  const load = useCallback(async () => {
    try {
      const res = await fetchWithAuth("/api/finances/receivables", { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || "加载失败");
      setData(body as Data); setError("");
    } catch (e) { setError(e instanceof Error ? e.message : "待核对收款加载失败，请刷新"); }
  }, []);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    // 去订单里补录完回来，自动刷新
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearTimeout(first); document.removeEventListener("visibilitychange", onVisible); };
  }, [load]);

  useEffect(() => {
    if (target && !dialog.current?.open) dialog.current?.showModal();
    if (!target && dialog.current?.open) dialog.current?.close();
  }, [target]);

  const openMark = (o: ReceivableOrder) => { setTarget(o); setKind("已收齐"); setReason(""); setFormError(""); };
  const submit = async () => {
    if (!target) return;
    if (!reason.trim()) { setFormError("请写上原因，比如：客户已经转账，收据在哪里"); return; }
    setSaving(true); setFormError("");
    try {
      const res = await fetchWithAuth("/api/finances/receivables", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ order_id: target.order_id, kind, reason: reason.trim() }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { setFormError(body.error || "标记失败，请重试"); return; }
      setNotice(`已把 ${target.customer_name || target.order_id} 标成「${kind}」，记录在下面「已标记的记录」里。`);
      setTarget(null);
      await load();
    } catch { setFormError("标记失败，请重试"); }
    finally { setSaving(false); }
  };

  if (error && !data) return <p role="alert" className="rounded-lg border border-[var(--destructive)]/30 bg-[var(--destructive)]/10 p-3 text-sm text-[var(--destructive)]">{error}</p>;
  if (!data) return null;
  const { summary } = data;
  const rows = showAll ? data.items : data.items.slice(0, SHOW_FIRST);

  return <section data-receivables aria-labelledby="receivables-heading" className="rounded-xl border border-[var(--border)] bg-[var(--card)]">
    <header className="space-y-2 border-b border-[var(--border)] p-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="receivables-heading" className="text-sm font-medium text-[var(--foreground)]">待核对收款</h2>
        <span data-receivables-total={summary.total} className="text-sm tabular-nums text-[var(--foreground)]">共 {summary.total} 张</span>
      </div>
      {summary.total > 0 && <p data-receivables-summary className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
        <span>人民币还差 <b data-missing-currency="CNY" className="font-semibold">{money(summary.missing_cents.CNY, "CNY")}</b>（{summary.count.CNY} 张）</span>
        <span>泰铢还差 <b data-missing-currency="THB" className="font-semibold">{money(summary.missing_cents.THB, "THB")}</b>（{summary.count.THB} 张）</span>
        {summary.currency_mismatch > 0 && <span className="text-[var(--muted-foreground)]">其中 {summary.currency_mismatch} 张币种不一致，要人工看</span>}
      </p>}
      <p className="text-xs text-[var(--muted-foreground)]">
        {md(data.remind_from)}以前办完的单，按系统记录已核对到账的钱不够订单金额（待核对的不算，币种和订单不一样的不算）。
        收了钱没录的，点「去补录」到订单里补一条收款，录完照样等老板核对；确实收齐了或者不用再收的，{isAdmin ? "点「标记」写上原因" : "请管理员标记"}。
        之后办完的单不在这里，满 7 天没收齐会提醒老板。
      </p>
      {notice && <p role="status" className="rounded-md bg-[var(--muted)] px-3 py-2 text-sm">{notice}</p>}
      {error && <p role="alert" className="text-sm text-[var(--destructive)]">{error}</p>}
    </header>

    {data.items.length === 0 ? <p className="px-4 py-6 text-center text-sm text-[var(--muted-foreground)]">没有要核对的老订单。</p> : <div className="p-3">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead>
            <tr className="border-b border-[var(--border)] text-left text-xs text-[var(--muted-foreground)]">
              <th className="px-2 py-2 font-medium">客户 / 订单号</th>
              <th className="px-2 py-2 font-medium max-md:hidden">业务线</th>
              <th className="px-2 py-2 text-right font-medium">应收</th>
              <th className="px-2 py-2 text-right font-medium">已收</th>
              <th className="px-2 py-2 text-right font-medium">还差</th>
              <th className="px-2 py-2 font-medium">情况</th>
              <th className="px-2 py-2 text-right font-medium">操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(o => <tr key={o.order_id} data-receivable-order={o.order_id} className="border-b border-[var(--border)] last:border-0 hover:bg-[var(--muted)]">
              <td className="px-2 py-2">
                <p className="font-medium">{o.customer_name || "（没写客户名）"}</p>
                <p className="font-mono text-xs text-[var(--muted-foreground)]">{o.order_id}</p>
              </td>
              <td className="px-2 py-2 text-[var(--muted-foreground)] max-md:hidden">{o.business || "未分类"}</td>
              <td className="px-2 py-2 text-right tabular-nums">{money(o.total_cents, o.currency)}</td>
              <td className="px-2 py-2 text-right tabular-nums">{money(o.received_cents, o.currency)}</td>
              <td className="px-2 py-2 text-right font-semibold tabular-nums">{money(o.missing_cents, o.currency)}</td>
              <td className="px-2 py-2 text-xs">
                <span className="flex flex-wrap gap-1">
                  {o.currency_mismatch && <span data-currency-mismatch className="rounded bg-[var(--warning)]/15 px-1.5 py-0.5 text-[var(--foreground)]">币种不一致，要人工看</span>}
                  {o.waiting_cents > 0 && <span className="rounded bg-[var(--muted)] px-1.5 py-0.5">{money(o.waiting_cents, o.currency)} 待核对</span>}
                  {!o.completed_date && <span className="text-[var(--muted-foreground)]">完成时间没记录</span>}
                  {o.completed_date && <span className="text-[var(--muted-foreground)]">{toThaiDate(o.completed_at)} 办完</span>}
                </span>
              </td>
              <td className="px-2 py-2">
                <span className="flex justify-end gap-1">
                  <Button size="sm" variant="outline" render={<Link href={o.href} prefetch={false} target="_blank" rel="noopener noreferrer" />}>去补录</Button>
                  {isAdmin && <Button type="button" size="sm" variant="ghost" onClick={() => openMark(o)}>标记</Button>}
                </span>
              </td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {data.items.length > SHOW_FIRST && <Button type="button" variant="ghost" size="sm" className="mt-1 w-full" onClick={() => setShowAll(v => !v)}>{showAll ? "收起" : `展开全部 ${data.items.length} 张`}</Button>}
    </div>}

    {data.settlements.length > 0 && <details data-receivable-settlements className="group border-t border-[var(--border)] p-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm text-[var(--muted-foreground)]">
        <ChevronDown aria-hidden="true" className={cn("size-4 transition-transform group-open:rotate-180")} />已标记的记录（{data.settlements.length} 条，不能删）
      </summary>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[640px] text-sm">
          <thead>
            <tr className="border-b border-[var(--border)] text-left text-xs text-[var(--muted-foreground)]">
              <th className="px-2 py-2 font-medium">时间</th><th className="px-2 py-2 font-medium">订单</th><th className="px-2 py-2 font-medium">标成</th><th className="px-2 py-2 font-medium">原因</th><th className="px-2 py-2 font-medium">谁标的</th>
            </tr>
          </thead>
          <tbody>
            {data.settlements.map(s => <tr key={s.id} data-settlement={s.order_id} className="border-b border-[var(--border)] last:border-0">
              <td className="whitespace-nowrap px-2 py-2 tabular-nums text-[var(--muted-foreground)]">{toThaiTime(s.created_at)}</td>
              <td className="px-2 py-2"><Link href={`/orders/${encodeURIComponent(s.order_id)}`} prefetch={false} className="text-[var(--primary)] hover:underline">{s.customer_name || s.order_id}</Link></td>
              <td className="px-2 py-2">{s.kind}</td>
              <td className="px-2 py-2 [overflow-wrap:anywhere]">{s.reason}</td>
              <td className="px-2 py-2">{s.actor_name}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
    </details>}

    <dialog ref={dialog} onCancel={() => setTarget(null)} onClose={() => setTarget(null)} aria-labelledby={titleId} className="m-auto max-h-[85dvh] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--card)] p-5 text-[var(--foreground)] shadow-xl backdrop:bg-black/50">
      {target && <div className="space-y-3">
        <h3 id={titleId} className="font-semibold">标记收款：{target.customer_name || target.order_id}</h3>
        <p className="text-sm text-[var(--muted-foreground)]">应收 {money(target.total_cents, target.currency)}，系统里已收 {money(target.received_cents, target.currency)}，还差 {money(target.missing_cents, target.currency)}。标了以后从清单里消失，记录留着不能删。</p>
        <div className="flex gap-4 text-sm" role="radiogroup" aria-label="标成">
          {(["已收齐", "不用再收"] as const).map(k => <label key={k} className="flex min-h-9 items-center gap-2">
            <input type="radio" name="receivable-kind" value={k} checked={kind === k} onChange={() => setKind(k)} />{k}
          </label>)}
        </div>
        <label className="block text-sm">
          <span className="mb-1 block">原因（必填）</span>
          <textarea data-settle-reason value={reason} onChange={e => setReason(e.target.value)} rows={3} maxLength={500} placeholder="比如：客户 11 月已经转账，收据在微信群里；或者：老板同意免掉尾款"
            className="w-full rounded-md border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm" />
        </label>
        {formError && <p role="alert" className="text-sm text-[var(--destructive)]">{formError}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setTarget(null)}>取消</Button>
          <Button type="button" size="sm" disabled={saving} onClick={() => void submit()}>{saving ? "保存中…" : "确定标记"}</Button>
        </div>
      </div>}
    </dialog>
  </section>;
}
