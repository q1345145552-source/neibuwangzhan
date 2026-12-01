"use client";

import { Fragment, useEffect, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { fetchWithAuth } from "@/lib/api";
import { commissionRateLabel, COMMISSION_EXCHANGE_ERROR, COMMISSION_PERCENT_ERROR, formatCommissionUnits, parseCommissionUnits, type CommissionSettings } from "@/lib/commission-settings-values";

const endpoint = "/api/internal/commission-settings";
const inputClass = "h-9 rounded-md border border-[var(--border)] bg-[var(--background)] px-3 text-sm text-[var(--foreground)] focus:outline-[var(--ring)]";
const cellClass = "px-4 py-3 text-left";
const sectionClass = "rounded-xl border border-[var(--border)] bg-[var(--card)]";

async function save(body: Record<string, unknown>) {
  const response = await fetchWithAuth(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "保存失败，请重试");
}

function RateRow({ lineId, label, subKey = "", rate, parent, expand, onSaved }: {
  lineId: number; label: string; subKey?: string; rate: number | null; parent?: number | null;
  expand?: { open: boolean; toggle: () => void }; onSaved: (rate: number | null) => void;
}) {
  const [value, setValue] = useState(rate === null ? "" : formatCommissionUnits(rate, 2));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  async function submit() {
    const parsed = value === "" ? null : parseCommissionUnits(value, 2, 10000);
    setMessage("");
    if (parsed === undefined) { setError(COMMISSION_PERCENT_ERROR); return; }
    setBusy(true); setError("");
    try {
      await save({ kind: "rate", businessTypeId: lineId, subServiceKey: subKey, value });
      onSaved(parsed);
      setValue(parsed === null ? "" : formatCommissionUnits(parsed, 2));
      setMessage("已保存");
    } catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { setBusy(false); }
  }
  return <tr className="border-t border-[var(--border)]">
    <th scope="row" className={`${cellClass} font-normal ${subKey ? "pl-10" : ""}`}>
      {expand ? <Button size="sm" variant="ghost" onClick={expand.toggle} aria-expanded={expand.open} aria-label={`${expand.open ? "收起" : "展开"}${label}子服务`}>{expand.open ? "▾" : "▸"} {label}</Button> : label}
    </th>
    <td className={cellClass}>
      <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <input type="text" inputMode="decimal" aria-label={`${label}返佣比例`} className={`${inputClass} w-28`} value={value} disabled={busy} onChange={e => { setValue(e.target.value); setMessage(""); setError(""); }} />
        <span>%</span><Button size="sm" type="submit" disabled={busy}>{busy ? "保存中…" : "保存"}</Button>
        <span role="status" className="text-xs text-[var(--muted-foreground)]">{message}</span>
      </form>
      {error && <p role="alert" className="mt-2 text-sm text-[var(--destructive)]">{error}</p>}
    </td>
    <td className={`${cellClass} text-sm text-[var(--muted-foreground)]`}>{commissionRateLabel(rate, parent)}</td>
  </tr>;
}

export default function CommissionSettingsPage() {
  const { user, token } = useAuth();
  const [loaded, setLoaded] = useState<{ token: string | null; data: CommissionSettings } | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState<number[]>([]);
  const [month, setMonth] = useState("");
  const [exchange, setExchange] = useState("");
  const [exchangeBusy, setExchangeBusy] = useState(false);
  const [exchangeError, setExchangeError] = useState("");
  const [exchangeMessage, setExchangeMessage] = useState("");
  const [participantBusy, setParticipantBusy] = useState<number[]>([]);
  const [participantMessage, setParticipantMessage] = useState("");
  const [checkBusy, setCheckBusy] = useState(false);
  const [checkMessage, setCheckMessage] = useState("");
  const [checkError, setCheckError] = useState("");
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

  async function checkDeals() {
    setCheckBusy(true); setCheckMessage(""); setCheckError("");
    try {
      const response = await fetchWithAuth(`${endpoint}/check`, { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "检查失败，请重试");
      setCheckMessage(`本次新记了 ${result.commissions} 笔返佣，${result.pending} 笔待处理`);
    } catch (e) { setCheckError(e instanceof Error ? e.message : "检查失败，请重试"); }
    finally { setCheckBusy(false); }
  }

  async function saveExchange() {
    setExchangeMessage("");
    if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) { setExchangeError("请选择有效月份（YYYY-MM）"); return; }
    const rate = parseCommissionUnits(exchange, 4, 10000000);
    if (rate === undefined || rate === 0) { setExchangeError(COMMISSION_EXCHANGE_ERROR); return; }
    setExchangeBusy(true); setExchangeError("");
    try {
      await save({ kind: "exchange", month, value: exchange });
      updateData(previous => ({ ...previous, monthlyRates: [...previous.monthlyRates.filter(m => m.month !== month), { month, rate }].sort((a, b) => b.month.localeCompare(a.month)) }));
      setExchange(formatCommissionUnits(rate, 4)); setExchangeMessage("已保存");
    } catch (e) { setExchangeError(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { setExchangeBusy(false); }
  }

  async function toggleParticipant(id: number, name: string, enabled: boolean) {
    setParticipantBusy(previous => [...previous, id]); setParticipantMessage("");
    try {
      await save({ kind: "participant", employeeId: id, enabled });
      updateData(previous => ({ ...previous, participants: previous.participants.map(p => p.id === id ? { ...p, enabled } : p) }));
      setParticipantMessage(`${name}已${enabled ? "开启" : "关闭"}参与返佣`);
    } catch (e) { setParticipantMessage(e instanceof Error ? e.message : "保存失败，请重试"); }
    finally { setParticipantBusy(previous => previous.filter(value => value !== id)); }
  }

  if (!user) return <p>请先登录</p>;
  if (user.role !== "admin") return <p role="alert" className="py-12 text-center text-[var(--muted-foreground)]">没有权限，只有管理员可以打开返佣设置</p>;

  return <div className="flex flex-col gap-6 text-[var(--foreground)]">
    <div className="flex flex-wrap items-center gap-3">
      <Button size="sm" disabled={checkBusy} onClick={() => void checkDeals()}>{checkBusy ? "检查中…" : "立即检查成交"}</Button>
      <span role="status" className="text-sm text-[var(--muted-foreground)]">{checkMessage}</span>
      {checkError && <span role="alert" className="text-sm text-[var(--destructive)]">{checkError}</span>}
    </div>
    <header><h1 className="text-2xl font-medium">返佣设置</h1><p className="mt-2 text-sm text-[var(--muted-foreground)]">设置各业务的返佣比例、人民币兑换泰铢的每月汇率，以及参与返佣的人员。</p></header>
    {error && <div role="alert">{error} <Button size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>重试</Button></div>}
    {!data && !error && <p role="status">加载中…</p>}
    {data && <>
      <section className={sectionClass} aria-labelledby="commission-rates-title">
        <div className="p-5"><h2 id="commission-rates-title" className="font-medium">返佣比例</h2><p className="mt-2 text-sm text-[var(--muted-foreground)]">业务线留空表示未设置，填 0 表示不返佣。子服务留空时用业务线比例。</p></div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cellClass}>业务线 / 子服务</th><th className={cellClass}>比例（%）</th><th className={cellClass}>当前设置</th></tr></thead><tbody>
          {data.businessLines.map(line => <Fragment key={line.id}>
            <RateRow lineId={line.id} label={line.name} rate={line.rate}
              expand={line.subServices.length ? { open: expanded.includes(line.id), toggle: () => setExpanded(previous => previous.includes(line.id) ? previous.filter(id => id !== line.id) : [...previous, line.id]) } : undefined}
              onSaved={rate => updateData(previous => ({ ...previous, businessLines: previous.businessLines.map(l => l.id === line.id ? { ...l, rate } : l) }))} />
            {expanded.includes(line.id) && line.subServices.map(sub => <RateRow key={sub.key} lineId={line.id} label={sub.label} subKey={sub.key} rate={sub.rate} parent={line.rate}
              onSaved={rate => updateData(previous => ({ ...previous, businessLines: previous.businessLines.map(l => l.id === line.id ? { ...l, subServices: l.subServices.map(s => s.key === sub.key ? { ...s, rate } : s) } : l) }))} />)}
          </Fragment>)}
        </tbody></table></div>
      </section>
      <section className={sectionClass} aria-labelledby="commission-exchange-title">
        <div className="p-5"><h2 id="commission-exchange-title" className="font-medium">每月汇率</h2>
          <form className="mt-4 flex flex-wrap items-center gap-3" onSubmit={e => { e.preventDefault(); void saveExchange(); }}>
            <label htmlFor="commission-month">月份</label><input id="commission-month" type="month" className={inputClass} value={month} disabled={exchangeBusy} onChange={e => { setMonth(e.target.value); setExchangeMessage(""); setExchangeError(""); }} />
            <label htmlFor="commission-exchange">1 元人民币 =</label><input id="commission-exchange" type="text" inputMode="decimal" className={`${inputClass} w-32`} value={exchange} disabled={exchangeBusy} onChange={e => { setExchange(e.target.value); setExchangeMessage(""); setExchangeError(""); }} /><span>泰铢</span>
            <Button size="sm" type="submit" disabled={exchangeBusy}>{exchangeBusy ? "保存中…" : "保存汇率"}</Button><span role="status" className="text-sm text-[var(--muted-foreground)]">{exchangeMessage}</span>
          </form>
          {exchangeError && <p role="alert" className="mt-2 text-sm text-[var(--destructive)]">{exchangeError}</p>}
        </div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cellClass}>月份</th><th className={cellClass}>1 元人民币兑换泰铢</th><th className={cellClass}>操作</th></tr></thead><tbody>
          {data.monthlyRates.map(row => <tr key={row.month} className="border-t border-[var(--border)]"><td className={cellClass}>{row.month}</td><td className={cellClass}>{formatCommissionUnits(row.rate, 4)}</td><td className={cellClass}><Button size="sm" variant="outline" disabled={exchangeBusy} onClick={() => { setMonth(row.month); setExchange(formatCommissionUnits(row.rate, 4)); setExchangeMessage(""); setExchangeError(""); }}>修改 {row.month}</Button></td></tr>)}
        </tbody></table>{!data.monthlyRates.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">还没有设置每月汇率</p>}</div>
      </section>
      <section className={sectionClass} aria-labelledby="commission-participants-title">
        <div className="p-5"><h2 id="commission-participants-title" className="font-medium">参与返佣</h2><p className="mt-2 text-sm text-[var(--muted-foreground)]">在职、试用期、待离职人员可以参与。普通员工默认开，管理员默认关；切换后自动保存。</p><p role="status" className="mt-2 text-sm">{participantMessage}</p></div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr><th className={cellClass}>姓名</th><th className={cellClass}>角色</th><th className={cellClass}>状态</th><th className={cellClass}>参与返佣</th></tr></thead><tbody>
          {data.participants.map(p => <tr key={p.id} className="border-t border-[var(--border)]"><th scope="row" className={`${cellClass} font-normal`}>{p.name}</th><td className={cellClass}>{p.role === "admin" ? "管理员" : "员工"}</td><td className={cellClass}>{p.status}</td><td className={cellClass}>
            <Button size="sm" variant={p.enabled ? "default" : "outline"} role="switch" aria-checked={p.enabled} aria-label={`${p.name}参与返佣`} disabled={participantBusy.includes(p.id)} onClick={() => void toggleParticipant(p.id, p.name, !p.enabled)}>{participantBusy.includes(p.id) ? "保存中…" : p.enabled ? "开" : "关"}</Button>
          </td></tr>)}
        </tbody></table>{!data.participants.length && <p className="p-5 text-sm text-[var(--muted-foreground)]">暂无符合条件的人员</p>}</div>
      </section>
    </>}
  </div>;
}
