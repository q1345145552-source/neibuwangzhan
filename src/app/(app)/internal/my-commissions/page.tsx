"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import type { MyCommissions, MyCommissionPayments } from "@/lib/my-commissions";
import { myCommissionLabels as t, myCommissionBusiness, myCommissionCurrency, myCommissionStatus, myCommissionType, myCommissionReceiptStatus, myCommissionPaymentState } from "@/lib/my-commission-labels";
import { toThaiTime } from "@/lib/time";

const money = (cents: number) => (cents / 100).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const panel = "min-w-0 rounded-xl border border-[var(--border)] bg-[var(--card)] p-4 sm:p-5";
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="min-w-0"><dt className="text-xs text-[var(--muted-foreground)]">{label}</dt><dd className="mt-1 font-medium">{children}</dd></div>;
}

function Payments({ data }: { data: MyCommissionPayments | null }) {
  if (!data) return null;
  return <details className="mt-4 min-w-0 border-t border-[var(--border)] pt-3" data-payment-details>
    <summary className="min-h-11 cursor-pointer content-center text-sm font-medium">{t.payments}</summary>
    <div className="mt-3 min-w-0 space-y-3">
      {data.deal_at && <div data-deal-at className="text-sm">
        <p className="font-medium">{t.dealAt}: {toThaiTime(data.deal_at) || t.unknown}</p>
        <p className="mt-1 text-xs text-[var(--muted-foreground)]">{data.source === "storefront" ? t.storefrontDealTime : t.dealTimeRule}</p>
      </div>}
      {data.source === "storefront" ? data.bill ? <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2" data-storefront-bill>
        <Field label={t.billTotal}>{money(data.bill.total_cents)}</Field>
        <Field label={t.discount}>{money(data.bill.discount_cents)}</Field>
        <Field label={t.net}>{money(data.bill.net_cents)}</Field>
        <Field label={t.currency}>{myCommissionCurrency(data.bill.currency)}</Field>
        <Field label={t.billingStatus}>{data.bill.billing_status === "paid" ? t.billPaid : t.billUnpaid}</Field>
      </dl> : <p className="text-sm">{t.unknown}</p> : <>
        {!data.receipts.length && <p className="text-sm">{t.noReceipts}</p>}
        {data.receipts.map(receipt => <div key={receipt.id} data-receipt-id={receipt.id}
          className="min-w-0 rounded-lg border border-[var(--border)] p-3">
          <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t.recordedAt}>{toThaiTime(receipt.created_at) || t.unknown}</Field>
            <Field label={t.amount}>{receipt.amount_cents === null ? t.unknown : money(receipt.amount_cents)}</Field>
            <Field label={t.currency}>{receipt.currency === "CNY" || receipt.currency === "THB" ? myCommissionCurrency(receipt.currency) : t.unknown}</Field>
            <Field label={t.recordedBy}>{receipt.created_by || t.unknown}</Field>
            <Field label={t.status}>{myCommissionReceiptStatus(receipt.status)}</Field>
            <Field label={t.verifiedAt}>{toThaiTime(receipt.verify_at) || t.notVerified}</Field>
          </dl>
          {receipt.matches_deal_time && <p data-deal-receipt className="mt-3 text-sm font-medium">{t.dealReceipt}</p>}
        </div>)}
      </>}
    </div>
  </details>;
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
  if (!data.enabled) return <p className="break-words">{t.disabled}</p>;
  return <div className="min-w-0 space-y-6 [overflow-wrap:anywhere]" data-my-commissions>
    <h1 className="text-xl font-semibold sm:text-2xl">{t.title}</h1>
    <section aria-label={t.closed} className="min-w-0 space-y-4">
      <h2 className="text-lg font-semibold">{t.closed}</h2>
      {!data.months.length && <p className={panel}>{t.empty}</p>}
      {data.months.map(group => <section key={group.month} className="min-w-0 space-y-3" aria-label={group.month}>
        <h3 className="font-semibold">{group.month}</h3>
        <div className="grid min-w-0 gap-3 lg:grid-cols-2">
          {group.entries.map(row => <article key={row.key} data-ledger-key={row.key} className={panel}>
            <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t.order}>{row.order_id}</Field>
              <Field label={t.customer}>{row.customer_name === "订单已删除" ? t.deleted : row.customer_name}</Field>
              <Field label={t.business}>{myCommissionBusiness(row.business_type_name)}</Field>
              <Field label={t.currency}>{myCommissionCurrency(row.currency)}</Field>
              <Field label={t.amount}><span className="tabular-nums">{money(row.commission_cents)}</span></Field>
              <Field label={t.type}>{myCommissionType(row.record_type)}</Field>
              <Field label={t.status}>{myCommissionStatus(row.payroll_status)}</Field>
            </dl>
            <Payments data={row.payments} />
          </article>)}
        </div>
        <div className={`${panel} space-y-2`} data-month-total={group.month}><p className="font-semibold">{t.total}</p>
          {group.totals.map(total => <p key={total.currency} className="tabular-nums">{myCommissionCurrency(total.currency)}: {money(total.cents)}</p>)}
        </div>
      </section>)}
    </section>
    <section aria-label={t.estimated} className="min-w-0 space-y-4">
      <h2 className="text-lg font-semibold">{t.estimated}</h2>
      <p className="text-sm text-[var(--muted-foreground)]">{t.unpaid}</p>
      {!data.estimates.length && <p className={panel}>{t.empty}</p>}
      <div className="grid min-w-0 gap-3 lg:grid-cols-2">
        {data.estimates.map(row => <article key={row.order_id} data-estimate-order={row.order_id} className={panel}>
          <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t.order}>{row.order_id}</Field><Field label={t.customer}>{row.customer_name}</Field>
            <Field label={t.currency}>{myCommissionCurrency(row.currency)}</Field>
            <Field label={t.orderTotal}>{money(row.total_cents)}</Field><Field label={t.received}>{money(row.received_cents)}</Field>
            <Field label={t.estimated}><span data-estimated-amount>{row.estimated_cents === null ? t.noRate : money(row.estimated_cents)}</span></Field>
          </dl>
          <p data-payment-state className="mt-3 text-sm text-[var(--muted-foreground)]">{myCommissionPaymentState(row.payment_state)}</p>
          <Payments data={row.payments} />
        </article>)}
      </div>
    </section>
  </div>;
}
