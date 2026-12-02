"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchWithAuth } from "@/lib/api";
import { COMMISSION_EXCHANGE_ERROR, COMMISSION_PERCENT_ERROR, formatCommissionUnits, parseCommissionUnits, type CommissionSettings } from "@/lib/commission-settings-values";
import { bangkokMonthKey } from "@/lib/time";

const endpoint = "/api/internal/commission-settings";
const cellClass = "px-4 py-3 text-left sm:px-5";
const sectionClass = "min-w-0 rounded-xl border border-[var(--border)] bg-[var(--card)]";
const badgeClass = "inline-flex rounded-md px-2 py-1 text-xs font-medium";
const successClass = "bg-[color-mix(in_oklch,var(--success),var(--background)_90%)] text-[var(--success)]";
const warningClass = "bg-[color-mix(in_oklch,var(--warning),var(--background)_85%)] text-[var(--warning-foreground)]";
const neutralClass = "bg-[var(--muted)] text-[var(--muted-foreground)]";

async function save(body: Record<string, unknown>) {
  const response = await fetchWithAuth(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "保存失败，请重试");
}

function RateStatus({ rate, parent }: { rate: number | null; parent?: number | null }) {
  const inherited = rate === null && parent !== undefined;
  const effective = inherited ? parent : rate;
  const label = inherited
    ? effective === null ? "用业务线比例（未设置）" : `用业务线比例 ${formatCommissionUnits(effective, 2)}%${effective === 0 ? "（不返佣）" : ""}`
    : rate === null ? "未设置" : rate === 0 ? "不返佣" : `已设 ${formatCommissionUnits(rate, 2)}%`;
  return <span className={`${badgeClass} ${effective === null ? warningClass : effective === 0 ? neutralClass : successClass} tabular-nums`}>{label}</span>;
}

function RateRow({ lineId, label, subKey = "", rate, parent, expand, onSaved }: {
  lineId: number; label: string; subKey?: string; rate: number | null; parent?: number | null;
  expand?: { open: boolean; count: number; toggle: () => void }; onSaved: (rate: number | null) => void;
}) {
  const [value, setValue] = useState(rate === null ? "" : formatCommissionUnits(rate, 2));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const saving = useRef(false);
  const parsed = value === "" ? null : parseCommissionUnits(value, 2, 10000);
  const dirty = parsed !== rate;
  const inputId = `commission-rate-${lineId}-${subKey || "line"}`;

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 2400);
    return () => clearTimeout(timer);
  }, [message]);

  async function submit() {
    if (saving.current || !dirty) return;
    setMessage("");
    if (parsed === undefined) { setError(COMMISSION_PERCENT_ERROR); return; }
    saving.current = true;
    setBusy(true); setError("");
    try {
      await save({ kind: "rate", businessTypeId: lineId, subServiceKey: subKey, value });
      onSaved(parsed);
      setValue(parsed === null ? "" : formatCommissionUnits(parsed, 2));
      setMessage("已保存");
    } catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { saving.current = false; setBusy(false); }
  }
  return <tr className={`grid grid-cols-2 border-t border-[var(--border)] hover:bg-[var(--muted)]/40 sm:table-row ${subKey ? "bg-[var(--muted)]/30" : ""}`}>
    <th scope="row" className={`${cellClass} col-span-2 pb-0 font-normal sm:w-2/5 sm:pb-3 ${subKey ? "pl-8 sm:pl-12" : ""}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <label htmlFor={inputId} className={subKey ? "text-[var(--muted-foreground)]" : "font-medium"}>{label}</label>
        {expand && <Button size="sm" variant="ghost" className="gap-1 px-2 text-xs text-[var(--muted-foreground)]" onClick={expand.toggle} aria-expanded={expand.open} aria-controls={`commission-children-${lineId}`} aria-label={`${expand.open ? "收起" : "展开"}${label}子服务`}>
          {expand.open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />} {expand.count} 个子服务
        </Button>}
      </div>
    </th>
    <td className={`${cellClass} min-w-0 sm:w-1/3 ${subKey ? "pl-8 sm:pl-5" : ""}`}>
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <div className="relative w-20 shrink-0 sm:w-24">
          <Input id={inputId} type="text" inputMode="decimal" aria-label={`${label}返佣比例`} aria-invalid={!!error} aria-describedby={error ? `${inputId}-error` : undefined} className="h-9 pr-7 tabular-nums" value={value} disabled={busy} onChange={e => { setValue(e.target.value); setMessage(""); setError(""); }} />
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-sm text-[var(--muted-foreground)]">%</span>
        </div>
        {dirty && <Button size="sm" variant="secondary" type="submit" aria-label={`保存${label}返佣比例`} disabled={busy}>{busy ? "保存中…" : "保存"}</Button>}
        <span role="status" className="text-xs text-[var(--success)]">{message}</span>
      </form>
      {error && <p id={`${inputId}-error`} role="alert" className="mt-2 text-sm text-[var(--destructive)]">{error}</p>}
    </td>
    <td className={`${cellClass} min-w-0 self-center text-right sm:text-left`}><RateStatus rate={rate} parent={parent} /></td>
  </tr>;
}

export default function CommissionSettingsPage() {
  const { user, token } = useAuth();
  const [loaded, setLoaded] = useState<{ token: string | null; data: CommissionSettings } | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState<number[]>([]);
  const currentMonth = bangkokMonthKey();
  const [month, setMonth] = useState(bangkokMonthKey);
  const [exchange, setExchange] = useState("");
  const [exchangeBusy, setExchangeBusy] = useState(false);
  const [exchangeError, setExchangeError] = useState("");
  const [exchangeMessage, setExchangeMessage] = useState("");
  const exchangeSaving = useRef(false);
  const [participantBusy, setParticipantBusy] = useState<number[]>([]);
  const participantSaving = useRef(new Set<number>());
  const [participantFeedback, setParticipantFeedback] = useState<Record<number, { error?: string; message?: string }>>({});
  const data = loaded?.token === token ? loaded.data : null;

  useEffect(() => {
    if (user?.role !== "admin") return;
    let cancelled = false;
    fetchWithAuth(endpoint, { cache: "no-store" }).then(async response => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "加载失败，请重试");
      if (!cancelled) { setLoaded({ token, data: result }); setError(""); }
    }).catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : "加载失败，请重试"); });
    return () => { cancelled = true; };
  }, [user?.role, token, retry]);

  function updateData(update: (data: CommissionSettings) => CommissionSettings) {
    setLoaded(previous => previous && previous.token === token ? { ...previous, data: update(previous.data) } : previous);
  }

  async function saveExchange() {
    if (exchangeSaving.current) return;
    setExchangeMessage("");
    if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) { setExchangeError("请选择有效月份（YYYY-MM）"); return; }
    const rate = parseCommissionUnits(exchange, 4, 10000000);
    if (rate === undefined || rate === 0) { setExchangeError(COMMISSION_EXCHANGE_ERROR); return; }
    exchangeSaving.current = true;
    setExchangeBusy(true); setExchangeError("");
    try {
      await save({ kind: "exchange", month, value: exchange });
      updateData(previous => ({ ...previous, monthlyRates: [...previous.monthlyRates.filter(m => m.month !== month), { month, rate }].sort((a, b) => b.month.localeCompare(a.month)) }));
      setExchange(formatCommissionUnits(rate, 4)); setExchangeMessage("已保存");
    } catch (e) { setExchangeError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { exchangeSaving.current = false; setExchangeBusy(false); }
  }

  async function toggleParticipant(id: number, enabled: boolean) {
    if (participantSaving.current.has(id)) return;
    participantSaving.current.add(id);
    setParticipantBusy(previous => [...previous, id]);
    setParticipantFeedback(previous => ({ ...previous, [id]: {} }));
    const setEnabled = (value: boolean) => updateData(previous => ({ ...previous, participants: previous.participants.map(p => p.id === id ? { ...p, enabled: value } : p) }));
    setEnabled(enabled);
    try {
      await save({ kind: "participant", employeeId: id, enabled });
      setParticipantFeedback(previous => ({ ...previous, [id]: { message: "已保存" } }));
    } catch (e) {
      setEnabled(!enabled);
      setParticipantFeedback(previous => ({ ...previous, [id]: { error: e instanceof Error ? e.message : "保存失败，请重试" } }));
    } finally {
      participantSaving.current.delete(id);
      setParticipantBusy(previous => previous.filter(value => value !== id));
    }
  }

  if (!user) return <p>请先登录</p>;
  if (user.role !== "admin") return <p role="alert" className="py-12 text-center text-[var(--muted-foreground)]">没有权限，只有管理员可以打开返佣设置</p>;

  const counts = data?.businessLines.reduce((result, line) => {
    result[line.rate === null ? "unset" : line.rate === 0 ? "off" : "set"]++;
    return result;
  }, { set: 0, unset: 0, off: 0 });

  return <div className="flex min-w-0 flex-col gap-6 text-[var(--foreground)]">
    <header><h1 className="font-display text-2xl font-light tracking-tight text-[var(--foreground)]">返佣设置</h1><p className="mt-0.5 text-sm text-[var(--muted-foreground)]">设置各业务的返佣比例、人民币兑换泰铢的每月汇率，以及参与返佣的人员。</p></header>
    {error && <div role="alert" className="text-sm text-[var(--destructive)]">{error} <Button size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>重试</Button></div>}
    {!data && !error && <p role="status">加载中…</p>}
    {data && <>
      <section className={sectionClass} aria-labelledby="commission-rates-title">
        <div className="p-4 sm:p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 id="commission-rates-title" className="font-medium">返佣比例</h2>
            {counts && <p aria-label="业务线设置小结" className="flex flex-wrap items-center gap-x-1 text-xs text-[var(--muted-foreground)] tabular-nums"><span>已设置 {counts.set} 条</span><span>·</span><span className={counts.unset ? "font-medium text-[var(--warning)]" : ""}>未设置 {counts.unset} 条</span><span>·</span><span>不返佣 {counts.off} 条</span></p>}
          </div>
          <p className="mt-2 text-sm text-[var(--muted-foreground)]">业务线留空表示未设置，填 0 表示不返佣。子服务留空时用业务线比例。</p>
        </div>
        <div className="overflow-x-auto"><table className="block w-full text-sm sm:table"><thead className="hidden text-xs text-[var(--muted-foreground)] sm:table-header-group"><tr><th className={`${cellClass} font-normal`}>业务线 / 子服务</th><th className={`${cellClass} font-normal`}>返佣比例</th><th className={`${cellClass} font-normal`}>当前设置</th></tr></thead>
          {data.businessLines.map(line => <Fragment key={line.id}>
            <tbody className="block sm:table-row-group"><RateRow lineId={line.id} label={line.name} rate={line.rate}
              expand={line.subServices.length ? { open: expanded.includes(line.id), count: line.subServices.length, toggle: () => setExpanded(previous => previous.includes(line.id) ? previous.filter(id => id !== line.id) : [...previous, line.id]) } : undefined}
              onSaved={rate => updateData(previous => ({ ...previous, businessLines: previous.businessLines.map(l => l.id === line.id ? { ...l, rate } : l) }))} /></tbody>
            <tbody id={`commission-children-${line.id}`} className={expanded.includes(line.id) ? "block sm:table-row-group" : "hidden"} hidden={!expanded.includes(line.id)}>
              {line.subServices.map(sub => <RateRow key={sub.key} lineId={line.id} label={sub.label} subKey={sub.key} rate={sub.rate} parent={line.rate}
                onSaved={rate => updateData(previous => ({ ...previous, businessLines: previous.businessLines.map(l => l.id === line.id ? { ...l, subServices: l.subServices.map(s => s.key === sub.key ? { ...s, rate } : s) } : l) }))} />)}
            </tbody>
          </Fragment>)}
        </table></div>
      </section>
      <section className={sectionClass} aria-labelledby="commission-exchange-title">
        <div className="p-4 sm:p-5"><h2 id="commission-exchange-title" className="font-medium">每月汇率</h2>
          {!data.monthlyRates.some(row => row.month === currentMonth) && <p role="alert" className={`mt-3 rounded-lg px-3 py-2.5 text-sm ${warningClass}`}>本月（{currentMonth}）汇率还没设置，人民币返佣进不了工资单</p>}
          <form className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-3 text-sm" onSubmit={e => { e.preventDefault(); void saveExchange(); }}>
            <div className="flex items-center gap-2"><label htmlFor="commission-month">月份</label><Input id="commission-month" type="month" className="h-9 w-40 tabular-nums" value={month} disabled={exchangeBusy} onChange={e => { setMonth(e.target.value); setExchangeMessage(""); setExchangeError(""); }} /></div>
            <div className="flex items-center gap-2"><label htmlFor="commission-exchange">1 元人民币 =</label><Input id="commission-exchange" type="text" inputMode="decimal" aria-invalid={!!exchangeError} aria-describedby={exchangeError ? "commission-exchange-error" : undefined} className="h-9 w-24 tabular-nums" value={exchange} disabled={exchangeBusy} onChange={e => { setExchange(e.target.value); setExchangeMessage(""); setExchangeError(""); }} /><span>泰铢</span></div>
            <Button size="sm" type="submit" disabled={exchangeBusy}>{exchangeBusy ? "保存中…" : "保存汇率"}</Button><span role="status" className="text-xs text-[var(--success)]">{exchangeMessage}</span>
          </form>
          {exchangeError && <p id="commission-exchange-error" role="alert" className="mt-2 text-sm text-[var(--destructive)]">{exchangeError}</p>}
        </div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="text-xs text-[var(--muted-foreground)]"><tr><th className={`${cellClass} font-normal`}>月份</th><th className={`${cellClass} font-normal`}>泰铢 / 人民币</th><th className={`${cellClass} font-normal`}>操作</th></tr></thead><tbody>
          {data.monthlyRates.map(row => <tr key={row.month} aria-current={row.month === currentMonth ? "date" : undefined} className={`border-t border-[var(--border)] ${row.month === currentMonth ? "bg-[var(--secondary)]" : "hover:bg-[var(--muted)]/40"}`}><td className={`${cellClass} tabular-nums`}>{row.month}<span className="sr-only">{row.month === currentMonth ? "（本月）" : ""}</span></td><td className={`${cellClass} tabular-nums`}>{formatCommissionUnits(row.rate, 4)}</td><td className={cellClass}><Button size="sm" variant="ghost" aria-label={`修改 ${row.month}`} disabled={exchangeBusy} onClick={() => { setMonth(row.month); setExchange(formatCommissionUnits(row.rate, 4)); setExchangeMessage(""); setExchangeError(""); document.getElementById("commission-exchange")?.focus(); }}>修改</Button></td></tr>)}
        </tbody></table>{!data.monthlyRates.length && <p className="px-4 py-5 text-sm text-[var(--muted-foreground)] sm:px-5">还没有设置每月汇率</p>}</div>
      </section>
      <section className={sectionClass} aria-labelledby="commission-participants-title">
        <div className="p-4 sm:p-5"><h2 id="commission-participants-title" className="font-medium">参与返佣</h2><p className="mt-2 text-sm text-[var(--muted-foreground)]">在职、试用期、待离职人员可以参与。普通员工默认开，管理员默认关；切换后自动保存。</p></div>
        {([['employee', '员工'], ['admin', '管理员']] as const).map(([role, label]) => {
          const people = data.participants.filter(p => p.role === role);
          return <div key={role} role="group" aria-labelledby={`commission-group-${role}`} className="border-t border-[var(--border)]">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--muted)]/40 px-4 py-3 sm:px-5"><h3 id={`commission-group-${role}`} className="text-sm font-medium">{label}</h3><p className="text-xs text-[var(--muted-foreground)] tabular-nums">已参与 {people.filter(p => p.enabled).length} / 共 {people.length} 人</p></div>
            <ul>{people.map(p => {
              const busy = participantBusy.includes(p.id), feedback = participantFeedback[p.id];
              return <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border)] px-4 py-3 text-sm hover:bg-[var(--muted)]/40 sm:px-5">
                <span className="min-w-0 flex-1 break-words font-medium">{p.name}</span><span className="text-xs text-[var(--muted-foreground)]">{p.status}</span>
                <div className="ml-2 flex items-center gap-2"><span aria-live="polite" className="text-xs text-[var(--muted-foreground)]">{busy ? "保存中…" : p.enabled ? "已参与" : "未参与"}</span>
                  <button type="button" role="switch" aria-checked={p.enabled} aria-label={`${p.name}参与返佣`} aria-busy={busy} aria-describedby={feedback?.error ? `commission-person-error-${p.id}` : undefined} disabled={busy} onClick={() => void toggleParticipant(p.id, !p.enabled)} className={`relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors outline-none before:absolute before:-inset-y-2.5 before:inset-x-0 hover:ring-2 hover:ring-[var(--border)] focus-visible:ring-3 focus-visible:ring-[var(--ring)] disabled:cursor-wait disabled:opacity-50 motion-reduce:transition-none ${p.enabled ? "bg-[var(--primary)]" : "bg-[var(--muted)]"}`}>
                    <span className={`absolute top-0.5 left-0.5 size-5 rounded-full bg-[var(--primary-foreground)] transition-transform motion-reduce:transition-none ${p.enabled ? "translate-x-5" : ""}`} />
                  </button>
                </div>
                {feedback?.error && <p id={`commission-person-error-${p.id}`} role="alert" className="w-full text-xs text-[var(--destructive)]">{feedback.error}</p>}
                {feedback?.message && <span role="status" className="w-full text-xs text-[var(--success)]">{feedback.message}</span>}
              </li>;
            })}</ul>
            {!people.length && <p className="px-4 py-5 text-sm text-[var(--muted-foreground)] sm:px-5">暂无符合条件的{label}</p>}
          </div>;
        })}
      </section>
    </>}
  </div>;
}
