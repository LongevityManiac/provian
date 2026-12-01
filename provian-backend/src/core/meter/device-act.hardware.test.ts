import { deviceActToAccrualParams, type DeviceBatchLane } from './device-act';
import type { ActRecord } from './meter-wire';
import type { DeviceDocument } from '../../routes/middleware/device-auth';
describe('tool intake by owner',()=>{
 const lane=(owner:string)=>({device:{owner_type:owner,device_id:'fixture'} as DeviceDocument,bodyBound:true,signatureAuthenticated:true,attestationTier:'software',ownerId:'fixture',receivedAtMs:Date.now(),lineage:null,lineageTouched:false} as DeviceBatchLane);
 const act=(action_type:string)=>({action_type,pe_id:'fixture',timestamp:Date.now(),device_id:'fixture',prev_hash:'genesis',pricing:{metadata:{source:'transcript',tool:'provian:transcript',tool_count:1,api_count:1}},pe_hash:'sha256:'+'a'.repeat(64)} as unknown as ActRecord);
 it('human devices reject the API-call and Link-spend lanes, including a fabricated body-bound report (RED control for the turn below)',async()=>{
  for(const type of ['agent_api_orchestration','link_spend'])expect(await deviceActToAccrualParams(lane('human'),act(type),'fixture')).toEqual({ok:false,reason:'tool_capture_agents_only'});
 });
 it('a person\'s own tool-calling model response passes the owner gate on their registered computer',async()=>{
  const result=await deviceActToAccrualParams(lane('human'),act('agent_tool_orchestration'),'fixture');
  expect(result).not.toEqual({ok:false,reason:'tool_capture_agents_only'});
 });
 it('RED control: the same agent tool observation passes that owner gate',async()=>{
  const result=await deviceActToAccrualParams(lane('agent'),act('agent_tool_orchestration'),'fixture');
  expect(result).not.toEqual({ok:false,reason:'tool_capture_agents_only'});
 });
});

describe('model usage carried to the batch record', () => {
  const lane = { device: { owner_type: 'human', device_id: 'fixture' } as DeviceDocument, bodyBound: true, signatureAuthenticated: true, attestationTier: 'software', ownerId: 'fixture', receivedAtMs: Date.now(), lineage: null, lineageTouched: false } as DeviceBatchLane;
  const act = (model_usage: unknown) => ({ action_type: 'agent_tool_orchestration', pe_id: 'fixture', timestamp: Date.now(), device_id: 'fixture', prev_hash: 'genesis',
    pricing: { metadata: { source: 'transcript', tool: 'provian:transcript', tool_count: 1, model_usage } }, pe_hash: 'sha256:' + 'a'.repeat(64) } as unknown as ActRecord);
  it('a well-formed model_usage rides the mapping; RED: a malformed one is dropped, never stored', async () => {
    const good = await deviceActToAccrualParams(lane, act({ models: ['claude-opus-5-5'], input_tokens: 10, output_tokens: 2 }), 'fixture');
    const bad = await deviceActToAccrualParams(lane, act({ models: ['has spaces'], input_tokens: -1, output_tokens: 2 }), 'fixture');
    // The owner gate and lane checks pass first; either way the model usage never decides admission.
    if (good.ok) expect(good.modelUsage).toEqual({ models: ['claude-opus-5-5'], input_tokens: 10, output_tokens: 2 });
    if (bad.ok) expect(bad.modelUsage).toBeUndefined();
    expect(good.ok).toBe(true); expect(bad.ok).toBe(true);
  });
});
