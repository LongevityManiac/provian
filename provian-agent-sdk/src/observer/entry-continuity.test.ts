import { afterEach, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { once } from 'events';
import { generateKeyPairSync, sign } from 'crypto';
import { spawn } from '../quiet-child';
import type { ProvianObserver } from './ProvianObserver';
import { bindEntry, findEntry, measureEntry, releaseBytes } from './entry-continuity';
import { configureProgram, programWitnessPath, readPrograms } from './program-witness';
import { TranscriptPlugin } from './plugins/transcript/TranscriptPlugin';
import { ProviderSessionPlugin } from './plugins/transcript/ProviderSessionPlugin';
import { discoverCandidates, witnessHealth } from '../scripts/witness-health';
import { defaultProcessLister, processesFromTable, type RunningProcess } from './running-programs';
import { sharedProcessTable, stopSharedProcessTable } from './process-table';

const delay = (n=16) => new Promise(resolve=>setTimeout(resolve,n));
const observer = { log:()=>{}, observerDeviceWitness:()=>null } as unknown as ProvianObserver;
const homes:string[]=[];
const children:ReturnType<typeof spawn>[]=[];
afterEach(async()=>{
  stopSharedProcessTable();
  for(const child of children.splice(0)) if(child.exitCode===null && !child.signalCode) {
    const ended=once(child,'exit'); child.kill(); await ended;
  }
  for(const h of homes.splice(0)) fs.rmSync(h,{recursive:true,force:true});
});
function setup() {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'entry-proof-')));
  homes.push(home);
  const root=path.join(home,'.newcompass');
  fs.mkdirSync(root);
  const file=path.join(root,'events.jsonl');
  const registry=programWitnessPath(home);
  const session={root,suffix:'.jsonl',maxDepth:1,timestamp:'timestamp',providerRecords:true,rules:[]};
  const describe=(script:string)=>({program:'newcompass',processNames:['node'],scriptPaths:[script],lane:'transcript',session});
  return {home,root,file,registry,describe};
}
// A real, uncatalogued child writes only to the isolated test store. No
// credentials, daemon registration, external model, relay or real PE store.
const source=String.raw`
const fs=require('fs');
require('readline').createInterface({input:process.stdin}).on('line',line=>{
  fs.appendFileSync(process.argv[2],JSON.stringify({...JSON.parse(line),timestamp:Date.now()})+'\n');
  console.log('written');
});
console.log('ready');`;
async function launch(file:string,layout:string,revision:string) {
  const script=path.join(path.dirname(path.dirname(file)),layout,'runner.cjs');
  fs.mkdirSync(path.dirname(script),{recursive:true});
  fs.writeFileSync(script,source+'\n// '+revision);
  const proc=spawn(process.execPath,[script,file],{stdio:'pipe',env:{}});
  children.push(proc);
  await once(proc.stdout!,'data');
  let rows:readonly RunningProcess[]|null;
  if(process.platform==='darwin'||process.platform==='win32'){
    const snapshot=await sharedProcessTable(process.platform)!.read();
    rows=processesFromTable(snapshot!,process.platform);
  } else {
    await delay(1050);
    rows=defaultProcessLister()();
  }
  const row=rows!.find(r=>r.pid===proc.pid)!;
  expect(row?.realExe).toBeTruthy();
  const m=measureEntry(row);
  expect(m.resolved).toBe(script);
  async function append(record:object) {
    await delay();
    const done=once(proc.stdout!,'data');
    proc.stdin!.write(JSON.stringify(record)+'\n');await done;await delay();
  }
  async function stop(){const done=once(proc,'exit');proc.stdin!.end();await done;}
  return {row,script,m,append,stop};
}
const message=(id:string)=>({type:'message',role:'assistant',id:'msg_'+id,
  content:[{type:'tool_use',id:'toolu_'+id,name:'Read',input:{}}]});
const chat=(id:string)=>({id:'chatcmpl-'+id,object:'chat.completion',choices:[{finish_reason:'tool_calls',message:{
  role:'assistant',tool_calls:[{id:'call_'+id,type:'function',function:{name:'Read',arguments:'{}'}}]}}]});
async function scan(plugin:TranscriptPlugin,count:number){
  await plugin.rescan();await delay();await plugin.rescan();
  const out=plugin.drainPEs();expect(out).toHaveLength(count);
  for(const pe of out){expect(pe.metadata?.program).toBe('newcompass');plugin.onCommitted(pe,'submitted');}
}
it('discovers a new store only as a hint, verifies an enrolled writer, changes provider framing and moves without a second claim',async()=>{
  const {home,file,root,registry,describe}=setup();
  const a=await launch(file,'npm','first');
  const automatic=new ProviderSessionPlugin({home,roots:()=>[root],processes:()=>[a.row],tableStores:()=>[],agentHostDir:null});
  await automatic.init(observer);await automatic.start();
  await a.append(message('old'));
  await automatic.stop();
  const fresh=new ProviderSessionPlugin({home,roots:()=>[root],processes:()=>[a.row],tableStores:()=>[],agentHostDir:null});
  await fresh.init(observer);await fresh.start();
  await a.append(message('hint'));await fresh.rescan();await fresh.rescan();
  expect(fresh.drainPEs()).toHaveLength(0);await fresh.stop();
  expect(await discoverCandidates(home,Date.now(),[root])).toMatchObject([{store_hint:'newcompass',trusted:false}]);
  const raw=describe(a.script);
  expect(()=>configureProgram(raw,registry)).toThrow(/independently/);
  expect(()=>bindEntry(a.row,root,['d'.repeat(64)])).toThrow();
  const binding=bindEntry(a.row,root,[a.m.measurement]);
  expect(()=>configureProgram({...raw,binding},registry)).toThrow();
  expect(()=>configureProgram({...raw,processNames:['different']},registry,Date.now(),binding)).toThrow();
  expect(()=>measureEntry({...a.row,exactArgv:undefined,argv:[process.execPath,'-e',a.script]})).toThrow();
  configureProgram(raw,registry,Date.now(),binding);
  let row=a.row;
  const plugin=new TranscriptPlugin({home,processes:()=>[row]});
  await plugin.init(observer);await plugin.start();
  await scan(plugin,0);
  await a.append(message('one'));await scan(plugin,1);
  expect(readPrograms(registry)[0].readyAtMs).toBeTruthy();
  await a.append(message('one'));await scan(plugin,0);
  await a.stop();
  const b=await launch(file,'git install','first');row=b.row;
  await b.append(chat('two'));await scan(plugin,1);
  await b.stop();
  const c=await launch(file,'else','unsigned');row=c.row;
  await c.append(message('three'));await scan(plugin,0);
  expect(witnessHealth(home)[0].reason).toBe('program_not_running');
  configureProgram(describe(c.script),registry,Date.now(),bindEntry(c.row,root,[c.m.measurement]));
  await scan(plugin,0);
  await c.append(message('three'));await scan(plugin,0);
  await c.append(message('fresh'));await scan(plugin,1);
  expect(witnessHealth(home)[0].state).toBe('observed');
  await plugin.stop();
},30000);

it('advances changed bytes via one existing publisher pin. Rejects unrelated, corrupt and rolled-back evidence across restart',async()=>{
  const {home,file,root,registry,describe}=setup();
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const pin={product:'vendor.compass',key:publicKey.export({format:'der',type:'spki'}).toString('hex')};
  function publish(p:Awaited<ReturnType<typeof launch>>,sequence:number,product=pin.product){
    const signature=sign(null,releaseBytes(product,sequence,p.m.measurement),privateKey).toString('hex');
    fs.writeFileSync(p.script+'.provian-release.json',JSON.stringify({sequence,signature}));
  }
  const first=await launch(file,'installed','one');
  await first.append(message('seed'));publish(first,1);
  const initial=bindEntry(first.row,root,[first.m.measurement],Date.now(),pin);
  configureProgram(describe(first.script),registry,Date.now(),initial);
  await first.stop();
  const next=await launch(file,'upgraded','two');
  expect(first.m.measurement).not.toBe(next.m.measurement);
  expect(findEntry(initial,[next.row],()=>true)).toBeNull();
  publish(next,2,'vendor.other');expect(findEntry(initial,[next.row],()=>true)).toBeNull();
  publish(next,1);expect(findEntry(initial,[next.row],()=>true)).toBeNull();
  publish(next,2);expect(findEntry(initial,[next.row],()=>false)).toBeNull();
  const plugin=new TranscriptPlugin({home,processes:()=>[next.row]});
  await plugin.init(observer);await plugin.start();
  await next.append(chat('upgrade'));await scan(plugin,1);
  await plugin.stop();await next.stop();
  const current=readPrograms(registry)[0].binding!;
  expect(current.publisher?.sequence).toBe(2);
  const old=await launch(file,'restored','one');publish(old,1);
  expect(findEntry(current,[old.row],()=>true)).toBeNull();
  const rebooted=new TranscriptPlugin({home,processes:()=>[old.row]});
  await rebooted.init(observer);await rebooted.start();
  await old.append(message('old'));await scan(rebooted,0);
  await rebooted.stop();
},30000);
it('holds a broken custom store and keeps its alert through parser repair until new work commits',async()=>{
  const {home,file,root,registry,describe}=setup();
  const child=await launch(file,'custom','first');
  const custom=(key:string,id:string)=>({kind:'answer',id,[key]:[{name:'List',id:'tool_'+id,args:{}}]});
  const description=(key:string)=>({...describe(child.script),session:{
    root,suffix:'.jsonl',maxDepth:1,timestamp:'timestamp',responseId:'id',responseParts:key+'.*',
    rules:[{kind:'model_response',where:[{path:'kind',equals:'answer'}]},
      {kind:'tool_call',at:key+'.*',name:'name',id:'id',input:'args'}]
  }});
  const review=(key:string)=>configureProgram(description(key),registry,Date.now(),
    bindEntry(child.row,root,[child.m.measurement]));
  await child.append(custom('parts','seed'));review('parts');
  const plugin=new TranscriptPlugin({home,processes:()=>[child.row]});
  await plugin.init(observer);await plugin.start();
  await child.append(custom('parts','original'));await scan(plugin,1);
  await child.append(custom('components','unknown'));await scan(plugin,0);
  const notice=path.join(home,'.provian','witness-action-required.json');
  expect(JSON.parse(fs.readFileSync(notice,'utf8')).programs).toContain('newcompass');
  expect(witnessHealth(home)[0].state).toBe('format_gap');
  expect(()=>review('wrong')).toThrow();
  review('components');await scan(plugin,0);
  expect(witnessHealth(home)[0].state).toBe('format_gap');
  await child.append(custom('components','repaired'));await plugin.rescan();await plugin.rescan();
  const out=plugin.drainPEs();
  expect(out).toHaveLength(1);
  expect(witnessHealth(home)[0].state).toBe('format_gap');
  plugin.onCommitted(out[0],'submitted');
  expect(witnessHealth(home)[0].state).toBe('observed');
  await scan(plugin,0);
  fs.renameSync(root,root+'-moved');fs.mkdirSync(root);
  await child.append(custom('components','replaced'));await scan(plugin,0);
  expect(witnessHealth(home)[0].state).toBe('format_gap');
  await plugin.stop();
},20000);

it('accepts complete Gemini and Responses envelopes only at the reviewed field and holds an incomplete response',async()=>{
  const {home,file,root,registry,describe}=setup();
  const child=await launch(file,'mixed','first');
  const raw=describe(child.script);
  const proposal={...raw,session:{...raw.session,providerRecords:'payload.answer'}};
  const wrap=(answer:object)=>({payload:{answer}});
  await child.append(wrap(message('seed')));
  configureProgram(proposal,registry,Date.now(),bindEntry(child.row,root,[child.m.measurement]));
  const plugin=new TranscriptPlugin({home,processes:()=>[child.row]});
  await plugin.init(observer);await plugin.start();
  const output=[{type:'function_call',call_id:'call_r',name:'Read',arguments:'{}'}];
  await child.append(wrap({object:'response',id:'resp_1',output,status:'completed'}));await scan(plugin,1);
  await child.append(wrap({responseId:'g1',candidates:[{content:{role:'model',parts:[{functionCall:{name:'List',args:{}}}]}}]}));
  await scan(plugin,1);
  await child.append(wrap({object:'response',id:'resp_2',output,status:'in_progress'}));await scan(plugin,0);
  expect(witnessHealth(home)[0].state).toBe('format_gap');
  await plugin.stop();
},20000);

for (const combined of [true,false]) for (const stopped of [true,false]) it(`a Link request and its result ${combined?'in one record':'in two'}: ${stopped?'RED: neither counts when the bound program is gone at the read':'both count while the bound program runs'}`,async()=>{
  const {home,file,root,registry,describe}=setup();
  const a=await launch(file,'npm','first');
  await a.append(message('old'));
  const seed=describe(a.script);
  const raw={...seed,session:{...seed.session,responseId:'id',rules:[{kind:'model_response',where:[{path:'kind',equals:'bare'}]},{kind:'tool_call',at:'calls.*',id:'id',name:'name',input:'arguments'},{kind:'tool_result',at:'results.*',id:'id',text:'text'}]}};
  configureProgram(raw,registry,Date.now(),bindEntry(a.row,root,[a.m.measurement]));
  let rows:RunningProcess[]=[a.row]; const plugin=new TranscriptPlugin({home,processes:()=>rows});
  await plugin.init(observer);await plugin.start();await delay(30);await plugin.rescan();
  const id='lsrq_1AbCdEfGhIjKlMnOpQrStUv';
  const calls=[{id:'c9',name:'Bash',arguments:{command:'link-cli spend-request retrieve '+id}}];
  const results=[{id:'c9',text:JSON.stringify({id,object:'spend_request',amount:3500,currency:'usd',merchant_name:'Shop',status:'succeeded'})}];
  if(combined)await a.append({kind:'bare',id:'buy',calls,results});else{await a.append({kind:'bare',id:'buy',calls});await a.append({kind:'bare',id:'r2',results});}
  await delay(30);if(stopped)rows=[{pid:1,comm:'init',argv:['init']}];
  const got:string[]=[];for(let i=0;i<3;i++){await plugin.rescan();got.push(...plugin.drainPEs().map(x=>x.actionType));await delay(30);}
  await plugin.stop();expect(got.length).toBe(stopped?0:2);
},20000);
