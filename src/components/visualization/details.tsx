"use client";
import { useVisualizationDialog } from './dialog-focus';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { X, LoaderCircle } from 'lucide-react';
import { STATE_TEXT, categories, decimal, displayTime, gapText, phases, query, sources, type DetailSpec, type Filter } from './model';
import { useOverviewResource } from './resource';
import type { Row } from '@/lib/visualization/types';
import s from './dashboard.module.css';
const value = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v) : '未记录';
function EntryLink({ href, children }: { href: unknown; children: React.ReactNode }) { return typeof href === 'string' && href.startsWith('/') && !href.startsWith('//') ? <Link prefetch={false} className={s.link} href={href}>{children}</Link> : <span>找不到对应记录，没法打开</span>; }
function Children({ row }: { row: Row }) {
  const children = Array.isArray(row.fulfillments) ? row.fulfillments as Row[] : [];
  return <details><summary className="cursor-pointer">查看全部 {children.length} 份办理</summary><div className={s.children}>{children.length ? children.map((child, i) => <div className={s.child} key={String(child.id) + i}><EntryLink href={child.href}>{value(child.id)}</EntryLink><span>{value(child.status)}</span></div>) : <p>没有找到属于这一单的办理份</p>}</div></details>;
}
function OrderRow({ row }: { row: Row }) { return <><td><EntryLink href={row.href}>{value(row.id)}</EntryLink></td><td>{sources[String(row.source)] || '来源无法判断'}</td><td>{value(row.status)}{row.awaiting_confirmation === true && <small>还在等确认</small>}{row.awaiting_confirmation === null && <small>确认情况无法判断</small>}</td><td>{phases[String(row.phase)] || '阶段未记录'}</td><td>{displayTime(row.created_at)}</td><td><EntryLink href={row.href}>进入原订单</EntryLink></td></>; }
function FinanceRow({ row }: { row: Row }) { return <><td>{value(row.id)}<small>{row.kind === 'commerce_refund' ? '商城退款 · 不算办理成本' : row.kind === 'cost' ? '成本' : '收入'}</small></td><td><EntryLink href={row.href}>{value(row.order_id)}</EntryLink><small>进原订单看这条记录 #{value(row.id)}</small></td><td>{row.currency_known ? row.currency === 'CNY' ? '人民币' : '泰铢' : '币种没写或不对'}</td><td>{row.amount_valid ? decimal(row.amount, false) : <>金额无效<small>没算进合计，请按记录编号去核对</small></>}</td><td>{row.status === 'paid' ? row.type === 'income' ? '已登记到账' : '已付' : row.status === 'pending' ? row.type === 'income' ? '待核对' : '待付' : row.status === 'cancelled' ? '已取消' : value(row.status)}</td><td>{value(row.verify_by)}<small>{displayTime(row.verify_at)}</small></td></>; }
function BillingRow({ row }: { row: Row }) { return <><td>{value(row.id)}<small>人民币 · 商城账本</small></td>{['originalCents', 'creditedCents', 'receivedCents', 'refundedCents', 'dueCents'].map(key => <td key={key}>{decimal(row[key])}</td>)}<td><Children row={row} />{row.mappedIncomeDiffersFromPaid === true && <small>商城账本记的收款和登记到账的收入对不上，系统没有自动改，需要人工核对。</small>}{row.status === 'unknown' && <small>部分账本信息无法判断</small>}<small>应退：{decimal(row.refundDueCents)}（与余额分开）</small></td></>; }
export function DetailDialog({ filter, spec, onClose }: { filter: Filter; spec: DetailSpec; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(1), [retry, setRetry] = useState(0);
  const state = useOverviewResource(query(filter, spec, page), retry);
  useVisualizationDialog(ref);
  const details = state.data?.details;
  const matched = details?.status === 'success' || details?.status === 'unknown' ? details.data : null;
  const invalidPage=!!matched&&page>Math.max(1,Math.ceil(matched.total/matched.pageSize));
  useEffect(()=>{if(invalidPage)setPage(1);},[invalidPage]);
  const data=invalidPage?null:matched;
  const headers = spec.detail === 'orders' ? ['订单编号', '来源', '状态', '阶段', '建单日期 · 曼谷', '打开'] : spec.detail === 'parents' ? ['整单编号', '来源', '建单日期 · 曼谷', '包含的办理份'] : spec.detail === 'finances' ? ['财务记录编号 / 类型', '所属订单', '币种', '金额 · 元', '状态', '核对人 / 时间 · 曼谷'] : spec.detail === 'billing' ? ['商城整单编号', '原价', '减免', '已收款', '已退款', '余额', '包含的办理 / 说明'] : ['事项编号 / 分类', '内容摘要', '提交时间 · 曼谷', '打开'];
  return <dialog ref={ref} className={s.dialog} aria-labelledby="overview-details-title" onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className={s.dialogHeader}><div><h2 id="overview-details-title">{spec.title}</h2><p className={s.description}>{spec.detail === 'pending' ? '现在等你处理的事 · 不受订单来源和日期筛选影响' : `${spec.basis === 'period' ? `${spec.from || filter.from} 至 ${spec.end || filter.end} 新增` : '现在的情况 · 不受日期影响'} · ${sources[spec.source || filter.source]}`}</p></div><button className={s.action} onClick={onClose} aria-label="关闭明细"><X size={16} /><span>关闭</span></button></div>
    <div className={s.dialogBody} aria-busy={state.loading||invalidPage}>
      {state.loading||invalidPage ? <div className={s.empty}><LoaderCircle size={18} className={s.spinner} />正在读取第 {page} 页，请稍等…</div> : state.error || details?.status === 'failed' || !data ? <div className={s.failed} role="alert"><p>{state.error === 'forbidden' ? STATE_TEXT.forbidden : state.error === 'login' ? STATE_TEXT.login : STATE_TEXT.failed}</p><button className={s.action} onClick={() => setRetry(v => v + 1)}>重试明细</button></div> : <>
        {details?.status === 'unknown' && <div className={s.warning}>{STATE_TEXT.partial}{gapText(details.gaps)}</div>}
        <p className={s.description}>共找到 {data.total} {spec.detail === 'orders' ? '份' : spec.detail === 'parents' || spec.detail === 'billing' ? '笔' : '条'} · 每页 {data.pageSize} 条{spec.detail === 'finances' && ' · 没有和银行流水核对过'}</p>
        {data.items.length === 0 ? <div className={s.empty}>{STATE_TEXT.empty}</div> : <div className={s.tableWrap} role="region" aria-label="明细表，可以左右滑动" tabIndex={0}><table className={s.table}><thead><tr>{headers.map(h => <th key={h} scope="col">{h}</th>)}</tr></thead><tbody>{data.items.map((row, i) => <tr key={String(row.id) + i}>{spec.detail === 'orders' ? <OrderRow row={row} /> : spec.detail === 'parents' ? <><td>{value(row.parent_no ?? row.id)}</td><td>{sources[String(row.source)] || '来源无法判断'}</td><td>{displayTime(row.created_at)}</td><td><Children row={row} /></td></> : spec.detail === 'finances' ? <FinanceRow row={row} /> : spec.detail === 'billing' ? <BillingRow row={row} /> : <><td>{value(row.id)}<small>{categories[String(row.category)] || '其他分类'}</small></td><td>{value(row.summary)}<small>{value(row.employee_name)}</small></td><td>{displayTime(row.submitted_at)}</td><td><EntryLink href={row.href}>打开原事项</EntryLink></td></>}</tr>)}</tbody></table></div>}
        <div className={s.pager}><span>第 {data.page} / {Math.max(1, Math.ceil(data.total / data.pageSize))} 页 · 共 {data.total} 条</span><div className={s.pagerButtons}><button className={s.action} disabled={page <= 1} onClick={() => setPage(p => p - 1)}>上一页</button><button className={s.action} disabled={page * data.pageSize >= data.total} onClick={() => setPage(p => p + 1)}>下一页</button></div></div>
      </>}
    </div>
  </dialog>;
}
