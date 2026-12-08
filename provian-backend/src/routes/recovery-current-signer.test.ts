import { Wallet, TypedDataEncoder } from 'ethers';
import { RecoveryChainUnavailableError, readAccountCodeAtCommonFinalized, recoverCurrentRecoverySigner, recoverySignerFailureResponse } from './recovery-current-signer';
import { RECOVERY_DOMAIN, RECOVERY_TYPES, RECOVERY_PURPOSE } from './recovery-eip712';
const wallet = new Wallet(`0x${'11'.repeat(32)}`);
const message = {user:wallet.address,timestamp:123456,purpose:RECOVERY_PURPOSE};
test.each(['0x',`0xef0100${'22'.repeat(20)}`])('retains curve ownership for ordinary and delegated EOAs: %s',async runtime=>{
  const signature = await wallet.signTypedData(RECOVERY_DOMAIN,RECOVERY_TYPES,message), verifyHash=jest.fn();
  await expect(recoverCurrentRecoverySigner(message,signature,{code:async()=>runtime,verifyHash})).resolves.toBe(wallet.address.toLowerCase());
  expect(verifyHash).not.toHaveBeenCalled();
});
test('hash accounts verify the pinned typed digest and cannot use a valid curve signature at the same address',async()=>{
  const signature = `0x${'33'.repeat(7888)}`, verifyHash=jest.fn(async(_a:string,_d:string,s:string)=>{
    if(s!==signature)throw Error('invalid_hash_proof');
  });
  await expect(recoverCurrentRecoverySigner(message,signature,{code:async()=>'0x6000',verifyHash})).resolves.toBe(wallet.address.toLowerCase());
  expect(verifyHash).toHaveBeenCalledWith(wallet.address.toLowerCase(),TypedDataEncoder.hash(RECOVERY_DOMAIN,RECOVERY_TYPES,message),signature);
  const curve=await wallet.signTypedData(RECOVERY_DOMAIN,RECOVERY_TYPES,message);
  await expect(recoverCurrentRecoverySigner(message,curve,{code:async()=>'0x6000',verifyHash})).rejects.toThrow('invalid_hash_proof');
});
test('unknown code, unavailable chain evidence and malformed proofs never fall back to a curve key',async()=>{
  const curve=await wallet.signTypedData(RECOVERY_DOMAIN,RECOVERY_TYPES,message), denied=jest.fn(async()=>{throw Error('unverified');});
  await expect(recoverCurrentRecoverySigner(message,curve,{code:async()=>'0x6001',verifyHash:denied})).rejects.toThrow('unverified');
  await expect(recoverCurrentRecoverySigner(message,curve,{code:async()=>{throw Error('disagreement');},verifyHash:denied})).rejects.toThrow('disagreement');
  await expect(recoverCurrentRecoverySigner(message,'0x12',{code:async()=>'0x',verifyHash:denied})).rejects.toThrow('signature_invalid');
});

describe('readAccountCodeAtCommonFinalized', () => {
  const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
  const ADDRESS = wallet.address.toLowerCase();
  type Leg = { operatorId: string; send: (method: string, params: readonly unknown[]) => Promise<unknown>; calls: Array<[string, readonly unknown[]]> };
  // One provider's view of Base: its finalized tip, the hashes it knows by height, and the code it serves.
  function leg(operatorId: string, finalized: number, hashes: Record<number, string>, codeAt: (hash: string) => unknown = () => '0x'): Leg {
    const calls: Array<[string, readonly unknown[]]> = [];
    return {
      operatorId, calls,
      async send(method, params) {
        calls.push([method, params]);
        if (method === 'eth_chainId') return '0x2105';
        if (method === 'eth_getBlockByNumber') {
          const n = params[0] === 'finalized' ? finalized : Number(BigInt(params[0] as string));
          return n in hashes ? { number: `0x${n.toString(16)}`, hash: hashes[n] } : null;
        }
        if (method === 'eth_getCode') return codeAt((params[1] as { blockHash: string }).blockHash);
        throw new Error(`unexpected ${method}`);
      },
    };
  }

  test('one provider a block ahead (the sign-in that failed in production) reads code at the common finalized block', async () => {
    const hashes = { 100: H(100), 101: H(101) };
    const ahead = leg('alchemy', 101, hashes), behind = leg('drpc', 100, { 100: H(100) });
    await expect(readAccountCodeAtCommonFinalized(ADDRESS, [ahead, behind])).resolves.toBe('0x');
    // Both read the code at block 100, the block both have finalized, never at 101.
    for (const l of [ahead, behind]) {
      expect(l.calls.filter(([m]) => m === 'eth_getCode').map(([, p]) => p[1])).toEqual([{ blockHash: H(100), requireCanonical: true }]);
    }
  });

  test('a different hash at the common height, a missing block, or different code is chain-unavailable, never a signature verdict', async () => {
    const forked = [leg('alchemy', 100, { 100: H(100) }), leg('drpc', 100, { 100: H(999) })] as const;
    await expect(readAccountCodeAtCommonFinalized(ADDRESS, forked)).rejects.toBeInstanceOf(RecoveryChainUnavailableError);
    const empty = [leg('alchemy', 100, {}), leg('drpc', 100, {})] as const;
    await expect(readAccountCodeAtCommonFinalized(ADDRESS, empty)).rejects.toBeInstanceOf(RecoveryChainUnavailableError);
    const split = [leg('alchemy', 100, { 100: H(100) }, () => '0x'), leg('drpc', 100, { 100: H(100) }, () => '0x6000')] as const;
    await expect(readAccountCodeAtCommonFinalized(ADDRESS, split)).rejects.toBeInstanceOf(RecoveryChainUnavailableError);
    const down = leg('drpc', 100, { 100: H(100) });
    down.send = async () => { throw new Error('ECONNRESET'); };
    await expect(readAccountCodeAtCommonFinalized(ADDRESS, [leg('alchemy', 100, { 100: H(100) }), down])).rejects.toBeInstanceOf(RecoveryChainUnavailableError);
  });

  test('two legs from one operator are refused', async () => {
    const a = leg('alchemy', 100, { 100: H(100) });
    await expect(readAccountCodeAtCommonFinalized(ADDRESS, [a, a])).rejects.toThrow('recovery_rpc_operators_not_independent');
  });
});

describe('recover route answer for a failed signer check', () => {
  test('a chain that could not be read is a retryable 503; a bad signature stays 400', () => {
    expect(recoverySignerFailureResponse(new RecoveryChainUnavailableError('code_disagreement')))
      .toEqual({ status: 503, body: { error: 'recovery_temporarily_unavailable', retryable: true } });
    expect(recoverySignerFailureResponse(new Error('recovery_signature_invalid')))
      .toEqual({ status: 400, body: { error: 'Invalid signature' } });
  });
  test('the route answers its signer-check catch with that mapping', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path') as typeof import('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
    const start = src.indexOf("app.post('/v1/users/recover'");
    const route = src.slice(start, src.indexOf('\n});', start));
    expect(start).toBeGreaterThan(-1);
    expect(route).toMatch(/await recoverCurrentRecoverySigner\(recoveryMessage, signature\);[\s\S]{0,400}\} catch \(error\) \{[\s\S]{0,200}const failure = recoverySignerFailureResponse\(error\);[\s\S]{0,300}return res\.status\(failure\.status\)\.json\(failure\.body\);/);
    // RED: the old blanket refusal is gone from the route.
    expect(route).not.toMatch(/catch \{\s*return res\.status\(400\)\.json\(\{ error: 'Invalid signature' \}\)/);
  });
});
