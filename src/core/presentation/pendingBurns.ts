/**
 * pendingBurns — a PVT burn is irreversible the moment it is mined, so the phone must never
 * lose one it has broadcast.
 *
 * The relay verifies a burn through its OWN providers: since it accepts the burn
 * once it is mined in one Base block (both providers agree on the receipt and its canonical block),
 * records it `provisional`, and checks 12-block finality afterwards — revoking every benefit of a
 * burn that fails it. Before this module the burn's tx hash lived only in a local variable: a refused record
 * lost it, the screen said "your burn is preserved", and the retry burned AGAIN.
 *
 * Here every burn is saved (tx hash + amount, AsyncStorage — public on-chain data, not a secret)
 * the instant it is broadcast, BEFORE any relay call. Any later attempt for the same amount
 * RESUMES that saved burn instead of burning again. An entry leaves the store only when the
 * product it bought succeeds (`markBurnConsumed`), the relay says it was already consumed, or the
 * relay says the burn tx REVERTED (it burned nothing, so there is nothing to resume).
 *
 * the phone no longer waits for a confirmation, and the relay holds a record (or a
 * pipelined present) until the burn is mined — one call, answered about one Base block (one canonical block)
 * after broadcast, instead of re-posting every 5 s. The retry loop stays for a dropped connection.
 */
import * as Crypto from 'expo-crypto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { translate } from '../../i18n/translate';

export interface PendingBurn {
    txHash: string;
    amountAtomic: string;
    createdAt: number;
    burnId?: string;
    operationId?: string;
    nonce?: number;
    /** What this burn is for, when it may buy that and nothing else. */
    purpose?: string;
}

export interface BurnDeps {
    /** Broadcast the burn (biometric-gated in the app). */
    burn: (amountPvt: string, operationId?: string) => Promise<{ txHash: string; amountAtomic: string; nonce?: number }>;
    /** Record it on the relay (re-verified on-chain there; the relay holds the call until the burn is mined). */
    record: (p: { txHash: string; chain: string; amountAtomic: string; awaitFinality?: boolean }) => Promise<{ burnId: string }>;
    storage?: Pick<typeof AsyncStorage, 'getItem' | 'setItem'>;
    now?: () => number;
    /**
     * The chain's view of a saved burn tx: mined, still pending in the node's pool, or unknown to it
     * (dropped, or never propagated). Lets a phantom saved burn — broadcast, never mined — be
     * forgotten instead of resumed forever.
     */
    txStatus?: (txHash: string) => Promise<'mined' | 'pending' | 'unknown'>;
    sleep?: (ms: number) => Promise<void>;
}

export type BurnStage = 'burning' | 'finalizing';

/** Default record deadline: the relay accepts at inclusion (~one Base block); allow generous relay-provider lag. */
export const BURN_RECORD_DEADLINE_MS = 180_000;
/** Between record attempts — only a dropped connection or the relay's wait bound gets here now. */
export const BURN_RECORD_INTERVAL_MS = 2_000;
/** Compatibility export; elapsed time never authorizes forgetting an unresolved burn. */
export const PHANTOM_BURN_AFTER_MS = 3 * 60_000;

const keyFor = (address: string) => `@provian_pending_burns_v1:${address.toLowerCase()}`;

/** The relay's refusals that mean "not final / not visible yet" — wait and retry. */
export function isTransientRecordError(err: unknown): boolean {
    const m = err instanceof Error ? err.message : String(err ?? '');
    return /insufficient_confirmations|tx_not_found|verification failed|rpc_error|already in progress|burn record failed \(5\d\d\)|network request failed|timed? ?out|abort/i.test(m);
}

/** The relay's "this burn tx mined but REVERTED" refusal — final; the burn burned nothing. */
export function isRevertedBurnError(err: unknown): boolean {
    const m = err instanceof Error ? err.message : String(err ?? '');
    return /\btx_failed\b|reverted on-chain/i.test(m);
}

/**
 * the relay accepted this burn at inclusion and then REVOKED it, because it never
 * reached Base finality. Final: it can never be recorded or used again, so the saved entry is forgotten.
 */
export function isRevokedBurnError(err: unknown): boolean {
    const m = err instanceof Error ? err.message : String(err ?? '');
    return /\bburn_revoked\b|did not reach Base finality/i.test(m);
}

/**
 * The relay's refusals that are final for THIS tx: it mined, but it carries no burn of live PVT
 * from this wallet (for example a burn on the retired token, or a tx sent from another address).
 * The receipt can never change, so the saved entry can never be used and is forgotten.
 */
export function isUnusableBurnError(err: unknown): boolean {
    const m = err instanceof Error ? err.message : String(err ?? '');
    return /\bno_matching_pvt_burn_log\b|\btx_from_mismatch\b|\btx_to_mismatch\b/.test(m);
}

/** The message shown when a saved burn turns out to be unusable (it has already been forgotten). */
export function unusableBurnMessage(): string {
    return translate('humanPresentation.burnUnusable', "This saved PVT burn can't be used: it is not a burn of live PVT from this wallet (it may have used the retired PVT token). It has been cleared from this phone, and your live PVT balance did not change. Tap again to burn afresh.");
}

/** The relay's "this burn already bought something" refusal. */
export function isBurnConsumedError(err: unknown): boolean {
    const m = err instanceof Error ? err.message : String(err ?? '');
    return /already been consumed|already consumed/i.test(m);
}

export class BurnStillFinalizingError extends Error {
    readonly txHash: string;
    constructor(txHash: string) {
        super(translate('humanPresentation.burnStillFinalizing', 'Your PVT burn is on Base but not confirmed yet. It is saved on this phone: try again in a minute and it will be used — nothing is burned twice.'));
        this.name = 'BurnStillFinalizingError';
        this.txHash = txHash;
    }
}

async function load(storage: BurnDeps['storage'], address: string): Promise<PendingBurn[]> {
    try {
        const raw = await storage!.getItem(keyFor(address));
        const parsed = raw ? (JSON.parse(raw) as unknown) : [];
        return Array.isArray(parsed) ? (parsed as PendingBurn[]).filter((b) => typeof b?.txHash === 'string' && typeof b?.amountAtomic === 'string') : [];
    } catch {
        return [];
    }
}

async function save(storage: BurnDeps['storage'], address: string, list: PendingBurn[]): Promise<void> {
    await storage!.setItem(keyFor(address), JSON.stringify(list));
}

/** Every saved, not-yet-consumed burn any product may use (a bid screen offers them before burning again). */
export async function listPendingBurns(address: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<PendingBurn[]> {
    return (await load(storage, address)).filter((b) => b.purpose === undefined);
}

/** Every saved burn kept for one purpose only. */
export async function listPurposedBurns(address: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<PendingBurn[]> {
    return (await load(storage, address)).filter((b) => b.purpose !== undefined);
}

/** The saved, not-yet-consumed burn this wallet can reuse for `amountAtomic`, if any. */
export async function findPendingBurn(address: string, amountAtomic: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<PendingBurn | null> {
    return (await listPendingBurns(address, storage)).find((b) => b.amountAtomic === amountAtomic) ?? null;
}

/**
 * return a BROADCAST burn of exactly `amountAtomic` for `address` without recording it —
 * resume a saved one (with its `burnId` when it is already recorded), or burn `amountPvt` once and
 * save it before returning. The caller hands the tx to a pipelined present, which records it once
 * it is mined; {@link obtainRecordedBurn} records it on its own.
 */
export async function obtainBroadcastBurn(
    opts: { address: string; amountPvt: string; amountAtomic: string; onStage?: (s: BurnStage) => void },
    deps: Pick<BurnDeps, 'burn' | 'storage' | 'now' | 'txStatus'>,
): Promise<{ txHash: string; amountAtomic: string; burnId?: string; resumed: boolean }> {
    const storage = deps.storage ?? AsyncStorage;
    const now = deps.now ?? Date.now;
    let list = await load(storage, opts.address);
    const saved = list.find((b) => b.purpose === undefined && b.amountAtomic === opts.amountAtomic) ?? null;
    if (saved?.txHash) {
        if (saved.operationId && !saved.burnId && deps.txStatus
            && await deps.txStatus(saved.txHash).catch(() => 'mined' as const) !== 'mined') {
            // A fresh approved attempt recovers ONLY the exact saved operation/nonce.
            const recovered = await deps.burn(opts.amountPvt, saved.operationId);
            if (recovered.txHash !== saved.txHash) throw new Error('burn_recovery_hash_changed');
        }
        return { txHash: saved.txHash, amountAtomic: saved.amountAtomic, ...(saved.burnId ? { burnId: saved.burnId } : {}), resumed: true };
    }
    const operationId = saved?.operationId ?? Crypto.randomUUID();
    if (!saved) {
        // Persist the logical burn before signing or wire I/O, including pre-wire crashes.
        list = [...list, { txHash: '', amountAtomic: opts.amountAtomic, createdAt: now(), operationId }];
        await save(storage, opts.address, list);
    }
    opts.onStage?.('burning');
    const b = await deps.burn(opts.amountPvt, operationId);
    await save(storage, opts.address, list.map(entry => entry.operationId === operationId
        ? { ...entry, txHash: b.txHash, amountAtomic: b.amountAtomic, ...(b.nonce === undefined ? {} : { nonce: b.nonce }) } : entry));
    return { txHash: b.txHash, amountAtomic: b.amountAtomic, resumed: !!saved };
}

const purposeKey = (operationId: string): { base: string; attempt: number } => {
    const at = operationId.lastIndexOf('-');
    return { base: operationId.slice(0, at), attempt: Number(operationId.slice(at + 1)) };
};
async function putPurposed(storage: BurnDeps['storage'], address: string, entry: PendingBurn): Promise<void> {
    const list = await load(storage, address);
    await save(storage, address, [...list.filter((b) => b.purpose !== entry.purpose), entry]);
}

/**
 * The burn kept for `purpose`, or a new one that only `purpose` may use. Its operation id comes from
 * the purpose, so a second tab or a crash finds the same signed burn, and its hash is saved before it
 * is sent. A second burn is signed only when the first reverted or can never land. A burn already
 * sent keeps its own amount, whatever is asked for now.
 */
export async function obtainPurposedBurn(
    opts: { address: string; purpose: string; operationBase: string; amountPvt: string; amountAtomic: string; onStage?: (s: BurnStage) => void },
    deps: {
        /** Sign and send. The same operation id is the same transaction. `onSigned` runs before it is sent. */
        burn: (amountPvt: string, operationId: string, onSigned: (txHash: string) => Promise<void>) => Promise<{ txHash: string; amountAtomic: string }>;
        outcome: (txHash: string) => Promise<'mined' | 'reverted' | 'pending' | 'unknown'>;
        storage?: BurnDeps['storage'];
        now?: () => number;
    },
): Promise<{ txHash: string; amountAtomic: string; resumed: boolean }> {
    const storage = deps.storage ?? AsyncStorage;
    let entry = (await load(storage, opts.address)).find((b) => b.purpose === opts.purpose) ?? null;
    const resumed = !!entry?.txHash;
    for (let attempt = 0; ; attempt += 1) {
        if (entry?.txHash) {
            // An unreadable chain is not a reason to sign again: the relay checks the saved burn itself.
            const outcome = await deps.outcome(entry.txHash).catch(() => 'pending' as const);
            if (outcome === 'mined' || outcome === 'pending') return { txHash: entry.txHash, amountAtomic: entry.amountAtomic, resumed };
            if (outcome === 'reverted') entry = await restartPurposedBurn(opts.address, opts.purpose, storage);
        }
        // With no hash saved nothing was ever sent, so the amount can still follow the relay's floor.
        const next: PendingBurn = entry?.txHash ? entry : {
            txHash: '', amountAtomic: opts.amountAtomic, createdAt: (deps.now ?? Date.now)(), purpose: opts.purpose,
            operationId: entry?.operationId ?? `${opts.operationBase}-0`,
        };
        // The journal binds an operation to its amount, so another amount is another operation.
        if (entry !== null && !entry.txHash && entry.amountAtomic !== opts.amountAtomic && entry.operationId) {
            const { base, attempt: used } = purposeKey(entry.operationId);
            next.operationId = `${base}-${used + 1}`;
        }
        await putPurposed(storage, opts.address, next);
        opts.onStage?.('burning');
        const operationId = next.operationId as string;
        try {
            const sent = await deps.burn(atomicToPvt(next.amountAtomic), operationId, (txHash) => putPurposed(storage, opts.address, { ...next, txHash }));
            await putPurposed(storage, opts.address, { ...next, txHash: sent.txHash });
            return { txHash: sent.txHash, amountAtomic: next.amountAtomic, resumed };
        } catch (err) {
            const conflict = err as { code?: unknown; operationId?: unknown };
            if (conflict.code !== 'NONCE_CONFLICT' || conflict.operationId !== operationId || attempt >= 1) throw err;
            // Another transaction took its place for good: this burn can never land.
            entry = await restartPurposedBurn(opts.address, opts.purpose, storage);
        }
    }
}

function atomicToPvt(atomic: string): string {
    const digits = atomic.padStart(19, '0');
    const rest = digits.slice(-18).replace(/0+$/, '');
    return digits.slice(0, -18) + (rest === '' ? '' : `.${rest}`);
}

/** The burn kept for `purpose` can never be used: the next one is a new operation. */
export async function restartPurposedBurn(address: string, purpose: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<PendingBurn | null> {
    const entry = (await load(storage, address)).find((b) => b.purpose === purpose);
    if (!entry?.operationId) return null;
    const { base, attempt } = purposeKey(entry.operationId);
    const fresh: PendingBurn = { txHash: '', amountAtomic: entry.amountAtomic, createdAt: entry.createdAt, purpose, operationId: `${base}-${attempt + 1}` };
    await putPurposed(storage, address, fresh);
    return fresh;
}

/**
 * Hand a kept burn from one purpose to another of the same product. Only a caller that knows no burn
 * for `to` is under way may `replaceUnsigned`, the entry of one that was asked for and never signed.
 */
export async function movePurposedBurn(address: string, from: string, to: string, storage: BurnDeps['storage'] = AsyncStorage, replaceUnsigned = false): Promise<PendingBurn | null> {
    const list = await load(storage, address);
    const entry = list.find((b) => b.purpose === from);
    if (entry === undefined || list.some((b) => b.purpose === to && (b.txHash !== '' || !replaceUnsigned))) return null;
    const moved: PendingBurn = { ...entry, purpose: to };
    await save(storage, address, list.filter((b) => b.purpose !== to).map((b) => (b === entry ? moved : b)));
    return moved;
}

/** What `purpose` bought was delivered. Nothing is written when none is kept: after a wipe that would put the address back. */
export async function forgetPurposedBurn(address: string, purpose: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<void> {
    const list = await load(storage, address);
    if (list.some((b) => b.purpose === purpose)) await save(storage, address, list.filter((b) => b.purpose !== purpose));
}

/**
 * The presentation a broadcast burn paid for was produced: forget the burn. A fresh burn is saved
 * under its tx hash before the relay records it, so it is forgotten by tx hash as well as burn id;
 * forgetting it by burn id alone would leave it "saved", and the next tap would offer a spent burn.
 */
export async function forgetProducedBurn(address: string, broadcast: { txHash: string; burnId?: string }, burnId: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<void> {
    await markBurnConsumed(address, { burnId: broadcast.burnId ?? burnId, txHash: broadcast.txHash }, storage);
}

/** The relay recorded this saved burn (a record, or a pipelined present that refused afterwards). */
export async function rememberRecordedBurn(address: string, txHash: string, burnId: string, storage: BurnDeps['storage'] = AsyncStorage): Promise<void> {
    const current = await load(storage, address);
    await save(storage, address, current.map((b) => (b.txHash === txHash ? { ...b, burnId } : b)));
}

/**
 * Return a relay-recorded burn of exactly `amountAtomic` for `address` resume a saved one, or
 * burn `amountPvt` once and save it, then record it — the relay holds the record until the burn is
 * final. A dropped connection is retried until the deadline; a REVERTED burn is forgotten
 * (it burned nothing) and reported.
 */
export async function obtainRecordedBurn(
    opts: { address: string; amountPvt: string; amountAtomic: string; onStage?: (s: BurnStage) => void; deadlineMs?: number; intervalMs?: number },
    deps: BurnDeps,
): Promise<{ burnId: string; txHash: string; resumed: boolean }> {
    const storage = deps.storage ?? AsyncStorage;
    const now = deps.now ?? Date.now;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const entry = await obtainBroadcastBurn(opts, deps);
    if (entry.burnId) return { burnId: entry.burnId, txHash: entry.txHash, resumed: entry.resumed };

    opts.onStage?.('finalizing');
    const deadline = now() + (opts.deadlineMs ?? BURN_RECORD_DEADLINE_MS);
    for (;;) {
        try {
            const rec = await deps.record({ txHash: entry.txHash, chain: 'base', amountAtomic: entry.amountAtomic, awaitFinality: true });
            await rememberRecordedBurn(opts.address, entry.txHash, rec.burnId, storage);
            return { burnId: rec.burnId, txHash: entry.txHash, resumed: entry.resumed };
        } catch (err) {
            if (isRevertedBurnError(err)) {
                await markBurnConsumed(opts.address, { txHash: entry.txHash }, storage);
                throw new Error('The PVT burn reverted on Base — nothing was burned. Try again.');
            }
            if (isRevokedBurnError(err)) {
                await markBurnConsumed(opts.address, { txHash: entry.txHash }, storage);
                throw new Error('This PVT burn did not confirm on Base, so it cannot be used. Try again.');
            }
            if (isUnusableBurnError(err)) {
                await markBurnConsumed(opts.address, { txHash: entry.txHash }, storage);
                throw new Error(unusableBurnMessage());
            }
            if (!isTransientRecordError(err)) throw err;
            if (now() >= deadline) throw new BurnStillFinalizingError(entry.txHash);
            await sleep(opts.intervalMs ?? BURN_RECORD_INTERVAL_MS);
        }
    }
}

/**
 * Prepare a presentation proof for a broadcast or resumed burn. When resuming a saved burn or when
 * device-binding is required without a prior `beforeCommit` proof for this exact `txHash`, run
 * `preflight` (which includes `withDeviceStatementRecovery`) instead of skipping straight to `buildProof`.
 */
export async function prepareBurnPresentationProof<T>(opts: {
    burnId: string;
    txHash: string;
    resumed?: boolean;
    deviceRequired: boolean;
    prepared?: { proof?: T; hash?: string };
    preflight: (burnId: string) => Promise<T>;
    buildProof: (burnId: string) => Promise<T>;
}): Promise<T> {
    if (opts.prepared?.hash === opts.txHash && opts.prepared.proof !== undefined) {
        return opts.prepared.proof;
    }
    if (opts.deviceRequired || opts.resumed) {
        return await opts.preflight(opts.burnId);
    }
    return await opts.buildProof(opts.burnId);
}

/** The product this burn bought succeeded (or the relay says it is already spent): forget it. */
export async function markBurnConsumed(address: string, ref: { burnId?: string; txHash?: string }, storage: BurnDeps['storage'] = AsyncStorage): Promise<void> {
    const list = await load(storage, address);
    await save(storage, address, list.filter((b) => !((ref.burnId && b.burnId === ref.burnId) || (ref.txHash && b.txHash === ref.txHash))));
}
