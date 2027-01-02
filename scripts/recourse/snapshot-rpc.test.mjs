import { test, expect, vi } from 'vitest';
import { snapshotLogRangeRefusal, snapshotRpcPort } from './snapshot-cli.mjs';
import { guardedFetch } from '../../provian-agent-sdk/dist/guarded-fetch.js';
vi.mock('../../provian-agent-sdk/dist/guarded-fetch.js', () => ({ guardedFetch: vi.fn() }));

function stateReply(body) {return {status:200,ok:true,json:async()=>({result:body.method==='eth_chainId'?'0x2105':{number:body.params[0]==='finalized'?'0x30d40':body.params[0],hash:'0x'+'11'.repeat(32),parentHash:'0x'+'22'.repeat(32)}})};}

test('operator HTTP range refusals shrink while quotas and unrelated failures never fan out', () => {
  for (const status of [200, 400, 413]) for (const message of [
    'ranges over 10000 blocks are not supported on free plan',
    'Log response size exceeded', 'too many results', 'query exceeds maximum results',
  ]) expect(snapshotLogRangeRefusal('eth_getLogs', status, { message })).toBe(true);
  for (const [method, status, message] of [
    ['eth_getLogs', 429, 'block range too large'],
    ['eth_getLogs', 400, 'request limit reached'],
    ['eth_getLogs', 200, 'rate limit: reduce block range'],
    ['eth_getLogs', 500, 'internal error'],
    ['eth_call', 400, 'block range too large'],
  ]) expect(snapshotLogRangeRefusal(method, status, { message })).toBe(false);
  expect(snapshotLogRangeRefusal('eth_getLogs', 400, null)).toBe(false);
});

test('quota retries keep the original range and pace each independent operator', async () => {
  vi.useFakeTimers();
  const calls = [], seen = new Map();
  vi.mocked(guardedFetch).mockImplementation(async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.method !== 'eth_getLogs') return stateReply(body);
    const count = seen.get(url) ?? 0;
    seen.set(url, count + 1); calls.push({ url, time: Date.now(), params: body.params });
    return count === 0
      ? { status: 429, ok: false, json: async () => ({ error: { code: 15, message: 'request limit' } }) }
      : { status: 200, ok: true, json: async () => ({ result: [] }) };
  });
  try {
    const port = snapshotRpcPort(['https://mainnet.base.org', 'https://base.drpc.org']);
    const pending = port.logs('0x0000000000000000000000000000000000000001', 1, 100_000);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual([]);
    expect(calls).toHaveLength(6);
    for (const url of seen.keys()) {
      const leg = calls.filter(call => call.url === url);
      expect(leg[2].params).toEqual(leg[0].params);
      expect(leg[2].time - leg[0].time).toBeGreaterThanOrEqual(5000);
      expect(leg[1].time - leg[0].time).toBeGreaterThanOrEqual(1100);
      expect(leg[2].time - leg[1].time).toBeGreaterThanOrEqual(1100);
    }
  } finally { vi.useRealTimers(); vi.mocked(guardedFetch).mockReset(); }
});

test('custody topic filters survive provider range splitting and apply to both operators', async () => {
  vi.useFakeTimers();
  const calls = [], topics = ['0x' + '11'.repeat(32), null, ['0x' + '22'.repeat(32)]];
  vi.mocked(guardedFetch).mockImplementation(async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.method !== 'eth_getLogs') return stateReply(body);
    const filter = body.params[0]; calls.push({ url, filter });
    return filter.fromBlock !== filter.toBlock
      ? { status: 400, ok: false, json: async () => ({ error: { message: 'block range too large' } }) }
      : { status: 200, ok: true, json: async () => ({ result: [] }) };
  });
  try {
    const pending = snapshotRpcPort(['https://mainnet.base.org', 'https://base.drpc.org'])
      .logs('0x0000000000000000000000000000000000000001', 1, 2, topics);
    await vi.runAllTimersAsync();
    expect(await pending).toEqual([]); expect(calls).toHaveLength(6);
    for (const call of calls) expect(call.filter.topics).toEqual(topics);
    expect(new Set(calls.map(call => call.url)).size).toBe(2);
    expect(calls.filter(call => call.filter.fromBlock === call.filter.toBlock)).toHaveLength(4);
  } finally { vi.useRealTimers(); vi.mocked(guardedFetch).mockReset(); }
});

test('a busy log window keeps every row in order across provider splits', async () => {
  vi.useFakeTimers();
  const size = 131072;
  vi.mocked(guardedFetch).mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.method !== 'eth_getLogs') return stateReply(body);
    const {fromBlock, toBlock} = body.params[0];
    if (fromBlock !== toBlock) return {status:400,ok:false,json:async()=>({error:{message:'too many logs'}})};
    const rows = Array.from({length:size / 2}, (_, i) => ({blockNumber:fromBlock, logIndex:i}));
    return {status:200,ok:true,json:async()=>({result:rows})};
  });
  try {
    const port = snapshotRpcPort(['https://mainnet.base.org', 'https://base.drpc.org']);
    const pending = port.logs('0x'+'11'.repeat(20), 1, 2);
    const [rows] = await Promise.all([pending, vi.runAllTimersAsync()]);
    expect(rows).toHaveLength(size);
    expect(rows.at(-1)).toEqual({blockNumber:'0x2',logIndex:size/2-1});
  } finally { vi.useRealTimers(); vi.mocked(guardedFetch).mockReset(); }
});

test('production dRPC endpoint is recognized without counting its aliases as independent operators', () => {
  const drpc = 'https://lb.drpc.live';
  expect(snapshotRpcPort(['https://base-mainnet.g.alchemy.com/v2/test', drpc]).rpcs.map(r => r.operatorId))
    .toEqual(['alchemy', 'drpc']);
  expect(() => snapshotRpcPort(['https://base.drpc.org', drpc])).toThrow('snapshot_independent_operators_required');
  for (const unknown of ['https://lb.drpc.live.example.com', 'https://example.drpc.live']) {
    expect(() => snapshotRpcPort(['https://mainnet.base.org', unknown])).toThrow('snapshot_rpc_operator_unknown');
  }
});

test('explicit transaction absence is returned immediately; missing state and RPC errors still refuse', async () => {
  vi.useFakeTimers();
  try {
    for (const method of ['eth_getTransactionReceipt', 'eth_getTransactionByHash']) {
      vi.mocked(guardedFetch).mockReset().mockResolvedValue({ status: 200, ok: true, json: async () => ({ result: null }) });
      const pending = snapshotRpcPort(['https://mainnet.base.org', 'https://base.drpc.org']).rpcs[0].request(method, ['0x'+'11'.repeat(32)]);
      await vi.runAllTimersAsync(); expect(await pending).toBeNull(); expect(guardedFetch).toHaveBeenCalledTimes(1);
    }
    for (const [method, reply] of [
      ['eth_getTransactionReceipt', {}], ['eth_getTransactionByHash', {}],
      ['eth_getTransactionReceipt', { result: null, error: { code: -32000, message: 'unavailable' } }],
      ...['eth_call', 'eth_getBlockByNumber', 'eth_getTransactionCount', 'eth_getLogs'].map(method => [method, { result: null }]),
    ]) {
      vi.mocked(guardedFetch).mockReset().mockResolvedValue({ status: 200, ok: true, json: async () => reply });
      const pending = snapshotRpcPort(['https://mainnet.base.org', 'https://base.drpc.org']).rpcs[0].request(method, []);
      const refused = expect(pending).rejects.toThrow('snapshot_rpc_unavailable');
      await vi.runAllTimersAsync(); await refused; expect(guardedFetch).toHaveBeenCalledTimes(8);
    }
  } finally { vi.useRealTimers(); vi.mocked(guardedFetch).mockReset(); }
});

test('historical transport matches reordered IDs and retries only failed readonly batch items',async()=>{
 vi.useFakeTimers();
 const calls=[],hash='0x'+'11'.repeat(32),to='0x'+'33'.repeat(20);let failed=false;
 vi.mocked(guardedFetch).mockImplementation(async(url,options)=>{
  const body=JSON.parse(options.body);calls.push({url,body});
  if(!Array.isArray(body))return body.method==='eth_call'
    ?{status:200,ok:true,json:async()=>({result:'0x12'})}:stateReply(body);
  const reply=body.map((row,index)=>{
   if(url==='https://mainnet.base.org'&&!failed&&index===0){failed=true;return {id:row.id,jsonrpc:'2.0',error:{code:429}};}
   return {id:row.id,jsonrpc:'2.0',result:'0x12'};
  }).reverse();return {status:200,ok:true,json:async()=>reply};
 });
 try{
  const port=snapshotRpcPort(['https://mainnet.base.org','https://base.drpc.org']);
  const read=p=>Promise.all(Array.from({length:8},(_,i)=>p.call(to,'0x'+i.toString(16).padStart(2,'0'),hash)));
  const first=port.withHistoricalSnapshot({block:10,blockHash:hash},read);await vi.runAllTimersAsync();expect(await first).toEqual(Array(8).fill('0x12'));
  const batches=calls.filter(x=>Array.isArray(x.body));expect(batches.map(x=>x.body.length).sort((a,b)=>a-b)).toEqual([1,8,8]);
  const firstProvider=batches.filter(x=>x.url==='https://mainnet.base.org');
  expect(firstProvider[1].body).toEqual([firstProvider[0].body[0]]);
  const second=port.withHistoricalSnapshot({block:10,blockHash:hash},read);await vi.runAllTimersAsync();await second;
  expect(calls.filter(x=>Array.isArray(x.body))).toHaveLength(3);
  const fresh=Promise.all([port.call(to,'0x00',hash),port.call(to,'0x00',hash)]);await vi.runAllTimersAsync();await fresh;
  expect(calls.filter(x=>x.body.method==='eth_call')).toHaveLength(4);
 }finally{vi.useRealTimers();vi.mocked(guardedFetch).mockReset();}
});

test('malformed historical batch response refuses immediately without poisoning later scopes',async()=>{
 vi.useFakeTimers();let malformed=true,batches=0;
 const hash='0x'+'11'.repeat(32),to='0x'+'33'.repeat(20);
 vi.mocked(guardedFetch).mockImplementation(async(_url,options)=>{
  const body=JSON.parse(options.body);if(!Array.isArray(body))return stateReply(body);
  batches++;return {status:200,ok:true,json:async()=>malformed?[]:body.map(row=>({jsonrpc:'2.0',id:row.id,result:'0x12'}))};
 });
 try{
  const port=snapshotRpcPort(['https://mainnet.base.org','https://base.drpc.org']);
  const failed=expect(port.withHistoricalSnapshot({block:10,blockHash:hash},p=>p.call(to,'0x00',hash))).rejects.toThrow('response_population');
  await vi.runAllTimersAsync();await failed;expect(batches).toBe(2);
  malformed=false;const retried=port.withHistoricalSnapshot({block:10,blockHash:hash},p=>p.call(to,'0x00',hash));
  await vi.runAllTimersAsync();expect(await retried).toBe('0x12');expect(batches).toBe(4);
 }finally{vi.useRealTimers();vi.mocked(guardedFetch).mockReset();}
});

test('exhausted historical reads identify the failing method without provider text', async () => {
  vi.useFakeTimers();
  const hash = '0x' + '11'.repeat(32);
  vi.mocked(guardedFetch).mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (!Array.isArray(body)) return stateReply(body);
    return { status: 200, ok: true, json: async () => body.map(({ id }) =>
      ({ jsonrpc: '2.0', id, error: { code: -32005, message: 'private' } })) };
  });
  try {
    const port = snapshotRpcPort(['https://mainnet.base.org', 'https://base.drpc.org']);
    const pending = port.withHistoricalSnapshot({ block: 10, blockHash: hash }, p => p.code('0x'+'33'.repeat(20), hash));
    const failed = expect(pending).rejects.toMatchObject({
      snapshotRpcDiagnostic: { method: 'eth_getCode', httpStatus: 200, rpcErrorCode: -32005 },
    });
    await vi.runAllTimersAsync();
    await failed;
  } finally { vi.useRealTimers(); vi.mocked(guardedFetch).mockReset(); }
});
