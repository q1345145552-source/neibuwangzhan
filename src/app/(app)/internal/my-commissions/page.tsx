"use client";

import { Fragment, useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import type { MyCommissions, MyCommissionEntry, MyCommissionEstimate, MyCommissionPayments } from "@/lib/my-commissions";
import { myCommissionLabels as t, myCommissionBusiness, myCommissionCurrency, myCommissionStatus, myCommissionType, myCommissionReceiptStatus, myCommissionPaymentState } from "@/lib/my-commission-labels";
import { bangkokMonthKey, toThaiTime } from "@/lib/time";

const money = (cents: number) => (cents / 100).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amountClass = (cents: number) => `tabular-nums ${cents < 0 ? "text-[var(--destructive)]" : ""}`;
const tones = {
  neutral: "bg-[var(--muted)] text-[var(--muted-foreground)]",
  success: "bg-[var(--success)] text-[var(--success-foreground)]",
  warning: "bg-[var(--warning)] text-[var(--destructive-foreground)]",
  destructive: "bg-[var(--destructive)] text-[var(--destructive-foreground)]",
  info: "bg-[var(--info)] text-[var(--info-foreground)]",
};
type Tone = keyof typeof tones;

/** Preserve the complete bilingual wording, with quieter Chinese text. */
function Label({ value, className = "", stacked = false }: { value: string; className?: string; stacked?: boolean }) {
  const [thai, ...chinese] = value.split(" / ");
  return <span className={className}><span className={stacked ? "block truncate" : ""}>{thai}</span>{chinese.length > 0 && <span className={`${stacked ? "block truncate " : ""}text-[0.85em] opacity-75`}> / {chinese.join(" / ")}</span>}</span>;
}
function Badge({ value, tone = "neutral", stacked = false, ...props }: { value: string; tone?: Tone; stacked?: boolean } & React.HTMLAttributes<HTMLSpanElement>) {
  return <span {...props} data-tone={tone} title={value} className={`inline-block max-w-full truncate rounded px-1.5 py-0.5 align-middle text-[11px] font-medium ${stacked ? "leading-4" : "leading-5"} ${tones[tone]}`}><Label value={value} stacked={stacked} className={tone === "neutral" ? "" : "[&>span]:opacity-100"} /></span>;
}
function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-10 text-center text-sm text-[var(--muted-foreground)]">{children}</p>;
}
function Totals({ rows }: { rows: { currency: "CNY" | "THB"; cents: number }[] }) {
  return <>{rows.length ? rows.map(row => `${money(row.cents)} ${row.currency}`).join(" · ") : "0.00"}</>;
}
/** Display-only integer-cent addition; no exchange or commission recalculation. */
function sumCurrencies(rows: { currency: "CNY" | "THB"; cents: number }[]) {
  return (["CNY", "THB"] as const).flatMap(currency => {
    const matching = rows.filter(row => row.currency === currency);
    return matching.length ? [{ currency, cents: matching.reduce((sum, row) => sum + row.cents, 0) }] : [];
  });
}
function Payments({ data }: { data: MyCommissionPayments | null }) {
  if (!data) return null;
  return <details className="group/payments min-w-0" data-payment-details>
    <summary title={t.payments} aria-label={t.payments} className="absolute right-0 top-0 flex w-11 min-h-11 justify-center cursor-pointer list-none items-center rounded hover:bg-[var(--muted)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] [&::-webkit-details-marker]:hidden">
      <ChevronDown aria-hidden="true" className="size-4 shrink-0 transition-transform group-open/payments:rotate-180 motion-reduce:transition-none" />
      <span className="sr-only">{t.payments}</span>
    </summary>
    <div className="min-w-0 space-y-2 border-t border-[var(--border)] bg-[var(--muted)]/30 px-3 py-3 text-xs" aria-label={t.payments}>
      {data.deal_at && <div data-deal-at>
        <p className="font-medium">{t.dealAt}: <span className="tabular-nums">{toThaiTime(data.deal_at) || t.unknown}</span></p>
        <p className="mt-1 text-[var(--muted-foreground)]">{data.source === "storefront" ? t.storefrontDealTime : t.dealTimeRule}</p>
      </div>}
      {data.source === "storefront" ? data.bill ? <dl data-storefront-bill className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1.5">
        {[[t.billTotal, money(data.bill.total_cents)], [t.discount, money(data.bill.discount_cents)], [t.net, money(data.bill.net_cents)], [t.currency, myCommissionCurrency(data.bill.currency)], [t.billingStatus, data.bill.billing_status === "paid" ? t.billPaid : t.billUnpaid]].map(([label, value]) => <div key={label} className="contents"><dt className="text-[var(--muted-foreground)]"><Label value={label} /></dt><dd className="max-w-44 text-right tabular-nums">{value}</dd></div>)}
      </dl> : <p>{t.unknown}</p> : !data.receipts.length ? <p>{t.noReceipts}</p> : <div className="min-w-0 overflow-x-auto">
        <table className="block w-full table-fixed text-left lg:table">
          <thead className="hidden text-[var(--muted-foreground)] lg:table-header-group"><tr>{[t.recordedAt, t.amount, t.recordedBy, t.status, t.verifiedAt].map(label => <th key={label} className="px-2 py-1.5 font-medium"><Label value={label} /></th>)}</tr></thead>
          <tbody className="block divide-y divide-[var(--border)] lg:table-row-group">
            {data.receipts.map(receipt => <Fragment key={receipt.id}><tr data-receipt-id={receipt.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-2 gap-y-1 py-2 hover:bg-[var(--muted)] lg:table-row">
              <td title={t.recordedAt} className="min-w-0 tabular-nums lg:px-2 lg:py-2"><span className="sr-only">{t.recordedAt} · </span>{toThaiTime(receipt.created_at) || t.unknown}</td>
              <td className="min-w-0 text-right tabular-nums lg:px-2 lg:py-2 lg:text-left">{receipt.amount_cents === null ? t.unknown : money(receipt.amount_cents)} <span title={receipt.currency === "CNY" || receipt.currency === "THB" ? myCommissionCurrency(receipt.currency) : t.unknown}>{receipt.currency}</span><span className="sr-only">{receipt.currency === "CNY" || receipt.currency === "THB" ? myCommissionCurrency(receipt.currency) : t.unknown}</span></td>
              <td className="hidden min-w-0 lg:table-cell lg:px-2 lg:py-2">{receipt.created_by || t.unknown}</td>
              <td className="hidden min-w-0 lg:table-cell lg:px-2 lg:py-2"><Badge value={myCommissionReceiptStatus(receipt.status)} tone={receipt.status === "paid" ? "success" : receipt.status === "待核对" ? "warning" : "destructive"} /></td>
              <td className="hidden min-w-0 tabular-nums text-[var(--muted-foreground)] lg:table-cell lg:px-2 lg:py-2">{toThaiTime(receipt.verify_at) || t.notVerified}</td>
              <td className="col-span-2 flex min-w-0 items-center gap-2 lg:hidden">
                <span className="min-w-0 flex-1 truncate" title={`${t.recordedBy}: ${receipt.created_by || t.unknown}`}>{receipt.created_by || t.unknown}</span>
                <span className="max-w-[40%] min-w-0"><Badge value={myCommissionReceiptStatus(receipt.status)} tone={receipt.status === "paid" ? "success" : receipt.status === "待核对" ? "warning" : "destructive"} /></span>
                <span className="shrink-0 text-[10px] tabular-nums text-[var(--muted-foreground)]" title={t.verifiedAt}>{toThaiTime(receipt.verify_at) || t.notVerified}</span>
              </td>
            </tr>{receipt.matches_deal_time && <tr className="block lg:table-row"><td colSpan={5} data-deal-receipt className="block py-1 font-medium text-[var(--success)] lg:table-cell lg:px-2">{t.dealReceipt}</td></tr>}</Fragment>)}
          </tbody>
        </table>
      </div>}
    </div>
  </details>;
}
function EntryBadges({ row }: { row: MyCommissionEntry }) {
  return <>
    <Badge stacked data-record-type value={myCommissionType(row.record_type)} tone={row.record_type === "扣回" ? "destructive" : row.record_type === "补回" ? "success" : row.record_type === "手动调整" ? "info" : "neutral"} />
    <Badge stacked data-payroll-status value={myCommissionStatus(row.payroll_status)} tone={row.payroll_status.startsWith("已进") ? "success" : row.payroll_status === "待设汇率" ? "warning" : "neutral"} />
  </>;
}
function ClosedTable({ entries }: { entries: MyCommissionEntry[] }) {
  return <div className="min-w-0 overflow-x-auto"><table data-closed-table className="block w-full table-fixed text-left text-sm lg:table">
    <thead className="hidden bg-[var(--muted)] text-xs text-[var(--muted-foreground)] lg:table-header-group"><tr>
      {[t.order, t.customer, t.business, t.type, t.amount, t.status].map((label, i) => <th key={label} className={`px-3 py-2 font-medium ${i === 4 ? "text-right" : ""} ${i === 5 ? "w-[25%]" : ""}`}><Label value={label} /></th>)}<th className="w-11"><span className="sr-only">{t.payments}</span></th>
    </tr></thead>
    {entries.map(row => <tbody key={row.key} data-ledger-key={row.key} className="relative block border-t border-[var(--border)] hover:bg-[var(--muted)]/50 lg:table-row-group">
      <tr className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 px-3 py-2.5 lg:table-row">
        <td className="min-w-0 font-mono text-xs lg:px-3 lg:py-3" title={row.order_id}><span data-order-number className="block whitespace-normal [overflow-wrap:anywhere]">{row.order_id}</span></td>
        <td title={row.customer_name} className="hidden lg:table-cell lg:px-3 lg:py-3">{row.customer_name === "订单已删除" ? t.deleted : row.customer_name}</td>
        <td className="hidden lg:table-cell lg:px-3 lg:py-3"><Label value={myCommissionBusiness(row.business_type_name)} /></td>
        <td className="hidden lg:table-cell lg:px-3 lg:py-3"><Badge data-record-type value={myCommissionType(row.record_type)} tone={row.record_type === "扣回" ? "destructive" : row.record_type === "补回" ? "success" : row.record_type === "手动调整" ? "info" : "neutral"} /></td>
        <td className={`pr-8 text-right font-medium lg:px-3 lg:py-3 ${amountClass(row.commission_cents)}`} data-commission-amount>{money(row.commission_cents)} {row.currency}</td>
        <td className="hidden lg:table-cell lg:px-3 lg:py-3"><Badge data-payroll-status value={myCommissionStatus(row.payroll_status)} tone={row.payroll_status.startsWith("已进") ? "success" : row.payroll_status === "待设汇率" ? "warning" : "neutral"} /></td>
        <td className="col-span-2 flex min-w-0 items-center gap-1 text-xs lg:hidden">
          <span className="min-w-0 flex-1 text-[var(--muted-foreground)]">
            <span className="block truncate" title={row.customer_name}>{row.customer_name === "订单已删除" ? t.deleted : row.customer_name}</span>
            <span className="block truncate text-[10px]" title={myCommissionBusiness(row.business_type_name)}>{myCommissionBusiness(row.business_type_name)}</span>
          </span>
          <span className="flex max-w-[64%] min-w-0 gap-1 [&>span]:min-w-0 [&>span]:shrink"><EntryBadges row={row} /></span>
        </td>
        <td className="hidden lg:table-cell" />
      </tr>
      <tr className="block lg:table-row"><td colSpan={7} className="block min-w-0 lg:table-cell"><Payments data={row.payments} /></td></tr>
    </tbody>)}
  </table></div>;
}
function Estimate({ row }: { row: MyCommissionEstimate }) {
  const progress = Math.min(100, Math.max(0, row.received_cents / row.total_cents * 100));
  return <article data-estimate-order={row.order_id} className="relative min-w-0 border-t border-[var(--border)] px-3 py-3 hover:bg-[var(--muted)]/50">
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 pr-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)] lg:items-center">
      <span data-order-number className="min-w-0 whitespace-normal font-mono text-xs [overflow-wrap:anywhere]" title={row.order_id}>{row.order_id}</span>
      <span data-estimated-amount className={`text-right text-sm font-medium lg:order-4 ${row.estimated_cents === null ? "text-xs text-[var(--muted-foreground)]" : amountClass(row.estimated_cents)}`} title={t.estimated}>{row.estimated_cents === null ? t.noRate : `${money(row.estimated_cents)} ${row.currency}`}</span>
      <span className="min-w-0 truncate text-xs text-[var(--muted-foreground)] lg:order-2" title={row.customer_name}>{row.customer_name}</span>
      <span className="text-right text-xs tabular-nums text-[var(--muted-foreground)] lg:order-3" title={t.orderTotal}><span className="lg:hidden"><Label value={t.orderTotal} /> </span>{money(row.total_cents)} {row.currency}</span>
      <span className="col-span-2 min-w-0 lg:order-5 lg:col-span-1"><Badge data-payment-state value={myCommissionPaymentState(row.payment_state)} tone={row.payment_state === "pending" || row.payment_state === "storefront_unpaid" ? "warning" : row.payment_state === "partial" ? "info" : "neutral"} /></span>
    </div>
    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <div role="progressbar" aria-label={`${t.received} / ${t.receivable}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress} aria-valuetext={`${money(row.received_cents)} / ${money(row.total_cents)} ${row.currency}`} className="h-1 min-w-16 flex-1 overflow-hidden rounded-full bg-[var(--muted)]">
        <div data-progress-fill className="h-full bg-[var(--primary)]" style={{ width: `${progress}%` }} />
      </div>
      <p className="text-[11px] tabular-nums text-[var(--muted-foreground)]"><Label value={t.received} /> {money(row.received_cents)} / <Label value={t.receivable} /> {money(row.total_cents)} {row.currency}</p>
    </div>
    <Payments data={row.payments} />
  </article>;
}

export default function MyCommissionsPage() {
  const { user, token } = useAuth();
  const [loaded, setLoaded] = useState<{ token: string; data?: MyCommissions; error?: string } | null>(null);
  const staff = user?.role === "employee" || user?.role === "admin";
  useEffect(() => {
    if (!staff || !token) return;
    const controller = new AbortController();
    let sequence = 0;
    async function load() {
      const current = ++sequence;
      try {
        const res = await fetch("/api/internal/my-commissions", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: controller.signal });
        if (!res.ok) throw new Error(res.status === 403 ? t.denied : t.error);
        const data: MyCommissions = await res.json();
        if (!controller.signal.aborted && current === sequence) setLoaded({ token: token!, data });
      } catch (error) {
        if (!controller.signal.aborted && current === sequence) setLoaded({ token: token!, error: error instanceof Error ? error.message : t.error });
      }
    }
    void load();
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => { controller.abort(); window.removeEventListener("focus", onVisible); document.removeEventListener("visibilitychange", onVisible); };
  }, [staff, token]);
  if (!staff) return <p role="alert">{t.denied}</p>;
  const result = loaded?.token === token ? loaded : null;
  if (result?.error) return <p role="alert" className="break-words text-[var(--destructive)]">{result.error}</p>;
  const data = result?.data;
  if (!data) return <p role="status">{t.loading}</p>;
  if (!data.enabled) return <div data-commission-disabled className="flex min-h-[55vh] items-center justify-center px-6 text-center text-sm leading-7 text-[var(--muted-foreground)]">{t.disabled}</div>;
  const entries = data.months.flatMap(group => group.entries);
  const currentMonth = bangkokMonthKey();
  const summaries = [
    { key: "month", label: t.thisMonth, totals: sumCurrencies(entries.filter(row => row.month === currentMonth).map(row => ({ currency: row.currency, cents: row.commission_cents }))) },
    { key: "waiting", label: t.waiting, totals: sumCurrencies(entries.filter(row => row.payroll_status === "未进工资单" || row.payroll_status === "待设汇率").map(row => ({ currency: row.currency, cents: row.commission_cents }))) },
    { key: "estimated", label: t.estimated, totals: sumCurrencies(data.estimates.filter(row => row.estimated_cents !== null).map(row => ({ currency: row.currency, cents: row.estimated_cents! }))) },
  ];
  const [thaiTitle, chineseTitle] = t.title.split(" / ");
  return <div className="min-w-0 space-y-6 [overflow-wrap:anywhere]" data-my-commissions>
    <header>
      <h1 className="font-display text-2xl font-light tracking-tight">{thaiTitle}</h1>
      <p className="mt-0.5 text-sm text-[var(--muted-foreground)]">{chineseTitle}</p>
    </header>
    <dl className="grid min-w-0 divide-y divide-[var(--border)] border-y border-[var(--border)] lg:grid-cols-3 lg:divide-x lg:divide-y-0">
      {summaries.map(item => <div key={item.key} data-summary={item.key} className="min-w-0 py-3 lg:px-5 lg:first:pl-0">
        <dt className="text-xs text-[var(--muted-foreground)]"><Label value={item.label} /></dt>
        <dd data-summary-amount className="mt-1 text-xl font-medium tabular-nums"><Totals rows={item.totals} /></dd>
      </div>)}
    </dl>
    <section aria-label={t.closed} className="min-w-0 space-y-3">
      <h2 className="text-base font-medium"><Label value={t.closed} /></h2>
      {!data.months.length && <Empty>{t.empty}</Empty>}
      {data.months.map((group, index) => <details key={group.month} open={index === 0} data-month-group={group.month} className="group/month min-w-0 overflow-hidden rounded-lg border border-[var(--border)]">
        <summary className="flex min-h-12 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 bg-[var(--muted)]/50 px-3 py-2 hover:bg-[var(--muted)] focus-visible:outline-2 focus-visible:outline-[var(--primary)] [&::-webkit-details-marker]:hidden">
          <ChevronDown aria-hidden="true" className="size-4 shrink-0 transition-transform group-open/month:rotate-180 motion-reduce:transition-none" />
          <h3 className="text-sm font-medium tabular-nums">{group.month}</h3>
          <span data-month-total={group.month} className="ml-auto text-right text-sm font-medium tabular-nums"><Totals rows={group.totals} /></span>
        </summary>
        <ClosedTable entries={group.entries} />
      </details>)}
    </section>
    <section aria-label={t.estimated} className="min-w-0 space-y-3">
      <div><h2 className="text-base font-medium"><Label value={t.estimated} /></h2><p className="mt-1 text-xs text-[var(--muted-foreground)]"><Label value={t.unpaid} /></p></div>
      {!data.estimates.length ? <Empty>{t.empty}</Empty> : <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--border)] [&>article:first-child]:border-t-0">
        <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)] gap-3 bg-[var(--muted)] px-3 py-2 pr-11 text-xs text-[var(--muted-foreground)] lg:grid" aria-hidden="true">
          {[t.order, t.customer, t.orderTotal, t.estimated, t.status].map(label => <Label key={label} value={label} />)}
        </div>
        {data.estimates.map(row => <Estimate key={row.order_id} row={row} />)}
      </div>}
    </section>
  </div>;
}
