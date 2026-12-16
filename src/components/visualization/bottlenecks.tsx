"use client";
import { useVisualizationDialog } from './dialog-focus';
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import type { BottleneckFilter, BottleneckRow, StepTiming, bottleneckSummary } from '@/lib/visualization/bottlenecks';
import { displayTime } from './model';
import styles from './bottlenecks.module.css';

export const bottleneckNames: Record<BottleneckFilter, string> = {
  all: '全部卡点情况', blocked: '当前阻塞', overdue: '当前步骤超时',
  timing_unknown: '步骤超时无法判断', affected: '任一已知卡点', closed_blocked: '已结束订单仍有阻塞',
};
type Stats = ReturnType<typeof bottleneckSummary>;
function countText(count: number, unknown: number, total: number) {
  return count === 0 && unknown > 0 && unknown >= total ? '无法判断' : `${unknown ? '已知 ' : ''}${count}份`;
}
export function BottleneckOverview({ stats, filter, choose, unknownScope }: { stats: Stats; unknownScope: number; filter: BottleneckFilter; choose: (value: BottleneckFilter) => void }) {
  return <section aria-label="卡点与步骤超时分析" className={styles.overview}>
    <h2>卡点与步骤超时</h2>
    <p>这里只算还没完成、没取消的办理份。同一份可能同时出现在几张卡里，不能把几张卡的份数加起来。资料没交、被退回、等审核在下面分开列；“等审核”不算客户缺资料。</p>
    <div className={styles.cards}>
      <button aria-pressed={filter === 'blocked'} onClick={() => choose('blocked')}><span>当前阻塞</span><strong>{countText(stats.blocked.orders, stats.blocked.unknownOrders + unknownScope, stats.liveOrders + unknownScope)}</strong><small>{stats.blocked.steps}条确定阻塞的步骤 · {stats.blocked.unknownOrders}份步骤情况不清楚或没记录步骤</small></button>
      <button aria-pressed={filter === 'overdue'} onClick={() => choose('overdue')}><span>当前步骤超时</span><strong>{countText(stats.overdue.orders, stats.overdue.unknownOrders + unknownScope, stats.liveOrders + unknownScope)}</strong><small>{stats.overdue.steps}条确定超时的步骤 · {stats.overdue.unknownOrders}份步骤情况不清楚或没记录步骤</small></button>
      <button aria-pressed={filter === 'timing_unknown'} onClick={() => choose('timing_unknown')}><span>步骤超时无法判断</span><strong>{stats.unknown.orders}份</strong><small>有{stats.unknown.steps}条当前步骤算不出是否超时；没记录步骤的另外提示</small></button>
      <button aria-pressed={filter === 'affected'} onClick={() => choose('affected')}><span>任一已知卡点（同一份只算一次）</span><strong>{stats.affectedOrders}份</strong><small>阻塞 / 超时 / 资料没交或被退回 · 同一份只算一次，情况不清楚的没算进来</small></button>
    </div>
    {stats.timingFailed && <p className={styles.warning} role="status">超时情况有一部分没读出来，有些步骤判断不了是否超时；阻塞和资料情况照样能看。请点页面上的“重新读取”再试。</p>}
    <p>上面几张卡点卡片跟着来源、负责人、订单状态、日期和资料类别这些筛选走；“步骤卡点”筛选只影响下面的订单列表。{unknownScope>0&&<>另有{unknownScope}份判断不了是否符合筛选，没算进卡点数字里，所以数字可能偏少。</>}{stats.closedBlocked.orders > 0 && <button onClick={() => choose('closed_blocked')}>查看已结束订单仍有阻塞：{stats.closedBlocked.orders}份 / {stats.closedBlocked.steps}个步骤（不用催办）</button>}</p>
    <details><summary>超时是怎么算的</summary><p>按曼谷时间周一到周六 08:00–17:00 算工作时间，周日和泰国假日不算，9 小时算 1 个工作日。预计天数按建单时定下的为准。从哪天开始算：优先用这一步最近一次重新开始或第一次开始的时间，没有就用上一步完成的时间，再没有就用建单时间。已用天数不四舍五入，超过预计才算超时；最多显示 6 位小数。没设置、没记录或没读出来的，都不当成 0。没有当前步骤，不代表客户已经签收。</p></details>
  </section>;
}
const basisNames = { restart: '最近一次重新开始', started: '第一次开始', previous: '上一步完成', created: '建单' };
function days(value: number | null) {
  if (value === null) return '无法判断';
  if (value > 0 && value < 0.000001) return '小于0.000001';
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 6 });
}
type DetailKind = 'blocked' | 'overdue' | 'timing_unknown' | 'current';
function StepDialog({ row, kind, close }: { row: BottleneckRow; kind: DetailKind; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), titleId = useId();
  const [page, setPage] = useState(1);
  useVisualizationDialog(dialog);
  const blocked = kind === 'blocked';
  const timing = row.bottleneck.timing?.filter(t => kind === 'overdue' ? t.overdue === true : kind === 'timing_unknown' ? t.overdue === null : true) || [];
  const items = blocked ? row.bottleneck.blockedSteps || [] : timing;
  const title = blocked ? '卡住的步骤' : kind === 'current' ? '全部当前步骤时间' : bottleneckNames[kind];
  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={titleId} onCancel={e => { e.preventDefault(); close(); }}>
    <header><div><h2 id={titleId}>{title}</h2><p>{row.id} · 共{items.length}条步骤 · {!row.bottleneck.eligible ? '不用催办' : '当前筛选范围'}</p></div><button aria-label="关闭步骤明细" onClick={close}>关闭</button></header>
    <p>订单负责人：{row.owner || '未分配'}。按步骤编号进原订单去看（会打开订单页，不会直接跳到那一步）。</p>
    {row.bottleneck.problems.map(text => <p className={styles.warning} key={text}>{text}</p>)}
    <div className={styles.items}>{items.slice((page - 1) * 20, page * 20).map(item => {
      const t = item as StepTiming;
      return <article key={item.id}><h3>步骤 #{item.id} · {item.name}</h3><p>{item.status} · 步骤经办人：{item.assignee || '未分配'}</p>
        {blocked ? <p>{'current' in item && item.current ? '是当前正在办的步骤' : '不是当前正在办的步骤，不算超时'}</p> : <>
          <p><strong>{t.overdue === null ? '无法判断是否超时' : t.overdue ? '已超时（按没四舍五入的天数比）' : '未超时'}</strong></p>
          <dl><div><dt>建单预计</dt><dd>{days(t.expectedDays)} 工作日</dd></div><div><dt>已用</dt><dd>{days(t.elapsedDays)} 工作日</dd></div><div><dt>超出</dt><dd>{days(t.excessDays)} 工作日</dd></div><div><dt>从哪天开始算</dt><dd>{t.since ? displayTime(t.since) + '（曼谷）' : '无法判断'}{t.sinceBasis && <><br />按：{basisNames[t.sinceBasis]}</>}</dd></div></dl>
          {t.reasons.map(reason => <p className={styles.warning} key={reason}>{reason}</p>)}
        </>}
        <Link prefetch={false} href={row.href}>进入原订单（步骤 #{item.id}）</Link>
      </article>;
    })}</div>
    {items.length === 0 && <p>没有符合的步骤。{row.steps?.length === 0 ? '这单没记录步骤，判断不了是否超时或签收。' : row.bottleneck.timingState === 'closed' ? '已结束的订单不算超时。' : row.bottleneck.timingState === 'no_current' ? '没有还在办的步骤；这不代表客户已签收。' : '请看上面的读取提示，可能有数据没读出来。'}</p>}
    <footer><button disabled={page === 1} onClick={() => setPage(page - 1)}>上一页步骤</button><span>第{page}页 / {Math.max(1, Math.ceil(items.length / 20))}页 · 共{items.length}条</span><button disabled={page * 20 >= items.length} onClick={() => setPage(page + 1)}>下一页步骤</button></footer>
  </dialog>;
}
export function OrderBottlenecks({ row }: { row: BottleneckRow }) {
  const [kind, setKind] = useState<DetailKind | null>(null);
  const b = row.bottleneck, overdue = b.timing?.filter(t => t.overdue === true).length || 0;
  const unknown = b.timing?.filter(t => t.overdue === null).length || 0;
  return <section className={styles.order} aria-label={'办理份卡点 ' + row.id}>
    <h3>步骤卡点与时间</h3>
    {!b.eligible && <p>{b.eligibilityUnknown ? '订单状态不清楚，没算进要催办的单' : '这单已完成或已取消：只列出对不上的地方，不用催办，也不算超时'}</p>}
    <div className={styles.actions}>
      <button disabled={!b.blockedSteps?.length} onClick={() => setKind('blocked')}>{b.eligible ? '当前阻塞步骤' : '原阻塞步骤'}：{b.blockedSteps === null ? '无法判断' : `${b.blockedSteps.length}条`}</button>
      {b.eligible && <><button disabled={overdue === 0} onClick={() => setKind('overdue')}>已知超时步骤：{overdue}条</button>{(unknown > 0 || b.timingState === 'unknown' || b.timingState === 'failed' || row.steps?.length === 0) && <button onClick={() => setKind('timing_unknown')}>超时无法判断：{unknown > 0 ? `${unknown}条步骤` : row.steps?.length === 0 ? '未记录步骤' : '当前步骤未知'}</button>}<button onClick={() => setKind('current')}>查看全部当前步骤时间</button></>}
    </div>
    {b.problems.map(text => <p className={styles.warning} key={text}>{text}</p>)}
    {kind && <StepDialog row={row} kind={kind} close={() => setKind(null)} />}
  </section>;
}
