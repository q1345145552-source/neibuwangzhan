"use client";
import { useVisualizationDialog } from './dialog-focus';
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import type { ExceptionSnapshot } from '@/lib/visualization/exceptions';
import { EXCEPTION_CATEGORIES,EXCEPTION_GROUPS,type ExceptionCategory,type ExceptionGroup,type ExceptionItem } from '@/lib/visualization/exception-types';
import { getStoredAuthToken } from '@/lib/auth-storage';
import { credentialStillCurrent, deniedNavigationRole, useVisualizationUiState } from './credential';
import { useVisualizationViewer } from './shell';
import { STATE_TEXT, decimal, displayTime, nextDay, sources } from './model';
import styles from './exceptions.module.css';
const defaults={group:'all',category:'all',channel:'all',source:'all',status:'all',order:'',materialScope:'active',currency:'all',from:'',end:''};
type Filters=typeof defaults;
function query(f:Filters,page:number){const p=new URLSearchParams({group:f.group,category:f.category,channel:f.channel,source:f.source,status:f.status,order:f.order,materialScope:f.materialScope,currency:f.currency,page:String(page),pageSize:'20'});if(f.from&&f.end){p.set('from',f.from);p.set('to',nextDay(f.end));}return p.toString();}
function useExceptions(key:string,retry:number){
  const setViewer=useVisualizationViewer(),sequence=useRef(0);
  const [state,setState]=useState<{key:string;data:ExceptionSnapshot|null;loading:boolean;error:string}>({key:'',data:null,loading:true,error:''});
  useEffect(()=>{const generation=++sequence.current,controller=new AbortController(),id=key+'|'+retry;
    setState({key:id,data:null,loading:true,error:''});
    const token=getStoredAuthToken();void(async()=>{try{if(!token){setViewer('denied');throw Error(STATE_TEXT.login);}const r=await fetch('/api/visualization/exceptions?'+key,{headers:{Authorization:'Bearer '+token},cache:'no-store',signal:controller.signal});
      if(!credentialStillCurrent(token))return;const deniedRole=r.status===401||r.status===403?await deniedNavigationRole(r):null;if(!credentialStillCurrent(token))return;
      if(deniedRole&&generation===sequence.current&&!controller.signal.aborted)setViewer(deniedRole);
      if(!r.ok)throw Error(r.status===403?STATE_TEXT.forbidden:r.status===401?STATE_TEXT.login:r.status===400?STATE_TEXT.query:STATE_TEXT.failed);
      const data:ExceptionSnapshot=await r.json();if(!Array.isArray(data.items)||!Array.isArray(data.modules)||!data.generatedAt)throw Error(STATE_TEXT.failed);
      if(generation===sequence.current&&!controller.signal.aborted&&credentialStillCurrent(token)){setViewer('admin');setState({key:id,data,loading:false,error:''});}
    }catch(e){if(generation===sequence.current&&!controller.signal.aborted&&credentialStillCurrent(token))setState({key:id,data:null,loading:false,error:e instanceof Error?e.message:STATE_TEXT.failed});}})();
    return()=>{++sequence.current;controller.abort();};
  },[key,retry,setViewer]);
  return state.key===key+'|'+retry?state:{key,data:null,loading:true,error:''};
}
function ItemDialog({item,close}:{item:ExceptionItem;close:()=>void}){
  const ref=useRef<HTMLDialogElement>(null),body=useRef<HTMLDivElement>(null),id=useId();const[page,setPage]=useState(1);
  useVisualizationDialog(ref);
  useEffect(()=>{body.current?.scrollTo({top:0});},[page]);
  return <dialog ref={ref} className={styles.dialog} aria-labelledby={id} onCancel={e=>{e.preventDefault();close();}}>
    <header><div><h2 id={id}>{item.title}</h2><p>{EXCEPTION_CATEGORIES[item.category]} · {item.unit}编号 {item.recordId}</p></div><button onClick={close} aria-label="关闭异常明细">关闭</button></header>
    <div ref={body} className={styles.dialogBody} data-testid="exception-dialog-body" tabIndex={0} aria-label="异常记录和相关办理份，可以滑动">
      <details className={styles.metadata} open={item.orders.length<=1} key={page}><summary>记录详情和核对说明（点开看）</summary>
        <p>{item.dateLabel}：{item.date?displayTime(item.date)+'（曼谷）':'无法判断'}{item.closedMaterial&&' · 订单已结束，不用催办'}</p>
        {item.channel&&<dl><div><dt>同步内容</dt><dd>{item.channel==='progress'?'办理进度同步':'资料同步'}</dd></div><div><dt>发的是什么</dt><dd>{item.kind}</dd></div><div><dt>已发次数</dt><dd>{item.attempts??'无法判断'}</dd></div><div><dt>下次重发时间</dt><dd>{item.nextAttemptAt?displayTime(item.nextAttemptAt):'未记录或无法判断'}</dd></div><div><dt>失败原因（大致）</dt><dd>{item.failureCategory}</dd></div></dl>}
        {item.group==='finance'&&<p>币种：{item.currency==='CNY'?'人民币':item.currency==='THB'?'泰铢':'无法判断'} · 金额：{item.amountCents===null?'无法判断':decimal(item.amountCents)} · 财务记录编号：{item.recordId}。没核对不代表客户欠款，没到账也不代表逾期。</p>}
        {item.atExistingThreshold&&<p>已经发了 6 次还没成功，到了系统原来设的提醒次数；这一页只能看，不会发提醒，也不会重发。</p>}
        {item.notes.map((note,i)=><p key={i}>{note}</p>)}{item.reason&&<p className={styles.warning}>{item.reason}</p>}
      </details>
      {item.orders.length>0?<><h3>相关的办理份：共{item.orders.length}份</h3><p>其中符合当前订单筛选的{item.matchedOrders.length}份；算“涉及几份”时只算这些，同一份只算一次。</p><div className={styles.links}>{item.orders.slice((page-1)*20,page*20).map(order=><article key={order.id}><strong>{order.id}</strong><p>{sources[order.source]||'来源无法判断'} · {order.status==='unknown'?'状态无法判断':order.status}</p><Link prefetch={false} href={order.href}>进入原订单（对应{item.unit} #{item.recordId}）</Link></article>)}</div></>:item.link?<Link prefetch={false} href={item.link}>进入原事项（#{item.recordId}）</Link>:<p>找不到确定对应的原记录，所以没有链接。</p>}
    </div>
    {item.orders.length>0&&<footer><button disabled={page===1} onClick={()=>setPage(page-1)}>上一页关联办理份</button><span>第{page}页 / {Math.ceil(item.orders.length/20)}页 · 共{item.orders.length}份</span><button disabled={page*20>=item.orders.length} onClick={()=>setPage(page+1)}>下一页关联办理份</button></footer>}
  </dialog>;
}
export function ExceptionsDashboard(){
  const[draft,setDraft]=useVisualizationUiState<Filters>('exceptions:draft',defaults),[applied,setApplied]=useVisualizationUiState<Filters>('exceptions:applied',defaults),[page,setPage]=useVisualizationUiState<number>('exceptions:page',1),[retry,setRetry]=useState(0),[error,setError]=useState(''),[detail,setDetail]=useState<ExceptionItem|null>(null);
  const dirty=JSON.stringify(draft)!==JSON.stringify(applied),resource=useExceptions(query(applied,page),retry);
  const invalidPage=resource.data?.total!==null&&resource.data?.total!==undefined&&page>Math.max(1,Math.ceil(resource.data.total/20));
  useEffect(()=>{if(invalidPage)setPage(1);},[invalidPage,setPage]);
  const data=dirty||invalidPage?null:resource.data;
  const edit=(key:keyof Filters,value:string)=>{setDraft(f=>({...f,[key]:value,...(key==='group'?{channel:value==='outbox'||value==='all'?f.channel:'all',currency:value==='finance'||value==='all'?f.currency:'all',category:'all'}:{})}));setError('');setDetail(null);};
  const apply=()=>{if(Boolean(draft.from)!==Boolean(draft.end)||draft.from>draft.end){setError('请填写完整且有效的起止日期');return;}setApplied({...draft});setPage(1);setRetry(x=>x+1);setDetail(null);};
  const choose=(changes:Partial<Filters>)=>{setDraft(f=>({...f,...changes}));setApplied(f=>({...f,...changes}));setPage(1);setDetail(null);};
  const unavailable=data?.status==='failed';
  return <section className={styles.page}><header className={styles.heading}><div><p>只给老板看 · 系统里的记录</p><h1>异常与待核对清单</h1><p>只列出能确定的问题；这里没问题不代表客户网站一切正常，也不是两边系统的全部记录。</p></div>{data?.viewerRole==='admin'&&<Link prefetch={false} href="/visualization">返回数据总览</Link>}</header>
    <p className={styles.notice}>同一件事可能出现在几个类别里；各类别数的东西也不一样（发送记录、资料、文件、步骤、财务记录、待处理事项），不能加起来当成全部待办。默认不限日期；只有“资料和卡住的步骤”默认只看还没完成、没取消的单。客户取消的单，发送记录和待核对的收入照样保留。</p>
    <form onSubmit={e=>{e.preventDefault();apply();}} className={styles.filters}>
      <label>大类<select aria-label="大类" value={draft.group} onChange={e=>edit('group',e.target.value)}><option value="all">全部大类</option>{Object.entries(EXCEPTION_GROUPS).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
      <label>小类<select aria-label="小类" value={draft.category} onChange={e=>edit('category',e.target.value)}><option value="all">全部小类</option>{Object.entries(EXCEPTION_CATEGORIES).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
      <label>同步内容（只管同步类）<select aria-label="同步内容（只管同步类）" value={draft.channel} onChange={e=>edit('channel',e.target.value)}><option value="all">全部</option><option value="progress">办理进度同步</option><option value="documents">资料同步</option></select></label>
      <label>办理份来源<select aria-label="办理份来源" value={draft.source} onChange={e=>edit('source',e.target.value)}>{Object.entries(sources).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
      <label>办理份当前状态<select aria-label="办理份当前状态" value={draft.status} onChange={e=>edit('status',e.target.value)}>{['all','待处理','进行中','已完成','客户取消','unknown'].map(k=><option key={k} value={k}>{k==='all'?'全部状态':k==='unknown'?'状态无法判断':k}</option>)}</select></label>
      <label>订单编号（要填完整）<input value={draft.order} maxLength={200} onChange={e=>edit('order',e.target.value)}/></label>
      <label>资料 / 阻塞范围<select aria-label="资料 / 阻塞范围" value={draft.materialScope} onChange={e=>edit('materialScope',e.target.value)}><option value="active">还没办完的单（默认）</option><option value="closed">只看已结束的单</option><option value="all">全部（含已结束的单）</option></select></label>
      <label>币种（仅财务记录）<select aria-label="币种（仅财务记录）" value={draft.currency} onChange={e=>edit('currency',e.target.value)}><option value="all">全部币种</option><option value="CNY">人民币</option><option value="THB">泰铢</option><option value="unknown">币种无法判断</option></select></label>
      <label>条目日期开始日（曼谷）<input type="date" value={draft.from} onChange={e=>edit('from',e.target.value)}/></label><label>条目日期结束日（含当天）<input type="date" value={draft.end} onChange={e=>edit('end',e.target.value)}/></label>
      <div className={styles.actions}><button type="submit">应用筛选</button><button type="button" onClick={()=>{setDraft({...defaults});setApplied({...defaults});setPage(1);setRetry(x=>x+1);setDetail(null);}}>重置筛选</button></div>
    </form>
    <p>日期按每类各自的时间筛：同步记录按生成时间，资料和卡住的步骤按建单时间，财务记录按登记时间，待处理事项按提交时间。来源、状态和订单编号只对能确定对应订单的记录有效；和订单无关的待处理事项不受这些筛选影响。“同步内容”只管同步类，“币种”只管财务记录。</p>
    <div role="status" aria-live="polite">{error||(dirty?STATE_TEXT.dirty:resource.loading?STATE_TEXT.loading:resource.error)}</div>
    {!dirty&&(resource.error||unavailable)&&<div className={styles.notice}><p>{resource.error||STATE_TEXT.failed}</p><button onClick={()=>setRetry(x=>x+1)}>重试读取异常清单</button></div>}
    {data&&!unavailable&&<><div className={styles.reading}><p>读取时间：{displayTime(data.generatedAt)}（曼谷） · {applied.from?`${applied.from} 至 ${applied.end}（含当天）`:'不限日期'} · 确定的问题 <strong data-testid="exceptions-total">{data.total}</strong> 条</p><button onClick={()=>{setDetail(null);setRetry(x=>x+1);}}>刷新清单</button></div>
      <p>涉及的办理份 <strong data-testid="exceptions-impact">{data.impactOrders}</strong> 份（同一份只算一次，不是待办总数）；找不到对应订单的问题{data.unlinkedItems}条。和订单无关的待处理事项不算在“涉及几份”里。</p>
      {(data.unknownScope>0||data.notApplicable>0)&&<p className={styles.notice}>另有{data.unknownScope}条判断不了是否符合筛选，没算进数字；{data.notApplicable}条不受当前的同步内容、币种或订单筛选影响，也没算进来。上面的数字只是能确定的部分，不是全部。</p>}
      <div className={styles.cards}>{(Object.entries(EXCEPTION_GROUPS) as [ExceptionGroup,string][]).map(([key,label])=>{const group=data.groups[key],active=applied.group==='all'||applied.group===key;return <button key={key} onClick={()=>choose({group:key,category:'all',channel:key==='outbox'?applied.channel:'all',currency:key==='finance'?applied.currency:'all'})} aria-pressed={applied.group===key}><span>{label}</span><strong>{!active?'点击查看':group.state==='failed'?'没读出来':group.state==='unknown'&&Object.keys(group.units).length===0?'无法判断':Object.keys(group.units).length===0?'0条':Object.entries(group.units).map(([unit,count])=>`${group.state==='unknown'?'已知 ':''}${count}${unit}`).join(' / ')}</strong>{active&&<small>涉及{group.impactOrders}份 · 找不到订单{group.unlinkedItems}条{group.state==='unknown'?' · 只算了能确定的部分':''}</small>}</button>;})}</div>
      {data.modules.filter(m=>(applied.group==='all'||m.group===applied.group)&&m.status!=='success').map(m=><p className={styles.notice} key={m.id}>{m.label}：{m.status==='failed'?'没读出来':'有部分数据不完整'}。{m.message}</p>)}
      <section aria-label="最近一次同步成功时间" className={styles.receipts}><h2>最近一次同步成功时间</h2><p>按我们系统里的全部发送记录，看每类最近一次发送成功是什么时候；不受上面筛选影响。没记录不代表从来没同步过，有记录也不代表客户网站一切正常。</p>{(['progress','documents'] as const).map(channel=>{const c=data.channels[channel];return <p key={channel}>{channel==='progress'?'办理进度同步':'资料同步'}：{c.lastSentState==='failed'?'没读出来':c.lastSentState==='unrecorded'?'未记录':c.lastSentAt?displayTime(c.lastSentAt)+'（曼谷）':'无法判断'}{c.lastSentState==='unknown'&&`；另有${c.invalidSentTimes}条发送成功的时间不清楚，这里只是能确定的最近一次`}</p>;})}</section>
      <div className={styles.categoryCards}>{Object.entries(data.categories).map(([category,value])=><div key={category}><button aria-pressed={applied.category===category} onClick={()=>choose({category})}>{EXCEPTION_CATEGORIES[category as ExceptionCategory]}：{value.count}{value.unit} · 涉及{value.orders}份</button>{(category==='finance_waiting'||category==='finance_not_arrived')&&<div className={styles.actions}><button onClick={()=>choose({category,currency:'CNY'})}>人民币 {decimal(value.CNY)}</button><button onClick={()=>choose({category,currency:'THB'})}>泰铢 {decimal(value.THB)}</button><span>币种或金额不清楚{value.unknownMoney}笔；金额只算了能确定的部分</span></div>}</div>)}</div>
      <p>这些小类卡片跟着上面的筛选走；选“小类”只影响下面的清单。金额按币种分开，只是把记录上的金额加起来，不是欠款、逾期、净额或利润。</p>
      <div className={styles.rows}>{data.items.map(item=><article key={item.key}><header><div><span className={styles.tag}>{EXCEPTION_CATEGORIES[item.category]}</span><h2>{item.title}</h2></div><span>{item.unit} #{item.recordId}</span></header><p>{item.dateLabel}：{item.date?displayTime(item.date):'无法判断'}（曼谷）</p>{item.channel&&<p>{item.channel==='progress'?'办理进度同步':'资料同步'} · {item.kind} · 已发{item.attempts??'无法判断'}次 · {item.failureCategory}{item.atExistingThreshold&&' · 已到提醒次数'}</p>}{item.closedMaterial&&<p>订单已结束，不用催办</p>}<p>相关{item.orders.length}份，符合筛选{item.matchedOrders.length}份{item.reason&&' · '+item.reason}</p><button onClick={()=>setDetail(item)} aria-label={'查看异常明细 '+item.recordId+' '+EXCEPTION_CATEGORIES[item.category]}>查看明细</button></article>)}</div>
      {data.total===0&&<p>{data.unknownScope>0||data.modules.some(m=>(applied.group==='all'||m.group===applied.group)&&m.status!=='success')?'目前没找到确定的问题，但有些数据不完整或没读出来，不能就此认为没有异常。':STATE_TEXT.empty}</p>}
      <footer className={styles.pagination}><button disabled={page===1} onClick={()=>{setPage(x=>x-1);setDetail(null);}}>上一页清单</button><span>第{page}页 / {Math.max(1,Math.ceil((data.total||0)/20))}页 · 共{data.total}条</span><button disabled={page*20>=(data.total||0)} onClick={()=>{setPage(x=>x+1);setDetail(null);}}>下一页清单</button></footer></>}
    {detail&&!dirty&&!resource.loading&&!resource.error&&data&&!unavailable&&<ItemDialog key={detail.key} item={detail} close={()=>setDetail(null)}/>}
  </section>;
}
