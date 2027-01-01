/**
 * Where work receipt drafts are kept on this device. A draft holds the client's name, the notes and
 * the link key, so each file is encrypted under one key that lives in the secure store. The files
 * are in the app's document directory on a phone and in IndexedDB in a browser; a local wipe
 * removes them and the key.
 */
import { gcm } from '@noble/ciphers/aes';
import { utf8ToBytes } from '@noble/hashes/utils';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { createExpoMeterFiles } from '../meter/meterFiles';
import { indexedDbTextKv, withBrowserLock } from '../../platform/web/webMeterFiles';
import { fromBase64Url, hiddenCount, randomBytes, ReceiptBuildError, toBase64Url, type ReceiptAsker, type ReceiptNames, type ReceiptState } from './receiptBuild';
import type { Receipt } from '../meter/receipt-wire';

const KEY_ITEM = 'provian_receipt_store_key';
const KEY_OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const DIR = 'work_receipts';
const ID = /^rcp_[0-9a-f]{32}$/;

export interface ReceiptFiles {
    read(name: string): Promise<string | null>;
    write(name: string, text: string): Promise<void>;
    remove(name: string): Promise<void>;
    list(): Promise<string[]>;
}

/** What the list of receipts shows, kept apart so listing never opens a whole draft. */
export interface ReceiptSummary {
    readonly receipt_id: string;
    readonly created_at_ms: number;
    readonly address: string;
    readonly names: ReceiptNames;
    readonly scope: Receipt['scope'];
    readonly link_key: string;
    readonly line_count: number;
    readonly hidden_count: number;
    readonly burned: boolean;
    readonly burn_free: boolean;
    readonly published?: ReceiptState['published'];
    /** The request another app made for it. */
    readonly asker?: { readonly host: string; readonly state: string };
}

/**
 * What is kept of a deleted draft that another app asked for and that was signed for its burn: enough
 * to return the receipt if Provian turns out to have published it. No names, notes or lines.
 */
export interface DeletedReceipt {
    readonly receipt_id: string;
    readonly address: string;
    readonly link_key: string;
    readonly asker: ReceiptAsker;
}

export function summaryOf(state: ReceiptState): ReceiptSummary {
    return {
        receipt_id: state.receipt_id, created_at_ms: state.created_at_ms, address: state.issuer.address, names: state.names, scope: state.scope,
        link_key: state.link_key, line_count: state.lines.length, hidden_count: hiddenCount(state),
        burned: state.burn !== undefined, burn_free: state.burn_free === true,
        ...(state.published !== undefined ? { published: state.published } : {}),
        ...(state.asker !== undefined ? { asker: { host: state.asker.host, state: state.asker.state } } : {}),
    };
}

/** Runs alone in this app and across a browser's tabs. It can't be asked for again from inside. */
const alone = <T>(run: () => Promise<T>): Promise<T> => withBrowserLock('provian-receipt-store', run);
/** What a screen that opened the draft earlier may not know of, and so may not write away. */
const KEPT = ['burn', 'signed', 'fixed', 'published'] as const;

export class ReceiptStore {
    private key: Promise<Uint8Array> | null = null;
    private wiped = false;

    constructor(private readonly files: ReceiptFiles) {}

    /** True once this wallet's receipts were wiped. Nothing is read or written here again. */
    get closed(): boolean {
        return this.wiped;
    }
    private assertOpen(): void {
        if (this.wiped) throw new Error('receipt_store_closed');
    }

    private async storeKey(): Promise<Uint8Array> {
        this.assertOpen();
        this.key ??= alone(async () => {
            this.assertOpen();
            const held = await SecureStore.getItemAsync(KEY_ITEM, KEY_OPTIONS);
            if (held !== null) return fromBase64Url(held);
            const made = randomBytes(32);
            await SecureStore.setItemAsync(KEY_ITEM, toBase64Url(made), KEY_OPTIONS);
            return made;
        }).catch((error: unknown) => {
            this.key = null;
            throw error;
        });
        return this.key;
    }

    private async put(name: string, value: unknown): Promise<void> {
        const iv = randomBytes(12);
        const sealed = gcm(await this.storeKey(), iv, utf8ToBytes(name)).encrypt(utf8ToBytes(JSON.stringify(value)));
        await this.files.write(name, `${toBase64Url(iv)}.${toBase64Url(sealed)}`);
    }

    private async get(name: string): Promise<unknown> {
        const text = await this.files.read(name);
        if (text === null) return null;
        const [iv, sealed] = text.split('.');
        return JSON.parse(new TextDecoder().decode(gcm(await this.storeKey(), fromBase64Url(iv), utf8ToBytes(name)).decrypt(fromBase64Url(sealed)))) as unknown;
    }

    async load(receiptId: string): Promise<ReceiptState | null> {
        if (!ID.test(receiptId)) return null;
        const state = await this.get(`${receiptId}.draft`) as ReceiptState | null;
        if (state !== null && (state.v !== 1 || state.receipt_id !== receiptId)) throw new Error('receipt_draft_damaged');
        return state;
    }

    /**
     * Keep a draft. A write that would lose its burn, signature or publication is refused with
     * `DRAFT_CHANGED`, unless the caller is `releasing` them.
     */
    async save(state: ReceiptState, releasing = false): Promise<void> {
        await this.storeKey(); // before the lock, which it may need itself
        await alone(async () => {
            const held = await this.load(state.receipt_id);
            if (!releasing && held !== null && KEPT.some((k) => held[k] !== undefined && state[k] === undefined)) throw new ReceiptBuildError('DRAFT_CHANGED');
            await this.put(`${state.receipt_id}.draft`, state);
            await this.put(`${state.receipt_id}.summary`, summaryOf(state));
        });
    }

    /** Every readable receipt this wallet made here, newest first. */
    async list(address: string): Promise<ReceiptSummary[]> {
        const names = (await this.files.list()).filter((n) => n.endsWith('.summary'));
        const all = await Promise.all(names.map((n) => this.get(n).catch(() => null) as Promise<ReceiptSummary | null>));
        return all.filter((s): s is ReceiptSummary => s !== null && s.address === address.toLowerCase())
            .sort((a, b) => b.created_at_ms - a.created_at_ms);
    }

    /**
     * The receipt already made here for this request, published or not. One that can never be
     * published doesn't count, so the app can ask again. One that can't be read might be the answer, so
     * it stops the search with `DRAFTS_UNREADABLE`: a second receipt would burn a second time.
     */
    async findAsked(address: string, asker: { readonly host: string; readonly state: string }): Promise<string | null> {
        const all = await this.every('.summary', async (name) => {
            const summary = await this.get(name).catch(() => null) as ReceiptSummary | null;
            if (summary !== null) return summary;
            const state = await this.load(name.slice(0, -'.summary'.length));
            return state === null ? null : summaryOf(state);
        });
        const made = all.filter((s) => s.address === address.toLowerCase() && s.asker?.host === asker.host && s.asker.state === asker.state);
        return (made.find((s) => s.published !== undefined) ?? made.find((s) => !s.burn_free))?.receipt_id ?? null;
    }

    /** Deleted drafts made for this request that Provian may have published. */
    async findDeleted(address: string, asker: { readonly host: string; readonly state: string }): Promise<DeletedReceipt[]> {
        const all = await this.every('.deleted', (name) => this.get(name) as Promise<DeletedReceipt | null>);
        return all.filter((d) => d.address === address.toLowerCase() && d.asker.host === asker.host && d.asker.state === asker.state);
    }

    /** Every file of one kind, or `DRAFTS_UNREADABLE` when one is there and does not open. */
    private async every<T>(kind: string, read: (name: string) => Promise<T | null>): Promise<T[]> {
        const names = (await this.files.list()).filter((n) => n.endsWith(kind));
        const all = await Promise.all(names.map(async (name) => {
            const found = await read(name).catch(() => null);
            // Another tab may have removed it meanwhile.
            if (found === null && await this.files.read(name) !== null) throw new ReceiptBuildError('DRAFTS_UNREADABLE');
            return found;
        }));
        return all.filter((x): x is Awaited<T> => x !== null) as T[];
    }

    /** Remove a draft. `left` is what to keep of it. */
    async remove(receiptId: string, left?: DeletedReceipt): Promise<void> {
        if (!ID.test(receiptId)) return;
        if (left !== undefined) await this.put(`${receiptId}.deleted`, left);
        await this.files.remove(`${receiptId}.summary`);
        await this.files.remove(`${receiptId}.draft`);
    }

    /**
     * The local wipe. The store closes first, so a publish still running stops and can't write the
     * names back; then the key goes, so nothing left behind can be opened, then every file.
     */
    async clear(): Promise<void> {
        this.wiped = true;
        if (instance === this) instance = null;
        await alone(async () => {
            this.key = null;
            await SecureStore.deleteItemAsync(KEY_ITEM);
            for (const name of await this.files.list()) await this.files.remove(name);
        });
    }
}

const browserFiles: ReceiptFiles = {
    read: (name) => indexedDbTextKv.get(`${DIR}/${name}`),
    write: (name, text) => indexedDbTextKv.set(`${DIR}/${name}`, text),
    remove: (name) => indexedDbTextKv.delete(`${DIR}/${name}`),
    list: async () => (await indexedDbTextKv.keysWithPrefix(`${DIR}/`)).map((k) => k.slice(DIR.length + 1)),
};

function phoneFiles(): ReceiptFiles {
    const files = createExpoMeterFiles(DIR);
    return {
        read: (name) => files.read(name),
        write: (name, text) => files.writeAtomic(name, text),
        list: () => files.list(''),
        async remove(name) {
            const fs = await import('expo-file-system/legacy');
            await fs.deleteAsync(`${fs.documentDirectory ?? ''}${DIR}/${name}`, { idempotent: true });
            await fs.deleteAsync(`${fs.documentDirectory ?? ''}${DIR}/${name}.tmp`, { idempotent: true });
        },
    };
}

let instance: ReceiptStore | null = null;
export function receiptStore(): ReceiptStore {
    instance ??= new ReceiptStore(Platform.OS === 'web' ? browserFiles : phoneFiles());
    return instance;
}
