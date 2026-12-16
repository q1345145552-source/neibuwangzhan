import { createHash } from 'node:crypto';
import type { Reader, Row } from './types';
import { classifyOrders, incomeReviewState, text, unique, validAmount } from './aggregate';
import { QUERIES } from './queries';
import { delivery, parseDelivery } from './delivery';
import { utcMillis } from './time';
import { bossPendingSubmissions } from '../boss-submissions';
import { EXCEPTION_CATEGORIES, type ExceptionCategory, type ExceptionGroup, type ExceptionItem, type ExceptionOptions, type OrderRef } from './exception-types';

export const EXCEPTION_QUERIES = {
  progress:'SELECT id, inbox_id, status, attempts, next_attempt_at, last_error, created_at, sent_at FROM sync_progress_outbox',
  documentsOutbox:'SELECT id, submission_id, payload, status, attempts, next_attempt_at, last_error, created_at, sent_at FROM sync_document_outbox',
  submissions:'SELECT id, submission_id, source_order_no, internal_order_id, document_id, withdrawn FROM sync_documents',
  requests:'SELECT id, source_order_no, internal_order_id, created_at FROM sync_document_requests',
  cancels:'SELECT id, source_order_no, internal_order_id, line_no, copy_no, status, created_at FROM sync_cancel_requests',
  documents:'SELECT id, order_id FROM documents',
  certificates:'SELECT id, order_id FROM certificates',
} as const;
export type ExceptionModule={id:string;group:ExceptionGroup;label:string;status:'success'|'unknown'|'failed';message:string};
const identifier=(v:unknown):string|null=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v)?v:typeof v==='number'&&Number.isSafeInteger(v)&&v>0?String(v):null;
// Existing local order IDs are opaque TEXT keys; do not impose payload's external-ID format.
const orderKey=(v:unknown):string|null=>typeof v==='string'&&v.length>0?v:null;
const opaque=(v:unknown)=>identifier(v)||'不可识别-'+createHash('sha256').update(String(v)).digest('hex').slice(0,12);
const date=(v:unknown)=>{const t=utcMillis(v);return t===null?null:new Date(t).toISOString();};
/** Never return/substitute raw errors, even when they contain an URL, token or customer data. */
export function safeFailureCategory(value:unknown):string {
  if(typeof value!=='string'||!value.trim())return '未记录失败类别';
  if(/timeout|timed out|AbortError/i.test(value))return '对方太久没回应';
  if(/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed/i.test(value))return '连不上对方，或对方回的内容看不懂';
  if(/HTTP [45]\d\d\b/.test(value))return '对方网站返回出错';
  if(/客户站未确认/.test(value))return '客户网站还没确认收到';
  return '其他发送失败（原文已隐藏）';
}
export function exceptions(reader:Reader,o:ExceptionOptions,now:Date=new Date()) {
  const cache=new Map<string,Row[]|null>();
  const cached:Reader={all(sql,...args){const key=JSON.stringify([sql,args]);if(!cache.has(key)){try{cache.set(key,reader.all(sql,...args));}catch{cache.set(key,null);}}const rows=cache.get(key);if(rows===null)throw Error('READ_FAILED');return rows!;},get(sql,...args){return this.all(sql,...args)[0];}};
  const modules:ExceptionModule[]=[],items:ExceptionItem[]=[];
  const addModule=(id:string,group:ExceptionGroup,label:string,status:ExceptionModule['status'],message='')=>modules.push({id,group,label,status,message});
  const read=(sql:string):Row[]|null=>{try{return cached.all(sql);}catch{return null;}};
  const rawOrders=read(QUERIES.orders),inbox=read(QUERIES.inbox),sales=read(QUERIES.sales),lines=read(QUERIES.lines),fulfillments=read(QUERIES.fulfillments),parents=read(QUERIES.parents);
  const orders=rawOrders?unique(rawOrders,'id').rows:null;
  const graphKnown=!!orders&&!!inbox&&!!sales&&!!lines&&!!fulfillments&&!!parents;
  const classified:Row[]=graphKnown?classifyOrders(orders!,fulfillments!,inbox!,parents!,lines!,sales!).rows:orders?.map(r=>({...r,source:'unknown'}))||[];
  const orderMap=new Map<string,OrderRef>(classified.filter(r=>orderKey(r.id)).map(r=>[String(r.id),{id:String(r.id),source:r.source as OrderRef['source'],status:text(r.status)||'unknown',href:'/orders/'+encodeURIComponent(String(r.id))}]));
  const refs=(ids:unknown[])=>[...new Set(ids.map(orderKey).filter((v):v is string=>!!v))].map(id=>orderMap.get(id)).filter((r):r is OrderRef=>!!r).sort((a,b)=>a.id.localeCompare(b.id,'en'));
  const base=(key:string,recordId:unknown,group:ExceptionGroup,category:ExceptionCategory,unit:ExceptionItem['unit'],title:string,orderIds:unknown[],when:unknown,dateLabel:string):ExceptionItem=>({key,recordId:opaque(recordId),group,category,unit,title,state:EXCEPTION_CATEGORIES[category],channel:null,orders:refs(orderIds),matchedOrders:[],link:null,reason:null,notes:[],date:date(when),dateLabel,closedMaterial:false,orderApplicable:true});
  const submissions=read(EXCEPTION_QUERIES.submissions),requests=read(EXCEPTION_QUERIES.requests),cancels=read(EXCEPTION_QUERIES.cancels),docs=read(EXCEPTION_QUERIES.documents),certificates=read(EXCEPTION_QUERIES.certificates);

  function mapDocumentEvent(row:Row):{ids:unknown[];kind:string;reason:string|null} {
    const bad=(reason:string)=>({ids:[],kind:'发送内容看不清',reason});
    if(typeof row.payload!=='string'||row.payload.length>1000000)return bad('发送记录的内容看不懂');
    let p:Record<string,unknown>;
    try{const value=JSON.parse(row.payload);if(!value||typeof value!=='object'||Array.isArray(value))return bad('发送记录的格式不对');p=value;}catch{return bad('发送记录的内容看不懂');}
    const source=identifier(p.source_order_no),key=identifier(row.submission_id);
    if(!key)return bad('发送记录里的编号看不清');
    if(Object.hasOwn(p,'source_order_no')&&!source)return bad('网站订单号的类型或格式不对');
    const event=p.event===undefined?'review':p.event;
    if(event==='review'){
      if(identifier(p.submission_id)!==key)return bad('资料提交编号不一致');
      if(!submissions||!docs||!orders)return bad('资料对应关系没读出来');
      const linked=submissions.filter(s=>s.submission_id===key);
      if(!linked.length)return bad('找不到这份资料对应的订单');
      const sourceSet=new Set(linked.map(s=>identifier(s.source_order_no)));
      if(sourceSet.size!==1||sourceSet.has(null)||(source&&!sourceSet.has(source)))return bad('这份资料对应的网站订单有冲突');
      if(linked.some(s=>!orderMap.has(String(s.internal_order_id))||!docs.some(d=>d.id===s.document_id&&d.order_id===s.internal_order_id)))return bad('这份资料对应的订单或文件找不到或对不上');
      return {ids:linked.map(s=>s.internal_order_id),kind:'资料审核结果',reason:null};
    }
    if(event==='request'||event==='cancel'){
      if(!source||identifier(p.request_id)!==key)return bad('申请编号或来源无法核对');
      const table=event==='request'?requests:cancels;
      if(!table||!orders)return bad('申请对应关系没读出来');
      const matches=table.filter(r=>r.id===key&&r.source_order_no===source);
      if(matches.length!==1||!orderMap.has(String(matches[0].internal_order_id)))return bad('申请找不到对应的办理份，或对应了不止一份');
      if(event==='cancel'&&(!Number.isSafeInteger(p.line_no)||Number(p.line_no)<=0||!Number.isSafeInteger(p.copy_no)||Number(p.copy_no)<=0||p.line_no!==matches[0].line_no||p.copy_no!==matches[0].copy_no))return bad('取消申请是第几份核对不上');
      return {ids:[matches[0].internal_order_id],kind:event==='request'?'补件要求':'取消申请结果',reason:null};
    }
    if(event==='delivery'){
      if(!source||identifier(p.delivery_id)!==key)return bad('交付编号或来源无法核对');
      const m=/^(doc|cert)-([1-9]\d*)$/.exec(key);if(!m||!Number.isSafeInteger(Number(m[2])))return bad('交付文件的编号看不懂');
      const table=m[1]==='doc'?docs:certificates;if(!table||!orders||!inbox)return bad('交付对应关系没读出来');
      const matches=table.filter(r=>r.id===Number(m[2]));
      if(matches.length!==1||!orderMap.has(String(matches[0].order_id)))return bad('交付文件找不到对应订单，或对应了不止一单');
      const target=matches[0].order_id;
      if(!inbox.some(i=>i.internal_order_id===target&&i.source_order_no===source))return bad('交付文件对应的网站订单核对不上');
      return {ids:[target],kind:'交付文件或撤回结果',reason:null};
    }
    return bad('发送记录的类型看不懂');
  }
  const channelInfo:Record<string,{state:ExceptionModule['status'];lastSentAt:string|null;lastSentState:'known'|'unrecorded'|'unknown'|'failed';invalidSentTimes:number}>={};
  for(const channel of ['progress','documents'] as const){
    const rows=read(channel==='progress'?EXCEPTION_QUERIES.progress:EXCEPTION_QUERIES.documentsOutbox);
    if(!rows){addModule('outbox_'+channel,'outbox',channel==='progress'?'办理进度同步':'资料同步','failed','发送记录没读出来，所以不显示数字（不是 0）');channelInfo[channel]={state:'failed',lastSentAt:null,lastSentState:'failed',invalidSentTimes:0};continue;}
    let unknown=unique(rows,'id').conflicts,invalidSentTimes=0;const acknowledgements:string[]=[];
    for(const row of unique(rows,'id').rows){
      const status=row.status,attempts=row.attempts;
      const validState=(status==='pending'||status==='sent')&&typeof attempts==='number'&&Number.isSafeInteger(attempts)&&attempts>=0&&!row._conflict;
      if(status==='sent'){const acknowledged=date(row.sent_at);if(acknowledged)acknowledgements.push(acknowledged);else invalidSentTimes++;}
      if(validState&&status==='sent'&&date(row.sent_at))continue;
      const category:ExceptionCategory=!validState||status==='sent'?'outbox_unknown':attempts===0?'outbox_waiting':'outbox_retry';
      const item=base('outbox:'+channel+':'+opaque(row.id),row.id,'outbox',category,'事件',channel==='progress'?'发给客户网站的办理进度':'发给客户网站的资料消息',[],row.created_at,'发送记录生成时间');item.channel=channel;
      item.attempts=typeof attempts==='number'&&Number.isSafeInteger(attempts)&&attempts>=0?attempts:null;
      item.atExistingThreshold=validState&&status==='pending'&&Number(attempts)>=6; // Existing ALERT_ATTEMPTS=6; never triggers notifications.
      item.nextAttemptAt=date(row.next_attempt_at);item.failureCategory=safeFailureCategory(row.last_error);
      if(!validState)item.notes.push('发送状态或已发次数看不清');
      if(status==='sent')item.notes.push('记录显示已发出，但发送成功的时间看不清；不算发送失败');
      if(!item.date)item.notes.push('生成时间缺失或不对');
      if(row.next_attempt_at!==null&&row.next_attempt_at!==''&&!item.nextAttemptAt)item.notes.push('下次重发时间缺失或不对');
      if(channel==='progress'){
        const links=inbox?.filter(i=>i.id===row.inbox_id)||[];
        if(!inbox||!orders)item.reason='进度对应关系没读出来';
        else if(links.length!==1||!orderMap.has(String(links[0].internal_order_id)))item.reason='这条进度找不到唯一对应的办理份';
        else item.orders=refs([links[0].internal_order_id]);
        item.kind='办理进度';
      }else{const mapped=mapDocumentEvent(row);item.orders=refs(mapped.ids);item.reason=mapped.reason;item.kind=mapped.kind;}
      if(!item.orders.length&&!item.reason)item.reason='找不到对应的办理份';
      if(category==='outbox_unknown'||item.notes.length||item.reason)unknown++;
      items.push(item);
    }
    acknowledgements.sort();channelInfo[channel]={state:unknown||invalidSentTimes?'unknown':'success',lastSentAt:acknowledgements.at(-1)||null,lastSentState:invalidSentTimes?'unknown':acknowledgements.length?'known':'unrecorded',invalidSentTimes};
    addModule('outbox_'+channel,'outbox',channel==='progress'?'办理进度同步':'资料同步',unknown||invalidSentTimes?'unknown':'success',unknown||invalidSentTimes?'有些发送记录或发送成功的时间看不清；下面只列能确定的部分，不是全部':'');
  }

  try{
    const d=delivery(cached,parseDelivery(new URL('http://local/visualization/delivery?status=all')),now,true);
    if(d.status==='failed')throw Error('FAILED');
    let uncertain=d.status==='unknown';
    for(const row of d.items){
      const closed=['已完成','客户取消'].includes(row.status);
      if(!row.facts||row.steps===null)uncertain=true;
      for(const fact of row.facts||[]){
        if(fact.category==='satisfied')continue;
        const category:ExceptionCategory=fact.category==='unknown'?'material_unknown':fact.category;
        const unit=fact.kind.includes('文件')?'文件':'需求项';
        const item=base('material:'+row.id+':'+fact.kind+':'+fact.id,fact.id,'materials',category,unit,fact.name,[row.id],row.createdAt,'办理份建单时间');
        item.closedMaterial=closed;item.notes.push(fact.kind+' #'+fact.id+' · '+fact.status);item.link=row.href;if(fact.documentId)item.notes.push('对应文档 #'+fact.documentId);if(closed)item.notes.push('订单已结束，这是遗留下来对不上的地方，不用催办');items.push(item);
      }
      for(const step of row.steps?.filter(s=>s.status==='阻塞')||[]){const item=base('blocked:'+row.id+':'+step.id,step.id,'materials','blocked','步骤',step.name,[row.id],row.createdAt,'办理份建单时间');item.closedMaterial=closed;item.link=row.href;item.notes.push('步骤 #'+step.id+' · 经办人：'+(step.assignee||'未分配'));if(closed)item.notes.push('订单已结束但还有步骤是阻塞，不用催办');items.push(item);}
    }
    addModule('materials','materials','资料和卡住的步骤',uncertain?'unknown':'success',uncertain?'有些订单的资料或步骤情况看不清（可能和时间有关）；看不清的不当成 0，也不当成违规':'' );
  }catch{addModule('materials','materials','资料和卡住的步骤','failed','资料和步骤情况没读出来');}

  const financeRaw=read(QUERIES.finances),financeRows=financeRaw?unique(financeRaw,'id').rows:null;
  if(!financeRows||!orders)addModule('finance','finance','财务待核对','failed','财务记录或订单没读出来');
  else{
    let unknown=financeRaw?unique(financeRaw,'id').conflicts:0;
    for(const r of financeRows){const kind=incomeReviewState(r);if(!kind)continue;if(!orderMap.has(String(r.order_id))){unknown++;continue;}
      const item=base('finance:'+opaque(r.id),r.id,'finance',kind==='waiting'?'finance_waiting':'finance_not_arrived','财务记录','收入记录 #'+opaque(r.id),[r.order_id],r.created_at,'财务记录登记时间');
      item.currency=r.currency==='CNY'||r.currency==='THB'?r.currency:'unknown';item.amountCents=validAmount(r.amount)?Math.round(r.amount*100):null;
      if(item.currency==='unknown')item.notes.push('币种没写或看不懂');if(item.amountCents===null)item.notes.push('金额不对，没算进合计');if(!item.orders.length)item.reason=orders?'找不到所属的办理份':'订单对应关系没读出来';
      if(!item.date)item.notes.push('登记时间缺失或不对');if(item.notes.length||item.reason)unknown++;items.push(item);
    }
    addModule('finance','finance','财务待核对',unknown?'unknown':'success',unknown?'有些金额、币种或所属订单看不清；找不到订单的财务记录只放在“数据待核对”里，没算进这里的合计':'没核对不代表欠款，没到账不代表逾期；客户取消的单，记录照样保留');
  }

  function dataItem(key:string,id:unknown,category:'data_inconsistent'|'data_historical'|'data_unknown',title:string,orderIds:unknown[],when:unknown,notes:string[]){const item=base('data:'+key,id,'data',category,'核对项',title,orderIds,when,'相关记录的建单时间');item.notes=notes;item.reason=item.orders.length?null:'找不到确定对应的订单，所以没有链接';items.push(item);}
  let dataUnavailable=false;
  if(!orders||!financeRows||!inbox||!sales||!lines||!fulfillments||!parents||!submissions||!docs)dataUnavailable=true;
  for(const r of orders||[])if(!date(r.created_at)||r._conflict)dataItem('order:'+opaque(r.id),r.id,'data_unknown','办理份日期或内容要核对',[r.id],r.created_at,[!date(r.created_at)?'建单日期缺失或不对':'同一编号的记录内容不一致']);
  for(const r of financeRows||[]){const notes=[];if(!date(r.created_at))notes.push('财务记录登记日期缺失或不对');if(r.currency!=='CNY'&&r.currency!=='THB')notes.push('币种没写或看不懂');if(!validAmount(r.amount))notes.push('金额格式不对');if(orders&&!orderMap.has(String(r.order_id)))notes.push('记录所属的办理份不存在');if(notes.length)dataItem('finance:'+opaque(r.id),r.id,orders&&!orderMap.has(String(r.order_id))?'data_inconsistent':'data_unknown','财务记录数据待核对',[r.order_id],r.created_at,notes);}
  for(const [table,label] of [[sales,'商城整单'],[parents,'网站同步整单']] as const)for(const r of table||[])if(!date(r.created_at)||!['CNY','THB'].includes(text(r.currency)))dataItem('parent:'+label+':'+opaque(r.id||r.source_order_no),r.id||r.source_order_no,'data_unknown',label+'日期或币种待核对',[],r.created_at,['整单的日期或币种缺失或看不清，所以没有链接']);
  if(graphKnown){
    for(const r of classified)if(r.source==='conflict')dataItem('source:'+opaque(r.id),r.id,'data_inconsistent','同一办理份对应了几个不同的整单',[r.id],r.created_at,['系统不会自动改，原样保留，需要人工核对']);
    for(const r of inbox!){if(orderKey(r.internal_order_id)&&!orderMap.has(String(r.internal_order_id)))dataItem('inbox_target:'+opaque(r.id),r.id,'data_inconsistent','网站订单对应的办理份不存在',[],null,['网站同步记录指向的内部订单找不到']);
      else if(orderKey(r.internal_order_id)&&!parents!.some(p=>p.source_order_no===r.source_order_no))dataItem('inbox_parent:'+opaque(r.id),r.id,'data_historical','旧的网站同步记录缺少整单信息',[r.internal_order_id],orders!.find(o=>o.id===r.internal_order_id)?.created_at,['可能是以前就知道的老问题，不代表新出了故障']);}
    for(const r of fulfillments!){const line=lines!.find(l=>l.id===r.line_id);if(!orderMap.has(String(r.order_id))||!line||!sales!.some(s=>s.id===line.sale_id))dataItem('fulfillment:'+createHash('sha256').update(JSON.stringify([r.line_id,r.order_id,r.copy_no])).digest('hex').slice(0,16),r.order_id,'data_inconsistent','商城订单对应关系缺了一头',[r.order_id],null,['办理份、商品明细或整单找不到；系统不会自动补上']);}
  }
  if(submissions&&docs&&orders){
    for(const submission of new Set(submissions.map(s=>text(s.submission_id)).filter(Boolean))){const linked=submissions.filter(s=>s.submission_id===submission);const sourceIds=new Set(linked.map(s=>identifier(s.source_order_no)).filter(Boolean));if(sourceIds.size>1)dataItem('submission_source:'+opaque(submission),submission,'data_inconsistent','同一次资料提交对应了几个不同的网站订单',linked.map(s=>s.internal_order_id),null,['原样保留，系统不会自动判断属于哪一单']);}
    for(const s of submissions){if(!orderMap.has(String(s.internal_order_id))||!docs.some(d=>d.id===s.document_id&&d.order_id===s.internal_order_id))dataItem('submission:'+opaque(s.id),s.id,s.withdrawn===1?'data_historical':'data_inconsistent','资料和订单的对应关系要核对',[s.internal_order_id],orders.find(o=>o.id===s.internal_order_id)?.created_at,[s.withdrawn===1?'撤回的旧资料对应不全，不算现在的问题':'资料对应的订单或文件找不到或对不上']);}
  }
  const allDataFailed=[orders,financeRows,inbox,sales,lines,fulfillments,parents,submissions,docs].every(value=>value===null);
  addModule('data','data','数据待核对',allDataFailed?'failed':dataUnavailable?'unknown':'success',allDataFailed?'数据没读出来，判断不了有多少要核对':dataUnavailable?'有部分数据没读出来，下面列的不是全部':'只列能确定的对不上或缺了的地方；不算违规比例');

  try{
    const facade={prepare:(sql:string)=>{
      // Original read semantics, minimum necessary projection instead of report/reflection SELECT *.
      const safeSql=sql.startsWith('SELECT r.*,r.report_date')?sql.replace('r.*','r.id,r.employee_name,r.report_date,r.submitted_at,r.created_at,r.boss_rating,r.boss_comment'):sql.startsWith('SELECT r.*,m.title')?sql.replace('r.*','r.id,r.employee_name,r.created_at,r.updated_at,r.content,r.images'):sql;
      return {all:(...args:unknown[])=>cached.all(safeSql,...args),get:(...args:unknown[])=>cached.get(safeSql,...args)};
    }};
    const pending=bossPendingSubmissions(facade as unknown as Parameters<typeof bossPendingSubmissions>[0]);
    for(const r of pending.items){const category=('manual_'+r.category) as ExceptionCategory;if(!(category in EXCEPTION_CATEGORIES))continue;const item=base('manual:'+r.id,r.source_id,'manual',category,'事项',EXCEPTION_CATEGORIES[category]+' #'+r.source_id,[],r.submitted_at,'提交时间');item.orderApplicable=false;item.link=r.href;item.notes.push(r.summary.slice(0,180),'提交人/负责人：'+r.employee_name);items.push(item);}
    addModule('manual_boss','manual','老板待处理事项','success','按原来的分类和链接，不和办理份加在一起');
  }catch{addModule('manual_boss','manual','老板待处理事项','failed','待处理事项没读出来');}
  if(!cancels)addModule('manual_cancel','manual','取消申请','failed','取消申请没读出来');
  else{for(const r of unique(cancels,'id').rows.filter(r=>r.status==='pending')){const item=base('cancel:'+opaque(r.id),r.id,'manual','cancel_pending','事项','取消申请 #'+opaque(r.id),[r.internal_order_id],r.created_at,'取消申请提交时间');if(!item.orders.length)item.reason='取消申请找不到对应的办理份';items.push(item);}addModule('manual_cancel','manual','取消申请','success','只列还没处理的申请；这里不能审批或发送');}

  const distinct=[...new Map(items.map(i=>[i.key,i])).values()];
  let unknownScope=0,notApplicable=0;
  const common=distinct.filter(item=>{
    if(o.group!=='all'&&item.group!==o.group)return false;
    if(o.channel!=='all'&&item.channel!==o.channel){notApplicable++;return false;}
    if(item.group==='materials'&&o.materialScope!=='all'&&(o.materialScope==='closed')!==item.closedMaterial)return false;
    if(o.currency!=='all'&&item.currency!==o.currency){if(item.group!=='finance')notApplicable++;return false;}
    if(o.start!==null){const t=utcMillis(item.date);if(t===null){unknownScope++;return false;}if(t<o.start||t>=o.end!)return false;}
    const orderFilter=o.source!=='all'||o.status!=='all'||!!o.order;
    if(orderFilter){
      if(!item.orderApplicable){notApplicable++;return false;}
      if(!item.orders.length){unknownScope++;return false;}
      item.matchedOrders=item.orders.filter(r=>(o.source==='all'||r.source===o.source)&&(o.status==='all'||r.status===o.status)&&(!o.order||r.id===o.order));
      if(!item.matchedOrders.length){if(item.orders.some(r=>o.source!=='all'&&r.source==='unknown'||o.status!=='all'&&r.status==='unknown'))unknownScope++;return false;}
    }else item.matchedOrders=item.orders;
    return true;
  });
  const categoryCounts:Partial<Record<ExceptionCategory,{count:number;unit:ExceptionItem['unit'];orders:number;CNY:number;THB:number;unknownMoney:number}>>={};
  for(const item of common){const entry=categoryCounts[item.category]||{count:0,unit:item.unit,orders:0,CNY:0,THB:0,unknownMoney:0};entry.count++;if(item.group==='finance'){if(item.amountCents!==null&&item.amountCents!==undefined&&(item.currency==='CNY'||item.currency==='THB')&&Number.isSafeInteger(entry[item.currency]+item.amountCents))entry[item.currency]+=item.amountCents;else entry.unknownMoney++;}categoryCounts[item.category]=entry;}
  for(const category of Object.keys(categoryCounts) as ExceptionCategory[])categoryCounts[category]!.orders=new Set(common.filter(i=>i.category===category).flatMap(i=>i.matchedOrders.map(r=>r.id))).size;
  const groups=Object.fromEntries((['outbox','materials','finance','data','manual'] as ExceptionGroup[]).map(group=>{
    const relevant=modules.filter(m=>m.group===group),rows=common.filter(i=>i.group===group);
    const units:Record<string,number>={};for(const row of rows)units[row.unit]=(units[row.unit]||0)+1;
    const state=relevant.every(m=>m.status==='failed')?'failed':relevant.some(m=>m.status!=='success')?'unknown':'success';
    return [group,{state,units,impactOrders:new Set(rows.flatMap(i=>i.matchedOrders.map(r=>r.id))).size,unlinkedItems:rows.filter(i=>!i.orders.length&&i.orderApplicable).length}];
  })) as Record<ExceptionGroup,{state:'success'|'unknown'|'failed';units:Record<string,number>;impactOrders:number;unlinkedItems:number}>;
  const selected=common.filter(i=>o.category==='all'||i.category===o.category).sort((a,b)=>a.key.localeCompare(b.key,'en'));
  const matchedOrders=new Set(selected.flatMap(i=>i.matchedOrders.map(r=>r.id)));
  const relevant=modules.filter(m=>o.group==='all'||m.group===o.group);
  const status=relevant.every(m=>m.status==='failed')?'failed':relevant.some(m=>m.status!=='success')||unknownScope>0?'unknown':'success';
  return {status,generatedAt:now.toISOString(),viewerRole:'admin' as const,selection:o,modules,groups,channels:channelInfo,categories:categoryCounts,total:status==='failed'?null:selected.length,items:selected.slice((o.page-1)*o.pageSize,o.page*o.pageSize),impactOrders:status==='failed'?null:matchedOrders.size,unlinkedItems:selected.filter(i=>!i.orders.length&&i.orderApplicable).length,unknownScope,notApplicable,scope:'系统里的记录；同一件事可能出现在几个类别里，加起来不是全部待办'};
}
export type ExceptionSnapshot=ReturnType<typeof exceptions>;
