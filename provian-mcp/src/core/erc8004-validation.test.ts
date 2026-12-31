/** ask_validator and check_validation: one call locally, unsigned steps when hosted, and nothing burned for a request that does not match. */
import { generateKeyPairSync, sign as edSign } from 'crypto';
import { AbiCoder, Interface } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { callProvianTool } from './tools';
import { challengeSigningString } from './challenge';
import { BURN_SELECTOR, requestHashOf, VALIDATION_REGISTRY, VALIDATION_REQUEST_SELECTOR } from './erc8004-validation';
import { keccak256 } from './keccak256';
import type { ToolContext } from './types';

const KERNEL = '0xd8d7e0760c4d02540d6b5f0f05ba252349a63322';
vi.mock('./protocol-runtime', () => ({ currentProtocolDeployment: async () => ({ addresses: { kernel: '0xd8d7e0760c4d02540d6b5f0f05ba252349a63322' } }), protocolChainNetwork: () => { throw new Error('unused'); } }));

const ME = '0x5e645329ea23a84d6fb6006376f0b2b5e3b575f5';
const VALIDATOR = '0xb106cC87dbDCD64EA88A410D804ceAeC6d0A0358';
const TX = (n: number) => `0x${String(n).repeat(64)}`;
const FLOOR = '15000000000000000000';
const pair = generateKeyPairSync('ed25519');
const X = pair.publicKey.export({ format: 'jwk' }).x as string;
const KEYS = [{ kty: 'OKP' as const, crv: 'Ed25519' as const, x: X, kid: 'k1' }];
const QUESTION = { field: 'work.witnessed', op: 'gte', threshold: 10000 };
const keccak = (s: string) => `0x${keccak256(Buffer.from(s)).toString('hex')}`;
const json = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ARGS = { wallet_id: 'wallet_aw_me', erc8004_agent_id: '1234720', question: 'work.witnessed>=10000' };
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text) as Record<string, unknown>;

function envelope(hash: string, over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const base = { v: 1 as const, audience: 'provian.ai', challenge: `erc8004-validation:${hash}:${'r'.repeat(16)}`, issuedAt: now, expiresAt: now + 900,
    requester: { type: 'domain' as const, id: 'provian.ai', kid: 'k1' }, predicates: [QUESTION], ...over };
  return { ...base, sig: edSign(null, Buffer.from(challengeSigningString(base as never)), pair.privateKey).toString('base64url') };
}

let nonce = 0;
/** The signer's record on disk: it outlives any one server process. */
const SIGNED = new Map<string, { hash: string; data: string }>();
let n = 2;
function world(over: { nonce?: number; attempt?: number; taken?: boolean; document?: Record<string, unknown>; owner?: string; status?: string; sent?: boolean; challenge?: (hash: string) => unknown; preflight?: Response; present?: () => Response; states?: unknown[]; ctx?: Partial<ToolContext> } = {}) {
  const document = JSON.stringify({ validation_registry: `eip155:8453:${VALIDATION_REGISTRY}`, validator: VALIDATOR, agent_id: '1234720', question: { ...QUESTION, text: 'q' }, nonce: over.nonce ?? (nonce += 1), ...over.document });
  const hash = keccak(document);
  const log: string[] = [];
  const bodies: Record<string, Record<string, unknown>> = {};
  const states = over.states ?? [{ status: 'presented' }, { status: 'answered', response: 100, request_tx: TX(1), response_tx: TX(2) }];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const path = String(input).replace('https://relay.test', '');
    const step = path.endsWith('/validations') ? 'open' : path.endsWith('/challenge') ? 'challenge' : path.endsWith('/present/preflight') ? 'preflight'
      : path.endsWith('/present') ? 'present' : path.endsWith('/presentation') ? 'presentation' : path.startsWith('/v1/present/floor') ? 'floor' : 'status';
    log.push(step);
    if (init?.body) bodies[step] = JSON.parse(String(init.body)) as Record<string, unknown>;
    switch (step) {
      case 'open': return json(200, { request_hash: hash, request_json: document, question: 'Witnessed acts on record: at least 10,000', status: over.taken && bodies.open.burn_tx_hash ? 'presented' : over.status ?? 'open', attempt: over.attempt ?? 0, current_answer: true, agent_id_owner: over.owner ?? ME, call: over.sent ? null : {} });
      case 'floor': return json(200, { floors: { reputation: { floor_atomic: FLOOR } } });
      case 'challenge': return json(200, over.challenge ? over.challenge(hash) : envelope(hash));
      case 'preflight': return over.preflight ?? json(200, { ok: true });
      case 'present': return over.present?.() ?? json(200, { token: 'TOKEN' });
      case 'presentation': return json(202, { status: 'presented' });
      default: return json(200, states.length > 1 ? states.shift() : states[0]);
    }
  }) as unknown as typeof fetch;
  const signBaseCall = vi.fn(async (call: { to: string; data: string; name?: string }) => {
    const name = call.data.startsWith(BURN_SELECTOR) ? 'burn' : 'request';
    const saved = call.name ? SIGNED.get(call.name) : undefined;
    log.push(`${saved ? 'resume' : 'sign'} ${name}`);
    const tx = saved ?? { hash: `0x${(n += 1).toString(16).padStart(64, '0')}`, data: call.data };
    return { ...tx, resumed: saved !== undefined, broadcast: async () => { if (call.name) SIGNED.set(call.name, tx); log.push(`${saved ? 'resend' : 'send'} ${name}`); }, mined: async () => 'success' as const };
  });
  const isNamedBaseCall = (name: string, hash: string) => SIGNED.get(name)?.hash === hash;
  const burnTx = () => (bodies.present?.burn as { tx_hash: string }).tx_hash;
  const ctx: ToolContext = {
    baseUrl: 'https://relay.test', fetchImpl, auth: { apiKey: 'pvn_live_' + 'a'.repeat(32), apiSecret: 'pvns_' + 'b'.repeat(64) }, mode: 'local', fetchRequesterKeys: async () => KEYS,
    withLocalSovereignIdentity: ((fn: (id: unknown) => unknown) => fn({ address: ME, walletId: 'wallet_aw_me', pubkey: 'ab'.repeat(64), signEip191: () => '', signPop: () => 'deadbeef' })) as ToolContext['withLocalSovereignIdentity'],
    hasDeviceStatementSource: () => false, signBaseCall, isNamedBaseCall, sleep: async () => undefined, ...over.ctx,
  };
  return { ctx, log, bodies, signBaseCall, hash, burnTx, ask: (extra: Record<string, unknown> = {}) => callProvianTool('ask_validator', { ...ARGS, ...extra }, ctx) };
}

describe('ask_validator, local', () => {
  it('says what it costs and what becomes public, and sends nothing, until confirm is true', async () => {
    const w = world();
    expect(parse(await w.ask())).toMatchObject({ status: 'not_sent', your_record_answers: 'yes', burn_pvt: '15.0', becomes_public: expect.arrayContaining(['your Standing']) });
    expect(w.log).toEqual(['open', 'floor']);
  });

  it('does the whole act in one call: request, checked burn, presentation, answer', async () => {
    const w = world();
    const out = parse(await w.ask({ confirm: true }));
    expect(w.log).toEqual(['open', 'floor', 'sign request', 'send request', 'challenge', 'sign burn', 'preflight', 'send burn', 'present', 'presentation', 'status', 'status']);
    expect(out).toMatchObject({ status: 'answered', answer: 'yes', response: 100, page: `https://provian.ai/validations/?id=${w.hash}`,
      request_tx_url: `https://basescan.org/tx/${TX(1)}`, response_tx_url: `https://basescan.org/tx/${TX(2)}`, burn_tx: w.burnTx() });
    const [request, burn] = w.signBaseCall.mock.calls.map(([c]) => c);
    expect(request.to).toBe(VALIDATION_REGISTRY);
    expect(request.data.startsWith(VALIDATION_REQUEST_SELECTOR)).toBe(true);
    expect(burn).toEqual({ name: `burn-${w.hash}-0`, to: KERNEL, data: new Interface(['function burn(uint256)']).encodeFunctionData('burn', [FLOOR]) });
    // Share-only: the relay is asked for Standing and the one answer.
    expect(w.bodies.present).toMatchObject({ tier: 'reputation', disclosure: { share: [], predicates: [QUESTION] }, burn: { amount_atomic: FLOOR } });
    expect(w.bodies.presentation).toEqual({ token: 'TOKEN' });
  });

  it('RED: a document or challenge that asks something else is refused with nothing burned', async () => {
    for (const over of [
      { document: { question: { ...QUESTION, threshold: 1 } } }, { document: { agent_id: '7' } },
      { challenge: () => envelope(TX(0)) }, { challenge: (h: string) => envelope(h, { predicates: [{ ...QUESTION, threshold: 1 }] }) },
      { challenge: (h: string) => ({ ...envelope(h), sig: undefined, requester: undefined }) },
    ]) {
      const w = world(over);
      expect((await w.ask({ confirm: true })).isError).toBe(true);
      expect(w.log).not.toContain('sign burn');
    }
  });

  it('RED: a challenge Provian did not sign never reaches the burn', async () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string;
    const w = world({ ctx: { fetchRequesterKeys: async () => [{ ...KEYS[0], x: other }] } });
    expect((await w.ask({ confirm: true })).isError).toBe(true);
    expect(w.log).not.toContain('send burn');
  });

  it('RED: a presentation the relay would refuse leaves the burn unsent', async () => {
    const w = world({ preflight: json(403, { error: 'no' }) });
    expect((await w.ask({ confirm: true })).isError).toBe(true);
    expect(w.log).toContain('sign burn');
    expect(w.log).not.toContain('send burn');
  });

  it('a burn that was not presented comes back with its handle, and any later call presents that burn', async () => {
    const first = world({ nonce: -1, present: () => json(500, { error: 'x' }) });
    const failed = await first.ask({ confirm: true });
    expect(failed.isError).toBe(true);
    expect((parse(failed).details as Record<string, unknown>)).toMatchObject({ burn_tx_hash: first.burnTx(), burn_amount_atomic: FLOOR });
    expect(parse(failed).error).toMatch(/no burn_tx_hash: this server keeps the burn/);
    const foreign = await world({ sent: true, present: () => json(500, { error: 'x' }) }).ask({ confirm: true, burn_tx_hash: TX(9), burn_amount_atomic: FLOOR });
    expect(parse(foreign).error).toMatch(/again with this burn_tx_hash/);
    // With the handle, and just as well without it, even asked to burn another amount.
    for (const extra of [{ burn_tx_hash: first.burnTx(), burn_amount_atomic: FLOOR }, {}, { burn_amount_atomic: '16000000000000000000' }]) {
      const again = world({ nonce: -1, sent: true });
      expect(parse(await again.ask({ confirm: true, ...extra }))).toMatchObject({ status: 'answered', burn_tx: first.burnTx(), burn_amount_atomic: FLOOR });
      expect(again.log).not.toContain('send burn');
      expect(again.log).toContain('resend burn'); // in case Base never took it
      expect(again.bodies.present).toMatchObject({ burn: { tx_hash: first.burnTx(), amount_atomic: FLOOR } });
    }
  });

  it('a burn sent by another tool is presented as it is, and never signed again', async () => {
    const w = world({ sent: true });
    expect(parse(await w.ask({ confirm: true, burn_tx_hash: TX(9), burn_amount_atomic: FLOOR }))).toMatchObject({ status: 'answered', burn_tx: TX(9) });
    expect(w.signBaseCall).not.toHaveBeenCalled();
  });

  it('a presentation the relay issued but never got back to us is found, not repeated', async () => {
    const w = world({ taken: true, present: () => json(502, { error: 'x' }) });
    expect(parse(await w.ask({ confirm: true }))).toMatchObject({ status: 'answered', burn_tx: w.burnTx() });
    expect(w.log.filter((l) => l === 'send burn')).toHaveLength(1);
    expect(w.bodies.open).toMatchObject({ burn_tx_hash: w.burnTx() });
  });

  it('two calls at once burn once; a burn that failed on Base is followed by a new one', async () => {
    const [a, b] = [world({ nonce: -2 }), world({ nonce: -2 })];
    const [one, two] = await Promise.all([a.ask({ confirm: true }), b.ask({ confirm: true })]);
    expect([one, two].filter((r) => r.isError)).toHaveLength(1);
    expect([...a.log, ...b.log].filter((l) => l === 'send burn')).toHaveLength(1);
    const next = world({ nonce: -2, sent: true, attempt: 1 });
    await next.ask({ confirm: true });
    expect(next.log).toContain('send burn');
  });

  it('a linked wallet’s ID gets the call to send from that wallet; a presented request only waits', async () => {
    const linked = world({ owner: VALIDATOR });
    expect(parse(await linked.ask({ confirm: true }))).toMatchObject({ status: 'send_from_linked_wallet', call: { from: VALIDATOR, to: VALIDATION_REGISTRY } });
    expect(linked.signBaseCall).not.toHaveBeenCalled();
    const presented = world({ status: 'presented' });
    await presented.ask();
    expect(presented.log).toEqual(['open', 'status', 'status']);
  });
});

describe('ask_validator, hosted', () => {
  const hosted = { mode: 'remote' as const, withLocalSovereignIdentity: undefined, signBaseCall: undefined };
  it('hands back each step unsigned, then takes the token', async () => {
    const first = world({ ctx: hosted });
    expect(parse(await first.ask({ confirm: true }))).toMatchObject({ status: 'send_request', call: { from: ME, to: VALIDATION_REGISTRY, value: '0' } });
    const second = world({ ctx: hosted, sent: true });
    expect(parse(await second.ask({ confirm: true }))).toMatchObject({ status: 'burn_and_present', call: { to: KERNEL }, present: { tier: 'reputation', disclosure: { share: [] }, burn_amount_atomic: FLOOR } });
    const third = world({ ctx: hosted, sent: true });
    expect(parse(await third.ask({ presentation_token: 'TOKEN' }))).toMatchObject({ status: 'answered', answer: 'yes' });
    expect(third.log).toEqual(['open', 'presentation', 'status', 'status']);
  });
  it('with a burn already sent, it asks for the presentation of that burn and never for another', async () => {
    const w = world({ ctx: hosted, sent: true });
    const out = parse(await w.ask({ confirm: true, burn_tx_hash: TX(4), burn_amount_atomic: FLOOR }));
    expect(out).toMatchObject({ status: 'present', present: { burn_tx_hash: TX(4), burn_amount_atomic: FLOOR } });
    expect(out).not.toHaveProperty('call');
    const settled = world({ ctx: hosted, sent: true, taken: true });
    expect(parse(await settled.ask({ burn_tx_hash: TX(4), burn_amount_atomic: FLOOR }))).toMatchObject({ status: 'answered' });
    expect((await w.ask({ confirm: true, burn_tx_hash: 'nope', burn_amount_atomic: FLOOR })).isError).toBe(true);
  });
});

describe('check_validation', () => {
  const HASH = `0x${'c'.repeat(64)}`;
  const answer = { agent_id: '1234720', request_hash: HASH, validator: VALIDATOR, question: { text: 'q' }, met: true, response: 100, answered_at: 1, burn: {}, standing: {} };
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const publish = (a: Record<string, unknown> = answer, typ = 'provian-erc8004-answer+jwt') => {
    const input = `${b64({ alg: 'EdDSA', kid: 'k1', typ })}.${b64(a)}`;
    return JSON.stringify({ answer: a, provian_jws: `${input}.${edSign(null, Buffer.from(input), pair.privateKey).toString('base64url')}` });
  };
  const onBase = (text: string, over: { response?: number; hash?: string } = {}) => AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'uint8', 'bytes32', 'string', 'uint256'],
    [VALIDATOR, 1234720, over.response ?? 100, over.hash ?? keccak(text), 'provian:record', 5]);
  const check = (published: string | null, status: string | null, request = HASH, keys = KEYS) => callProvianTool('check_validation', { request }, {
    baseUrl: 'https://relay.test', auth: null, mode: 'remote', baseCall: async () => status,
    fetchImpl: (async (url: string) => (String(url).endsWith('/jwks') ? json(200, { keys }) : published === null ? json(404, {}) : json(200, published))) as unknown as typeof fetch,
  });

  it('needs no account, and takes a hash or an answer link', async () => {
    const text = publish();
    expect(parse(await check(text, onBase(text), `https://provian.ai/validations/?id=${HASH}`))).toMatchObject({ valid: true, met: true, response: 100 });
    expect(requestHashOf(`${HASH}ff`)).toBeNull();
  });

  it('outlives its signing key, for an answer Provian’s own address posted', async () => {
    const text = publish(); const later = [{ ...KEYS[0], kid: 'k2' }];
    expect(parse(await check(text, onBase(text)))).toMatchObject({ valid: true, proof: 'signature' });
    expect(parse(await check(text, onBase(text), HASH, later))).toMatchObject({ valid: true, proof: 'registry' });
    expect(parse(await check(text, onBase(text, { hash: HASH }), HASH, later))).toMatchObject({ details: { reason: 'registry_mismatch' } });
    const theirs = publish({ ...answer, validator: ME });
    expect(parse(await check(theirs, onBase(theirs), HASH, later))).toMatchObject({ details: { reason: 'bad_signature' } });
  });

  it('RED: a changed answer, another token type, and an answer the registry does not hold are all refused', async () => {
    const text = publish();
    const edited = JSON.stringify({ ...(JSON.parse(text) as object), answer: { ...answer, met: false, response: 0 } });
    for (const bad of [edited, publish(answer, 'jwt'), publish({ ...answer, response: 50 })]) expect(parse(await check(bad, onBase(bad)))).toMatchObject({ details: { reason: 'bad_signature' } });
    for (const status of [null, onBase(text, { response: 0 }), onBase(text, { hash: HASH })]) expect(parse(await check(text, status))).toMatchObject({ details: { reason: 'registry_mismatch' } });
    expect((await check(null, null)).isError).toBe(true);
  });
});
