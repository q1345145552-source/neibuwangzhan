"use client";
import { useEffect, useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { bucketDays, bucketValue, trendDetail, trendScopeText, type TrendGroup } from './trend-model';
import { STATE_TEXT, gapText, sources, type DetailSpec, type Filter, type Snapshot } from './model';
import styles from './trend.module.css';
import base from './dashboard.module.css';
export function CreationTrend({ data, filter, onOpen, onRetry }: { data: Snapshot; filter: Filter; onOpen(spec: DetailSpec): void; onRetry(): void }) {
  const chartScroll = useRef<HTMLDivElement>(null);
  const [unit, setUnit] = useState<'orders' | 'parents'>('orders');
  const [granularity, setGranularity] = useState<'day' | 'month'>('day');
  const [group, setGroup] = useState<TrendGroup>('total');
  const [selection, setSelection] = useState('all');
  const result = data.modules[unit];
  const noun = unit === 'orders' ? '办理份' : '客户整单';
  const suffix = unit === 'orders' ? '份' : '笔';
  const failed = result.status === 'failed' || result.status === 'unsupported';
  const series = !failed && result.data && Array.isArray(result.data.trend) ? result.data.trend : null;
  const points = series ? bucketDays(series, granularity) : [];
  const options = [...new Set(points.flatMap(point => Object.keys(group === 'source' ? point.sources : point.statuses)))];
  const selected = options.includes(selection) ? selection : options[0] || (group === 'source' ? filter.source === 'all' ? 'local' : filter.source : 'unknown');
  const selectedLabel = group === 'total' ? '全部记录' : group === 'source' ? sources[selected] || '来源无法判断' : selected === 'unknown' ? '状态未记录' : selected;
  useEffect(() => { if (chartScroll.current) chartScroll.current.scrollLeft = 0; }, [unit, granularity, group, selected, filter.from, filter.end, filter.source]);
  const graph = points.map(point => ({ ...point, value: bucketValue(point, group, selected) }));
  const total = graph.reduce((sum, point) => sum + point.value, 0);
  const periodCount = !failed && result.data ? result.data.period.count : null;
  const missingDates = !failed && result.data ? result.data.period.dateUnknownCount : null;
  const openPoint = (index: number) => { const point = graph[index]; if (point) onOpen(trendDetail(point, unit, group, selected, selectedLabel)); };
  return <section className={styles.panel} aria-labelledby="creation-trend-heading">
    <h2 className={styles.heading} id="creation-trend-heading">新增趋势</h2>
    <p className={styles.intro}>{trendScopeText(filter)} · {sources[filter.source]}</p>
    <p className={styles.intro}>只算每天新建进系统的单，包括后来取消的和还在等确认的。状态是现在的状态，不是当天的状态。“待确认”只是额外标记，不会重复计数。客户整单和办理份是两种算法，不能相加。</p>
    <div className={styles.controls}>
      <label className={styles.control}>趋势单位<select aria-label="趋势单位" value={unit} onChange={e => { setUnit(e.target.value as typeof unit); setGroup('total'); setSelection('all'); }}><option value="orders">办理份（份）</option><option value="parents">客户整单（笔）</option></select></label>
      <label className={styles.control}>按日或按月<select aria-label="按日或按月" value={granularity} onChange={e => setGranularity(e.target.value as typeof granularity)}><option value="day">按日</option><option value="month">按月</option></select></label>
      <label className={styles.control}>分组方式<select aria-label="分组方式" value={group} onChange={e => { setGroup(e.target.value as TrendGroup); setSelection('all'); }}><option value="total">全部记录</option><option value="source">按来源查看</option>{unit === 'orders' && <option value="status">按现在的状态查看</option>}</select></label>
      {group !== 'total' && <label className={styles.control}>{group === 'source' ? '趋势来源分类' : '趋势状态分类'}<select aria-label="趋势分类" value={selected} onChange={e => setSelection(e.target.value)}>{(options.length ? options : [selected]).map(key => <option key={key} value={key}>{group === 'source' ? sources[key] || '来源无法判断' : key === 'unknown' ? '状态未记录' : key}</option>)}</select></label>}
    </div>
    {failed || !series ? <div className={base.failed} role="alert"><p>{noun}趋势没读出来，所以先不画图（不是 0）。</p><button className={base.action} onClick={onRetry}>重试趋势</button></div> : <>
      {result.status === 'unknown' && <p className={base.warning}>{STATE_TEXT.partial}图里只画了建单日期清楚的记录。{gapText(result.gaps)}</p>}
      {missingDates !== null && missingDates > 0 && <p className={base.warning}>另有 {missingDates} {suffix}建单日期不清楚，没画进图里。这个数是按当前来源算的，不一定发生在所选的这段时间。 <button className={styles.pointButton} onClick={() => onOpen({ title: `${noun} · 建单日期不清楚`, detail: unit, subset: 'date_unknown' })}>查看日期不清楚的记录</button></p>}
      <div className={styles.summary}><span>{selectedLabel}期间合计 <strong data-testid="trend-total">{total}</strong> {suffix}</span><span>所选来源这段时间一共新增：{periodCount} {suffix} · 和上面总览的数字算法一样</span></div>
      <div className={styles.legend}><span className={styles.swatch} aria-hidden="true" />{selectedLabel} · 每{granularity === 'day' ? '日' : '月'}新增{noun}（{suffix}） · 纵轴从0开始</div>
      {total === 0 && <p className={styles.empty}>读取成功，当前条件下没有新增记录。下面的表照样列出每个日期。</p>}
      <div ref={chartScroll} className={styles.chartScroll} role="region" aria-label="新增趋势图，可以左右滑动" tabIndex={0}>
        <div style={{ minWidth: Math.max(280, graph.length * (granularity === 'day' ? 30 : 88)), height: 270 }}>
          <ResponsiveContainer width="100%" height={270}>
            <BarChart key={`${unit}-${granularity}-${group}-${selected}-${filter.from}-${filter.end}`} data={graph} margin={{ top: 15, right: 18, left: 0, bottom: 25 }} accessibilityLayer>
              <CartesianGrid strokeDasharray="4 4" vertical={false} stroke="var(--border)" />
              <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} minTickGap={35} label={{ value: `曼谷建单${granularity === 'day' ? '日' : '月'}`, position: 'insideBottom', offset: -15, fontSize: 11 }} />
              <YAxis allowDecimals={false} domain={[0, 'auto']} tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} label={{ value: suffix, position: 'insideTopLeft', fontSize: 11 }} />
              <Tooltip cursor={{ fill: 'var(--muted)' }} formatter={(value) => [`${value} ${suffix}`, `新增${noun}`]} labelFormatter={(label) => { const point = graph.find(p => p.label === label); return point ? `${point.from} 至 ${point.end}${point.partialMonth ? '（不满一个月）' : ''}` : String(label); }} contentStyle={{ borderRadius: 10, fontSize: 12, background: 'var(--card)', borderColor: 'var(--border)' }} />
              <Bar dataKey="value" name={`新增${noun}（${suffix}）`} fill="var(--chart-1)" maxBarSize={42} radius={[4, 4, 0, 0]} isAnimationActive={false} onClick={(_item, index) => openPoint(index)} cursor="pointer" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>
      <p className={styles.intro}>点柱子或下表的“查看明细”，就能看到是哪些单。数量是 0 的日子也能从表里点开；日期很长时图和表可以左右滑动，不会少记录。{unit === 'parents' && '客户整单本身没有统一的状态，所以只按总数和来源看，不拿里面办理份的状态去猜整单的状态。'}</p>
      <h3 className={styles.dataHeading}>趋势数据表 · {noun}（{suffix}）</h3>
      <div className={styles.tableScroll} role="region" aria-label="趋势数据表，可以滑动" tabIndex={0}>
        <table className={styles.table}><thead><tr><th scope="col">曼谷{granularity === 'day' ? '日期' : '月份'}</th><th scope="col">包含的日期</th><th scope="col">{selectedLabel}新增（{suffix}）</th><th scope="col">明细</th></tr></thead><tbody>{graph.map((point, index) => <tr key={point.label}><td>{point.label}{point.partialMonth && <small>不满一个月，只含所选日期</small>}</td><td>{point.from} 至 {point.end}</td><td>{point.value}</td><td><button className={styles.pointButton} aria-label={`查看${point.label}${selectedLabel}${noun}明细`} onClick={() => openPoint(index)}>查看明细</button></td></tr>)}</tbody></table>
      </div>
    </>}
  </section>;
}
