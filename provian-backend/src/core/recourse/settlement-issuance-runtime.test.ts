import { Interface } from 'ethers';
import { issuanceBatchFixture } from './__test-helpers__/issuance-batch-fixture';
import { a,h,old,pointer } from './__test-helpers__/membership-receipt-fixture';
import { preparePrivateIssuanceExecution, preparePrivateIssuanceProbe, issuancePayeeHold, IssuanceRecipientWithheld, ADDRESS_BINDING_PENDING, MEMBERSHIP_TRANSITION_PENDING, UNKNOWN_ADDRESS_BINDING } from './settlement-issuance-runtime';
import { currentProtocolDeployment } from '../protocol/runtime';
import { resolveHistoricalProtocolDeployment } from '../protocol/pointer';
import { createRecourseChainPort } from './chain-ledger';
import { breakDeploymentChain } from './break-deployment-queue';
import { readMembershipWiring } from './membership-wiring';
import { readRecoursePoolState } from './pool-state';
import { readPrivateCalendarRules } from './private-calendar-rules';
import { reconcileCurrentPrivateMembership } from './membership-preparation';
import { reconcileAddressIssuance,reconcilePrivateIssuanceSuccession } from './private-issuance-succession';
import { configuredIdentityAttestor,assertIdentityAttestation } from './identity-attestor';
import { PRIVATE_ISSUANCE_ADDRESSES as A,PRIVATE_ISSUANCE_BATCHES as B } from './issuance-lock';
import { PRIVATE_MEMBERSHIP_COLLECTIONS as C, type PrivateMembershipAccount } from './private-membership-reservation';
import { RECOURSE_COLLECTIONS as R } from './ownership';
import { SETTLEMENT_BATCHES_COLLECTION as P } from '../pvt/settlement/durable-settlement-store';
import { KERNEL_OBSERVATION_ABI } from '../pvt/settlement/settlement-chain-adapter';
import { RECOURSE_POOL_ABI } from './pool-abi';
import { joinPrivateMembership, type PrivateCalendarRules } from './private-membership-calendar';
import { seedMembershipJournal } from './__test-helpers__/membership-journal-fixture';
import { MEMBER_SETTLEMENT_ABI } from './issuance-ticket';
import { utcCalendarMonth } from './calendar-month';
jest.mock('../onchain/rpc-provider',()=>({getOperatorBoundRpcLegs:jest.fn()}));
jest.mock('../protocol/runtime',()=>({currentProtocolDeployment:jest.fn()}));
jest.mock('../protocol/pointer',()=>({resolveHistoricalProtocolDeployment:jest.fn()}));
jest.mock('./chain-ledger',()=>({createRecourseChainPort:jest.fn()}));
jest.mock('./break-deployment-queue',()=>({breakDeploymentChain:jest.fn()}));
jest.mock('./membership-wiring',()=>({readMembershipWiring:jest.fn()}));
jest.mock('./pool-state',()=>({readRecoursePoolState:jest.fn()}));
jest.mock('./private-calendar-rules',()=>({readPrivateCalendarRules:jest.fn()}));
jest.mock('./membership-preparation',()=>({reconcileCurrentPrivateMembership:jest.fn()}));
jest.mock('./private-issuance-succession',()=>({reconcileAddressIssuance:jest.fn(),reconcilePrivateIssuanceSuccession:jest.fn()}));
jest.mock('./identity-attestor',()=>({configuredIdentityAttestor:jest.fn(),assertIdentityAttestation:jest.fn()}));
jest.mock('../protocol/pointer-pin.generated',()=>({PROTOCOL_POINTER_PIN:{address:'0x0000000000000000000000000000000000000001',runtimeHash:require('ethers').keccak256('0x6000')}}));
const gas=a(901),attestor=a(900),timestamp=1700000000,month=utcCalendarMonth(timestamp);
const rules:PrivateCalendarRules=()=>({ruleHash:h(9),rule:{schema:'provian-recourse-membership/v1',chainId:8453,pointer,firstMonth:0,participationBurnAtomic:'100',noEarningsContributionAtomic:'100',earningsBps:100}});
function setup(member=false){
 const s=issuanceBatchFixture();
 const state={timestamp,headTime:undefined as number|undefined,revision:1n,manifest:h(800),consentNonce:'0',unknownBinding:false,signatureValid:true};
 const deployment=()=>({pointer,revision:state.revision,manifestHash:state.manifest,blockHash:h(99),addresses:{kernel:old[0],recoursePool:old[8],settlement:old[9]}});
 (currentProtocolDeployment as jest.Mock).mockImplementation(async()=>({...deployment(),blockHash:state.headTime===undefined?h(99):h(100)}));
 (resolveHistoricalProtocolDeployment as jest.Mock).mockImplementation(async()=>deployment());
 (createRecourseChainPort as jest.Mock).mockReturnValue({finalizedBlock:async()=>99,blockHash:async()=>h(99)});
 (readMembershipWiring as jest.Mock).mockResolvedValue({identityAttestor:attestor,gasPayer:gas,pin:{blockHash:h(99),requireCanonical:true}});
 (readPrivateCalendarRules as jest.Mock).mockResolvedValue(rules);
 (reconcileCurrentPrivateMembership as jest.Mock).mockResolvedValue(undefined);
 (reconcileAddressIssuance as jest.Mock).mockResolvedValue(undefined);
 (reconcilePrivateIssuanceSuccession as jest.Mock).mockResolvedValue('current');
 (readRecoursePoolState as jest.Mock).mockImplementation(async()=>({currentAddress:a(3),signedRuleHash:h(9),consentNonce:state.consentNonce,addressConsent:member}));
 const kernel=new Interface(KERNEL_OBSERVATION_ABI);
 const agree=jest.fn(async(method:string,params:readonly unknown[])=>{
  if(method==='eth_getBlockByHash'||method==='eth_getBlockByNumber'){
   const head=params[0]===h(100)||params[0]==='0x64';
   return {hash:h(head?100:99),number:head?'0x64':'0x63',timestamp:'0x'+(head?state.headTime!:state.timestamp).toString(16)};
  }
  if(method==='eth_call'){
   const call=params[0] as {to:string;data:string};
   if(call.to===old[0])return kernel.encodeFunctionResult('getEpochPolicy',[[true,1,0,1,10n**18n,1000,1000,a(10),a(11),50,[a(12),h(1),1],[a(13),h(1),1],h(601)]]);
   const parsed=RECOURSE_POOL_ABI.parseTransaction({data:call.data})!;
   if(parsed.name==='poolHistoryReady')return RECOURSE_POOL_ABI.encodeFunctionResult('poolHistoryReady',[true]);
   if(parsed.name==='monthlyRule')return RECOURSE_POOL_ABI.encodeFunctionResult('monthlyRule',[[0,100,100,100,h(9)]]);
   if(parsed.name==='ownerOf')return RECOURSE_POOL_ABI.encodeFunctionResult('ownerOf',[String(parsed.args[0]).toLowerCase()===a(3)?h(3):state.unknownBinding?h(4):h(0)]);
  }
  throw Error('unexpected call');
 });
 (breakDeploymentChain as jest.Mock).mockReturnValue({deployment:async()=>deployment(),agree});
 const sign=jest.fn(async(message:Uint8Array)=>{
  expect(message).toBeInstanceOf(Uint8Array);expect(message).toHaveLength(32);
  const id=s.fake.store.get(`${P}/${h(600)}`)?.membership_issuance_id;
  expect(typeof id).toBe('string');expect(s.fake.store.get(`${B}/${id}`)?.status).toBe('reserved');
  for(const address of [a(3),a(4)])expect(s.fake.store.get(`${A}/${address}`)?.batchId).toBe(id);
  return '0x1234';
 });
 (configuredIdentityAttestor as jest.Mock).mockReturnValue({address:attestor,signBytes:sign});
 (assertIdentityAttestation as jest.Mock).mockImplementation(async()=>{if(!state.signatureValid)throw Error('invalid attestation');});
 if(member){
  const account:PrivateMembershipAccount=seedMembershipJournal(s.fake.store,{ownerIdentity:h(500),version:0,episode:joinPrivateMembership(null,month,rules),checkpoint:{pool:old[8],block:99,blockHash:h(99)},pendingReservation:null,needsScan:false},{chainId:'8453',kernel:old[0],pool:old[8],block:98,blockHash:h(98),logIndex:1,timestamp:timestamp-1});
  s.fake.store.set(`${C.owners}/${h(500)}`,{...account});s.fake.store.set(`${R.identities}/${h(3)}`,{identity:h(3),ownerIdentity:h(500),recoveryGeneration:0});
 }
 return {...s,state,sign,agree};
}
beforeEach(()=>jest.resetAllMocks());
test('a reverting probe needs no parent reservation and creates no reusable signature or financial lock',async()=>{
 const s=setup(true);s.fake.store.delete(`${P}/${h(600)}`);
 const before=new Map(s.fake.store);
 const probe=await preparePrivateIssuanceProbe(s.db,s.parent,gas,{});
 const decoded=MEMBER_SETTLEMENT_ABI.decodeFunctionData('probeMemberBatch',probe.data);
 expect(decoded[0]).toBe(s.parent.calldata);expect(decoded[2].map((t:{protectedMember:boolean})=>t.protectedMember)).toEqual([true,false]);
 expect(s.sign).not.toHaveBeenCalled();expect(s.fake.store).toEqual(before);
});
test('all classifications and parent link persist before raw-byte signing; restart reuses exact outer bytes',async()=>{
 const s=setup(true),record=await preparePrivateIssuanceExecution(s.db,s.parent,gas,{});
 expect(record.status).toBe('signed');expect(record.batch.tickets.map(t=>[t.protectedMember,t.contribution])).toEqual([[true,'1'],[false,'0']]);
 expect(MEMBER_SETTLEMENT_ABI.decodeFunctionData('settleMemberBatch',record.calldata!)[0]).toBe(s.parent.calldata);
 expect(s.fake.store.get(`${P}/${h(600)}`)?.calldata).toBe(s.parent.calldata);
 expect((await preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).calldata).toBe(record.calldata);expect(s.sign).toHaveBeenCalledTimes(1);
 expect(assertIdentityAttestation).toHaveBeenCalledTimes(2);expect(reconcilePrivateIssuanceSuccession).toHaveBeenCalledWith(s.db,record.batch.id);
});
test('pointer revision or calendar rollover during signing retains locks and refuses to retain an obsolete signature',async()=>{
 for(const change of ['revision','month']){const s=setup();s.sign.mockImplementationOnce(async()=>{if(change==='revision')s.state.revision=2n;else s.state.timestamp+=40*86400;return '0x1234';});
 await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow('stale');
 const id=s.fake.store.get(`${P}/${h(600)}`)?.membership_issuance_id;expect(s.fake.store.get(`${B}/${id}`)).toMatchObject({status:'reserved',signature:null});expect(s.fake.store.get(`${A}/${a(4)}`)?.batchId).toBe(id);}
});
test('public binding with no private owner cannot be signed as an unregistered zero-contribution recipient',async()=>{
 const s=setup();s.state.unknownBinding=true;await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow('unknown_binding');expect(s.sign).not.toHaveBeenCalled();expect(s.fake.store.has(`${B}/${s.batch.id}`)).toBe(false);
});
test('changed consent or invalid attestor refuses retry without replacing retained signed bytes',async()=>{
 const s=setup(),r=await preparePrivateIssuanceExecution(s.db,s.parent,gas,{});s.state.consentNonce='1';
 await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow('recourse_membership_transition_pending');s.state.consentNonce='0';s.state.signatureValid=false;
 await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow('invalid attestation');expect(s.fake.store.get(`${B}/${r.batch.id}`)?.calldata).toBe(r.calldata);expect(s.sign).toHaveBeenCalledTimes(1);
});
test('missing coordinator referenced by a parent fails before signing or recreating classifications',async()=>{
 const s=setup(),r=await preparePrivateIssuanceExecution(s.db,s.parent,gas,{});s.fake.store.delete(`${B}/${r.batch.id}`);
 await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow('parent');expect(s.sign).toHaveBeenCalledTimes(1);
});

test('unavailable authority or missing public consent refuses before any private reservation',async()=>{
 for(const mismatch of ['authority','consent']){const s=setup(true);
 if(mismatch==='authority')(configuredIdentityAttestor as jest.Mock).mockReturnValue({address:a(999),signBytes:s.sign});
 else(readRecoursePoolState as jest.Mock).mockResolvedValue({currentAddress:a(3),signedRuleHash:h(9),consentNonce:'0',addressConsent:false});
 await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow(mismatch==='authority'?'attestor':'recourse_membership_transition_pending');
 expect(s.sign).not.toHaveBeenCalled();expect(s.fake.store.get(`${P}/${h(600)}`)?.membership_issuance_id).toBeUndefined();}
});

test('parent retirement during signing, verification or signed retry never retains or returns executable bytes',async()=>{
 for(const phase of ['sign','verify','retry']){
  const s=setup();
  const retire=()=>s.fake.store.set(`${P}/${h(600)}`,{...s.fake.store.get(`${P}/${h(600)}`)!,status:'dead'});
  if(phase==='sign')s.sign.mockImplementationOnce(async()=>{retire();return '0x1234';});
  if(phase==='verify')(assertIdentityAttestation as jest.Mock).mockImplementationOnce(async()=>retire());
  if(phase==='retry'){await preparePrivateIssuanceExecution(s.db,s.parent,gas,{});retire();}
  await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow(phase==='verify'?'parent':'reservation');
  const id=s.fake.store.get(`${P}/${h(600)}`)?.membership_issuance_id;
  expect(s.fake.store.get(`${B}/${id}`)?.status).toBe(phase==='retry'?'signed':'reserved');
 }
});

describe('a recipient whose owner has a membership change open',()=>{
 const open=(s:ReturnType<typeof setup>)=>s.fake.store.set(`${R.owners}/${h(500)}`,{ownerIdentity:h(500),membershipTransition:h(77)});
 test('RED: the reverting probe reports it as a withheld recipient, for a member and a non-member owner alike',async()=>{
  for(const member of [false,true]){
   const s=setup(member);open(s);const before=new Map(s.fake.store);
   const refusal=await preparePrivateIssuanceProbe(s.db,s.parent,gas,{}).catch((error:unknown)=>error);
   expect(refusal).toBeInstanceOf(IssuanceRecipientWithheld);expect((refusal as IssuanceRecipientWithheld).reason).toBe(MEMBERSHIP_TRANSITION_PENDING);
   expect(s.sign).not.toHaveBeenCalled();expect(s.fake.store).toEqual(before);
  }
 });
 test('RED: execution refuses the same way before anything is reserved or signed',async()=>{
  const s=setup();open(s);
  await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toBeInstanceOf(IssuanceRecipientWithheld);
  expect(s.sign).not.toHaveBeenCalled();expect(s.fake.store.get(`${P}/${h(600)}`)?.membership_issuance_id).toBeUndefined();expect(s.fake.store.has(`${B}/${s.batch.id}`)).toBe(false);
 });
 test('control: with no change open the same batch probes and reserves',async()=>{
  const s=setup();await expect(preparePrivateIssuanceProbe(s.db,s.parent,gas,{})).resolves.toMatchObject({target:old[9]});
  expect((await preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).status).toBe('signed');
 });
 test('the payee hold names only an address whose owner still has the change open after reconciliation',async()=>{
  const s=setup();
  // An address no owner registered, and a registered owner with nothing open: never withheld, never reconciled.
  expect(await issuancePayeeHold(s.db,a(4))).toBeNull();expect(await issuancePayeeHold(s.db,a(3))).toBeNull();
  expect(reconcileCurrentPrivateMembership).not.toHaveBeenCalled();
  // Open and still open after the chain was consulted: withheld.
  open(s);expect(await issuancePayeeHold(s.db,a(3).toUpperCase().replace('0X','0x'))).toBe(MEMBERSHIP_TRANSITION_PENDING);
  expect(reconcileCurrentPrivateMembership).toHaveBeenCalledWith(s.db,h(500));
  // The change had in fact completed on chain: reconciliation records it and the payee is paid.
  (reconcileCurrentPrivateMembership as jest.Mock).mockImplementationOnce(async()=>{s.fake.store.set(`${R.owners}/${h(500)}`,{ownerIdentity:h(500),membershipTransition:null});});
  expect(await issuancePayeeHold(s.db,a(3))).toBeNull();
  // Reconciliation cannot finish: the payee stays withheld, nothing is thrown at the run.
  open(s);(reconcileCurrentPrivateMembership as jest.Mock).mockRejectedValueOnce(Error('rpc unavailable'));
  expect(await issuancePayeeHold(s.db,a(3))).toBe(MEMBERSHIP_TRANSITION_PENDING);
 });
});

test.each([['pending', 1], ['confirmed', 10_000]] as const)(
 'RED: a %s binding at block %i withholds only its recipient until the binding is confirmed and finalized', async (status, boundBlock) => {
  const s=setup(), key=`${R.addresses}/${a(3)}`;
  s.fake.store.set(key,{...s.fake.store.get(key)!,chainBindingStatus:status,boundBlock});
  expect(await issuancePayeeHold(s.db,a(3),async()=>100)).toBe(ADDRESS_BINDING_PENDING);
  expect(await issuancePayeeHold(s.db,a(4),async()=>100)).toBeNull();
  const refusal=await preparePrivateIssuanceProbe(s.db,s.parent,gas,{}).catch((error:unknown)=>error);
  expect(refusal).toBeInstanceOf(IssuanceRecipientWithheld);
  expect(refusal).toMatchObject({reason:ADDRESS_BINDING_PENDING});
  expect(s.sign).not.toHaveBeenCalled();
  expect(reconcileCurrentPrivateMembership).not.toHaveBeenCalled();
  expect(s.fake.store.get(`${P}/${h(600)}`)?.membership_issuance_id).toBeUndefined();
  s.fake.store.set(key,{...s.fake.store.get(key)!,chainBindingStatus:'confirmed',boundBlock:1});
  expect(await issuancePayeeHold(s.db,a(3),async()=>100)).toBeNull();
  await expect(preparePrivateIssuanceProbe(s.db,s.parent,gas,{})).resolves.toMatchObject({target:old[9]});
});

test('C-1: an unsigned on-chain binding or divergent current address withholds only that payee', async () => {
  const s = setup();
  s.state.unknownBinding = true;
  expect(await issuancePayeeHold(s.db, a(4), async () => 100)).toBe(UNKNOWN_ADDRESS_BINDING);
  expect(await issuancePayeeHold(s.db, a(3), async () => 100)).toBeNull();
  const probeRefusal = await preparePrivateIssuanceProbe(s.db, s.parent, gas, {}).catch((e: unknown) => e);
  expect(probeRefusal).toBeInstanceOf(IssuanceRecipientWithheld);
  expect((probeRefusal as IssuanceRecipientWithheld).reason).toBe(UNKNOWN_ADDRESS_BINDING);
  expect(s.sign).not.toHaveBeenCalled();

  s.state.unknownBinding = false;
  (readRecoursePoolState as jest.Mock).mockResolvedValue({ currentAddress: a(99), signedRuleHash: h(9), consentNonce: '0', addressConsent: false });
  expect(await issuancePayeeHold(s.db, a(3), async () => 100)).toBe(UNKNOWN_ADDRESS_BINDING);
  expect(await issuancePayeeHold(s.db, a(4), async () => 100)).toBeNull();
  const hijackedRefusal = await preparePrivateIssuanceExecution(s.db, s.parent, gas, {}).catch((e: unknown) => e);
  expect(hijackedRefusal).toBeInstanceOf(IssuanceRecipientWithheld);
  expect((hijackedRefusal as IssuanceRecipientWithheld).reason).toBe(UNKNOWN_ADDRESS_BINDING);
  expect(s.sign).not.toHaveBeenCalled();
});

test.each(['2027-01-01','2027-02-01'])('new issuance waits before reservation at %s UTC and signs once after finality', async date => {
  const s=setup();
  const midnight=Date.parse(date+'T00:00:00Z')/1000;
  s.state.timestamp=midnight-1;
  s.state.headTime=midnight+88;
  const before=new Map(s.fake.store);
  await expect(preparePrivateIssuanceProbe(s.db,s.parent,gas,{})).rejects.toThrow('settlement_month_pending');
  await expect(preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).rejects.toThrow('settlement_month_pending');
  expect(s.fake.store).toEqual(before);
  expect(s.sign).not.toHaveBeenCalled();
  s.state.timestamp=midnight;
  await expect(preparePrivateIssuanceProbe(s.db,s.parent,gas,{})).resolves.toHaveProperty('data');
  const first=await preparePrivateIssuanceExecution(s.db,s.parent,gas,{});
  expect(first.batch.context.month).toBe(String(utcCalendarMonth(midnight)));
  expect((await preparePrivateIssuanceExecution(s.db,s.parent,gas,{})).calldata).toBe(first.calldata);
  expect(s.sign).toHaveBeenCalledTimes(1);
});

test('armed scheduled and on-demand entry points defer before the first inlet or lease',async()=>{
  const {runSettlement,ARMING_TOKEN}=await import('../pvt/settlement/operator-runtime');
  const env={PVT9_SETTLEMENT_ARMED:ARMING_TOKEN,BASE_RPC_URL:'https://example.invalid',
    PVT9_SETTLEMENT_MINTER_KEY:'unusable',PVT9_SETTLEMENT_APPROVER_KEY:'unusable'};
  const s=setup();
  s.state.timestamp=1798761599;
  s.state.headTime=1798761601;
  const collection=jest.fn(()=>{throw Error('no inlet or reservation expected');});
  const db={collection} as unknown as Parameters<typeof runSettlement>[0]['db'];
  for(const scope of [{lane:'standard'},{lane:'genesis'},{lane:'both'},{payee:{address:a(3),requestId:'po_test'}}] as const){
    await expect(runSettlement({env,db,...scope})).rejects.toThrow('settlement_month_pending');
  }
  expect(collection).not.toHaveBeenCalled();
  expect(s.sign).not.toHaveBeenCalled();
});

test('a changed publication or inconsistent head never becomes a month wait',async()=>{
  const s=setup();
  s.state.headTime=timestamp-1;
  await expect(preparePrivateIssuanceProbe(s.db,s.parent,gas,{})).rejects.toThrow('execution_block');
  s.state.headTime=timestamp+40*86400;
  (currentProtocolDeployment as jest.Mock).mockResolvedValueOnce({manifestHash:h(801)});
  await expect(preparePrivateIssuanceProbe(s.db,s.parent,gas,{})).rejects.toThrow('publication_pending');
  expect(s.sign).not.toHaveBeenCalled();
});
