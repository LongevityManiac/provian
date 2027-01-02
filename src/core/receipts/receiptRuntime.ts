/**
 * Work receipts in the app: the person's records, wallet and relay behind `receiptBuild` and
 * `receiptPublish`. App services are loaded when they are used, so nothing here runs in other
 * modules' tests.
 */
import { ethers } from 'ethers';
import { Linking, Platform } from 'react-native';
import { isBaseChainId, builderCodeGas } from '../protocol/builder-code';
import { ActionWallet } from '../security/ActionWallet';
import { withBiometricAction } from '../security/biometricAction';
import { getPhoneMeter } from '../meter/phoneMeterRuntime';
import type { CollectedPes, PhonePeExportProgress } from '../meter/phoneExport';
import { lookupBatchProofs } from '../meter/receivedProofs';
import { createRelayMeterTransport } from '../meter/meterTransport';
import { resolveRelayBaseUrl } from '../relay/DevHostDiscovery';
import { PVT9_TOKEN } from '../chains/evm/config';
import { currentProtocolDeployment } from '../protocol/runtime';
import SeedManager from '../wallet/SeedManager';
import TransactionService from '../wallet/TransactionService';
import RelayAPIService from '../../services/RelayAPIService';
import { useWalletStore } from '../../store/walletStore';
import { translate } from '../../i18n/translate';
import { withBrowserLock } from '../../platform/web/webMeterFiles';
import { receiptReturnUrl, type ReceiptLinkRequest } from '../meter/receipt-request';
import { accountIn, draftReceipt, projectsIn, ReceiptBuildError, type DraftRequest, type LeftOut, type OpenBatches, type ReceiptAsker, type ReceiptState } from './receiptBuild';
import {
    adoptFreeBurn, discardReceipt, lookAtDeleted, openDraft as openStoredDraft, publishReceipt, pvtText, readReceipt, receiptRelay, RECEIPT_MIN_BURN_ATOMIC,
    type BurnFunds, type Discarded, type PublishDeps, type PublishedReceipt, type PublishedReceiptView, type PublishStage, type ReturnableReceipt,
} from './receiptPublish';
import { receiptStore, type DeletedReceipt, type ReceiptStore } from './receiptStore';

const BASE = PVT9_TOKEN.chainId;
/** What a PVT burn uses on Base when the node will not simulate one, as with an empty wallet. */
const BURN_GAS_FALLBACK = 80_000n;

const relay = () => receiptRelay(resolveRelayBaseUrl());

function walletAddress(): string {
    const { address } = useWalletStore.getState();
    if (!address) throw new ReceiptBuildError('ACCOUNT_UNKNOWN');
    return address;
}

async function openBatches(hashes: readonly string[]): Promise<OpenBatches | null> {
    if (hashes.length === 0) return { missing: new Set(), found: new Map() };
    const call = createRelayMeterTransport(RelayAPIService).getBatchProofs;
    if (call === undefined) return null;
    const answer = await lookupBatchProofs((h, roots) => call(h, roots), hashes);
    return answer.ok ? { missing: answer.missing, found: answer.found } : null;
}

/** Whether `readRecords` can run now without asking for Face ID or a passkey. */
export async function recordsOpen(): Promise<boolean> {
    return (await import('../commons/threadCrypto')).cachedMessageKeyPair() !== null;
}

/** The person's records in one stretch of time. Asks for Face ID only when the records can't be opened without it. */
export async function readRecords(
    window: { readonly fromMs: number; readonly toMs: number }, onProgress?: (p: PhonePeExportProgress) => void,
): Promise<CollectedPes> {
    const { cachedMessageKeyPair, getMessageKeyPair } = await import('../commons/threadCrypto');
    const owner = { walletId: await RelayAPIService.getRelayWalletId().catch(() => null), address: walletAddress() };
    const meter = getPhoneMeter();
    if (cachedMessageKeyPair() !== null) return meter.collectActs({ owner, window, onProgress });
    const reason = translate('biometricPrompts.readRecordsForReceipt', 'Read your records for this receipt');
    return withBiometricAction(reason, async (biometricAction) => {
        await getMessageKeyPair(reason, biometricAction);
        return meter.collectActs({ owner, window, onProgress, biometricAction });
    });
}

export { projectsIn };

/** Draft a receipt and keep it on this device. Nothing is burned or published. */
export async function makeDraft(collected: CollectedPes, request: DraftRequest): Promise<ReceiptState> {
    const address = walletAddress();
    const store = receiptStore(); // this wallet's: a wipe meanwhile closes it
    const actorId = await RelayAPIService.getUserId() ?? accountIn(collected);
    if (actorId === null) throw new ReceiptBuildError('ACCOUNT_UNKNOWN');
    const waiting = [...collected.pes, ...collected.received]
        .flatMap((l) => (l.inclusion !== null && l.inclusion.anchor === undefined && l.inclusion.batch.actor_id === actorId ? [l.inclusion.batch.batch_hash] : []));
    const draft = draftReceipt({ collected, request, address, actorId, open: await openBatches([...new Set(waiting)]), now: Date.now() });
    if (draft.lines.length === 0) return draft; // the screen says why, and nothing is kept
    await store.save(draft);
    return adoptFreeBurn(draft, { store, address });
}

export type { ReturnableReceipt };
/** The receipt a request already has: one kept here, or one that was published although its draft was deleted here. */
export type AskedReceipt = { readonly receiptId: string } | { readonly deleted: ReturnableReceipt };

/** The receipt for a request, and the deleted ones for it that may still be published. A published one always comes first. */
async function lookForAsked(asker: { readonly host: string; readonly state: string }): Promise<{ readonly made: AskedReceipt | null; readonly open: readonly DeletedReceipt[] }> {
    const address = walletAddress();
    try {
        const store = receiptStore();
        const kept = await store.findAsked(address, asker);
        const here = kept === null ? null : { receiptId: kept.receiptId };
        if (kept?.published === true) return { made: here, open: [] };
        const { published, open } = await lookAtDeleted(asker, { store, address, relay: relay() });
        return { made: published === null ? here : { deleted: published }, open };
    } catch (error) {
        throw error instanceof ReceiptBuildError ? error : new ReceiptBuildError('ASKED_UNKNOWN');
    }
}

/**
 * The receipt this device already made for another app's request, or null when there is none. Throws
 * when that can't be told, because a second receipt for one request would burn a second time.
 */
export async function findAsked(asker: { readonly host: string; readonly state: string }): Promise<AskedReceipt | null> {
    return (await lookForAsked(asker)).made;
}

/** One at a time in every tab: finding a request's receipt, and what follows when there is none. */
const aloneAsking = <T>(run: () => Promise<T>): Promise<T> => withBrowserLock('provian-receipt-request', run);

/**
 * Draft the receipt another app asked for, from everything in its dates or from `records` alone. One
 * request makes one receipt: when this or another tab already drafted it, that draft is the answer.
 */
export function makeAskedDraft(
    collected: CollectedPes, request: ReceiptLinkRequest, host: string, records: readonly string[] | undefined,
): Promise<{ readonly made: AskedReceipt | null; readonly leftOut: readonly LeftOut[] }> {
    return aloneAsking(async () => {
        const made = await findAsked({ host, state: request.state });
        if (made !== null) return { made, leftOut: [] };
        const draft = await makeDraft(collected, { fromMs: request.from_ms, toMs: request.to_ms, asked: { request, host, ...(records !== undefined ? { records } : {}) } });
        return { made: draft.lines.length === 0 ? null : { receiptId: draft.receipt_id }, leftOut: draft.left_out };
    });
}

async function leaveTo(url: string): Promise<void> {
    if (Platform.OS === 'web') window.location.assign(url);
    else await Linking.openURL(url);
}
/** Go back to the app that asked, with its published receipt. */
export async function returnToAsker(state: ReturnableReceipt): Promise<void> {
    const { asker, published } = state;
    if (asker === undefined || published === undefined) throw new Error('receipt_not_ready_to_return');
    await leaveTo(receiptReturnUrl(asker, { status: published.status, receipt_id: state.receipt_id, link_key: state.link_key, records: asker.records ?? null }));
}
/** Go back to the app that asked, without a receipt. */
export async function declineAsker(asker: Pick<ReceiptAsker, 'return_url' | 'state'>): Promise<void> {
    await leaveTo(receiptReturnUrl(asker, { status: 'declined' }));
}
/**
 * Say no to a request that has no receipt. When it has one, here or from another tab, that is the answer
 * and nothing is sent. While a deleted one may still be published, this throws `ASKED_PENDING` and nothing
 * is sent: "declined" could turn out false.
 */
export function declineRequest(request: Pick<ReceiptLinkRequest, 'return_url' | 'state'>, host: string): Promise<AskedReceipt | null> {
    return aloneAsking(async () => {
        const { made, open } = await lookForAsked({ host, state: request.state });
        if (made !== null) return made;
        for (const { burn_tx } of open) {
            // A burn that failed publishes nothing.
            if (await burnOutcome(burn_tx).catch(() => 'pending' as const) !== 'reverted') throw new ReceiptBuildError('ASKED_PENDING');
        }
        await declineAsker(request);
        return null;
    });
}

/** Receipts on this device that can't be opened. They can only be removed. */
export function unreadableReceipts(): Promise<string[]> {
    return receiptStore().unreadable();
}
/** Whether one receipt's draft is here and can't be opened. */
export function receiptUnreadable(receiptId: string): Promise<boolean> {
    return receiptStore().draftShut(receiptId);
}
/** Remove a receipt that can't be opened. One that opens after all stays. */
export function removeUnreadable(receiptId: string): Promise<void> {
    return withBrowserLock(`provian-receipt:${receiptId}`, async () => {
        const store = receiptStore();
        if (await store.draftShut(receiptId) || (await store.unreadable()).includes(receiptId)) await store.forget(receiptId);
    });
}

/** A kept draft with its burn, or with one an earlier receipt left. Null when it is not on this device. */
export async function openDraft(receiptId: string): Promise<ReceiptState | null> {
    return openStoredDraft(receiptId, { store: receiptStore(), address: walletAddress() });
}

/** The least one receipt burns, from the relay. Null when it could not be read: a burn never runs at a guess. */
export async function receiptFloor(): Promise<bigint | null> {
    const floor = await RelayAPIService.getPresentationFloor();
    if (floor === null) return null;
    const least = ethers.parseUnits(String(floor.pe_fact), 18);
    return least > RECEIPT_MIN_BURN_ATOMIC ? least : RECEIPT_MIN_BURN_ATOMIC;
}

/** PVT held, ETH held on Base and the ETH one burn may cost. */
export async function receiptFunds(amountAtomic: bigint): Promise<BurnFunds> {
    await currentProtocolDeployment();
    const from = walletAddress();
    const provider = TransactionService.providerFor(BASE);
    const pvt = new ethers.Contract(PVT9_TOKEN.address, ['function balanceOf(address) view returns (uint256)', 'function burn(uint256 amount)'], provider);
    const data = pvt.interface.encodeFunctionData('burn', [amountAtomic]);
    const [held, eth, fees, estimate] = await Promise.all([
        pvt.balanceOf(from) as Promise<bigint>, provider.getBalance(from), provider.getFeeData(),
        provider.estimateGas({ from, to: PVT9_TOKEN.address, data }).catch(() => BURN_GAS_FALLBACK),
    ]);
    const gas = estimate + (isBaseChainId(BASE) ? builderCodeGas(data) : 0n);
    // Base also takes a small fee for posting the transaction to Ethereum, so ask for a quarter more.
    return { pvt: held, eth, gas: (gas * (fees.maxFeePerGas ?? 100_000_000n) * 5n) / 4n };
}

/** Open the app's Coinbase purchase on ETH on Base. False when it could not be started. */
export async function buyEthOnBase(): Promise<boolean> {
    const { generateCoinbaseOnRampURL } = await import('../onramp/OnRampManager');
    const url = await generateCoinbaseOnRampURL(walletAddress(), { defaultAsset: 'ETH', presetFiatAmount: 5 });
    if (url === null) return false;
    const browser = await import('expo-web-browser');
    await browser.openBrowserAsync(url, { dismissButtonStyle: 'close', showTitle: true });
    return true;
}

async function burnOutcome(txHash: string): Promise<'mined' | 'reverted' | 'pending' | 'unknown'> {
    const provider = TransactionService.providerFor(BASE);
    const receipt = await provider.getTransactionReceipt(txHash);
    if (receipt !== null) return receipt.status === 0 ? 'reverted' : 'mined';
    return await provider.getTransaction(txHash) === null ? 'unknown' : 'pending';
}

function publishing(shownFloorAtomic: bigint, onStage?: (stage: PublishStage) => void): PublishDeps & { readonly store: ReceiptStore } {
    return {
        store: receiptStore(), address: walletAddress(), accountId: () => RelayAPIService.getUserId(),
        approve: (run, burning) => withBiometricAction(
            burning === null ? translate('biometricPrompts.signReceipt', 'Sign this receipt')
                : translate('biometricPrompts.publishReceipt', `Burn ${pvtText(burning)} PVT and sign this receipt`, { amount: pvtText(burning) }),
            (action) => run({
                burn: (amount, operationId, beforeCommit) => TransactionService.burnPVT({ amount, operationId, beforeCommit }, action),
                sign: async (text) => new ActionWallet(await SeedManager.getEVMPrivateKey(action), action).signMessage(text),
            }),
        ),
        baseBalance: (address) => TransactionService.providerFor(BASE).getBalance(address),
        funds: receiptFunds, burnOutcome, shownFloorAtomic, openBatches, relay: relay(), onStage,
    };
}
/** Burn once, sign and publish, or finish what an earlier try began. */
export function publishDraft(receiptId: string, shownFloorAtomic: bigint, onStage?: (stage: PublishStage) => void): Promise<PublishedReceipt> {
    return publishReceipt(receiptId, publishing(shownFloorAtomic, onStage));
}
/** Delete a draft, unless it was published, or Provian can't be asked whether it was. Nothing is burned or signed. */
export function discardDraft(shown: ReceiptState): Promise<Discarded> {
    return discardReceipt(shown, publishing(0n));
}

/** Read a published receipt and its client answers, and keep the newest status here. */
export async function refreshReceipt(receiptId: string, linkKey: string): Promise<PublishedReceiptView | null> {
    const store = receiptStore();
    const view = await readReceipt(receiptId, linkKey, relay());
    if (view === null) return null;
    const state = await store.load(receiptId).catch(() => null);
    if (state?.published !== undefined && state.published.digest === view.digest && state.published.status !== view.status) {
        await store.save({ ...state, published: { ...state.published, status: view.status } });
    }
    return view;
}

/** Save the evidence file: a download in a browser, the share sheet on a phone. */
export async function downloadEvidence(receiptId: string): Promise<void> {
    const response = await fetch(`${resolveRelayBaseUrl().replace(/\/+$/, '')}/v1/receipts/${receiptId}/evidence`, { headers: { accept: 'application/json' } });
    const text = response.ok ? await response.text() : '';
    const evidence = (() => {
        try {
            return JSON.parse(text) as { receipt?: { receipt_id?: unknown } } | null;
        } catch {
            return null;
        }
    })();
    if (evidence?.receipt?.receipt_id !== receiptId) throw new Error('receipt_evidence_unreadable');
    const name = `${receiptId}.json`;
    if (Platform.OS === 'web') {
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        return;
    }
    const fs = await import('expo-file-system/legacy');
    const path = `${fs.cacheDirectory ?? ''}${name}`;
    await fs.writeAsStringAsync(path, text);
    const sharing = await import('expo-sharing');
    await sharing.shareAsync(path, { mimeType: 'application/json', UTI: 'public.json' });
}
