"use client";
import { useVisualizationDialog } from './dialog-focus';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { getStoredAuthToken } from '@/lib/auth-storage';
import type { DeliverySnapshot, DeliveryRow, Material, Fact } from '@/lib/visualization/delivery';
import { STATE_TEXT, nextDay, sources, phases, displayTime as date } from './model';
import styles from './delivery.module.css';
import { credentialStillCurrent, deniedNavigationRole, useVisualizationUiState } from './credential';
import { useVisualizationViewer } from './shell';
import { BottleneckOverview, OrderBottlenecks, bottleneckNames } from './bottlenecks';
import type { BottleneckFilter } from '@/lib/visualization/bottlenecks';
const labels:Record<Material,string>={step_pending:'步骤要的资料没交',unsubmitted:'补件客户还没交',returned:'补件被退回等重交',review:'补件等我们审核',file_returned:'零散文件被退回',file_review:'零散文件等审核',unknown:'情况不清楚的资料'};
const defaults={from:'',end:'',source:'all',status:'pool',owner:'',search:'',material:'all',bottleneck:'all'};
type Filters=typeof defaults;
function params(f:Filters,page:number){const p=new URLSearchParams({source:f.source,status:f.status,material:f.material,bottleneck:f.bottleneck,page:String(page),pageSize:'20'});if(f.owner==='u')p.set('ownerUnassigned','1');else if(f.owner.startsWith('v:'))p.set('owner',f.owner.slice(2));if(f.search)p.set('search',f.search);if(f.from&&f.end){p.set('from',f.from);p.set('to',nextDay(f.end));}return p.toString();}
function useDelivery(key:string,retry:number){
 const setViewer=useVisualizationViewer();
 const [state,set]=useState<{key:string;data:DeliverySnapshot|null;error:string;loading:boolean}>({key:'',data:null,error:'',loading:true});const sequence=useRef(0);
 useEffect(()=>{const n=++sequence.current,c=new AbortController(),id=key+'|'+retry;set({key:id,data:null,error:'',loading:true});
 const token=getStoredAuthToken();const load=async()=>{try{if(!token){setViewer('denied');throw Error(STATE_TEXT.login);}const r=await fetch('/api/visualization/delivery?'+key,{headers:{Authorization:'Bearer '+token},cache:'no-store',signal:c.signal});if(!credentialStillCurrent(token))return;const deniedRole=r.status===401||r.status===403?await deniedNavigationRole(r):null;if(!credentialStillCurrent(token))return;if(deniedRole&&n===sequence.current&&!c.signal.aborted)setViewer(deniedRole);if(!r.ok)throw Error(r.status===403?STATE_TEXT.forbidden:r.status===401?STATE_TEXT.login:r.status===400?STATE_TEXT.query:STATE_TEXT.failed);const data:DeliverySnapshot=await r.json();if(!data.generatedAt||!Array.isArray(data.items))throw Error(STATE_TEXT.failed);if(n===sequence.current&&!c.signal.aborted&&credentialStillCurrent(token)){setViewer(data.viewerRole);set({key:id,data,error:'',loading:false});}}catch(e){if(n===sequence.current&&!c.signal.aborted&&credentialStillCurrent(token))set({key:id,data:null,error:e instanceof Error?e.message:STATE_TEXT.failed,loading:false});}};
 void load();return()=>{++sequence.current;c.abort();};},[key,retry,setViewer]);return state.key===key+'|'+retry?state:{key,data:null,error:'',loading:true};
}
function MaterialsDialog({row,category,close}:{row:DeliveryRow;category:Material;close:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);const[page,setPage]=useState(1);useVisualizationDialog(ref);
 const facts=row.facts?.filter(f=>f.category===category)||[],total=facts.length;
 return <dialog ref={ref} className={styles.dialog} onCancel={e=>{e.preventDefault();close();}} aria-labelledby="materials-title"><header><div><h2 id="materials-title">{labels[category]}</h2><p>{row.id} · {total}条{category.startsWith('file_')?'文件':'需求/记录'} · 当前范围</p></div><button onClick={close} aria-label="关闭资料明细">关闭</button></header>
 <p>按记录编号找；要看资料请进原订单。这里不能上传、审核或下载文件。</p>
 <div className={styles.details}>{facts.slice((page-1)*20,page*20).map((f:Fact)=><article key={f.kind+f.id}><strong>{f.name}</strong><p>{f.kind} #{f.id} · {f.status}</p>{f.documentId&&<p>文档 #{f.documentId} {f.submissionId&&<>· 客户提交编号 {f.submissionId}</>}</p>}<Link prefetch={false} href={row.href}>进入原订单（对应记录 #{f.id}）</Link></article>)}</div>
 <footer><button disabled={page===1} onClick={()=>setPage(page-1)}>上一页资料</button><span>第{page}页 / {Math.max(1,Math.ceil(total/20))}页 · 共{total}条</span><button disabled={page*20>=total} onClick={()=>setPage(page+1)}>下一页资料</button></footer></dialog>;
}
export function DeliveryBoard(){
 const[draft,setDraft]=useVisualizationUiState<Filters>('delivery:draft',defaults),[applied,setApplied]=useVisualizationUiState<Filters>('delivery:applied',defaults),[page,setPage]=useVisualizationUiState<number>('delivery:page',1),[retry,setRetry]=useState(0),[validation,setValidation]=useState(''),[modal,setModal]=useState<{row:DeliveryRow;category:Material}|null>(null);
 const dirty=JSON.stringify(draft)!==JSON.stringify(applied),resource=useDelivery(params(applied,page),retry);
 const invalidPage=resource.data?.total!==null&&resource.data?.total!==undefined&&page>Math.max(1,Math.ceil(resource.data.total/20));
 useEffect(()=>{if(invalidPage)setPage(1);if(resource.loading||resource.error||resource.data?.status==='failed')setModal(null);},[invalidPage,setPage,resource.loading,resource.error,resource.data?.status]);
 const data=dirty||invalidPage?null:resource.data;
 const edit=(k:keyof Filters,v:string)=>{setDraft(x=>({...x,[k]:v}));setValidation('');setModal(null);};
 const choose=(material:string)=>{setDraft(x=>({...x,material}));setApplied(x=>({...x,material}));setPage(1);setModal(null);};
 const chooseBottleneck=(bottleneck:BottleneckFilter)=>{setDraft(x=>({...x,bottleneck}));setApplied(x=>({...x,bottleneck}));setPage(1);setModal(null);};
 const apply=()=>{if(Boolean(draft.from)!==Boolean(draft.end)||draft.from>draft.end){setValidation('请填写完整且有效的起止日期');return;}setApplied({...draft});setPage(1);setModal(null);setRetry(x=>x+1);};
 return <section className={styles.board}><header className={styles.title}><div><p>系统里的数据 · 只能看不能改</p><h1>订单交付</h1><p>一份办理一行 · 默认只看还没办完的</p></div>{data?.viewerRole==='admin'&&<Link prefetch={false} href="/visualization">数据总览与新增趋势</Link>}</header>
 <p className={styles.notice}>默认不显示已完成和客户取消的单，以前积压的也会列出来。日期只按建单日子筛，不代表那时候手上有哪些单。这里只有系统里已有的记录，不是客户网站上的全部。订单负责人要和录入的名字一字不差才算；每一步的经办人另外列。</p>
 <form className={styles.filters} onSubmit={e=>{e.preventDefault();apply();}}>
 <label>开始日（曼谷）<input type="date" value={draft.from} onChange={e=>edit('from',e.target.value)}/></label><label>结束日（含当天）<input type="date" value={draft.end} onChange={e=>edit('end',e.target.value)}/></label>
 <label>来源<select aria-label="来源" value={draft.source} onChange={e=>edit('source',e.target.value)}>{Object.entries(sources).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <label>当前订单状态<select aria-label="当前订单状态" value={draft.status} onChange={e=>edit('status',e.target.value)}>{['pool','all','待处理','进行中','已完成','客户取消','unknown'].map(k=><option key={k} value={k}>{k==='pool'?'还没办完的（默认）':k==='all'?'全部状态':k==='unknown'?'状态未记录':k}</option>)}</select></label>
 <label>订单负责人（按录入的名字）<select aria-label="订单负责人（按录入的名字）" value={draft.owner} onChange={e=>edit('owner',e.target.value)}><option value="">全部负责人</option><option value="u">未分配</option>{resource.data?.owners.filter(Boolean).map(n=><option key={n} value={'v:'+n}>{n}</option>)}</select></label>
 <label>订单编号（要填完整）<input value={draft.search} onChange={e=>edit('search',e.target.value)} maxLength={200}/></label>
 <label>资料类别<select aria-label="资料类别" value={draft.material} onChange={e=>edit('material',e.target.value)}><option value="all">全部资料情况</option>{Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <label>步骤卡点<select aria-label="步骤卡点" value={draft.bottleneck} onChange={e=>edit('bottleneck',e.target.value)}>{Object.entries(bottleneckNames).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
 <div className={styles.actions}><button type="submit">应用筛选</button><button type="button" onClick={()=>{setDraft({...defaults});setApplied({...defaults});setPage(1);setRetry(x=>x+1);setModal(null);}}>重置筛选</button></div></form>
 <div role="status" aria-live="polite">{validation|| (dirty?STATE_TEXT.dirty:resource.loading?STATE_TEXT.loading:resource.error)}</div>
 {!dirty&&(resource.error||data?.status==='failed')&&<div className={styles.notice}><p>{resource.error||STATE_TEXT.failed}</p><button onClick={()=>setRetry(x=>x+1)}>重试读取</button></div>}
 {data&&data.status!=='failed'&&data.summary&&<><p>读取时间：{date(data.generatedAt)}（曼谷） · {applied.from?`${applied.from} 至 ${applied.end}（含当天）建单`:'不限建单日期'} · 确定符合条件的有 <strong data-testid="delivery-total">{data.total}</strong> 份办理</p>
 {data.status==='unknown'&&<p className={styles.notice}>{STATE_TEXT.partial}{data.failed.length>0?'有几块数据没读出来，下面先显示能读到的。':''}在全部订单里：来源不清楚{data.summary.sourceUnknownOrders}份，建单日期不清楚{data.summary.dateUnknownOrders}份；在符合条件的订单里：没记录步骤{data.summary.stepsUnrecordedOrders}份，资料没读出来{data.summary.materialUnknownOrders}份，资料情况不清楚{data.summary.materialUnknownFacts}条。{data.gaps.map((g,i)=><span key={i}>另有{g.count}条记录或对应关系要核对。</span>)}情况不清楚的记录可能被筛掉了，所以数字可能偏少。<button onClick={()=>setRetry(x=>x+1)}>重新读取</button></p>}
 {data.selectionUnknownOrders>0&&<p className={styles.notice}>另有{data.selectionUnknownOrders}份判断不了是否符合筛选；上面的数量只是能确定的部分，不是全部。</p>}
 {data.bottlenecks&&<BottleneckOverview stats={data.bottlenecks} filter={applied.bottleneck as BottleneckFilter} choose={chooseBottleneck} unknownScope={data.scopeUnknownOrders}/>}
 <div className={styles.cards}>{(Object.entries(labels) as [Material,string][]).map(([k,label])=><button key={k} onClick={()=>choose(k)} aria-pressed={applied.material===k}><span>{label}</span><strong>{data.summary!.materialUnknownOrders===(data.total||0)&&data.summary!.materialUnknownOrders>0?'无法判断':<>{data.summary!.materialUnknownOrders>0?'已知 ':''}{data.summary!.materials[k].items}{k.startsWith('file_')?'份文件':'条记录'}</>}</strong><small>涉及{data.summary!.materials[k].orders}份办理{data.summary!.materialUnknownOrders>0?` · 另有${data.summary!.materialUnknownOrders}份数量不清楚`:''}</small></button>)}</div>
 <p>步骤要的资料、补件和零散文件分开数，不能加起来算资料齐了多少；“等审核”不代表客户没交。没登记要交什么资料的，显示“没登记要交的资料”。</p>
 <div className={styles.rows}>{data.items.map(row=><article key={row.id} className={styles.row}><header><div><Link prefetch={false} href={row.href} className={styles.id}>{row.id}</Link><p>{row.business} · {sources[row.source as keyof typeof sources]||'来源无法判断'}</p></div><span>{row.status==='unknown'?'状态未记录':row.status}</span></header>
 <dl><div><dt>业务阶段</dt><dd>{phases[row.phase]||'阶段未记录'}</dd></div><div><dt>订单负责人</dt><dd>{row.owner||'未分配'}</dd></div><div><dt>建单时间（曼谷）</dt><dd>{date(row.createdAt)}</dd></div></dl>
 <h3>当前步骤与经办人</h3>{row.steps===null?<p>步骤没读出来或记录有问题，判断不了</p>:row.steps.length===0?<p>未记录步骤</p>:<><ul className={styles.steps}>{row.steps.filter(s=>s.current).map(s=><li key={s.id}><strong>{s.name}</strong> · {s.status}<br/>步骤经办人：{s.assignee||'未分配'}</li>)}</ul>{row.steps.every(s=>!s.current)&&<p>没有还在办的步骤（不代表客户已签收）</p>}<details><summary>全部步骤和办完没有（{row.steps.length}步）</summary><ul>{row.steps.map(s=><li key={s.id}>#{s.id} {s.name} · {s.status} · 经办人：{s.assignee||'未分配'}</li>)}</ul></details></>}
 <OrderBottlenecks row={row}/>
 <h3>现在的资料情况</h3>{row.requirementCount===null?<p>要交几项资料判断不了</p>:row.requirementCount===0?<p>没登记要交的资料</p>:<p>登记了要交{row.requirementCount}项资料（步骤和补件分开列）</p>}
 {row.counts?<div className={styles.materials}>{(Object.entries(labels) as [Material,string][]).map(([k,v])=><button key={k} disabled={row.counts![k]===0} onClick={()=>setModal({row,category:k})}>{v}：{row.counts![k]}{k.startsWith('file_')?'份文件':'条'}</button>)}</div>:<p>资料没读出来，判断不了</p>}
 {row.warnings.map(t=><p className={styles.warning} key={t}>{t}</p>)}<Link prefetch={false} href={row.href}>进入原订单</Link></article>)}</div>
 {data.total===0&&<p>{data.selectionUnknownOrders>0?'目前没找到确定符合条件的单，但还有一部分单情况不清楚，不能说一定没有。':STATE_TEXT.empty}</p>}
 <footer className={styles.pagination}><button disabled={page===1} onClick={()=>{setPage(x=>x-1);setModal(null);}}>上一页</button><span>第{page}页 / {Math.max(1,Math.ceil((data.total||0)/20))}页 · 共{data.total}份</span><button disabled={page*20>=(data.total||0)} onClick={()=>{setPage(x=>x+1);setModal(null);}}>下一页</button></footer></>}
 {modal&&!dirty&&!resource.loading&&!resource.error&&data&&data.status!=='failed'&&<MaterialsDialog key={modal.row.id+modal.category} {...modal} close={()=>setModal(null)}/>}</section>;
}
