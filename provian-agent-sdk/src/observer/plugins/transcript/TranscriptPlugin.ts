/**
 * One tool-calling model response, from the program's own described store.
 *
 * Written live, or never minted. A response mints only when each of its tool-call records was written
 * live by the described program, running on this machine when the record was written:
 * - the record's own time (the description's timestamp, or the row's creation time) is not after the
 *   moment it was read;
 * - a source first seen after the program was described (not in its setup baseline) counts its records
 *   only when it was born after setup and they are timed at or after its birth (a copied-in file keeps
 *   its records' old times); with no birth time to read (a SQLite session, or a filesystem that keeps
 *   none), only records timed after the lane's previous pass count;
 * - a record appended to a known source must be timed after the source's last observed change (a file's
 *   modification time; a session's previous read), less the time a program may hold a record before
 *   writing it;
 * - a record the lane had already read never counts again, whatever its time, when its source is
 *   rewritten and read again;
 * - a process of the program (its described process names), other than this daemon, was running when
 *   each call was written: the lane reads the process table every pass and keeps when it saw each
 *   described program running (`ProgramSightings`). A call written while the daemon was not observing
 *   has no sighting and never mints; a response the sightings cannot decide yet (the table not read since,
 *   or unreadable) waits and is decided on a later pass, never refused for that.
 * A response that fails any of these is read and closed, logged at debug with its reason, counted, and
 * never minted.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import type { ProvianObserver } from '../../ProvianObserver';
import type { ObserverPlugin, PECommitOutcome } from '../PluginInterface';
import type { PluginPE, PluginContribution, SessionState } from '../../types';
import { ProgramWitnessRegistry, programWitnessPath, describedEvents, recordPlacementProblem, recordSourcesAsync, readSource, sourceCheckpoint, sameFileStamp, FileCheckpoint, valuesAt, writeLocal, LaneStateFile, hash, canonicalRecord, type ProgramWitness, type FileStamp, type RecordSource } from '../../program-witness';
import { toolInputOriginDrafts, stampWitness, mergeInputOrigins } from '../../origin-capture';
import { linkSpendInvocationFromToolCall, pairLinkSpend, linkSpendBindingTag, type LinkSpendInvocation } from '../../../link-invocation';
import { recognizeLinkSpendInText, linkSpendDescription, linkSpendWitnessMetadata } from '../../../link-witness';
import { recognizeOutputSignaturesInText } from '../../../output-citation-recognizer';
import { outputCitationOrigin } from '../../../output-signature';
import { normalizeEpoch, sqliteAvailability } from './record-store';
import { readProviderRecord } from './provider-formats';
import { modelUsage, modelIdOrNull } from '../../model-usage';
import { sharedTurnLedger, ledgerBeside, responseClaimKeys, type TurnLedger } from '../../turn-ledger';
import { turnLineageMarkers } from '../../turn-lineage';
import type { SessionLaneClaim } from '../../agent-lane-wiring';
import { AGENT_LANE_UNREADABLE_GRACE_MS } from '../../agent-lane-claim';
import { defaultProcessLister, describedProgramRunning, fileBirthMs, processListReadAt, ProgramSightings, sightingsVerdict, LIVE_CLOCK_SKEW_MS, LIVE_WRITE_LAG_MS, type LivenessRefusal, type ProcessLister, type SightingsState } from '../../running-programs';
interface Response { program?:string; key:string; start:number; end:number; calls:string[]; names:string[]; model?:string|null; input?:number|null; output?:number|null; provider?:string|null; responseId?:string|null; files?:string[]; cwd?:string|null; origins:NonNullable<PluginPE['input_origins']>; invocations:Record<string,LinkSpendInvocation>; fingerprints:string[];output_digests?:NonNullable<PluginPE['output_digests']>;
 /** Why a record of this response was not written live (absent: every one was). */
 refusal?:LivenessRefusal;
 /** Its tool-call records' own times: each must fall where a process of the program was seen running. */
 times?:number[];
 /** Complete, but the sightings cannot decide it yet (the process table has not been read since, or could not be). */
 waiting?:boolean }
interface SourceState { cursor:number; checkpoint?:string; replay?:boolean; response?:string;origins?:NonNullable<PluginPE['input_origins']>;
 /** The furthest record this lane has read (an offset or a row); a record at or before it never counts again. */
 readTo?:number;
 /** A file source's modification time when the lane last read it. */
 seenMtimeMs?:number;
 /** When the lane last read this source. */
 readAtMs?:number;
 /** A source first seen after setup, until it has been read through: its records count only when timed at or after this. */
 firstSight?:{floorMs:number;reason:LivenessRefusal} }
interface State { sources:Record<string,SourceState>; pending:Record<string,PluginPE>; responses:Record<string,Response>; closed:Record<string,boolean>; copies:Record<string,boolean>; serial:number; lastReadMs:number;
 /** When the lane's latest pass began: a source first seen in a later pass was created after it. */
 lastPassStartMs?:number;
 /** When the lane saw each described program running (see `ProgramSightings`). */
 sightings?:SightingsState;
 /** Link spends witnessed in a result whose program sightings cannot decide them yet. */
 heldSpends?:Record<string,{pe:PluginPE;program:string;times:number[]}> }
/** How the records of one read of one source are judged live. */
interface LiveWindow { readTo:number; floor:number; belowFloor:LivenessRefusal; upper:number; fixed:LivenessRefusal|null }
/** File times as the liveness rule reads them (a birth time of 0: none). */
export interface FileTimes { birthMs:number; mtimeMs:number }
export const TRANSCRIPT_RESCAN_INTERVAL_MS=5000;
/** A file whose times are this recent is read again next pass: a same-size rewrite inside one clock tick would not move its stamp. */
export const TRANSCRIPT_STAMP_SETTLE_MS=2000;
/** Bytes of a session file parsed between two turns of the event loop. */
const READ_SLICE_BYTES=1024*1024;
/** A file source as last fully read: unchanged while its stamp, cursor and checkpoint all still match. */
interface FileMark { stamp:FileStamp; cursor:number; checkpoint:string }
export interface TranscriptScan { sources:number; unchanged:number; bytesVerified:number; bytesParsed:number }
const turn=():Promise<void>=>new Promise<void>(resolve=>setImmediate(resolve));
/** Preserve the local store's primitive identity type: 17 and "17" are distinct. */
/** How long after a program is described the provider-format lane may still have read its store. */
export const DESCRIBED_HANDOFF_MS=60_000;
const defaultFileTimes=(stamp:FileStamp):FileTimes=>({birthMs:fileBirthMs(stamp),mtimeMs:stamp.mtimeMs});
const recordIdentity=(value:unknown):string|undefined=>typeof value==='string'||typeof value==='number'&&Number.isFinite(value)?JSON.stringify([typeof value,value]):undefined;
export class TranscriptPlugin implements ObserverPlugin {
 readonly name='transcript';
 private observer!:ProvianObserver;
 private readonly registry:ProgramWitnessRegistry;
 private readonly statePath:string;
 private state:State;
 private queue:PluginPE[]=[];
 private lastPoll=-Infinity;
 private records=0;private calls=0;
 private readonly broken=new Set<string>();
 private harnesses:Array<{harness:string;sources:number;containers:string[]}>=[];
 private lastCapture:number|null=null;
 private deviceRegisteredAtMs:number|null=null;
 private readonly now:()=>number;
 private readonly settleMs:number;
 private readonly ledger:()=>TurnLedger;
 private readonly marks=new Map<string,FileMark>();
 /** On an agent's machine: the claim that makes the session files or the process lane the one that mints. */
 private readonly agentLane:SessionLaneClaim|null;
 private polling:Promise<void>|null=null;
 private readonly listProcesses:ProcessLister;
 private readonly fileTimes:(stamp:FileStamp)=>FileTimes;
 /** When the lane saw each described program running; recorded once per pass. */
 private readonly sightings:ProgramSightings;
 private tableUnreadable=0;
 private refused:Partial<Record<LivenessRefusal,number>>={};
 /** When the lane claim was first found unreadable in the current stretch (null: readable). */
 private unreadableSince:number|null=null;
 private scan:TranscriptScan={sources:0,unchanged:0,bytesVerified:0,bytesParsed:0};
 constructor(options:{home?:string;registry?:ProgramWitnessRegistry;statePath?:string;now?:()=>number;stampSettleMs?:number;ledger?:()=>TurnLedger;agentLane?:SessionLaneClaim;processes?:ProcessLister;fileTimes?:(stamp:FileStamp)=>FileTimes;sightings?:SightingsState}={}) {
  this.agentLane=options.agentLane??null;this.listProcesses=options.processes??defaultProcessLister();this.fileTimes=options.fileTimes??defaultFileTimes;
  const home=options.home??os.homedir();this.registry=options.registry??new ProgramWitnessRegistry(programWitnessPath(home));
  this.statePath=options.statePath??path.join(home,'.provian','described-response-state.json');this.now=options.now??Date.now;this.settleMs=options.stampSettleMs??TRANSCRIPT_STAMP_SETTLE_MS;this.ledger=options.ledger??(options.statePath?ledgerBeside(options.statePath):options.home?ledgerBeside(this.statePath):sharedTurnLedger);
  this.state=fs.existsSync(this.statePath)?JSON.parse(fs.readFileSync(this.statePath,'utf8')):{sources:{},pending:{},responses:{},closed:{},copies:{},serial:0,lastReadMs:0};
  this.state.sightings=ProgramSightings.restore(this.state.sightings??options.sightings);this.sightings=new ProgramSightings(this.state.sightings,TRANSCRIPT_RESCAN_INTERVAL_MS);
  try{const r=JSON.parse(fs.readFileSync(path.join(path.dirname(this.statePath),'witness-action-required.json'),'utf8'));for(const p of r.programs??[])if(typeof p==='string')this.broken.add(p);}catch{/* no outstanding instruction */}
 }
 async init(observer:ProvianObserver):Promise<void>{this.observer=observer;}
 async start():Promise<void>{this.queue=Object.values(this.state.pending);await this.rescan();}
 async stop():Promise<void>{await this.polling;this.save();}
 async finalize():Promise<void>{this.save();}
 tick(_session:SessionState|null):PluginContribution|null{if(!this.polling&&this.now()-this.lastPoll>=TRANSCRIPT_RESCAN_INTERVAL_MS)void this.rescan();return null;}
 /** One pass over every described store. Passes never overlap; the returned promise settles when the pass is done. */
 rescan():Promise<void>{return this.polling??=this.poll().catch(err=>{this.observer?.log('warn','capture.transcript_pass_failed',{error:err instanceof Error?err.message:String(err)});}).finally(()=>{this.polling=null;});}
 /** What the latest pass cost: sources seen, sources left unread because nothing changed, bytes hashed to verify a prefix, bytes parsed. */
 lastScan():TranscriptScan{return {...this.scan};}
 setDeviceRegisteredAtMs(ms:number|null):void{this.deviceRegisteredAtMs=ms;}
 drainPEs():PluginPE[]{const out=this.queue;this.queue=[];return out;}
 onCommitted(pe:PluginPE,outcome:PECommitOutcome):void{if(!pe.idempotencyKey)return;if(outcome==='failed'){this.queue.push(pe);return;}delete this.state.pending[pe.idempotencyKey];this.save();}
 private stateFile?:LaneStateFile;
 private save():void{this.file().save(this.state);}
 private savePass():void{this.file().savePass(this.state);}
 private file():LaneStateFile{return this.stateFile??=new LaneStateFile(this.statePath,['lastReadMs','lastPassStartMs','sightings'],this.now);}
 private flag(program:string):void{this.broken.add(program);writeLocal(path.join(path.dirname(this.statePath),'witness-action-required.json'),{instruction:'Your observer cannot parse the current session records. Inspect the real files. Re-describe their response/tool format with provian witness configure --description <local-json-file>: it refuses a description that leaves a record the observer will read unplaced and names the first one. Keep the observer running. Never declare work or submit PEs.',programs:[...this.broken]});this.observer.log('warn','capture.session_format_broken — re-describe your session store',{program});}
 /** One read of the process table per pass: which described programs (by their process identity) are running. */
 private observePrograms(programs:readonly ProgramWitness[]):void{
  if(!programs.length)return;
  let procs:ReturnType<ProcessLister>=null;
  try{procs=this.listProcesses();}catch{procs=null;}
  if(procs===null){this.tableUnreadable++;this.sightings.record(this.now(),null);return;}
  const running=new Map<string,boolean>();
  for(const p of programs)running.set(p.program,describedProgramRunning(p,procs));
  this.sightings.record(Math.min(this.now(),processListReadAt(procs)??Infinity),running);
 }
 /** Whether one tool-call record's own time shows it written live (null: it does). The program-running
  *  check is made on the whole response, from the sightings (`emit`). */
 private liveness(own:number,reread:boolean,w:LiveWindow):LivenessRefusal|null{
  if(reread)return 'reread_after_rewrite';
  if(w.fixed)return w.fixed;
  if(!(own>=w.floor))return w.belowFloor;
  if(own>w.upper)return 'postdated';
  return null;
 }
 private notLive(program:string,reason:LivenessRefusal):void{
  this.refused[reason]=(this.refused[reason]??0)+1;
  this.observer?.log('debug','capture.transcript_not_live',{program,reason});
 }
 /** Spends held for the sightings: minted once decidable live, dropped when refused. */
 private decideSpends():void{
  for(const [key,h] of Object.entries(this.state.heldSpends??{})){
   const v=sightingsVerdict(this.sightings,[h.program],h.times);
   if(v==='hold')continue;
   delete this.state.heldSpends![key];
   if(v==='live')this.enqueue(h.pe);else this.notLive(h.program,v);
  }
 }
 private async poll():Promise<void> {
  if(this.agentLane&&this.agentLane.record()==='unreadable'){
   // A claim unreadable for a moment only pauses the lane: it reads nothing (so decides nothing) until
   // the claim reads again. Past the grace it reads on, and every response it decides mints nothing.
   this.unreadableSince??=this.now();
   if(this.now()-this.unreadableSince<AGENT_LANE_UNREADABLE_GRACE_MS){this.lastPoll=this.now();return;}
  }else this.unreadableSince=null;
  const passStart=this.now();const previousPass=this.state.lastPassStartMs;
  this.lastPoll=this.now();this.harnesses=[];
  const described=this.registry.programs().filter(x=>x.lane==='transcript');
  this.observePrograms(described);
  const scan:TranscriptScan={sources:0,unchanged:0,bytesVerified:0,bytesParsed:0};this.scan=scan;
  for(const p of described) {
   const spec=p.session!;let sources:RecordSource[]=[];let healthy=true;
   try{sources=await recordSourcesAsync(spec);}catch{this.flag(p.program);healthy=false;}
   this.harnesses.push({harness:p.program,sources:sources.length,containers:[spec.sqlite?'sqlite':'file']});
   for(const src of sources) {
    const source=p.program+':'+src.source;
    const known=this.state.sources[source]!==undefined;const inBaseline=p.baseline[src.source]!==undefined;
    const times=src.stamp?this.fileTimes(src.stamp):null;
    // A source first seen that the program's setup baseline does not hold: read whole only when it was
    // born after setup (a file with no birth time to read: written since setup); otherwise its bytes are
    // history and it is read on from its end.
    const bornAfterSetup=!known&&!inBaseline&&(times===null||(times.birthMs>0?times.birthMs>=p.setupAtMs:times.mtimeMs>=p.setupAtMs));
    const st=this.state.sources[source]??={cursor:inBaseline?p.baseline[src.source]:bornAfterSetup?0:src.tip,replay:!inBaseline};
    if(!known&&!inBaseline&&!bornAfterSetup){st.readTo=src.tip;if(times)st.seenMtimeMs=times.mtimeMs;st.readAtMs=passStart;}
    if(!known&&bornAfterSetup){
     // Born after setup (a file's birth time), or, with no birth time to read, created since the lane's previous pass.
     const birth=times&&times.birthMs>0?times.birthMs:null;
     st.firstSight={floorMs:(birth??Math.max(p.setupAtMs,previousPass??p.setupAtMs))-LIVE_CLOCK_SKEW_MS,reason:birth!==null?'before_file_birth':'before_first_sight'};
    }
    scan.sources++;
    // A file whose stamp, cursor and checkpoint are those of its last complete read holds nothing new.
    const mark=this.marks.get(source);
    if(mark&&src.stamp&&sameFileStamp(mark.stamp,src.stamp)&&mark.cursor===st.cursor&&mark.checkpoint===st.checkpoint){scan.unchanged++;continue;}
    this.marks.delete(source);
    await turn();
    try {
     // A file source's prefix is hashed once to detect a rewrite; the digest then follows the bytes this pass reads.
     let running:FileCheckpoint|undefined;let rewritten=src.tip<st.cursor;
     if(!rewritten&&st.checkpoint) {
      if(spec.sqlite)rewritten=sourceCheckpoint(spec,src,st.cursor)!==st.checkpoint;
      else{running=await FileCheckpoint.open(src.file,st.cursor);scan.bytesVerified+=st.cursor;rewritten=running.value()!==st.checkpoint;}
     }
     // What was read before a rewrite is read again only to rebuild state: none of it counts again, up to
     // where the lane had read or the source's length now, whichever is less (a source truncated and
     // written on from there holds new records past its new length).
     if(rewritten){st.readTo=Math.min(Math.max(st.readTo??0,st.cursor),src.tip);st.cursor=0;st.replay=true;delete st.response;running=undefined;}
     const readAt=this.now();
     // How a record read now is judged live (see the file comment).
     const first=st.firstSight;
     const prevChange=src.stamp?(st.seenMtimeMs??st.readAtMs):st.readAtMs;
     // A source read for the first time since setup: its bytes after the baseline were written after setup.
     // One an earlier version read: after that version's last pass.
     const fallback=!known?(inBaseline?p.setupAtMs:undefined):this.state.lastReadMs>0?this.state.lastReadMs:undefined;
     const w:LiveWindow=first
      ?{readTo:st.readTo??-1,floor:first.floorMs,belowFloor:first.reason,upper:readAt+LIVE_CLOCK_SKEW_MS,fixed:null}
      :{readTo:st.readTo??-1,floor:(prevChange??fallback??Number.NaN)-LIVE_WRITE_LAG_MS,belowFloor:'backdated',upper:readAt+LIVE_CLOCK_SKEW_MS,fixed:prevChange===undefined&&fallback===undefined?'no_previous_read':null};
     let halted=false;let from=st.cursor;let slice=READ_SLICE_BYTES;let rowStart=from;
     while(!halted) {
      // Files are parsed a bounded slice at a time, yielding between slices; a record larger than the slice widens it.
      const read=spec.sqlite?readSource(spec,src,from):readSource(spec,{...src,tip:Math.min(src.tip,from+slice)},from);
      if(!spec.sqlite)scan.bytesParsed+=read.tip-from;
     // Known pure responses, user prompts, results and ignored records remain readable
     // without a tool call. The validators below hold genuinely unrecognized formats.
     for(const row of read.records) {
      // A record the lane already read: a file record that starts before where it had read to (an edit
      // can shift its end past it), a row at or before the row it had read to.
      const reread=spec.sqlite?row.ordinal<=w.readTo:rowStart<w.readTo;rowStart=row.ordinal;
      this.records++;const events=describedEvents(row.record,spec);
      // The same placement check configure applies to every real record (program-witness.ts).
      if(recordPlacementProblem(row.record,spec,row.atMs,events)!==null){this.flag(p.program);healthy=false;halted=true;break;}
      const ts=(normalizeEpoch(valuesAt(row.record,spec.timestamp)[0])??row.atMs) as number;
      const at=Math.min(ts,this.now());
      if(at<Math.max(p.setupAtMs,this.deviceRegisteredAtMs??0)){st.cursor=row.ordinal;if(row.ordinal>(st.readTo??-1))st.readTo=row.ordinal;continue;}
      const calls=events.filter(e=>e.rule.kind==='tool_call');
      // Model and token counts: the description's own paths when it names them, otherwise a provider
      // response object the record carries (structure only; never estimated).
      const reading=readProviderRecord(row.record);
      const described={model:spec.model?modelIdOrNull(valuesAt(row.record,spec.model)[0]):null,input:spec.inputTokens?valuesAt(row.record,spec.inputTokens)[0]:undefined,output:spec.outputTokens?valuesAt(row.record,spec.outputTokens)[0]:undefined};
      const seen=reading.kind==='response'?{model:described.model??reading.response.model,input:typeof described.input==='number'?described.input:reading.response.inputTokens,output:typeof described.output==='number'?described.output:reading.response.outputTokens,provider:reading.response.provider,responseId:reading.response.responseId,cwd:reading.cwd}
       :reading.kind==='usage'?{model:described.model,input:reading.inputTokens,output:reading.outputTokens,provider:null,responseId:null,cwd:null}
       :{model:described.model??reading.model,input:typeof described.input==='number'?described.input:null,output:typeof described.output==='number'?described.output:null,provider:null,responseId:null,cwd:reading.cwd};
      if(!calls.length&&st.response&&!this.state.closed[st.response]){const open=this.state.responses[st.response];if(open){open.model=seen.model??open.model??null;if(seen.input!==null&&open.input==null)open.input=seen.input;if(seen.output!==null)open.output=Math.max(open.output??0,seen.output);}}
      const stable=spec.responseId?recordIdentity(valuesAt(row.record,spec.responseId)[0]):undefined;
      const fingerprint=hash(p.program+':'+canonicalRecord(row.record));
      const refusal=calls.length?this.liveness(ts,reread,w):null;
      if(calls.length) {
       this.calls+=calls.length;
       // Without a response id, fragments join the open response; once its turn_end closed it, the next call opens a new one.
       const id=stable!==undefined?'dr_'+hash(p.program+':'+stable)
        :st.response&&spec.atomicResponses===false&&!this.state.closed[st.response]?st.response:'dr_'+hash(p.program+':'+ ++this.state.serial);
       if(!this.state.closed[id]&&!(st.replay&&this.state.copies[fingerprint])) {
        st.response=id;
        const r=this.state.responses[id]??={program:p.program,key:id,start:at,end:at,calls:[],names:[],origins:st.origins??[],invocations:{},fingerprints:[]};
        if(!r.fingerprints.includes(fingerprint))r.fingerprints.push(fingerprint);
        if(refusal&&!r.refusal)r.refusal=refusal;
        (r.times??=[]).push(ts);
        r.model=seen.model??r.model??null;r.provider=seen.provider??r.provider??null;r.responseId=seen.responseId??r.responseId??null;r.cwd=seen.cwd??r.cwd??null;
        if(seen.input!==null)r.input=seen.input;if(seen.output!==null)r.output=Math.max(r.output??0,seen.output);
        st.origins=[];
        for(const e of calls) {
         const name=valuesAt(e.value,e.rule.name)[0];if(typeof name!=='string'||!/^[A-Za-z0-9_.:-]{1,200}$/.test(name))throw new Error('tool name no longer parses');
         const callId=e.rule.id?valuesAt(e.value,e.rule.id)[0]:undefined;
         const key=recordIdentity(callId)??hash(canonicalRecord(e.value));
         if(r.calls.includes(key))continue;
         r.calls.push(key);r.names.push(name);r.end=at;
         const input=e.rule.input?valuesAt(e.value,e.rule.input)[0]:undefined;
                  r.files=[...new Set([...(r.files??[]),...turnLineageMarkers([{input}],null).files])].slice(0,200);
         r.origins=mergeInputOrigins(r.origins,toolInputOriginDrafts(name,input,spec.origins).map(d=>stampWitness(d,this.observer.observerDeviceWitness())))??[];
         const invocation=linkSpendInvocationFromToolCall(name,input);if(invocation)r.invocations[key]=invocation;
        }
        const texts=events.filter(e=>e.rule.kind==='model_response').flatMap(e=>e.rule.text?valuesAt(e.value,e.rule.text):[]).filter((x):x is string=>typeof x==='string');
        if(texts.length)r.output_digests=texts.map(x=>({hash:'sha256:'+hash(x),kind:'response'}));
        if(spec.atomicResponses!==false)this.emit(p,id);
       }
      }
      for(const e of events.filter(e=>e.rule.kind==='tool_result')) {
       const text=e.rule.text?valuesAt(e.value,e.rule.text)[0]:undefined;const callId=e.rule.id?recordIdentity(valuesAt(e.value,e.rule.id)[0]):undefined;
       const latest=st.response?this.state.responses[st.response]:undefined;
       const matches=callId!==undefined?Object.values(this.state.responses).filter(r=>(r.program===p.program||r.key===latest?.key)&&r.calls.includes(callId)):latest?[latest]:[];
       const r=matches.at(-1);
       if(r&&typeof text==='string') {
        const citations=recognizeOutputSignaturesInText(text).map(sig=>outputCitationOrigin(sig,this.observer.observerDeviceWitness()));
        // A tool result is input to the following model response, not an extra mint.
        st.origins=mergeInputOrigins(st.origins,citations)??[];
        const candidate=recognizeLinkSpendInText(text);
        const bound=callId!==undefined?matches.slice().reverse().find(response=>pairLinkSpend(response.invocations[callId],candidate)):undefined;
        const spend=bound&&pairLinkSpend(bound.invocations[callId!],candidate);
        // A spend is witnessed only from a result written live, for a call written live.
        const spendRefusal=spend?bound!.refusal??this.liveness(ts,reread,w):null;
        if(spendRefusal)this.notLive(p.program,spendRefusal);
        else if(spend)this.holdSpend(p.program,[...(bound!.times??[bound!.start]),ts],{actionType:'link_spend',description:linkSpendDescription(spend),metadata:{...linkSpendWitnessMetadata(spend),source:'transcript',harness:p.program,link_spend_binding:linkSpendBindingTag(bound!.invocations[callId!])},windowStart:at,windowEnd:at+1,identityDecided:true,occurredAtMs:at,idempotencyKey:'ls_'+hash(spend.link_spend_id)});
       }
      }
      const ended=spec.atomicResponses===false&&stable!==undefined?'dr_'+hash(p.program+':'+stable):st.response;
      if(events.some(e=>e.rule.kind==='turn_end')&&ended) {
       const r=this.state.responses[ended];
       const texts=events.filter(e=>e.rule.kind==='turn_end').flatMap(e=>e.rule.text?valuesAt(e.value,e.rule.text):[]).filter((x):x is string=>typeof x==='string');
       if(r&&!this.state.closed[r.key]&&texts.length)r.output_digests=texts.map(x=>({hash:'sha256:'+hash(x),kind:'response'}));
       this.emit(p,ended);
      }
      st.cursor=row.ordinal;if(row.ordinal>(st.readTo??-1))st.readTo=row.ordinal;
      // State, cursor, pending PE and response ownership are one durable transaction.
      this.save();
     }
      if(halted)break;
      if(spec.sqlite){if(read.tip<=from||read.tip>=src.tip)break;from=read.tip;}
      else if(read.tip>from){from=read.tip;slice=READ_SLICE_BYTES;if(from>=src.tip)break;}
      else if(from+slice>=src.tip)break;
      else slice*=2;
      await turn();
     }
     if(spec.sqlite)st.checkpoint=sourceCheckpoint(spec,src,st.cursor);
     else{if(running)await running.extend(src.file,st.cursor);else running=await FileCheckpoint.open(src.file,st.cursor);st.checkpoint=running.value();}
     if(st.cursor>=src.tip&&src.tip>0)st.replay=false;
     if(!halted){st.readAtMs=readAt;if(times)st.seenMtimeMs=times.mtimeMs;delete st.firstSight;}
     // Only a complete, clean read of a file that has stopped changing may be skipped next pass.
     if(!halted&&src.stamp&&Date.now()-Math.max(src.stamp.mtimeMs,src.stamp.ctimeMs)>=this.settleMs)this.marks.set(source,{stamp:src.stamp,cursor:st.cursor,checkpoint:st.checkpoint});
    }catch{this.flag(p.program);healthy=false;}
   }
   if(healthy&&this.broken.delete(p.program))writeLocal(path.join(path.dirname(this.statePath),'witness-action-required.json'),{programs:[...this.broken]});
  }
  // Responses and spends the sightings could not decide before: decided now, if they can be.
  for(const [id,r] of Object.entries(this.state.responses))if(r.waiting){const p=described.find(x=>x.program===r.program);if(p)this.emit(p,id);}
  this.decideSpends();
  this.state.lastReadMs=this.now();this.state.lastPassStartMs=passStart;this.savePass();
 }
 private holdSpend(program:string,times:number[],pe:PluginPE):void{
  (this.state.heldSpends??={})[pe.idempotencyKey!]={pe,program,times};
  this.decideSpends();this.save();
 }
 private emit(p:ProgramWitness,id:string):void {
  const r=this.state.responses[id];if(!r||!r.calls.length||this.state.closed[id]||!this.registry.allows(p.program,'transcript'))return;
  if(!r.refusal){
   // A process of the program must have been running when each call was written. Not decidable yet: held
   // (not closed) and decided on a later pass.
   const v=sightingsVerdict(this.sightings,[p.program],r.times??[r.start]);
   if(v==='hold'){r.waiting=true;this.save();return;}
   delete r.waiting;
   if(v!=='live')r.refusal=v;
  }
  this.state.closed[id]=true;for(const f of r.fingerprints)this.state.copies[f]=true;
  if(r.refusal){
   // Read and closed, never minted: not shown to have been written live by the program on this machine.
   this.notLive(p.program,r.refusal);
   this.save();return;
  }
  // A described store is this program's alone, and its harness may reuse call ids across responses, so
  // its turn keeps the program-scoped id. A provider response id it carries is claimed machine-wide, so
  // the proxy never mints the same response again.
  const turnId=id;
  // The provider-format lane reads a store until its next poll after the program is described; a call
  // it claimed in that minute was already witnessed there.
  const rawCallIds=r.calls.map(k=>{try{const v=JSON.parse(k) as unknown;return Array.isArray(v)&&v[0]==='string'?String(v[1]):null;}catch{return null;}}).filter((x):x is string=>!!x);
  if(rawCallIds.length&&this.ledger().claimedBetween(responseClaimKeys(null,null,rawCallIds),p.setupAtMs,p.setupAtMs+DESCRIBED_HANDOFF_MS)){this.save();return;}
  if(this.agentLane) {
   // On an agent's machine its described session files are its lane once a response is recognized there.
   // A machine the process lane holds moves to them now, once; this response is at the cut and is not
   // minted, and after the move only a response that began at or after the cut is (records carry their
   // own time, so the cut is by time). A claim that cannot be read mints nothing.
   const rec=this.agentLane.record();
   if(rec==='unreadable'){this.save();return;}
   if(rec===null?!this.agentLane.claim():rec.lane==='process'){this.agentLane.moveHere();this.save();return;}
   if(rec!==null&&rec.cutMs!==null&&r.start<rec.cutMs){this.save();return;}
  }
  const claimKeys=[...responseClaimKeys(r.provider??null,r.responseId??null,[]),'d:'+id];
  const markers=turnLineageMarkers([],r.cwd??null);
  if(!this.ledger().claim(claimKeys,{turn_id:turnId,at:r.end,provider:r.provider??null,files:r.files??[],dirs:markers.dirs})){this.save();return;}
  const usage=modelUsage(r.model?[r.model]:[],r.input??null,r.output??null);
  this.enqueue({actionType:'agent_tool_orchestration',description:`${p.program} — ${r.calls.length} tool call(s)`,metadata:{tool:'provian:transcript',source:'transcript',harness:p.program,program:p.program,turn_id:turnId,capture_unit:'model_response',tool_count:r.calls.length,tool_names:[...new Set(r.names)].slice(0,50),...(usage?{model_usage:usage}:{})},input_origins:r.origins,...(r.output_digests?{output_digests:r.output_digests}:{}),windowStart:r.start,windowEnd:Math.max(r.end,r.start+1),occurredAtMs:r.end,identityDecided:true,idempotencyKey:id});
  this.ledger().settle(turnId);
  this.registry.captured(p.program,'transcript',this.now());this.lastCapture=this.now();
 }
 private enqueue(pe:PluginPE):void{const key=pe.idempotencyKey!;if(this.state.pending[key])return;this.state.pending[key]=pe;this.save();this.queue.push(pe);}
 captureHealth(){const result={harnesses:this.harnesses,cursorTotal:Object.keys(this.state.sources).length,lastVerdictAtMs:this.lastPoll,lastVerdict:(this.broken.size?'unknown':this.lastCapture?'capturing':'idle') as 'capturing'|'idle'|'unknown',lastCaptureAtMs:this.lastCapture,sqliteReadable:sqliteAvailability().available,recordsConsumedInWindow:this.records,toolCallsRecognizedInWindow:this.calls,formatBrokenPrograms:[...this.broken],refusedNotLive:this.refused,waitingForProcessTable:Object.values(this.state.responses).filter(r=>r.waiting).length+Object.keys(this.state.heldSpends??{}).length,processTableUnreadable:this.tableUnreadable};this.records=0;this.calls=0;this.refused={};this.tableUnreadable=0;return result;}
}
