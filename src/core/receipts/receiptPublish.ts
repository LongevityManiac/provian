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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ed25519 } from '@noble/curves/ed25519';
import { verifyMessage } from 'ethers';
import { utf8ToBytes } from '@noble/hashes/utils';
import { withBrowserLock } from '../../platform/web/webMeterFiles';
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
    byteLength, fromBase64Url, groupWork, openReceiptText, receiptAnchorOf, ReceiptBuildError, receiptLink, RECEIPT_PART_MAX_BYTES, replaceWork, sealDraft, toBase64Url,
    type OpenBatches, type ReceiptState,
} from './receiptBuild';
import { requestNetworkFee } from './receiptNetworkFee';
import type { DeletedReceipt } from './receiptStore';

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
    | 'BURN_USED' | 'BURN_TOO_SMALL' | 'BURN_NOT_VERIFIED' | 'RECEIPT_CHANGED' | 'NOTHING_LEFT' | 'ID_TAKEN' | 'REFUSED'
    | 'ASKED_ALREADY' | 'ASKED_PENDING';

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
    /** Refuses to lose a burn, a signature or a publication unless `releasing`. */
    save(state: ReceiptState, releasing?: boolean): Promise<void>;
    /** This wallet's deleted drafts that Provian may have published. Throws when one can't be read. */
    deleted(address: string): Promise<DeletedReceipt[]>;
    removeDeleted(receiptId: string): Promise<void>;
    /** True after a local wipe. Nothing is kept, burned or sent from then on. */
    readonly closed?: boolean;
}

export interface PublishDeps {
    readonly store: ReceiptStoreLike;
    readonly address: string;
    /** The signed-in account, or null when the relay has not registered this wallet. */
    readonly accountId: () => Promise<string | null>;
    /** One Face ID, fingerprint or passkey approval around everything inside. `burning` is what it burns, null when it only signs. */
    readonly approve: <T>(run: (wallet: ApprovedWallet) => Promise<T>, burning: bigint | null) => Promise<T>;
    readonly funds: (amountAtomic: bigint) => Promise<BurnFunds>;
    readonly baseBalance: (address: string) => Promise<bigint>;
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

// ─── the burn a draft starts with ───────────────────────────────────────────────

type BurnHome = Pick<PublishDeps, 'store' | 'address' | 'burnStorage'>;
const burnOf = (kept: { readonly txHash: string; readonly amountAtomic: string }): NonNullable<ReceiptState['burn']> =>
    ({ tx_hash: kept.txHash.toLowerCase(), amount_atomic: kept.amountAtomic });

/**
 * The draft with the burn last signed for it. Its hash is saved before it is sent, so after a crash or
 * a lost reply that hash can be the only trace of it.
 */
async function withOwnBurn(state: ReceiptState, deps: BurnHome): Promise<ReceiptState> {
    if (state.burn_free === true || state.published !== undefined) return state;
    const kept = (await listPurposedBurns(deps.address, deps.burnStorage)).find((b) => b.purpose === receiptPurpose(state.receipt_id) && b.txHash);
    if (kept === undefined || kept.txHash.toLowerCase() === state.burn?.tx_hash) return state;
    const { signed: _signed, ...rest } = state;
    return { ...rest, burn: burnOf(kept) };
}

/**
 * Give this draft its own saved burn, or the burn of a receipt that can never use it: one whose draft
 * is gone from this device, or one with nothing left to show. So a burn already made is spent before
 * another is asked for. `publishing` is true inside the one publish that may burn for this draft.
 */
export async function adoptFreeBurn(state: ReceiptState, deps: BurnHome, publishing = false): Promise<ReceiptState> {
    const own = await withOwnBurn(state, deps);
    if (own !== state) await deps.store.save(own, state.burn !== undefined);
    if (own.burn !== undefined || own.burn_free === true || own.published !== undefined || deps.address.toLowerCase() !== own.issuer.address) return own;
    for (const entry of await listPurposedBurns(deps.address, deps.burnStorage)) {
        const id = /^receipt:(rcp_[0-9a-f]{32})$/.exec(entry.purpose ?? '')?.[1];
        if (id === undefined || id === state.receipt_id || !entry.txHash) continue;
        // A draft that can't be read may still need its burn, and must not stand in this one's way.
        const owner = await deps.store.load(id).catch(() => undefined);
        if (owner === undefined || (owner !== null && owner.burn_free !== true)) continue;
        const moved = await movePurposedBurn(deps.address, receiptPurpose(id), receiptPurpose(state.receipt_id), deps.burnStorage, publishing);
        if (moved === null) continue;
        const next: ReceiptState = { ...state, burn: burnOf(moved) };
        await deps.store.save(next);
        if (owner !== null) {
            const { burn: _moved, ...left } = owner;
            await deps.store.save(left, true);
        }
        return next;
    }
    return state;
}

/** A draft as the person should see it when it opens: with its burn, when there is one. */
export async function openDraft(receiptId: string, deps: BurnHome): Promise<ReceiptState | null> {
    const state = await deps.store.load(receiptId);
    if (state === null) return null;
    // A publish running here is the only one that writes this draft.
    return running.has(receiptId) ? withOwnBurn(state, deps) : adoptFreeBurn(state, deps);
}

/** What publishing this draft will burn, for the screen to show and `shownFloorAtomic` to carry. */
export interface BurnPlan {
    /** A burn is saved, so finishing makes no other. */
    readonly burned: boolean;
    /** The burn to show. Null while the relay's minimum is not known. */
    readonly amount: bigint | null;
    readonly short: ReturnType<typeof fundsProblem>;
}
/** `lost`: the last try found that the saved burn never reached Base, so a burn is asked for again. */
export function burnPlan(state: ReceiptState, floor: bigint | null, funds: BurnFunds | null, lost: boolean): BurnPlan {
    const saved = state.burn === undefined ? null : BigInt(state.burn.amount_atomic);
    if (state.burn_free === true || (saved !== null && !lost)) return { burned: saved !== null, amount: saved, short: null };
    // The saved burn is sent again as it was signed, so it can be more than the minimum.
    const amount = floor !== null && saved !== null && saved > floor ? saved : floor;
    return { burned: false, amount, short: amount === null || funds === null ? null : fundsProblem(funds, amount) };
}

// ─── publishing ─────────────────────────────────────────────────────────────────

export interface PublishedReceipt { readonly state: ReceiptState; readonly link: string }

interface Running { stage: PublishStage; readonly watchers: Set<(stage: PublishStage) => void>; readonly result: Promise<PublishedReceipt> }
const running = new Map<string, Running>();

/** Where a publish of this receipt started here is, or null when none is running. */
export const publishStageOf = (receiptId: string): PublishStage | null => running.get(receiptId)?.stage ?? null;

/** Follow a publish already running here: its stages from now on, and its result. Null when none is. */
export function watchPublish(receiptId: string, onStage?: (stage: PublishStage) => void): Promise<PublishedReceipt> | null {
    const held = running.get(receiptId);
    if (held === undefined) return null;
    if (onStage !== undefined) {
        held.watchers.add(onStage);
        onStage(held.stage);
    }
    return held.result;
}

/**
 * Publish this draft: check it, burn once, sign, upload and publish. Safe to call again after any
 * failure. When the relay can't confirm who saw an act, the draft is corrected and `RECEIPT_CHANGED`
 * is thrown, so the person sees what they are about to sign; the burn is kept for it. One try runs at
 * a time, in every tab of a browser.
 */
export function publishReceipt(receiptId: string, deps: PublishDeps): Promise<PublishedReceipt> {
    const held = watchPublish(receiptId, deps.onStage);
    if (held !== null) return held;
    const watchers = new Set(deps.onStage === undefined ? [] : [deps.onStage]);
    const onStage = (stage: PublishStage): void => {
        run.stage = stage;
        watchers.forEach((tell) => tell(stage));
    };
    const run: Running = {
        stage: 'checking', watchers,
        result: Promise.resolve().then(() => {
            onStage('checking');
            return withBrowserLock(`provian-receipt:${receiptId}`, () => publishNow(receiptId, untilWiped({ ...deps, onStage })));
        }).finally(() => running.delete(receiptId)),
    };
    running.set(receiptId, run);
    return run.result;
}

/** The same dependencies, which stop working the moment this wallet is wiped from the device. */
function untilWiped(deps: PublishDeps): PublishDeps & { readonly sleep: NonNullable<PublishDeps['sleep']>; readonly burnStorage: NonNullable<BurnDeps['storage']> } {
    const { sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }), burnStorage = AsyncStorage } = deps;
    const open = (): void => {
        if (deps.store.closed === true) throw new ReceiptPublishError('DRAFT_NOT_FOUND', false);
    };
    return {
        ...deps,
        relay: async (...request) => {
            open();
            return deps.relay(...request);
        },
        sleep: async (ms) => {
            open();
            await sleep(ms);
            open();
        },
        burnStorage: {
            getItem: (key) => burnStorage.getItem(key),
            setItem: async (key, value) => {
                open();
                await burnStorage.setItem(key, value);
            },
        },
    };
}

/** `look`: only finish the draft when the relay already published it, and answer null when it has not. */
async function publishNow(receiptId: string, deps: ReturnType<typeof untilWiped>): Promise<PublishedReceipt>;
async function publishNow(receiptId: string, deps: ReturnType<typeof untilWiped>, look: true): Promise<PublishedReceipt | null>;
async function publishNow(receiptId: string, deps: ReturnType<typeof untilWiped>, look = false): Promise<PublishedReceipt | null> {
    const { sleep } = deps;
    const purpose = receiptPurpose(receiptId);
    const loaded = await deps.store.load(receiptId);
    if (loaded === null) throw new ReceiptPublishError('DRAFT_NOT_FOUND', false);
    let state = await withOwnBurn(loaded, deps);
    const keep = async (next: ReceiptState, releasing = false): Promise<void> => {
        await deps.store.save(next, releasing);
        state = next;
    };
    const stop = (code: PublishProblem, detail = ''): ReceiptPublishError => new ReceiptPublishError(code, state.burn !== undefined, detail);
    /** What was checked is what is burned for and signed, whatever another screen or tab saved meanwhile. */
    const unchanged = async (): Promise<void> => {
        if (JSON.stringify(await deps.store.load(receiptId)) !== JSON.stringify(state)) throw new ReceiptBuildError('DRAFT_CHANGED');
    };
    /** `spent` is false when another burn published it, so this draft's burn is kept for the next receipt. */
    const finish = async (status: unknown, receipt: Receipt, spent = true): Promise<PublishedReceipt> => {
        const { burn_free: _free, ...rest } = state;
        // The same lines may have gone out with others of them hidden. The draft then shows what was published.
        const same = receipt.lines.every((l) => state.lines[l.n - 1]?.salt === l.salt);
        const hidden = new Set(receipt.hidden.map((h) => h.n));
        await keep({
            ...rest, ...(spent ? {} : { burn_free: true }), lines: same ? state.lines.map((l, i) => ({ ...l, hidden: hidden.has(i + 1) })) : state.lines,
            published: {
                at_ms: state.published?.at_ms ?? (deps.now ?? Date.now)(), status: status === 'confirmed' ? 'confirmed' : 'confirming', digest: receiptDigestOf(receipt),
            },
        });
        if (spent) {
            await forgetPurposedBurn(deps.address, purpose, deps.burnStorage).catch(() => undefined);
            await burnSettled();
        }
        return { state, link: receiptLink(state) };
    };
    /** For a burn that published this draft, or failed. It published no deleted receipt and never will, so nothing is kept of those signed for it. */
    const burnSettled = async (): Promise<void> => {
        const burnTx = state.burn?.tx_hash;
        for (const d of await deps.store.deleted(deps.address).catch(() => [])) {
            if (d.burn_tx === burnTx) await deps.store.removeDeleted(d.receipt_id).catch(() => undefined);
        }
    };
    /** What became of the receipts deleted here for the same request. Throws when Provian can't say. */
    const deletedForThis = async (): Promise<DeletedAnswer> => {
        if (state.asker === undefined) return { published: null, open: [] };
        const relay: ReceiptRelay = (...request) => settled(() => deps.relay(...request), sleep, 2);
        return lookAtDeleted(state.asker, { ...deps, relay }).catch((error: unknown) => {
            throw error instanceof ReceiptBuildError ? error : stop('RELAY_UNREACHABLE', error instanceof Error ? error.message : '');
        });
    };
    /**
     * One request gets one receipt. Stops when an earlier receipt for it was published after its draft was
     * deleted here, or still could be with a burn of its own.
     */
    const onlyReceipt = async (): Promise<void> => {
        const { published: first, open } = await deletedForThis();
        if (first !== null) throw stop('ASKED_ALREADY');
        for (const d of open) {
            if (d.burn_tx === state.burn?.tx_hash) continue; // one burn publishes one receipt
            const outcome = await deps.burnOutcome(d.burn_tx).catch(() => 'pending' as const);
            if (outcome === 'mined' || outcome === 'pending') throw stop('ASKED_PENDING');
        }
    };
    /** Whether the receipt Provian published under this id was published with this draft's burn. */
    const spentHere = async (attempts: number): Promise<boolean> => {
        const file = await settled(() => deps.relay('GET', `/${receiptId}/evidence`), sleep, attempts);
        const { burn } = file.body;
        if (file.status !== 200 || !isRec(burn) || typeof burn.tx_hash !== 'string') throw new Error(reasonOf(file));
        return burn.tx_hash.toLowerCase() === state.burn?.tx_hash;
    };
    /** The relay's word on this receipt, when it already published it. */
    const published = async (attempts: number): Promise<PublishedReceipt | null> => {
        const away = (error: unknown): never => {
            throw error instanceof ReceiptPublishError ? error : stop('RELAY_UNREACHABLE', error instanceof Error ? error.message : '');
        };
        const there = await settled(() => deps.relay('GET', `/${receiptId}`), sleep, attempts).catch(away);
        if (there.status !== 200) {
            if (there.body.error !== 'receipt_not_found') throw stop('RELAY_UNREACHABLE', reasonOf(there));
            return null;
        }
        const { status, digest } = there.body;
        const signed = state.signed?.receipt;
        if (signed !== undefined && digest === receiptDigestOf(signed)) return finish(status, signed);
        // The id is random and only this wallet can sign as the issuer, so its own receipt here is this draft as another tab sent it.
        const theirs = there.body.receipt as Receipt;
        if (receiptShapeError(theirs) !== null || receiptDigestOf(theirs) !== digest || theirs.issuer.address !== state.issuer.address) {
            throw state.fixed === true ? await giveUp('ID_TAKEN') : stop('ID_TAKEN');
        }
        return finish(status, theirs, state.burn === undefined || await spentHere(attempts).catch(away));
    };
    const releaseBurn = async (): Promise<void> => {
        const { burn: _burn, signed: _signed, fixed: _fixed, ...rest } = state;
        await keep(rest, true);
    };
    /** This burn can never publish anything. The next try makes a new one, and says so first. */
    const dropBurn = async (code: PublishProblem): Promise<ReceiptPublishError> => {
        // It may have published an earlier receipt for the same request. Then no burn is needed.
        const { published: first } = await deletedForThis();
        // Only a burn that failed published nothing. One that is used may have published any of the deleted ones.
        if (first === null && code === 'BURN_REVERTED') await burnSettled();
        await restartPurposedBurn(deps.address, purpose, deps.burnStorage);
        await releaseBurn();
        return stop(first === null ? code : 'ASKED_ALREADY');
    };
    /** This receipt can never be published. Its burn is kept for the next one. */
    const giveUp = async (code: PublishProblem, detail = ''): Promise<ReceiptPublishError> => {
        await keep({ ...state, burn_free: true });
        return stop(code, detail);
    };

    /** The only shortage a fee request can cover is ETH for a fresh burn. */
    const prepare = async (step: 'ask' | 'burn' | 'sign') => {
        const checkBurn = step !== 'sign';
        let least = 0n;
        if (checkBurn) {
            const account = await deps.accountId().catch(() => null);
            if (account === null || account !== state.actor_id) throw stop('ACCOUNT_NOT_READY');
            least = await preflight(deps, state, sleep).catch((error: unknown) => { throw stop(error instanceof Refusal ? error.code : 'RELAY_UNREACHABLE'); });
        }
        const proofs = await refreshProofs(state, deps.openBatches);
        if (proofs !== null && proofs.state.batches.some((b, i) => b !== state.batches[i])) await keep(proofs.state);
        // With a burn already made the relay itself decides at publish.
        if (checkBurn && proofs === null) throw stop('RELAY_UNREACHABLE');
        if (checkBurn && proofs?.unknown === true) throw stop('BATCH_UNKNOWN');
        const receipt = sealDraft(state);
        const wrong = await rehearse(state, receipt);
        if (wrong !== null) throw state.fixed === true ? await giveUp('REFUSED', wrong.detail) : stop(wrong.code, wrong.detail);
        if (!checkBurn) return { receipt, least, burning: null, gas: 0n };
        const saved = BigInt(state.burn?.amount_atomic ?? 0);
        const amount = saved > least ? saved : least;
        if (amount !== deps.shownFloorAtomic) throw stop('FLOOR_CHANGED');
        const funds = await deps.funds(amount).catch(() => null);
        if (funds === null) throw stop('BALANCE_UNKNOWN');
        const problem = fundsProblem(funds, amount);
        if (problem !== null && !(step === 'ask' && problem === 'NEEDS_ETH')) throw stop(problem);
        return { receipt, least, burning: amount, gas: funds.gas };
    };
    /**
     * Sign the draft for its burn, burning first when there is none on Base or on its way there.
     * Returns whether anything was left to do.
     */
    const burnAndSign = async (): Promise<boolean> => {
        const { burn: held } = state;
        const outcome = held === undefined ? 'unknown' : await deps.burnOutcome(held.tx_hash).catch(() => 'pending' as const);
        if (outcome === 'reverted') throw await dropBurn('BURN_REVERTED');
        if (outcome !== 'unknown' && held !== undefined && state.signed?.burn_tx === held.tx_hash) return false;
        // A burn Base does not know is sent again as it was signed, or replaced when it can never land.
        // Either way PVT is about to be burned, so everything is checked as for a first burn.
        const fee = held === undefined && state.asker?.network_fee !== undefined ? state.asker : null;
        if (fee !== null) {
            const { gas } = await prepare('ask');
            await unchanged();
            const address = state.issuer.address;
            await requestNetworkFee(fee, address, gas, () => deps.baseBalance(address), sleep);
            await unchanged();
        }
        // The fee call can take a minute. Repeat every check, including the current
        // PVT floor and the wallet's own ETH reading, even on a refusal or timeout.
        const { receipt, burning, least } = await prepare(outcome === 'unknown' ? 'burn' : 'sign');
        await unchanged();
        await deps.approve(async (wallet) => {
            await unchanged();
            let burn = held;
            if (burning !== null) {
                await onlyReceipt(); // an earlier try may have ended while the person approved
                deps.onStage?.('burning');
                burn = await burnOnce(wallet, burning, least);
                if (burn.tx_hash !== held?.tx_hash) {
                    const { signed: _signed, ...rest } = state;
                    await keep({ ...rest, burn, fixed: true }, true);
                }
            }
            if (burn === undefined || state.signed?.burn_tx === burn.tx_hash) return;
            await unchanged();
            const signature = await wallet.sign(receiptSigningText(receipt, burn.tx_hash));
            await keep({ ...state, burn, fixed: true, signed: { receipt, burn_tx: burn.tx_hash, signature } });
        }, burning);
        return true;
    };
    /** The burn saved for this receipt sent again, or a new one of `least`. Nothing but the approved amount is sent. */
    const burnOnce = async (wallet: ApprovedWallet, approved: bigint, least: bigint): Promise<NonNullable<ReceiptState['burn']>> => {
        const isSaved = async (): Promise<boolean> =>
            (await listPurposedBurns(deps.address, deps.burnStorage)).some((b) => b.purpose === purpose && b.txHash !== '');
        const wasSaved = await isSaved();
        try {
            return burnOf(await obtainPurposedBurn(
                { address: deps.address, purpose, operationBase: `receipt-burn-${receiptId}`, amountPvt: wholePvt(least), amountAtomic: least.toString() },
                {
                    // `onSigned` runs before anything is sent, and after a burn that can never land was told apart.
                    burn: (pvt, operationId, onSigned) => wallet.burn(pvt, operationId, async (txHash) => {
                        if (pvt !== wholePvt(approved)) throw new Error('burn_not_approved');
                        await onSigned(txHash);
                    }),
                    outcome: deps.burnOutcome, storage: deps.burnStorage, now: deps.now,
                },
            ));
        } catch (error) {
            // A new burn's hash is saved once it is signed, so the next try finds it. A saved one that turned out never to land is let go.
            if (wasSaved && !(await isSaved())) await releaseBurn();
            throw stop('BURN_NOT_FINISHED', error instanceof Error ? error.message : '');
        }
    };

    if (deps.address.toLowerCase() !== state.issuer.address) throw stop('WRONG_WALLET');
    // An earlier try may have finished without hearing so. This also shows the relay is there before any burn.
    const done = await published(look || state.burn === undefined ? 2 : 6);
    if (done !== null || look) return done;
    if (state.burn_free === true) throw new ReceiptPublishError('REFUSED', true);
    // Keeps the burn found above, or takes one that became free since the draft was opened.
    state = await adoptFreeBurn(loaded, deps, true);
    await onlyReceipt();

    let resent = false;
    for (let restarts = 0; ; restarts += 1) {
        if (state.burn === undefined || state.signed?.burn_tx !== state.burn.tx_hash) await burnAndSign();
        const { signed, burn } = state;
        if (signed === undefined || burn === undefined) throw stop('BURN_NOT_FINISHED');
        const reply = await attempt(deps, state, signed, burn, sleep).catch((error: unknown) => {
            throw stop('RELAY_UNREACHABLE', error instanceof Error ? error.message : '');
        });
        if (reply.status === 200) return finish(reply.body.status, signed.receipt);
        const reason = reasonOf(reply);
        // Another tab took over the upload, or the relay's day-long draft ran out: start the upload again.
        if (['upload_token_invalid', 'part_missing', 'receipt_changed', 'draft_expired'].includes(reason) && restarts < 2) continue;
        // Base may have dropped the burn since it was sent. Then waiting never ends, so it is sent again, once.
        if (reason === 'burn_not_mined_yet' && !resent) {
            resent = true;
            if (await burnAndSign()) continue;
        }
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
            await keep(next, true);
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

export type Discarded =
    | { readonly kind: 'removed' }
    /** Provian has it. It is finished here with its link, and nothing was deleted. */
    | { readonly kind: 'published'; readonly state: ReceiptState }
    /** A burn was made for it that `shown` did not have. Nothing was deleted. */
    | { readonly kind: 'changed' };

/**
 * Delete a draft, as the person was `shown` it. It waits for a publish of it in any tab. Once the
 * receipt was signed for a burn, an earlier try may have published it without the app hearing so:
 * Provian is asked first, and without an answer this throws and nothing is deleted.
 */
export function discardReceipt(
    shown: Pick<ReceiptState, 'receipt_id' | 'burn' | 'fixed'>,
    deps: PublishDeps & { readonly store: ReceiptStoreLike & { remove(receiptId: string, left?: DeletedReceipt): Promise<void> } },
): Promise<Discarded> {
    const id = shown.receipt_id;
    return withBrowserLock(`provian-receipt:${id}`, async () => {
        const live = untilWiped(deps);
        const kept = await deps.store.load(id);
        if (kept === null) return { kind: 'removed' };
        if (kept.published !== undefined) return { kind: 'published', state: kept };
        const { burn, fixed, signed, burn_free: free } = await withOwnBurn(kept, live);
        if ((shown.burn === undefined && burn !== undefined) || (shown.fixed !== true && fixed === true)) return { kind: 'changed' };
        if (free !== true && (fixed === true || signed !== undefined)) {
            const done = await publishNow(id, live, true).catch((error: unknown) => {
                // Somebody else's receipt under this number, so this one was never published.
                if (error instanceof ReceiptPublishError && error.code === 'ID_TAKEN') return null;
                throw error;
            });
            if (done !== null) return { kind: 'published', state: done.state };
        }
        const { asker, issuer, link_key } = kept;
        // A request already sent can still publish what was signed, unless Provian refused it for good.
        await deps.store.remove(id, asker !== undefined && kept.signed !== undefined && free !== true ? {
            receipt_id: id, address: issuer.address, link_key, asker, deleted_at_ms: (deps.now ?? Date.now)(), burn_tx: kept.signed.burn_tx,
        } : undefined);
        return { kind: 'removed' };
    });
}

/** What Provian published of a receipt this wallet deleted here, or null when it has none. Throws without an answer. */
export async function deletedButPublished(deleted: DeletedReceipt, relay: ReceiptRelay): Promise<NonNullable<ReceiptState['published']> | null> {
    const { status, body } = await relay('GET', `/${deleted.receipt_id}`);
    if (status === 404 && body.error === 'receipt_not_found') return null;
    const receipt = body.receipt as Receipt;
    if (status !== 200 || receiptShapeError(receipt) !== null || receiptDigestOf(receipt) !== body.digest || typeof body.published_at_ms !== 'number') {
        throw new ReceiptPublishError('RELAY_UNREACHABLE', true);
    }
    if (receipt.issuer.address !== deleted.address) return null;
    return { at_ms: body.published_at_ms, status: body.status === 'confirmed' ? 'confirmed' : 'confirming', digest: receiptDigestOf(receipt) };
}

/** A published receipt with the app to return it to. */
export type ReturnableReceipt = Pick<ReceiptState, 'receipt_id' | 'link_key' | 'asker' | 'published'>;
/** `open`: deleted, not published, and a request sent before that may still publish it. */
export interface DeletedAnswer { readonly published: ReturnableReceipt | null; readonly open: readonly DeletedReceipt[] }
/**
 * Once a draft is deleted nothing here sends it again, so only a request already sent can publish it. The
 * relay's host ends every request within an hour.
 */
const REQUESTS_END_MS = 3_600_000;

/**
 * What became of the receipts deleted here for one request. One that Provian does not have an hour later
 * never comes, and its record is removed. Throws when Provian can't say, or a record can't be read.
 */
export async function lookAtDeleted(
    asker: { readonly host: string; readonly state: string }, deps: Pick<PublishDeps, 'address' | 'relay' | 'now'> & { readonly store: Pick<ReceiptStoreLike, 'deleted' | 'removeDeleted'> },
): Promise<DeletedAnswer> {
    const open: DeletedReceipt[] = [];
    for (const deleted of await deps.store.deleted(deps.address)) {
        if (deleted.asker.host !== asker.host || deleted.asker.state !== asker.state) continue;
        // Read before asking, so the answer is from after the hour. A clock set back does not hold it for longer.
        const over = Math.abs((deps.now ?? Date.now)() - deleted.deleted_at_ms) >= REQUESTS_END_MS;
        const published = await deletedButPublished(deleted, deps.relay);
        if (published !== null) return { published: { receipt_id: deleted.receipt_id, link_key: deleted.link_key, asker: deleted.asker, published }, open: [] };
        if (over) await deps.store.removeDeleted(deleted.receipt_id);
        else open.push(deleted);
    }
    return { published: null, open };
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
