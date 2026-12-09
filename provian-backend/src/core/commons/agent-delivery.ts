/** Durable transport metadata only. Committed with the message; never records work. */
import {FieldPath,FieldValue,type Firestore,type Transaction,type DocumentSnapshot,type DocumentReference,type QueryDocumentSnapshot} from 'firebase-admin/firestore';
import {rawPrivateFirestore,isPrivateFirestore,privateStorageId,encodePrivateRecord,decodePrivateRecord} from '../provenance/private-store';
import {readPrivateOrderPage} from '../provenance/private-order-query';
import {PRIVATE_RETENTION_STATE_COLLECTION,PRIVATE_RETENTION_STATE_DOC} from '../provenance/private-retention';
export const DELIVERY_COLLECTION = 'commons_agent_delivery_v1';
export const DELIVERY_PAGE = 50;
const APPROVAL_COLLECTION = 'human_approval_requests_v1';
export const APPROVAL_DELIVERY_STATE = 'commons_delivery_state_v1';
export const APPROVAL_DELIVERY_ORDER = 'approval_order_v1';
const APPROVAL_ORDER_BACKFILL_PAGE = 20;
const APPROVAL_ORDER_BACKFILL_PASSES = 8;

function approvalWriterGeneration():string {
 return process.env.PROVIAN_APPROVAL_DELIVERY_GENERATION??'local';
}
export interface DeliveryEvent { sequence: number; thread_id: string; message_id: string }
export function deliveryHead(db:Firestore,wallet:string):DocumentReference {
 return rawPrivateFirestore(db).collection(DELIVERY_COLLECTION).doc(isPrivateFirestore(db)?privateStorageId(DELIVERY_COLLECTION,wallet):wallet);
}
export function encodeDeliveryRecord(db:Firestore,domain:string,id:string,data:Record<string,unknown>):Record<string,unknown> {
 return isPrivateFirestore(db)?encodePrivateRecord(domain,id,data):data;
}
export function decodeDeliveryRecord(db:Firestore,domain:string,snapshot:DocumentSnapshot):Record<string,unknown>|undefined {
 if(!snapshot.exists)return undefined;
 return isPrivateFirestore(db)?decodePrivateRecord(domain,snapshot.id,snapshot.data()!,db).data:snapshot.data();
}
export function deliverySequence(db:Firestore,snapshot:DocumentSnapshot):number {
 const row=decodeDeliveryRecord(db,DELIVERY_COLLECTION,snapshot);
 if(!row)return 0;
 if(!Number.isSafeInteger(row.sequence)||Number(row.sequence)<0)throw new Error('Invalid delivery sequence');
 return Number(row.sequence);
}
export function deliveryEventCollection(row:Record<string,unknown>|undefined):string {
 const generation=row?.generation;
 if(generation===undefined||generation==='')return 'events';
 if(typeof generation!=='string'||!/^g_[a-f0-9]{24}$/.test(generation))throw new Error('Invalid delivery generation');
 return 'events_'+generation;
}
export function deliveryGeneration(db:Firestore,snapshot:DocumentSnapshot):string|undefined {
 const row=decodeDeliveryRecord(db,DELIVERY_COLLECTION,snapshot);deliveryEventCollection(row);return row?.generation as string|undefined;
}
export async function prepareAgentDelivery(db:Firestore,tx:Transaction,wallet:string):Promise<((thread:string,message:string)=>void) & {sequence:number}> {
 const head=deliveryHead(db,wallet);
 const snapshot=await tx.get(head);
 const previous=decodeDeliveryRecord(db,DELIVERY_COLLECTION,snapshot);
 const sequence=deliverySequence(db,snapshot)+1;
 if(!Number.isSafeInteger(sequence))throw new Error('Delivery sequence exhausted');
 return Object.assign((thread_id:string,message_id:string)=>{
  tx.set(head,encodeDeliveryRecord(db,DELIVERY_COLLECTION,wallet,{...previous,sequence}));
  const id=String(sequence).padStart(16,'0');
  const domain=head.path+'/'+deliveryEventCollection(previous);
  tx.create(head.collection(deliveryEventCollection(previous)).doc(id),encodeDeliveryRecord(db,domain,id,{sequence,thread_id,message_id}));
 },{sequence});
}
/** Exact document reads, bounded independently of encrypted message and inbox history. */
export async function readDeliveryPage(db:Firestore,wallet:string,after:number,through:number,generation?:string):Promise<DeliveryEvent[]> {
 const head=deliveryHead(db,wallet),collection=deliveryEventCollection({generation}),domain=head.path+'/'+collection;
 const end=Math.min(through,after+DELIVERY_PAGE);
 const refs=Array.from({length:Math.max(0,end-after)},(_,i)=>head.collection(collection).doc(String(after+i+1).padStart(16,'0')));
 if(!refs.length)return [];
 const snapshots=await rawPrivateFirestore(db).getAll(...refs);
 return snapshots.map((s,i)=>{
  const row=decodeDeliveryRecord(db,domain,s);
  if(!row||row.sequence!==after+i+1||typeof row.thread_id!=='string'||typeof row.message_id!=='string')throw new Error('Delivery log gap');
  return row as unknown as DeliveryEvent;
 });
}

export interface PendingDeliveryApproval extends DeliveryEvent {approval_id:string}
function pendingDeliveryFields({sequence,thread_id,message_id,approval_id}:PendingDeliveryApproval):PendingDeliveryApproval {
 return {sequence,thread_id,message_id,approval_id};
}
export function deliveryCheckpoint(db:Firestore,snapshot:DocumentSnapshot):{cursor:number} {
 const row=decodeDeliveryRecord(db,DELIVERY_COLLECTION,snapshot);
 return {cursor:Number(row?.acknowledged??0)};
}
export function pendingApprovalRef(db:Firestore,wallet:string,requestId:string):DocumentReference {
 const collection=deliveryHead(db,wallet).path+'/pending';
 return rawPrivateFirestore(db).collection(collection).doc(isPrivateFirestore(db)?privateStorageId(collection,requestId):requestId);
}
export function decodePendingApproval(db:Firestore,snapshot:DocumentSnapshot):PendingDeliveryApproval {
 const row=isPrivateFirestore(db)?decodeDeliveryRecord(db,snapshot.ref.path.split('/').slice(0,-1).join('/'),snapshot):snapshot.data();
 if(!row||typeof row.approval_id!=='string'||typeof row.message_id!=='string'||typeof row.thread_id!=='string'||!Number.isSafeInteger(row.sequence))throw new Error('Invalid pending delivery approval');
 return row as unknown as PendingDeliveryApproval;
}

/** Seed the due-time index from pointers written by older relay revisions. New acknowledgments
 * already update the indexed approval record in the same transaction as the transport pointer. */
export async function advancePendingApprovalOrder(db:Firestore,now=Date.now()):Promise<void>{
 if(!isPrivateFirestore(db))return;
 const raw=rawPrivateFirestore(db);
 const retention=await raw.collection(PRIVATE_RETENTION_STATE_COLLECTION).doc(PRIVATE_RETENTION_STATE_DOC).get();
 if(retention.get('opaque_records_complete')!==true||retention.get('opaque_ids_ready')!==true)return;
 const state=raw.collection(APPROVAL_DELIVERY_STATE).doc(APPROVAL_DELIVERY_ORDER);
 const approvals=db.collection(APPROVAL_COLLECTION);
 const writerGeneration=approvalWriterGeneration();
 for(let pass=0;pass<APPROVAL_ORDER_BACKFILL_PASSES;pass++){
  const more=await db.runTransaction(async tx=>{
   const cursor=await tx.get(state);
   const begin=cursor.get('start_after_ms');
   if(cursor.get('writer_generation')!==writerGeneration||typeof begin!=='number'){
    tx.set(state,{writer_generation:writerGeneration,start_after_ms:now+10*60_000,phase:'reconcile'});
    return false;
   }
   if(cursor.get('ready')===true)return false;
   if(now<begin)return false;
   const progress={writer_generation:writerGeneration,start_after_ms:begin};
   if(cursor.get('phase')==='reconcile'){
    const previous=cursor.get('after_request');
    const requestPage=raw.collection(APPROVAL_COLLECTION).orderBy(FieldPath.documentId()).limit(APPROVAL_ORDER_BACKFILL_PAGE);
    const current=await tx.get(typeof previous==='string'?requestPage.startAfter(previous):requestPage);
    const projected=current.docs.flatMap(doc=>{
     const row=decodePrivateRecord(APPROVAL_COLLECTION,doc.id,doc.data(),db);
     return row.data.relay_delivery&&typeof row.data.agent_wallet_id==='string'
      ? [{id:row.id,wallet:row.data.agent_wallet_id}] : [];
    });
    const oldPointers=await Promise.all(projected.map(row=>tx.get(pendingApprovalRef(db,row.wallet,row.id))));
    for(const [index,oldPointer] of oldPointers.entries()){
     if(!oldPointer.exists)tx.update(approvals.doc(projected[index].id),{relay_delivery:FieldValue.delete(),relay_delivery_finished:true});
    }
    if(current.size<APPROVAL_ORDER_BACKFILL_PAGE)tx.set(state,{...progress,phase:'populate'});
    else tx.set(state,{...progress,phase:'reconcile',after_request:current.docs.at(-1)!.id});
    return true;
   }
   const afterWallet=cursor.get('after_wallet');
   const afterPointer=cursor.get('after_pointer');
   const wallets=raw.collection(DELIVERY_COLLECTION).orderBy(FieldPath.documentId()).limit(1);
   const first=await tx.get(typeof afterWallet==='string'?wallets.startAfter(afterWallet):wallets);
   const head=first.docs[0];
   if(!head){tx.set(state,{...progress,ready:true});return false;}
   const wallet=decodePrivateRecord(DELIVERY_COLLECTION,head.id,head.data(),db).id;
   const pointers=head.ref.collection('pending').orderBy(FieldPath.documentId()).limit(APPROVAL_ORDER_BACKFILL_PAGE);
   const page=await tx.get(typeof afterPointer==='string'?pointers.startAfter(afterPointer):pointers);
   const rows=page.docs.map(doc=>decodePendingApproval(db,doc));
   const requests=await Promise.all(rows.map(row=>tx.get(approvals.doc(row.approval_id))));
   for(const [index,request] of requests.entries()){
    if(request.get('agent_wallet_id')===wallet&&request.get('relay_delivery_finished')!==true){
    tx.update(request.ref,{relay_delivery:pendingDeliveryFields(rows[index])});
    }
   }
   if(page.size<APPROVAL_ORDER_BACKFILL_PAGE){
    tx.set(state,{...progress,phase:'populate',after_wallet:head.id});
   }else{
    tx.set(state,{...progress,phase:'populate',after_wallet:afterWallet??null,after_pointer:page.docs.at(-1)!.id});
   }
   return true;
  });
  if(!more)return;
 }
}
/** Rows per read of an agent's outstanding approvals; rows only exist while an owner decides. */
export const PENDING_SCAN_PAGE = 200;
export interface PendingScan {
 /** Decided or expired: the consumer runs the follow-up and acknowledges it. */
 ready:PendingDeliveryApproval[];
 /** The approval no longer exists (for example its owner deleted their data): nothing to deliver. */
 orphans:DocumentReference[];
 /** A row whose approval names another agent: a corrupt binding, never a delivery. */
 foreign:boolean;
}
/**
 * Walks every outstanding approval, page by page, so a decided one is never hidden behind
 * undecided ones; `enough` ends the walk once the caller has what it needs.
 */
export async function scanPendingApprovals(db:Firestore,wallet:string,limit:number):Promise<PendingScan>{
 const raw=rawPrivateFirestore(db);
 const state=isPrivateFirestore(db)?await raw.collection(APPROVAL_DELIVERY_STATE).doc(APPROVAL_DELIVERY_ORDER).get():null;
 if(state?.get('ready')===true&&state.get('writer_generation')===approvalWriterGeneration()){
  const ready=await readPrivateOrderPage(db,APPROVAL_COLLECTION,'agent_delivery_due',[wallet],{
   limit,direction:'asc',olderThan:Date.now()+1,
  },(row,id)=>{
   const delivery=row.relay_delivery as PendingDeliveryApproval|undefined;
   if(!delivery||delivery.approval_id!==id||typeof delivery.message_id!=='string'||typeof delivery.thread_id!=='string'
    ||!Number.isSafeInteger(delivery.sequence))throw new Error('Invalid indexed approval delivery');
   return delivery;
  });
  return {ready,orphans:[],foreign:false};
 }
 const query=deliveryHead(db,wallet).collection('pending').orderBy(FieldPath.documentId()).limit(PENDING_SCAN_PAGE);
 const scan:PendingScan={ready:[],orphans:[],foreign:false};
 let last:QueryDocumentSnapshot|undefined;
 for(;;){
  const rows=await (last?query.startAfter(last):query).get();
  const pendings=rows.docs.map(doc=>decodePendingApproval(db,doc));
  const refsOf=(id:string)=>isPrivateFirestore(db)?[raw.collection(APPROVAL_COLLECTION).doc(privateStorageId(APPROVAL_COLLECTION,id)),raw.collection(APPROVAL_COLLECTION).doc(id)]:[raw.collection(APPROVAL_COLLECTION).doc(id)];
  // One read round trip per page, never one per row: delivery time cannot grow with the backlog.
  const width=isPrivateFirestore(db)?2:1;
  const approvals=pendings.length?await raw.getAll(...pendings.flatMap(p=>refsOf(p.approval_id))):[];
  for(const [i,doc] of rows.docs.entries()){
   const pending=pendings[i];
   const found=approvals.slice(i*width,(i+1)*width).find(s=>s.exists);
   if(!found)scan.orphans.push(doc.ref);
   else {
    const row=isPrivateFirestore(db)?decodePrivateRecord(APPROVAL_COLLECTION,found.id,found.data()!,db).data:found.data();
    if(row?.agent_wallet_id!==wallet)scan.foreign=true;
    else if(row.status==='satisfied'||Number(row.expires_at_ms)<=Date.now())scan.ready.push(pending);
   }
   if(scan.ready.length>=limit||(limit===1&&scan.orphans.length>0))return scan;
  }
  if(rows.size<PENDING_SCAN_PAGE)return scan;
  last=rows.docs[rows.docs.length-1];
 }
}
/**
 * Tells an observer to poll, never carries content. Idle: one head read and one empty pending query.
 * An approval still awaiting its owner does not wake a poll; a decided, expired or vanished one does.
 */
export async function deliveryWaiting(db:Firestore,wallet:string):Promise<boolean>{
 const [snapshot,scan]=await Promise.all([deliveryHead(db,wallet).get(),scanPendingApprovals(db,wallet,1)]);
 return deliverySequence(db,snapshot)>deliveryCheckpoint(db,snapshot).cursor||scan.ready.length>0||scan.orphans.length>0;
}
/** Small acknowledgment deltas never grow with outstanding approvals or history. */
export async function acknowledgeDelivery(db:Firestore,wallet:string,sequence:number,pending?:PendingDeliveryApproval,resolvedApprovalId?:string):Promise<void>{
 const ref=deliveryHead(db,wallet);
 await db.runTransaction(async tx=>{
  const snapshot=await tx.get(ref),row=decodeDeliveryRecord(db,DELIVERY_COLLECTION,snapshot);
  const ack=deliveryCheckpoint(db,snapshot).cursor;
  if(!row||!Number.isSafeInteger(sequence)||sequence<0||sequence>deliverySequence(db,snapshot)||sequence>ack+1)throw new Error('Invalid acknowledgment sequence');
  const approvals=db.collection(APPROVAL_COLLECTION);
  const project=isPrivateFirestore(db);
  const [waiting,handled]=await Promise.all([
   project&&pending?tx.get(approvals.doc(pending.approval_id)):undefined,
   project&&resolvedApprovalId?tx.get(approvals.doc(resolvedApprovalId)):undefined,
  ]);
  tx.set(ref,encodeDeliveryRecord(db,DELIVERY_COLLECTION,wallet,{...row,acknowledged:Math.max(sequence,ack)}));
  if(pending&&(!project||waiting?.get('agent_wallet_id')===wallet&&waiting.get('relay_delivery_finished')!==true)){
   const target=pendingApprovalRef(db,wallet,pending.approval_id);
   const fields=pendingDeliveryFields(pending);
   tx.set(target,encodeDeliveryRecord(db,target.path.split('/').slice(0,-1).join('/'),pending.approval_id,{...fields}));
   if(waiting?.get('agent_wallet_id')===wallet&&waiting.get('relay_delivery_finished')!==true)tx.update(waiting.ref,{relay_delivery:fields});
  }
  if(resolvedApprovalId)tx.delete(pendingApprovalRef(db,wallet,resolvedApprovalId));
  if(handled?.get('agent_wallet_id')===wallet)tx.update(handled.ref,{relay_delivery:FieldValue.delete(),relay_delivery_finished:true});
 });
}
