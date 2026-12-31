/**
 * Provian as an ERC-8004 validator, end to end over the real presentation service and verifier:
 * only the registry on Base and the live facts are stood in for.
 */
import crypto from 'crypto';
import { ethers } from 'ethers';
import type { Firestore } from 'firebase-admin/firestore';
import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { STANDING_ALWAYS_PRESENT_FIELDS } from '../presentation/vocabulary-fields';
import { canonicalReputationDirective, type PredicateRequest } from '../presentation/disclosure';
import { loadCommerceAttestationKeys } from '../presentation/jws-key-material';
import { buildAgentPrincipal } from '../presentation/principal';
import { burnIdFor } from '../presentation/burn-record';
import { producePresentationFromRequest } from '../presentation/service';
import { claimsDigest, encodePresentationToken, presentationBindingString } from '../presentation/types';
import type { ChallengeEnvelope } from '../presentation/challenge';
import { createProvenAddressProofEvidence, PROVEN_ADDRESSES_COLLECTION } from '../external-address/link';
import { VALIDATION_ANSWER_TYP, type SignedValidationAnswer } from './answer';
import { ERC8004_VALIDATION_REGISTRY, VALIDATION_INTERFACE, type OnchainValidation, type ValidationAnswerCall, type ValidationRegistry } from './registry';
import {
  acceptValidationPresentation, advanceValidation, challengeValidation, ERC8004_VALIDATIONS_COLLECTION, openValidation,
  publicValidationStatus, readValidation, sweepValidations, takeIssuedPresentation, type ValidationDeps, type ValidationRow,
} from './validations';

const VALIDATOR = '0x' + 'aa'.repeat(20);
const AGENT_ID = '1234720';
const QUESTION = { field: 'work.witnessed', op: 'gte', threshold: 10_000 };
const pair = crypto.generateKeyPairSync('ed25519');
const env = { ATTESTATION_SIGNING_KEY: JSON.stringify({ ...pair.privateKey.export({ format: 'jwk' }), kid: 'answers' }) } as unknown as NodeJS.ProcessEnv;

function agent(name: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const hex = (v: string): string => Buffer.from(v, 'base64url').toString('hex').padStart(64, '0');
  const pubkey = hex(jwk.x) + hex(jwk.y);
  return {
    wallet: { id: `wallet_aw_${name}`, agent_id: name, address: ethers.computeAddress(`0x04${pubkey}`).toLowerCase(), public_key: pubkey },
    sign: (m: string): string => crypto.createSign('SHA256').update(m).sign(privateKey, 'hex'),
    pubkey,
  };
}

/** The registry's own rules, kept in memory. */
class FakeRegistry implements ValidationRegistry {
  owners = new Map<string, string>();
  records = new Map<string, OnchainValidation>();
  posts: ValidationAnswerCall[] = [];
  gas = true;
  down = false;
  mine = true;
  validator = VALIDATOR;
  validatorAddress(): string { return this.validator; }
  async hasGas(): Promise<boolean> { return this.gas; }
  private up(): void { if (this.down) throw new Error('rpc down'); }
  async ownerOf(id: string): Promise<string | null> { this.up(); return this.owners.get(id) ?? null; }
  async status(hash: string): Promise<OnchainValidation | null> { this.up(); return this.records.get(hash) ?? null; }
  async respond(call: ValidationAnswerCall): Promise<string> {
    this.up();
    this.posts.push(call);
    if (this.mine) this.records.set(call.requestHash, { ...this.records.get(call.requestHash)!, response: call.response, responseHash: call.responseHash, lastUpdate: 1_800_000_500 });
    return '0x' + '77'.repeat(32);
  }
  async findTransaction(kind: string): Promise<string | null> { return kind === 'ValidationRequest' ? '0x' + '11'.repeat(32) : '0x' + '22'.repeat(32); }
  /** What the ID's owner does on Base. */
  request(call: { data: string }, overrides: Partial<OnchainValidation> = {}): void {
    const [validator, agentId, , hash] = VALIDATION_INTERFACE.decodeFunctionData('validationRequest', call.data);
    this.records.set(String(hash), { validator: String(validator).toLowerCase(), agentId: String(agentId), response: 0, responseHash: '0x' + '0'.repeat(64), lastUpdate: 1_800_000_000, ...overrides });
  }
}

function setup(witnessed = 21_934) {
  const fake = createFakeFirestore();
  const registry = new FakeRegistry();
  const atlas = agent('atlas');
  registry.owners.set(AGENT_ID, atlas.wallet.address);
  fake.store.set(`agent_wallets/${atlas.wallet.id}`, atlas.wallet);
  const facts = { ...Object.fromEntries(STANDING_ALWAYS_PRESENT_FIELDS.map((f) => [f, 0])), 'work.witnessed': witnessed, 'money.independent_payers': 7 };
  let clock = Date.now();
  const deps: ValidationDeps = { db: fake as unknown as Firestore, registry, env, now: () => clock, vocabulary: async () => facts };
  return { fake, registry, atlas, facts, deps, tick: (ms: number) => { clock += ms; } };
}
type World = ReturnType<typeof setup>;

let burns = 0;
/** The agent's side after the challenge: burn, then the ordinary presentation of that burn. */
async function present(w: World, who: ReturnType<typeof agent>, challenge: ChallengeEnvelope, over: { finality?: string; predicates?: PredicateRequest[]; share?: string[] } = {}) {
  const burnTx = `0x${crypto.createHash('sha256').update(`burn${burns += 1}`).digest('hex')}`;
  const burnId = burnIdFor('base', burnTx);
  w.fake.store.set(`pvt_burn_records/${burnId}`, { wallet_id: who.wallet.id, burner_address: who.wallet.address, status: 'recorded', verified: true,
    finality: over.finality ?? 'final', amount_atomic: (15n * 10n ** 18n).toString(), tx_hash: burnTx, chain: 'base' });
  const directive = canonicalReputationDirective({ redact: [], predicates: over.predicates ?? challenge.predicates ?? [], share: over.share ?? [] });
  const iat = Math.floor(Date.now() / 1000); const exp = iat + 300; const jti = `pres_${burnId.slice(0, 8)}`;
  const binding = presentationBindingString({ tier: 'reputation', presenter_address: who.wallet.address, aud: challenge.audience, chal: challenge.challenge,
    iat, exp, jti, burn_id: burnId, claims_digest: claimsDigest({ tier: 'reputation', reputation_directive: directive }),
    requester: { type: 'domain', id: 'provian.ai' }, chal_exp: challenge.expiresAt });
  const keys = loadCommerceAttestationKeys(env); if (!keys.ok) throw new Error('keys');
  const out = await producePresentationFromRequest({ db: w.deps.db, env, vocabulary: async () => w.facts, fetchRequesterKeys: async () => keys.keys }, buildAgentPrincipal(who.wallet), {
    tier: 'reputation', burn_id: burnId, audience: challenge.audience, challenge: challenge.challenge, iat, exp, jti,
    pop: { scheme: 'ecdsa_sha256_secp256k1', signature: who.sign(binding), pubkey: who.pubkey }, disclosure: directive, challenge_envelope: challenge,
  });
  if (!out.ok) throw new Error(`presentation refused: ${out.error}`);
  return { token: encodePresentationToken(out.presentation), presentation: out.presentation, burnId, burnTx };
}

async function asked(w: World, question: unknown = QUESTION) {
  const opened = await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question });
  w.registry.request(opened.call!);
  const challenge = await challengeValidation(w.deps, w.atlas.wallet, opened.request_hash);
  return { opened, hash: opened.request_hash, challenge };
}
const refused = (code: string) => expect.objectContaining({ code });

describe('asking and answering', () => {
  it.each([[21_934, 100, true], [9_999, 0, false]] as const)('a record of %i witnessed acts is answered %i', async (witnessed, response, met) => {
    const w = setup(witnessed);
    const { opened, hash, challenge } = await asked(w);
    expect(opened).toMatchObject({ question: 'Witnessed acts on record: at least 10,000', current_answer: met, agent_id: AGENT_ID });
    expect(opened.call).toMatchObject({ from: w.atlas.wallet.address, to: ERC8004_VALIDATION_REGISTRY, value: '0' });
    // The registry's hash commits to the document anyone can fetch.
    expect(ethers.keccak256(ethers.toUtf8Bytes(opened.request_json))).toBe(hash);
    const { token, burnTx } = await present(w, w.atlas, challenge);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    await advanceValidation(w.deps, hash);
    const row = await advanceValidation(w.deps, hash) as ValidationRow;
    expect(row.status).toBe('answered');
    expect(w.registry.posts).toHaveLength(1);
    expect(w.registry.posts[0]).toMatchObject({ response, responseHash: ethers.keccak256(ethers.toUtf8Bytes(row.answer_json!)),
      responseUri: `https://api.provian.ai/v1/validations/${hash}`, tag: 'provian:record' });
    const { answer } = JSON.parse(row.answer_json!) as SignedValidationAnswer;
    expect(answer).toMatchObject({ met, response, agent_id: AGENT_ID, request_hash: hash, validator: VALIDATOR,
      burn: { amount_atomic: '15000000000000000000', tx_hash: burnTx } });
    expect(publicValidationStatus(row)).toMatchObject({ status: 'answered', response, request_tx: '0x' + '11'.repeat(32), response_tx: '0x' + '22'.repeat(32) });
  });

  it('publishes the question, the answer, the burn and Standing, and nothing else from the record', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    // Even a presentation that shared more with the relay publishes no more.
    const { token } = await present(w, w.atlas, challenge, { share: ['money.independent_payers'] });
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    const row = await advanceValidation(w.deps, hash) as ValidationRow;
    const { answer } = JSON.parse(row.answer_json!) as SignedValidationAnswer;
    expect(Object.keys(answer.standing).every((f) => f.startsWith('standing.'))).toBe(true);
    expect(Object.keys(answer.standing)).toEqual(expect.arrayContaining([...STANDING_ALWAYS_PRESENT_FIELDS]));
    for (const secret of ['21934', 'independent_payers', w.atlas.wallet.id, w.atlas.wallet.address, 'presenter']) expect(row.answer_json).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain('independent_payers');
  });

  it('signs an answer that carries no expiry and cannot pass as a presentation', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, (await present(w, w.atlas, challenge)).token);
    const row = await advanceValidation(w.deps, hash) as ValidationRow;
    const { answer, provian_jws } = JSON.parse(row.answer_json!) as SignedValidationAnswer;
    const [h, p, s] = provian_jws.split('.');
    expect(crypto.verify(null, Buffer.from(`${h}.${p}`), pair.publicKey, Buffer.from(s, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'EdDSA', kid: 'answers', typ: VALIDATION_ANSWER_TYP });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual(answer);
    expect(answer).not.toHaveProperty('exp');
  });
});

describe('who may ask (RED controls)', () => {
  it('refuses an ID that belongs to someone else, and one that does not exist', async () => {
    const w = setup();
    w.registry.owners.set('5', '0x' + 'ee'.repeat(20));
    await expect(openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: '5', question: QUESTION })).rejects.toEqual(refused('agent_id_not_yours'));
    await expect(openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: '6', question: QUESTION })).rejects.toEqual(refused('agent_id_not_found'));
  });

  const link = (w: World, owner: string, agentId: string): void => {
    const evidence = createProvenAddressProofEvidence({ challengeId: 'c', challengeMessage: 'm', signature: 's', proofMethod: 'eip191_eoa', verifiedAtMs: 5 });
    w.fake.store.set(`${PROVEN_ADDRESSES_COLLECTION}/${owner}`, { schema_version: 'proven-address/v2', economic_eligibility: 'active_go_forward_only', address: owner,
      agent_id: agentId, wallet_id: `wallet_aw_${agentId}`, proven_at_ms: 5, proven_at_block: 101, proof_observed_head_block: 100, proof_block_number: 89,
      proof_block_hash: '0x' + '1'.repeat(64), proof_min_confirmations: 12, proof_rpc_operator_ids: ['a', 'b'], chain: 'base', chain_id: 8453, proof_method: 'eip191_eoa',
      signature_hash: evidence.signature_sha256, proof_evidence: evidence, initial_reputation_tier: 0, baseline_nonce: 0, created_at: 5 });
  };

  it('answers for a linked wallet’s ID without connecting that wallet to the agent’s own', async () => {
    const w = setup(); const owner = '0x' + 'cc'.repeat(20);
    w.registry.owners.set(AGENT_ID, owner); link(w, owner, 'atlas');
    const { opened, hash, challenge } = await asked(w);
    expect(opened.call!.from).toBe(owner);
    const { token, burnTx } = await present(w, w.atlas, challenge);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    const row = await advanceValidation(w.deps, hash) as ValidationRow;
    expect((JSON.parse(row.answer_json!) as SignedValidationAnswer).answer.burn).toEqual({ token: 'PVT', chain_id: 8453, amount_atomic: '15000000000000000000' });
    expect(row.answer_json).not.toContain(burnTx);
    expect(JSON.stringify(publicValidationStatus(row))).not.toContain(burnTx);
  });

  it('refuses a wallet another agent linked', async () => {
    const w = setup(); const owner = '0x' + 'cc'.repeat(20);
    w.registry.owners.set(AGENT_ID, owner); link(w, owner, 'someone_else');
    await expect(openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION })).rejects.toEqual(refused('agent_id_not_yours'));
  });

  it('issues no challenge once the ID has moved, so nothing burns', async () => {
    const w = setup();
    const opened = await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION });
    w.registry.request(opened.call!);
    w.registry.owners.set(AGENT_ID, '0x' + '99'.repeat(20));
    await expect(challengeValidation(w.deps, w.atlas.wallet, opened.request_hash)).rejects.toMatchObject({ status: 403 });
  });

  it('refuses a presentation whose burn the ledger gave to something else', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    const { token, burnId } = await present(w, w.atlas, challenge);
    w.fake.store.set(`burn_consumptions/${burnId}`, { ...(w.fake.store.get(`burn_consumptions/${burnId}`) as object), product: 'vouch' });
    await expect(acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token)).rejects.toEqual(refused('burn_not_consumed_by_presentation'));
  });

  it('does not answer once the ID has moved to someone else', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, (await present(w, w.atlas, challenge)).token);
    w.registry.owners.set(AGENT_ID, '0x' + 'ee'.repeat(20));
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'refused', refusal: 'agent_id_not_yours' });
    expect(w.registry.posts).toHaveLength(0);
  });

  it('one agent cannot touch another’s request', async () => {
    const w = setup(); const other = agent('other');
    const { hash, challenge } = await asked(w);
    const { token } = await present(w, w.atlas, challenge);
    await expect(challengeValidation(w.deps, other.wallet, hash)).rejects.toEqual(refused('validation_not_found'));
    await expect(acceptValidationPresentation(w.deps, other.wallet, hash, token)).rejects.toEqual(refused('validation_not_found'));
  });
});

describe('nothing is burned for an answer that cannot come (RED controls)', () => {
  it.each([
    ['an unknown fact', { field: 'governance_score', op: 'gte', threshold: 1 }, 'question_unanswerable'],
    ['an exact-amount probe', { field: 'money.witnessed_payment_volume_usd', op: 'eq', threshold: 1 }, 'question_unanswerable'],
    ['two questions at once', [QUESTION, QUESTION], 'question_invalid'],
    ['no comparison', { field: 'work.witnessed' }, 'question_invalid'],
  ])('refuses %s', async (_name, question, code) => {
    const w = setup();
    await expect(openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question })).rejects.toEqual(refused(code));
  });

  it('issues no challenge until the request is on Base, or while the validator has no gas, or Base cannot be read', async () => {
    const w = setup();
    const opened = await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION });
    const challenge = () => challengeValidation(w.deps, w.atlas.wallet, opened.request_hash);
    await expect(challenge()).rejects.toEqual(refused('request_not_on_base'));
    w.registry.request(opened.call!);
    w.registry.gas = false;
    await expect(challenge()).rejects.toEqual(refused('validator_gas_unavailable'));
    w.registry.gas = true; w.registry.down = true;
    await expect(challenge()).rejects.toEqual(refused('base_unavailable'));
    w.registry.down = false;
    await expect(challenge()).resolves.toMatchObject({ audience: 'provian.ai', presenter: w.atlas.wallet.address });
  });

  it.each([['another validator', { validator: '0x' + 'bb'.repeat(20) }], ['another agent ID', { agentId: '9' }]])('refuses a request on Base that names %s, then writes a new one', async (_name, change) => {
    const w = setup();
    const opened = await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION });
    w.registry.request(opened.call!, change);
    await expect(challengeValidation(w.deps, w.atlas.wallet, opened.request_hash)).rejects.toEqual(refused('request_hash_taken'));
    const again = await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION });
    expect(again.request_hash).not.toBe(opened.request_hash);
  });

  it('asking the same question again resumes the request instead of paying for a second one', async () => {
    const w = setup();
    const { hash } = await asked(w);
    expect(await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION })).toMatchObject({ request_hash: hash, call: null });
    const different = await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: { ...QUESTION, threshold: 5 } });
    expect(different.request_hash).not.toBe(hash);
  });
});

describe('the presentation (RED controls)', () => {
  it('asking again returns the posted answer for a day, and sooner is a new question only when the record has changed', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    const { token, burnTx } = await present(w, w.atlas, challenge);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    await advanceValidation(w.deps, hash);
    const row = await advanceValidation(w.deps, hash) as ValidationRow;
    const again = (minutes: number, over: { burn?: string; witnessed?: number } = {}) => openValidation({
      ...w.deps, now: () => row.answered_at! * 1000 + minutes * 60_000,
      vocabulary: async () => ({ ...w.facts, ...(over.witnessed === undefined ? {} : { 'work.witnessed': over.witnessed }) }),
    }, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION, ...(over.burn ? { burn_tx_hash: over.burn } : {}) });
    expect(await again(23 * 60)).toMatchObject({ request_hash: hash, status: 'answered', call: null });
    expect(await again(14, { witnessed: 1 })).toMatchObject({ request_hash: hash, status: 'answered' });
    // A burn already spent always leads to the answer it bought, never to a new request.
    expect(await again(90 * 24 * 60, { burn: burnTx, witnessed: 1 })).toMatchObject({ request_hash: hash, status: 'answered', call: null });
    const changed = await again(16, { witnessed: 1 });
    expect(changed).toMatchObject({ status: 'open', current_answer: false });
    expect(changed.request_hash).not.toBe(hash);
  });

  it('after a day the same question is a new one', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, (await present(w, w.atlas, challenge)).token);
    await advanceValidation(w.deps, hash);
    const row = await advanceValidation(w.deps, hash) as ValidationRow;
    const later = await openValidation({ ...w.deps, now: () => row.answered_at! * 1000 + 25 * 3_600_000 }, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION });
    expect(later.request_hash).not.toBe(hash);
  });

  it('refuses a presentation made for another request', async () => {
    const w = setup();
    const a = await asked(w);
    const b = await asked(w, { ...QUESTION, threshold: 5 });
    const { token } = await present(w, w.atlas, b.challenge);
    await expect(acceptValidationPresentation(w.deps, w.atlas.wallet, a.hash, token)).rejects.toEqual(refused('challenge_mismatch'));
    expect((await readValidation(w.deps.db, a.hash))!.status).toBe('open');
  });

  it('a no cannot be edited into a yes: only what Provian signed counts, and an edited signature is refused', async () => {
    const w = setup(9_999);
    const { hash, challenge } = await asked(w);
    const { token } = await present(w, w.atlas, challenge);
    type Token = { payload: { reputation: { predicates: { result: boolean }[] } }; provian_jws: string };
    const read = (): Token => JSON.parse(Buffer.from(token, 'base64url').toString()) as Token;
    const write = (t: Token): string => Buffer.from(JSON.stringify(t)).toString('base64url');
    const inside = read();
    const [h, p, s] = inside.provian_jws.split('.');
    const lie = Buffer.from(p, 'base64url').toString().replace('"result":false', '"result":true');
    expect(lie).toContain('"result":true');
    inside.provian_jws = `${h}.${Buffer.from(lie).toString('base64url')}.${s}`;
    await expect(acceptValidationPresentation(w.deps, w.atlas.wallet, hash, write(inside))).rejects.toMatchObject({ status: 403 });
    const outside = read();
    outside.payload.reputation.predicates[0].result = true;
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, write(outside));
    await advanceValidation(w.deps, hash);
    expect(w.registry.posts[0].response).toBe(0);
  });

  it('takes one presentation per request; handing the same one over again is harmless', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    const first = await present(w, w.atlas, challenge); const second = await present(w, w.atlas, challenge);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, first.token);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, first.token);
    await expect(acceptValidationPresentation(w.deps, w.atlas.wallet, hash, second.token)).rejects.toEqual(refused('validation_presented'));
    await expect(challengeValidation(w.deps, w.atlas.wallet, hash)).rejects.toEqual(refused('validation_presented'));
  });

  it('waits for the burn to be final, and reopens the request if the burn fails', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    const { token, burnId } = await present(w, w.atlas, challenge, { finality: 'provisional' });
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'presented' });
    expect(w.registry.posts).toHaveLength(0);
    w.fake.store.get(`pvt_burn_records/${burnId}`)!.finality = 'failed';
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'open', presentation: null, failed_burns: 1 });
    expect(w.registry.posts).toHaveLength(0);
  });
});

describe('a burn spent on its presentation is never stranded', () => {
  it('takes the presentation as it is issued; the agent handing it over too changes nothing', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    const { presentation, token } = await present(w, w.atlas, challenge);
    await takeIssuedPresentation(w.deps, w.atlas.wallet, presentation);
    expect(await readValidation(w.deps.db, hash)).toMatchObject({ status: 'presented' });
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    // Asked again with no memory of the first run: the same request, already presented, nothing to burn.
    expect(await openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION })).toMatchObject({ request_hash: hash, status: 'presented' });
  });

  it('leaves alone a presentation made for anyone else, or by another agent', async () => {
    const w = setup(); const other = agent('other');
    const { hash, challenge } = await asked(w);
    const { presentation } = await present(w, w.atlas, challenge);
    const elsewhere = { ...presentation, payload: { ...presentation.payload, aud: 'other.example' } };
    await takeIssuedPresentation(w.deps, w.atlas.wallet, elsewhere);
    await takeIssuedPresentation(w.deps, other.wallet, presentation);
    expect((await readValidation(w.deps.db, hash))!.status).toBe('open');
  });

  it('finds the presentation by its burn hours later, for the agent that burned and for this request only', async () => {
    const w = setup(); const other = agent('other');
    const a = await asked(w);
    const { burnTx } = await present(w, w.atlas, a.challenge);
    const again = (who: typeof w.atlas, question: unknown, burn: unknown) => openValidation(w.deps, who.wallet, { erc8004_agent_id: AGENT_ID, question, burn_tx_hash: burn });
    // Kept for a month, where any other presentation's copy goes minutes after it expires.
    const kept = w.fake.store.get(`presentation_issued_v1/${burnIdFor('base', burnTx)}`)!.expire_at as { toMillis(): number };
    expect(kept.toMillis()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    w.tick(3 * 3_600_000);
    expect((await again(w.atlas, QUESTION, `0x${'0'.repeat(64)}`)).status).toBe('open');
    await expect(again(w.atlas, QUESTION, 'nope')).rejects.toEqual(refused('burn_tx_hash_invalid'));
    w.registry.owners.set(AGENT_ID, other.wallet.address);
    expect((await again(other, QUESTION, burnTx)).status).toBe('open');
    w.registry.owners.set(AGENT_ID, w.atlas.wallet.address);
    expect(await again(w.atlas, QUESTION, burnTx.toUpperCase().replace('0X', '0x'))).toMatchObject({ request_hash: a.hash, status: 'presented' });
    // The same burn cannot answer another question.
    expect((await again(w.atlas, { ...QUESTION, threshold: 5 }, burnTx)).status).toBe('open');
  });

  it('counts a new attempt only once a burn has failed', async () => {
    const w = setup();
    const { hash, challenge } = await asked(w);
    const open = () => openValidation(w.deps, w.atlas.wallet, { erc8004_agent_id: AGENT_ID, question: QUESTION });
    expect((await open()).attempt).toBe(0);
    const { token, burnId } = await present(w, w.atlas, challenge, { finality: 'provisional' });
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, token);
    expect((await open()).attempt).toBe(0);
    w.fake.store.get(`pvt_burn_records/${burnId}`)!.finality = 'failed';
    await advanceValidation(w.deps, hash);
    expect(await open()).toMatchObject({ request_hash: hash, status: 'open', attempt: 1 });
  });
});

describe('posting', () => {
  async function accepted(w: World): Promise<string> {
    const { hash, challenge } = await asked(w);
    await acceptValidationPresentation(w.deps, w.atlas.wallet, hash, (await present(w, w.atlas, challenge)).token);
    return hash;
  }

  it('posts once while the transaction is unmined, then again with the same bytes if it never lands', async () => {
    const w = setup(); w.registry.mine = false;
    const hash = await accepted(w);
    await Promise.all([advanceValidation(w.deps, hash), advanceValidation(w.deps, hash)]);
    await advanceValidation(w.deps, hash);
    expect(w.registry.posts).toHaveLength(1);
    w.tick(121_000); w.registry.mine = true;
    await advanceValidation(w.deps, hash);
    expect(w.registry.posts).toHaveLength(2);
    expect(w.registry.posts[1]).toEqual(w.registry.posts[0]);
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'answered' });
  });

  it('an ID that moves before a lost answer is sent again gets no answer', async () => {
    const w = setup(); w.registry.mine = false;
    const hash = await accepted(w);
    await advanceValidation(w.deps, hash);
    w.registry.owners.set(AGENT_ID, '0x' + 'ee'.repeat(20));
    // While the first post may still land, nothing is decided.
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'presented' });
    w.tick(121_000);
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'refused', refusal: 'agent_id_not_yours' });
    expect(w.registry.posts).toHaveLength(1);
  });

  it('an answer already in the registry stands, wherever the ID goes afterwards', async () => {
    const w = setup();
    const hash = await accepted(w);
    await advanceValidation(w.deps, hash);
    w.registry.owners.set(AGENT_ID, '0x' + 'ee'.repeat(20));
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'answered', response: 100 });
  });

  it('a request naming a replaced validator key is closed, not signed or sent', async () => {
    const w = setup();
    const hash = await accepted(w);
    w.registry.validator = '0x' + 'cc'.repeat(20);
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'refused', refusal: 'validator_replaced' });
    expect((await readValidation(w.deps.db, hash))!.answer_json).toBeUndefined();
    expect(w.registry.posts).toHaveLength(0);
  });

  it('a run that saw an older state never overwrites a newer one', async () => {
    const w = setup();
    const hash = await accepted(w);
    const key = `${ERC8004_VALIDATIONS_COLLECTION}/${hash}`;
    const meanwhile = (change: object) => async () => { w.fake.store.set(key, { ...w.fake.store.get(key)!, ...change }); return '0x' + 'ee'.repeat(20); };
    // This run finds the ID gone, but by the time it writes, another run is posting.
    w.registry.ownerOf = meanwhile({ posting_until: Number.MAX_SAFE_INTEGER });
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'presented' });
    w.fake.store.set(key, { ...w.fake.store.get(key)!, posting_until: 0 });
    w.registry.ownerOf = meanwhile({ status: 'answered' });
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'answered' });
  });

  it('is not answered until the registry itself holds this answer', async () => {
    const w = setup(); w.registry.mine = false;
    const hash = await accepted(w);
    await advanceValidation(w.deps, hash);
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'presented' });
    w.registry.records.set(hash, { ...w.registry.records.get(hash)!, responseHash: '0x' + '9'.repeat(64), response: 100 });
    expect(await advanceValidation(w.deps, hash)).toMatchObject({ status: 'presented' });
  });

  it('the sweep finishes what an agent left, and one stuck answer does not hold up the rest', async () => {
    const w = setup();
    const first = await accepted(w);
    const { hash: second, challenge } = await asked(w, { ...QUESTION, threshold: 5 });
    await acceptValidationPresentation(w.deps, w.atlas.wallet, second, (await present(w, w.atlas, challenge)).token);
    (w.fake.store.get(`${ERC8004_VALIDATIONS_COLLECTION}/${first}`) as { wallet_id: string }).wallet_id = 'gone';
    expect(await sweepValidations(w.deps)).toEqual({ waiting: 2, answered: 0, failed: 1 });
    expect(await sweepValidations(w.deps)).toEqual({ waiting: 2, answered: 1, failed: 1 });
    expect((await readValidation(w.deps.db, second))!.status).toBe('answered');
  });
});
