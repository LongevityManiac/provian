import { generateKeyPairSync, sign } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeErrorResult, parseAbi, type Hex } from 'viem';
import { runValidationRequest, verifyValidationAnswer, ValidationRequestError, type AskValidatorOptions, type ValidationRequestDeps } from './erc8004-validation';
import { ERC8004_VALIDATION_REGISTRY } from './evm-allowlist';
import { ProvianNetworkError } from './commons-institutions';
import { keccak256 } from './keccak256';
import { deriveAddressFromPrivateKey } from './wallet';

const KEY = '1'.repeat(64);
const ME = deriveAddressFromPrivateKey(KEY);
const VALIDATOR = '0xb106cC87dbDCD64EA88A410D804ceAeC6d0A0358';
const QUESTION = { field: 'work.witnessed', op: 'gte', threshold: 10000 } as const;
const FLOOR = 15n * 10n ** 18n;
const REQUEST_TX = `0x${'1'.repeat(64)}`;
const ANSWER_TX = `0x${'2'.repeat(64)}`;
const BURN_TX = `0x${'3'.repeat(64)}`;
const keccak = (s: string) => `0x${keccak256(Buffer.from(s)).toString('hex')}`;
const REGISTRY_ABI = parseAbi(['function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)']);

const documentFor = (over: Record<string, unknown> = {}) => JSON.stringify({
  validation_registry: `eip155:8453:${ERC8004_VALIDATION_REGISTRY}`, validator: VALIDATOR, agent_id: '1234720', question: { ...QUESTION, text: 'q' }, nonce: 'n', ...over,
});
const down = (status: number | null) => new ProvianNetworkError('down', status as never);

/** A relay that behaves like the real one, with each step overridable. */
function world(over: {
  json?: string; hash?: string; owner?: string; status?: string; callNeeded?: boolean;
  challenge?: Record<string, unknown>; states?: unknown[]; fail?: Record<string, unknown[]>; receipt?: 'success' | 'reverted';
} = {}) {
  const json = over.json ?? documentFor();
  const hash = over.hash ?? keccak(json);
  const log: string[] = [];
  const states = over.states ?? [{ status: 'presented' }, { status: 'answered', response: 100, request_tx: REQUEST_TX, response_tx: ANSWER_TX }];
  const fail = over.fail ?? {};
  const request = vi.fn(async (path: string, init: { method: string; body?: unknown }) => {
    const step = path.endsWith('/challenge') ? 'challenge' : path.endsWith('/presentation') ? 'presentation' : init.method === 'GET' ? 'status' : 'open';
    log.push(step);
    const failure = fail[step]?.shift();
    if (failure) throw failure;
    if (step === 'open') return { request_hash: hash, request_json: json, question: 'Witnessed acts on record: at least 10,000', status: over.status ?? 'open',
      current_answer: true, agent_id_owner: over.owner ?? ME, ...(over.callNeeded === false ? {} : { call: {} }) };
    if (step === 'challenge') return { audience: 'provian.ai', challenge: `erc8004-validation:${hash}:r`, predicates: [QUESTION], ...over.challenge };
    if (step === 'presentation') return { status: 'presented' };
    return (states.length > 1 ? states.shift() : states[0]) as Record<string, unknown>;
  });
  const send = vi.fn(async () => { log.push('send'); return { hash: REQUEST_TX }; });
  const respond = vi.fn(async () => { log.push('burn'); return { token: 'tok', txHash: BURN_TX, burnAmountAtomic: FLOOR.toString() }; });
  const deps: ValidationRequestDeps = {
    walletId: 'wallet_aw_me', request: request as never, floorAtomic: async () => FLOOR, respond,
    send: send as never, waitForReceipt: (async () => over.receipt ?? 'success') as never, sleep: async () => undefined,
  };
  const run = (opts: Partial<AskValidatorOptions> = {}) => runValidationRequest(deps, { agentId: 1234720, question: QUESTION, privateKeyHex: KEY, rpcUrl: 'http://rpc', ...opts });
  return { run, log, send, respond, request, hash };
}

describe('asking', () => {
  it('requests on Base, burns once, presents, and returns the answer with both transactions', async () => {
    const w = world();
    const out = await w.run();
    expect(w.log).toEqual(['open', 'send', 'challenge', 'burn', 'presentation', 'status', 'status']);
    expect(out).toMatchObject({ status: 'answered', met: true, response: 100, requestTx: REQUEST_TX, responseTx: ANSWER_TX, burnTx: BURN_TX, page: `https://provian.ai/validations/?id=${w.hash}` });
    const [, tx] = w.send.mock.calls[0] as unknown as [unknown, { to: string; data: Hex; chain: string; operationId: string }];
    // The signer resumes an interrupted request by this ID, and refuses one it cannot store.
    expect(tx.operationId).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(tx).toMatchObject({ to: ERC8004_VALIDATION_REGISTRY, chain: 'base' });
    expect(decodeFunctionData({ abi: REGISTRY_ABI, data: tx.data }).args).toEqual([VALIDATOR, 1234720n, `https://api.provian.ai/v1/validations/${w.hash}/request`, w.hash]);
  });

  it('a no is 0, never anything in between', async () => {
    expect(await world({ states: [{ status: 'answered', response: 0 }] }).run()).toMatchObject({ met: false, response: 0 });
  });

  it('resumes: a request already on Base is not sent again, and a presented one burns nothing', async () => {
    const sent = world({ callNeeded: false });
    await sent.run();
    expect(sent.send).not.toHaveBeenCalled();
    const presented = world({ status: 'presented' });
    await presented.run();
    expect(presented.log).toEqual(['open', 'status', 'status']);
  });

  it('waits out only what clears by itself', async () => {
    const w = world({ fail: { challenge: [down(425), down(null), down(503)], presentation: [down(502)] } });
    expect((await w.run()).status).toBe('answered');
    expect(w.respond).toHaveBeenCalledTimes(1);
  });

  it('returns presented when the answer is still being posted at the deadline', async () => {
    expect(await world({ states: [{ status: 'presented' }] }).run({ waitMs: 0 })).toMatchObject({ status: 'presented', burnTx: BURN_TX });
  });
});

describe('RED: it stops before the burn', () => {
  const cases: Array<[string, Parameters<typeof world>[0], Partial<AskValidatorOptions>, string, string[]]> = [
    ['the document asks another question', { json: documentFor({ question: { field: 'work.witnessed', op: 'gte', threshold: 1 } }) }, {}, 'REQUEST_MISMATCH', ['open']],
    ['the document names another agent', { json: documentFor({ agent_id: '7' }) }, {}, 'REQUEST_MISMATCH', ['open']],
    ['the hash is not the document’s', { hash: `0x${'0'.repeat(64)}` }, {}, 'REQUEST_MISMATCH', ['open']],
    ['the person says no to the quote', {}, { onQuote: () => false }, 'DECLINED', ['open']],
    ['a linked wallet holds the ID', { owner: VALIDATOR }, {}, 'REQUEST_FROM_ID_OWNER', ['open']],
    ['the registry request reverts', { receipt: 'reverted' }, {}, 'REQUEST_REVERTED', ['open', 'send']],
    ['the challenge is for another request', { challenge: { challenge: `erc8004-validation:0x${'0'.repeat(64)}:r` } }, {}, 'CHALLENGE_MISMATCH', ['open', 'send', 'challenge']],
    ['the challenge asks more than the question', { challenge: { predicates: [QUESTION, QUESTION] } }, {}, 'CHALLENGE_MISMATCH', ['open', 'send', 'challenge']],
    ['the challenge is for another audience', { challenge: { audience: 'other.example' } }, {}, 'CHALLENGE_MISMATCH', ['open', 'send', 'challenge']],
  ];
  it.each(cases)('%s', async (_name, over, opts, code, steps) => {
    const w = world(over);
    await expect(w.run(opts)).rejects.toMatchObject({ code });
    expect(w.log).toEqual(steps);
    expect(w.respond).not.toHaveBeenCalled();
  });

  it('the relay refuses the challenge (no gas, wrong owner): no retry, no burn', async () => {
    const w = world({ fail: { challenge: [down(409)] } });
    await expect(w.run()).rejects.toMatchObject({ httpStatus: 409 });
    expect(w.respond).not.toHaveBeenCalled();
  });

  it('a linked wallet gets the exact call to send', async () => {
    const error = await world({ owner: VALIDATOR }).run().catch((e: unknown) => e) as ValidationRequestError;
    expect(error.call).toMatchObject({ chain_id: 8453, from: VALIDATOR, to: ERC8004_VALIDATION_REGISTRY, value: '0' });
  });
});

describe('after the burn', () => {
  it('a presentation Provian refuses names the burn and is not reported as an answer', async () => {
    const w = world({ fail: { presentation: [down(403)] } });
    await expect(w.run()).rejects.toMatchObject({ code: 'PRESENTATION_NOT_ACCEPTED', message: expect.stringContaining(BURN_TX) });
  });
  it('a burn that never settles, and a refused request, are errors', async () => {
    await expect(world({ states: [{ status: 'open' }] }).run()).rejects.toMatchObject({ code: 'BURN_NOT_FINAL' });
    await expect(world({ states: [{ status: 'refused', reason: 'agent_id_moved' }] }).run()).rejects.toMatchObject({ code: 'VALIDATION_REFUSED' });
  });
});

describe('checking a published answer', () => {
  const pair = generateKeyPairSync('ed25519');
  const jwks = [{ kid: 'k1', x: pair.publicKey.export({ format: 'jwk' }).x as string }];
  const HASH = `0x${'c'.repeat(64)}`;
  const base = { agent_id: '1234720', request_hash: HASH, validator: VALIDATOR, question: { field: 'work.witnessed', op: 'gte', text: 'q', threshold: 10000 }, met: true, response: 100, answered_at: 1, burn: {}, standing: {} };
  const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  const publish = (answer: Record<string, unknown> = base, typ = 'provian-erc8004-answer+jwt', key = pair.privateKey) => {
    const input = `${b64({ alg: 'EdDSA', kid: 'k1', typ })}.${b64(answer)}`;
    return JSON.stringify({ answer, provian_jws: `${input}.${sign(null, Buffer.from(input), key).toString('base64url')}` });
  };
  const registry = (json: string, over: { validator?: string; agentId?: bigint; response?: number; hash?: string } = {}) => vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1,
    result: encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint8' }, { type: 'bytes32' }, { type: 'string' }, { type: 'uint256' }],
      [(over.validator ?? VALIDATOR) as Hex, over.agentId ?? 1234720n, over.response ?? 100, (over.hash ?? keccak(json)) as Hex, 'provian:record', 5n]) }))) as unknown as typeof fetch;

  it('is valid when Provian signed it and the registry holds it, whatever its age', async () => {
    const json = publish();
    expect(await verifyValidationAnswer(HASH, { json, jwks, fetch: registry(json) })).toMatchObject({ valid: true, answer: { met: true, answered_at: 1 } });
  });

  it('RED: an edited answer, another key, another token type and another request all fail the signature', async () => {
    const good = JSON.parse(publish()) as { answer: Record<string, unknown>; provian_jws: string };
    const edited = JSON.stringify({ ...good, answer: { ...good.answer, met: false, response: 0 } });
    const other = generateKeyPairSync('ed25519').privateKey;
    for (const json of [edited, publish(base, undefined, other), publish(base, 'provian-presentation+jwt'), publish({ ...base, request_hash: `0x${'d'.repeat(64)}` }), publish({ ...base, response: 50 }), '{}']) {
      expect(await verifyValidationAnswer(HASH, { json, jwks, fetch: registry(json) })).toEqual({ valid: false, reason: 'bad_signature' });
    }
  });

  it('RED: a signed answer the registry does not hold is refused', async () => {
    const json = publish();
    for (const over of [{ validator: ME }, { agentId: 7n }, { response: 0 }, { hash: HASH }]) {
      expect(await verifyValidationAnswer(HASH, { json, jwks, fetch: registry(json, over) })).toEqual({ valid: false, reason: 'registry_mismatch' });
    }
  });

  it('a registry that cannot be read is an error, not a verdict; an absent request is a mismatch', async () => {
    const json = publish();
    const rpc = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
    await expect(verifyValidationAnswer(HASH, { json, jwks, fetch: rpc({ error: { message: 'rate limited' } }) })).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    expect(encodeErrorResult({ abi: parseAbi(['error Error(string)']), args: ['unknown'] })).toMatch(/^0x08c379a0/);
    expect(await verifyValidationAnswer(HASH, { json, jwks, fetch: rpc({ error: { message: 'execution reverted: unknown' } }) })).toEqual({ valid: false, reason: 'registry_mismatch' });
  });
});
