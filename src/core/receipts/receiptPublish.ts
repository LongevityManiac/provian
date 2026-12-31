/**
 * Publish a drafted work receipt and read one back (docs/WORK_RECEIPTS.md).
 *
 * Publishing spends PVT, so every step can be repeated: the draft and the burn's hash are saved
 * before the burn is sent, and trying again takes up the same receipt and the same burn. Before the
 * burn the relay is asked whether it takes this account, the proof of every open batch is asked for
 * again, and the published verifier runs over the whole evidence. After it the person can't change
 * the draft, and the relay is asked what it published before any refusal is believed. One approval
 * covers the burn and the owner's signature.
 */
import { ed25519 } from '@noble/curves/ed25519';
import { verifyMessage } from 'ethers';
import { utf8ToBytes } from '@noble/hashes/utils';
import {
    forgetPurposedBurn, listPurposedBurns, movePurposedBurn, obtainPurposedBurn, restartPurposedBurn, type BurnDeps,
} from '../presentation/pendingBurns';
import {
    actPricingIsSealed, receiptAnswerAad, receiptDigestOf, receiptEmailCommitmentOf, receiptPrivateAad, receiptRedactedDigestOf, receiptSealedOk, receiptShapeError,
    receiptSigningText, redactAct, verifyReceiptEvidence, RECEIPT_EVIDENCE_SCHEMA, RECEIPT_ISS, RECEIPT_SPEC_URL, RECEIPT_STATEMENT_TYP,
    type Receipt, type ReceiptAct, type ReceiptAnswerEntry, type ReceiptBatch, type ReceiptCrypto, type ReceiptWitness,
} from '../meter/receipt-wire';
import { batchLeafOf } from '../meter/meter-wire';
import {
    byteLength, fromBase64Url, groupWork, openReceiptText, receiptAnchorOf, receiptLink, RECEIPT_PART_MAX_BYTES, replaceWork, sealDraft, toBase64Url,
    type OpenBatches, type ReceiptState,
} from './receiptBuild';

const MAX_PARTS = 120;
/** 24 MB, less the 2 MB the relay keeps free for answers. */
const MAX_EVIDENCE_BYTES = 22 * 1024 * 1024;
/** The most ciphertext one answer may hold. */
const ANSWER_MAX_SEALED_CHARS = 8_000;
const NO_BURN = `0x${'0'.repeat(64)}`;
/** The least a receipt may burn, by its published format. The relay may ask for more. */
export const RECEIPT_MIN_BURN_ATOMIC = 5_000_000_000_000_000_000n;

export type PublishProblem =
    | 'DRAFT_NOT_FOUND' | 'WRONG_WALLET' | 'ACCOUNT_NOT_READY' | 'RELAY_UNREACHABLE' | 'FLOOR_UNKNOWN' | 'FLOOR_CHANGED' | 'WOULD_NOT_VERIFY' | 'TOO_LARGE'
    | 'BATCH_UNKNOWN' | 'NEEDS_ETH' | 'NOT_ENOUGH_PVT' | 'BALANCE_UNKNOWN' | 'BURN_NOT_FINISHED' | 'BURN_WAITING' | 'BURN_REVERTED' | 'BURN_REVOKED'
    | 'BURN_USED' | 'BURN_TOO_SMALL' | 'BURN_NOT_VERIFIED' | 'RECEIPT_CHANGED' | 'NOTHING_LEFT' | 'ID_TAKEN' | 'REFUSED';

/** Something stopped a receipt. `burned` says whether its burn is saved; trying again uses that burn. */
export class ReceiptPublishError extends Error {
    constructor(readonly code: PublishProblem, readonly burned: boolean, readonly detail: string = '') {
        super(detail === '' ? code : `${code}: ${detail}`);
        this.name = 'ReceiptPublishError';
    }
}

export type PublishStage = 'checking' | 'burning' | 'waiting' | 'publishing';

/** What the wallet holds and what one burn costs, all in the smallest unit. */
export interface BurnFunds { readonly pvt: bigint; readonly eth: bigint; readonly gas: bigint }

/** The wallet inside one approval. */
export interface ApprovedWallet {
    burn(amountPvt: string, operationId: string, onSigned: (txHash: string) => Promise<void>): Promise<{ txHash: string; amountAtomic: string }>;
    /** EIP-191 over the text. */
    sign(text: string): Promise<string>;
}

export interface ReceiptStoreLike {
    load(receiptId: string): Promise<ReceiptState | null>;
    save(state: ReceiptState): Promise<void>;
}

export interface PublishDeps {
    readonly store: ReceiptStoreLike;
    readonly address: string;
    /** The signed-in account, or null when the relay has not registered this wallet. */
    readonly accountId: () => Promise<string | null>;
    /** One Face ID, fingerprint or passkey approval around everything inside. `burning` is what it burns, null when it only signs. */
    readonly approve: <T>(run: (wallet: ApprovedWallet) => Promise<T>, burning: bigint | null) => Promise<T>;
    readonly funds: (amountAtomic: bigint) => Promise<BurnFunds>;
    readonly burnOutcome: (txHash: string) => Promise<'mined' | 'reverted' | 'pending' | 'unknown'>;
    /** The burn the person was shown. A different one is never made without asking again. */
    readonly shownFloorAtomic: bigint;
    readonly openBatches: (batchHashes: readonly string[]) => Promise<OpenBatches | null>;
    readonly relay: ReceiptRelay;
    readonly burnStorage?: BurnDeps['storage'];
    readonly now?: () => number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly onStage?: (stage: PublishStage) => void;
}

export const receiptPurpose = (receiptId: string): string => `receipt:${receiptId}`;

// ─── the relay ──────────────────────────────────────────────────────────────────

export interface Reply { readonly status: number; readonly body: Record<string, unknown>; readonly retryAfterMs: number | null }
export type ReceiptRelay = (method: 'GET' | 'POST', suffix: string, body?: unknown, token?: string) => Promise<Reply>;

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The receipt routes over `fetch`. They use no account, cookie or app identity. */
export function receiptRelay(baseUrl: string, send: typeof fetch = fetch, timeoutMs = 90_000): ReceiptRelay {
    return async (method, suffix, body, token) => {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), timeoutMs);
        try {
            const response = await send(`${baseUrl.replace(/\/+$/, '')}/v1/receipts${suffix}`, {
                method,
                headers: {
                    accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: stop.signal,
            });
            const reply: unknown = await response.json().catch(() => null);
            const after = Number(response.headers.get('retry-after'));
            return { status: response.status, body: isRec(reply) ? reply : {}, retryAfterMs: Number.isFinite(after) && after > 0 ? after * 1_000 : null };
        } finally {
            clearTimeout(timer);
        }
    };
}

/** Ask until the relay gives an answer that waiting can't change. Every receipt request may be repeated. */
async function settled(call: () => Promise<Reply>, sleep: (ms: number) => Promise<void>, attempts = 6): Promise<Reply> {
    for (let i = 1; ; i += 1) {
        let reply: Reply | null = null;
        try {
            reply = await call();
        } catch (error) {
            if (i >= attempts) throw error;
        }
        // A record of this burn already in progress answers 409 until it is finished.
        const wait = reply === null || reply.status === 429 || reply.status >= 500 || reply.body.error === 'burn_not_available';
        if (reply !== null && (!wait || i >= attempts)) return reply;
        await sleep(Math.min(reply?.retryAfterMs ?? 3_000 * i, 60_000));
    }
}

const reasonOf = (reply: Reply): string => (typeof reply.body.error === 'string' ? reply.body.error : `http_${reply.status}`);

// ─── before the burn ────────────────────────────────────────────────────────────

export const appReceiptCrypto: ReceiptCrypto = {
    recoverEip191(text, signature) {
        if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
        try {
            return verifyMessage(text, signature).toLowerCase();
        } catch {
            return null;
        }
    },
    verifyEd25519(signingInput, signatureB64url, jwkX) {
        try {
            return ed25519.verify(fromBase64Url(signatureB64url), utf8ToBytes(signingInput), fromBase64Url(jwkX));
        } catch {
            return false;
        }
    },
    decodeBase64Url: (value) => new TextDecoder().decode(fromBase64Url(value)),
};

interface Upload { readonly n: number; readonly batch: number; readonly act: ReceiptState['acts'][number]['act']; readonly act_proof: readonly string[] }
/** The visible acts as they are uploaded, whole. The relay publishes a readable one by its hash only. */
function uploadOf(state: ReceiptState): Upload[] {
    return state.lines.flatMap((l, i) => (l.kind === 'work' && !l.hidden
        ? l.acts.map((at) => ({ n: i + 1, batch: state.acts[at].batch, act: state.acts[at].act, act_proof: state.acts[at].act_proof })) : []));
}

export interface Part { readonly batches: ReceiptBatch[]; readonly acts: Upload[] }
export function receiptParts(state: ReceiptState): Part[] {
    const parts: Part[] = [];
    let part: Part | null = null;
    let size = 0;
    let at = new Map<number, number>();
    for (const entry of uploadOf(state)) {
        const bytes = byteLength(entry) + 1;
        const batchBytes = byteLength(state.batches[entry.batch]) + 1;
        if (part === null || size + bytes + (at.has(entry.batch) ? 0 : batchBytes) > RECEIPT_PART_MAX_BYTES) {
            part = { batches: [], acts: [] };
            parts.push(part);
            size = 60;
            at = new Map();
        }
        let index = at.get(entry.batch);
        if (index === undefined) {
            index = part.batches.push(state.batches[entry.batch]) - 1;
            at.set(entry.batch, index);
            size += batchBytes;
        }
        part.acts.push({ ...entry, batch: index });
        size += bytes;
    }
    return parts;
}

/**
 * Run the published verifier over the evidence as the relay will write it, under a throwaway key in
 * place of Provian's. It can't cover the owner's signature, which needs the burn, or what only the
 * relay's own records say. Returns why the receipt would fail, or null.
 */
export async function rehearse(state: ReceiptState, receipt: Receipt): Promise<{ readonly code: 'WOULD_NOT_VERIFY' | 'TOO_LARGE'; readonly detail: string } | null> {
    const uploaded = uploadOf(state);
    const used = [...new Set(uploaded.map((a) => a.batch))];
    const acts = uploaded.map(({ n, batch, act, act_proof }): ReceiptAct => ({
        n, batch: used.indexOf(batch), act_proof, ...(actPricingIsSealed(act) ? { act } : { redacted: redactAct(act) }),
    }));
    const secret = ed25519.utils.randomPrivateKey();
    const x = toBase64Url(ed25519.getPublicKey(secret));
    const digest = receiptDigestOf(receipt);
    const { address } = state.issuer;
    const amount = RECEIPT_MIN_BURN_ATOMIC.toString();
    const encode = (v: unknown): string => toBase64Url(utf8ToBytes(JSON.stringify(v)));
    const signing = `${encode({ alg: 'EdDSA', typ: RECEIPT_STATEMENT_TYP, kid: 'rehearsal' })}.${encode({
        iss: RECEIPT_ISS, receipt_id: state.receipt_id, digest, issuer: address, burn_tx: NO_BURN, burn_token: address, burn_atomic: amount,
        published_at_ms: state.created_at_ms, actor_id: state.actor_id, redacted_digest: receiptRedactedDigestOf(acts.flatMap((a) => (a.redacted ? [a.redacted] : []))),
    })}`;
    const evidence = {
        schema: RECEIPT_EVIDENCE_SCHEMA, spec: RECEIPT_SPEC_URL, receipt, digest,
        signature: { scheme: 'eip191_secp256k1', address, value: '' }, burn: { chain_id: 8453, token: address, tx_hash: NO_BURN, from: address, amount_atomic: amount },
        batches: used.map((i) => state.batches[i]), acts, statement: `${signing}.${toBase64Url(ed25519.sign(utf8ToBytes(signing), secret))}`,
        answers: [], keys: [{ kty: 'OKP', crv: 'Ed25519', x, kid: 'rehearsal' }],
    };
    const report = await verifyReceiptEvidence(evidence, { keys: { rehearsal: x }, minimumBurnAtomic: amount }, appReceiptCrypto, null);
    const failed = report.checks.find((c) => c.result === 'fail' && c.check !== 'owner_signature');
    if (failed !== undefined) return { code: 'WOULD_NOT_VERIFY', detail: failed.reason ?? failed.check };
    if (byteLength(evidence) > MAX_EVIDENCE_BYTES - 100_000 || receiptParts(state).length > MAX_PARTS) return { code: 'TOO_LARGE', detail: '' };
    return null;
}

/**
 * Ask again for the proof of every batch that has none, and take in those now on Base. `unknown` is
 * true when a visible act's batch is not one the relay knows, exactly as it is here.
 */
async function refreshProofs(state: ReceiptState, ask: PublishDeps['openBatches']): Promise<{ readonly state: ReceiptState; readonly unknown: boolean } | null> {
    const waiting = state.batches.filter((b) => b.anchor === undefined);
    if (waiting.length === 0) return { state, unknown: false };
    const known = await ask(waiting.map((b) => b.batch_hash)).catch(() => null);
    if (known === null) return null;
    const recordOf = (b: ReceiptBatch) => {
        const record = known.found.get(b.batch_hash);
        return record?.batch_leaf === batchLeafOf(b) ? record : undefined;
    };
    const visible = new Set(uploadOf(state).map((a) => a.batch));
    return {
        unknown: state.batches.some((b, i) => b.anchor === undefined && visible.has(i) && recordOf(b) === undefined),
        state: { ...state, batches: state.batches.map((b) => {
            const anchor = b.anchor === undefined ? recordOf(b)?.anchor : undefined;
            return anchor ? { ...b, anchor: receiptAnchorOf(anchor) } : b;
        }) },
    };
}

/** Whether this wallet can burn now. Checked before the button, and again before the burn. */
export function fundsProblem(funds: BurnFunds, amountAtomic: bigint): 'NOT_ENOUGH_PVT' | 'NEEDS_ETH' | null {
    if (funds.pvt < amountAtomic) return 'NOT_ENOUGH_PVT';
    return funds.eth < funds.gas ? 'NEEDS_ETH' : null;
}

export function pvtText(atomic: bigint): string {
    const rest = (atomic % 10n ** 18n).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '');
    return `${atomic / 10n ** 18n}${rest ? `.${rest}` : ''}`;
}
const wholePvt = (atomic: bigint): string => {
    const rest = (atomic % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
    return `${atomic / 10n ** 18n}${rest ? `.${rest}` : ''}`;
};

// ─── a burn left by another receipt ─────────────────────────────────────────────

/**
 * Give this draft the burn of a receipt that can never use it: one whose draft is gone from this
 * device, or one with nothing left to show. So a burn already made is spent before another is asked for.
 */
export async function adoptFreeBurn(state: ReceiptState, deps: Pick<PublishDeps, 'store' | 'address' | 'burnStorage'>): Promise<ReceiptState> {
    if (state.burn !== undefined) return state;
    for (const entry of await listPurposedBurns(deps.address, deps.burnStorage)) {
        const id = /^receipt:(rcp_[0-9a-f]{32})$/.exec(entry.purpose ?? '')?.[1];
        if (id === undefined || id === state.receipt_id || !entry.txHash) continue;
        const owner = await deps.store.load(id);
        if (owner !== null && owner.burn_free !== true) continue;
        const moved = await movePurposedBurn(deps.address, receiptPurpose(id), receiptPurpose(state.receipt_id), deps.burnStorage);
        if (moved === null) continue;
        const next: ReceiptState = { ...state, burn: { tx_hash: moved.txHash.toLowerCase(), amount_atomic: moved.amountAtomic } };
        await deps.store.save(next);
        if (owner !== null) {
            const { burn: _moved, ...left } = owner;
            await deps.store.save(left);
        }
        return next;
    }
    return state;
}

// ─── publishing ─────────────────────────────────────────────────────────────────

export interface PublishedReceipt { readonly state: ReceiptState; readonly link: string }

const running = new Map<string, Promise<PublishedReceipt>>();

/**
 * Publish this draft: check it, burn once, sign, upload and publish. Safe to call again after any
 * failure. When the relay can't confirm who saw an act, the draft is corrected and `RECEIPT_CHANGED`
 * is thrown, so the person sees what they are about to sign; the burn is kept for it.
 */
export function publishReceipt(receiptId: string, deps: PublishDeps): Promise<PublishedReceipt> {
    const held = running.get(receiptId);
    if (held !== undefined) return held;
    const run = publishNow(receiptId, deps).finally(() => running.delete(receiptId));
    running.set(receiptId, run);
    return run;
}

async function publishNow(receiptId: string, deps: PublishDeps): Promise<PublishedReceipt> {
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
    const purpose = receiptPurpose(receiptId);
    const loaded = await deps.store.load(receiptId);
    if (loaded === null) throw new ReceiptPublishError('DRAFT_NOT_FOUND', false);
    let state = loaded;
    const keep = async (next: ReceiptState): Promise<void> => {
        await deps.store.save(next);
        state = next;
    };
    const stop = (code: PublishProblem, detail = ''): ReceiptPublishError => new ReceiptPublishError(code, state.burn !== undefined, detail);
    const finish = async (status: unknown, receipt: Receipt): Promise<PublishedReceipt> => {
        await keep({
            ...state, published: {
                at_ms: state.published?.at_ms ?? (deps.now ?? Date.now)(), status: status === 'confirmed' ? 'confirmed' : 'confirming', digest: receiptDigestOf(receipt),
            },
        });
        await forgetPurposedBurn(deps.address, purpose, deps.burnStorage).catch(() => undefined);
        return { state, link: receiptLink(state) };
    };
    /** The relay's word on this receipt, when it already published it. */
    const published = async (attempts: number): Promise<PublishedReceipt | null> => {
        let there: Reply;
        try {
            there = await settled(() => deps.relay('GET', `/${receiptId}`), sleep, attempts);
        } catch (error) {
            throw stop('RELAY_UNREACHABLE', error instanceof Error ? error.message : '');
        }
        if (there.status === 200) {
            const signed = state.signed?.receipt;
            if (signed === undefined || there.body.digest !== receiptDigestOf(signed)) throw state.burn === undefined ? stop('ID_TAKEN') : await giveUp('ID_TAKEN');
            return finish(there.body.status, signed);
        }
        if (there.body.error !== 'receipt_not_found') throw stop('RELAY_UNREACHABLE', reasonOf(there));
        return null;
    };
    /** This burn can never publish anything. The next try makes a new one, and says so first. */
    const dropBurn = async (code: PublishProblem): Promise<ReceiptPublishError> => {
        await restartPurposedBurn(deps.address, purpose, deps.burnStorage);
        const { burn: _burn, signed: _signed, fixed: _fixed, ...rest } = state;
        await keep(rest);
        return stop(code);
    };

    /** This receipt can never be published. Its burn is kept for the next one. */
    const giveUp = async (code: PublishProblem, detail = ''): Promise<ReceiptPublishError> => {
        const kept = (await listPurposedBurns(deps.address, deps.burnStorage)).find((b) => b.purpose === purpose && b.txHash);
        const burn = state.burn ?? (kept === undefined ? undefined : { tx_hash: kept.txHash.toLowerCase(), amount_atomic: kept.amountAtomic });
        await keep({ ...state, ...(burn === undefined ? {} : { burn }), fixed: true, burn_free: true });
        return new ReceiptPublishError(code, true, detail);
    };

    deps.onStage?.('checking');
    if (deps.address.toLowerCase() !== state.issuer.address) throw stop('WRONG_WALLET');
    // An earlier try may have finished without hearing so. This also shows the relay is there before any burn.
    const done = await published(state.burn === undefined ? 2 : 6);
    if (done !== null) return done;
    if (state.burn_free === true) throw new ReceiptPublishError('REFUSED', true);

    if (state.signed === undefined || state.burn === undefined || state.signed.burn_tx !== state.burn.tx_hash) {
        const kept = (await listPurposedBurns(deps.address, deps.burnStorage)).find((b) => b.purpose === purpose && b.txHash);
        const first = state.burn === undefined && kept === undefined;
        let amount = BigInt(state.burn?.amount_atomic ?? kept?.amountAtomic ?? 0);
        if (first) {
            const account = await deps.accountId().catch(() => null);
            if (account === null || account !== state.actor_id) throw stop('ACCOUNT_NOT_READY');
            amount = await preflight(deps, state, sleep).catch((error: unknown) => { throw stop(error instanceof Refusal ? error.code : 'RELAY_UNREACHABLE'); });
        }
        const proofs = await refreshProofs(state, deps.openBatches);
        if (proofs !== null && proofs.state.batches.some((b, i) => b !== state.batches[i])) await keep(proofs.state);
        // With a burn already made the relay itself decides at publish.
        if (first && proofs === null) throw stop('RELAY_UNREACHABLE');
        if (first && proofs?.unknown === true) throw stop('BATCH_UNKNOWN');
        const receipt = sealDraft(state);
        const wrong = await rehearse(state, receipt);
        if (wrong !== null) throw first ? stop(wrong.code, wrong.detail) : await giveUp('REFUSED', wrong.detail);
        if (first) {
            if (amount !== deps.shownFloorAtomic) throw stop('FLOOR_CHANGED');
            const funds = await deps.funds(amount).catch(() => null);
            if (funds === null) throw stop('BALANCE_UNKNOWN');
            const problem = fundsProblem(funds, amount);
            if (problem !== null) throw stop(problem);
        }
        // A burn that is on Base or on its way there is not made again, so the approval must not say it is.
        const outcome = kept === undefined ? null : await deps.burnOutcome(kept.txHash).catch(() => 'pending' as const);
        const burning = (kept === undefined ? state.burn === undefined : outcome === 'reverted' || outcome === 'unknown') ? amount : null;
        await deps.approve(async (wallet) => {
            let burn = state.burn;
            if (burn === undefined || kept !== undefined) {
                deps.onStage?.('burning');
                try {
                    const sent = await obtainPurposedBurn(
                        { address: deps.address, purpose, operationBase: `receipt-burn-${receiptId}`, amountPvt: wholePvt(amount), amountAtomic: amount.toString() },
                        {
                            burn: (pvt, operationId, onSigned) => {
                                if (burning === null) throw new Error('burn_not_approved');
                                return wallet.burn(pvt, operationId, onSigned);
                            },
                            outcome: deps.burnOutcome, storage: deps.burnStorage, now: deps.now,
                        },
                    );
                    burn = { tx_hash: sent.txHash.toLowerCase(), amount_atomic: sent.amountAtomic };
                } catch (error) {
                    // Its hash is saved once it is signed, so the next try finds it.
                    throw stop('BURN_NOT_FINISHED', error instanceof Error ? error.message : '');
                }
                await keep({ ...state, burn, fixed: true });
            }
            const signature = await wallet.sign(receiptSigningText(receipt, burn.tx_hash));
            await keep({ ...state, fixed: true, signed: { receipt, burn_tx: burn.tx_hash, signature } });
        }, burning);
    }

    const { signed, burn } = state;
    if (signed === undefined || burn === undefined) throw stop('BURN_NOT_FINISHED');
    for (let restarts = 0; ; restarts += 1) {
        const reply = await attempt(deps, state, signed, burn, sleep).catch((error: unknown) => {
            throw stop('RELAY_UNREACHABLE', error instanceof Error ? error.message : '');
        });
        if (reply.status === 200) return finish(reply.body.status, signed.receipt);
        const reason = reasonOf(reply);
        // Another tab took over the upload, or the relay's day-long draft ran out: start the upload again.
        if (['upload_token_invalid', 'part_missing', 'receipt_changed', 'draft_expired'].includes(reason) && restarts < 2) continue;
        if (reply.status >= 500 || reply.status === 429 || typeof reply.body.error !== 'string') {
            throw stop(reason === 'burn_not_mined_yet' ? 'BURN_WAITING' : 'RELAY_UNREACHABLE', reason);
        }
        if (reason === 'burn_not_available') throw stop('BURN_WAITING');
        // A refusal can answer a repeat of a request that did publish, so ask what is there before believing it.
        const mine = await published(6);
        if (mine !== null) return mine;
        const refused = Array.isArray(reply.body.acts) ? reply.body.acts.filter((a): a is string => typeof a === 'string') : [];
        if (refused.length > 0 && (reason === 'act_witness_not_confirmed' || reason === 'hardware_report_not_confirmed')) {
            const next = correct(state, reason, new Set(refused));
            if (next === null) throw await giveUp('REFUSED', reason);
            if (next.lines.every((l) => l.hidden)) throw await giveUp('NOTHING_LEFT');
            await keep(next);
            throw stop('RECEIPT_CHANGED');
        }
        if (reason === 'burn_already_used') throw await dropBurn('BURN_USED');
        if (reason === 'burn_revoked') throw await dropBurn('BURN_REVOKED');
        if (reason === 'burn_below_minimum') throw await dropBurn('BURN_TOO_SMALL');
        if (reason === 'burn_not_verified') {
            if (await deps.burnOutcome(burn.tx_hash).catch(() => 'pending' as const) === 'reverted') throw await dropBurn('BURN_REVERTED');
            throw stop('BURN_NOT_VERIFIED');
        }
        // Refused for good as signed. The draft stays as it is, and its burn goes to the next receipt.
        throw await giveUp(reason === 'receipt_id_taken' ? 'ID_TAKEN' : 'REFUSED', reason);
    }
}

class Refusal extends Error {
    constructor(readonly code: PublishProblem) {
        super(code);
    }
}

/** Whether the relay takes receipts from this wallet and account, and the least it asks to be burned. */
async function preflight(deps: PublishDeps, state: ReceiptState, sleep: (ms: number) => Promise<void>): Promise<bigint> {
    const reply = await settled(() => deps.relay('POST', '/preflight', { issuer: state.issuer, actor_id: state.actor_id }), sleep, 2);
    if (reply.body.error === 'issuer_not_found' || reply.body.error === 'act_of_another_account') throw new Refusal('ACCOUNT_NOT_READY');
    const least = reply.body.minimum_burn_atomic;
    if (reply.status !== 200 || reply.body.ok !== true) throw new Refusal('RELAY_UNREACHABLE');
    if (typeof least !== 'string' || !/^[1-9][0-9]{0,40}$/.test(least)) throw new Refusal('FLOOR_UNKNOWN');
    return BigInt(least) > RECEIPT_MIN_BURN_ATOMIC ? BigInt(least) : RECEIPT_MIN_BURN_ATOMIC;
}

/** Start, upload and publish once. Returns the reply that ended it. */
async function attempt(
    deps: PublishDeps, state: ReceiptState, signed: NonNullable<ReceiptState['signed']>, burn: NonNullable<ReceiptState['burn']>, sleep: (ms: number) => Promise<void>,
): Promise<Reply> {
    const id = state.receipt_id;
    deps.onStage?.('waiting');
    const started = await settled(() => deps.relay('POST', '', {
        receipt: signed.receipt, signature: signed.signature, burn_tx_hash: burn.tx_hash, burn_atomic: burn.amount_atomic,
    }), sleep);
    // No token means it is published already.
    if (started.status !== 200 || typeof started.body.upload_token !== 'string') return started;
    const token = started.body.upload_token;
    deps.onStage?.('publishing');
    const parts = receiptParts(state);
    for (let part = 0; part < parts.length; part += 1) {
        const sent = await settled(() => deps.relay('POST', `/${id}/acts`, { part, ...parts[part] }, token), sleep);
        if (sent.status !== 200) return sent;
    }
    return settled(() => deps.relay('POST', `/${id}/publish`, { parts: parts.length }, token), sleep);
}

/**
 * Move or drop the acts the relay named: a chain act it can't place becomes a relay act, a relay act
 * nobody checked is left out, a report that won't verify leaves its act seen by the device.
 */
export function correct(state: ReceiptState, reason: 'act_witness_not_confirmed' | 'hardware_report_not_confirmed', refused: ReadonlySet<string>): ReceiptState | null {
    const entries: { at: number; witness: ReceiptWitness }[] = [];
    let dropped = 0;
    let moved = 0;
    for (const line of state.lines) {
        if (line.kind !== 'work' || line.hidden) continue;
        for (const at of line.acts) {
            if (!refused.has(state.acts[at].act.pe_hash)) entries.push({ at, witness: line.witness });
            else if (reason === 'hardware_report_not_confirmed' && line.witness === 'hardware') {
                entries.push({ at, witness: 'device' });
                moved += 1;
            } else if (line.witness === 'chain') {
                entries.push({ at, witness: 'relay' });
                moved += 1;
            } else dropped += 1;
        }
    }
    return dropped + moved === 0 ? null : replaceWork(state, groupWork(state.acts, entries), dropped);
}

// ─── reading ────────────────────────────────────────────────────────────────────

export interface ReceiptAnswerView {
    readonly answer: 'approved' | 'milestone_accepted' | 'questioned';
    readonly lines: readonly number[];
    readonly answered_at_ms: number;
    /** Whether this link key opens the answer. */
    readonly opened: boolean;
    /** The address that confirmed the answer with a code. */
    readonly email: string | null;
    readonly text: string | null;
}
export interface PublishedReceiptView {
    readonly status: 'confirming' | 'confirmed';
    readonly digest: string;
    readonly published_at_ms: number;
    readonly receipt: Receipt;
    readonly answers: readonly ReceiptAnswerView[];
}

function answerOf(entry: ReceiptAnswerEntry, id: string, digest: string, linkKey: string): ReceiptAnswerView | null {
    try {
        const said: unknown = JSON.parse(appReceiptCrypto.decodeBase64Url(entry.statement.split('.')[1]));
        if (!isRec(said) || said.receipt_id !== id || said.digest !== digest || typeof said.answered_at_ms !== 'number'
            || (said.answer !== 'approved' && said.answer !== 'milestone_accepted' && said.answer !== 'questioned')) return null;
        const words = receiptSealedOk(entry.sealed) && entry.sealed.ciphertext.length <= ANSWER_MAX_SEALED_CHARS
            ? openReceiptText(linkKey, receiptAnswerAad(id), entry.sealed) : null;
        // The relay can't read the sealed words, so an address is shown only when it is the one it sent the code to.
        const confirmed = typeof words?.email === 'string' && typeof words.email_salt === 'string'
            && receiptEmailCommitmentOf(words.email, words.email_salt) === said.email_commitment;
        return {
            answer: said.answer, answered_at_ms: said.answered_at_ms,
            lines: Array.isArray(said.lines) ? said.lines.filter((n): n is number => typeof n === 'number') : [],
            opened: words !== null, email: confirmed ? words?.email as string : null, text: typeof words?.text === 'string' && words.text !== '' ? words.text : null,
        };
    } catch {
        return null;
    }
}

/** One published receipt with its client answers in words, or null when it could not be read. */
export async function readReceipt(receiptId: string, linkKey: string, relay: ReceiptRelay): Promise<PublishedReceiptView | null> {
    const reply = await relay('GET', `/${receiptId}`).catch(() => null);
    if (reply === null || reply.status !== 200) return null;
    const { status, digest, published_at_ms, receipt, answers } = reply.body;
    if (receiptShapeError(receipt) !== null || typeof published_at_ms !== 'number' || receiptDigestOf(receipt as Receipt) !== digest) return null;
    const entries = Array.isArray(answers) ? (answers as unknown[]).filter((a): a is ReceiptAnswerEntry => isRec(a) && typeof a.statement === 'string') : [];
    return {
        status: status === 'confirmed' ? 'confirmed' : 'confirming', digest: digest as string, published_at_ms, receipt: receipt as Receipt,
        answers: entries.flatMap((a) => answerOf(a, receiptId, digest as string, linkKey) ?? []).sort((a, b) => b.answered_at_ms - a.answered_at_ms),
    };
}

/** The names on a published receipt, read with the link key. */
export function receiptNamesOf(receipt: Receipt, linkKey: string): Record<string, unknown> | null {
    return openReceiptText(linkKey, receiptPrivateAad(receipt.receipt_id), receipt.private);
}
