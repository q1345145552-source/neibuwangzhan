import type { OpenSession, Session } from './handler';
import { delivery, parseDelivery } from './delivery';
export function createDeliveryGET(open:OpenSession,clock:()=>Date=()=>new Date()){return async(request:Request)=>{
 let session:Session|null=null;
 const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store',Vary:'Authorization'}});
 try{session=await open(request);if(!session?.actor)return json({error:'LOGIN_REQUIRED'},401);
 // 员工reader已按共用订单权限收紧；客户维持原先不可用。
 if(!['admin','employee'].includes(session.actor.role))return json({error:'FORBIDDEN',viewerRole:session.actor.role},403);
 let options;try{options=parseDelivery(new URL(request.url));}catch{return json({error:'INVALID_QUERY'},400);}
 const result=delivery(session.reader,options,clock());
 return json({...result,...(session.actor.role==='employee'?{scope:'staff-visible-orders'}:{}),viewerRole:session.actor.role});
 }catch{return json({error:'DELIVERY_UNAVAILABLE'},503);}finally{session?.close();}
};}
