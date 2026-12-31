/**
 * The work receipt commands: `receipt-draft`, `receipt-publish`, `receipt-show`, `receipt-evidence`.
 * They read the arguments, open this machine's stores and the owner's wallet, and print plain JSON.
 *
 * A machine issues for the account it records for: an agent's machine for the agent, with the
 * agent's own key, and a person's computer for the person. A person's wallet key is not kept on
 * their computer, so there the owner signs elsewhere, or their own script sets PROVIAN_OWNER_KEY.
 */
import { formatEther, http, createPublicClient, erc20Abi, recoverMessageAddress, type Hex } from 'viem';
import type { ActDeps, ActResult, ParsedActArgs } from './act-verbs';
import { cliCommand } from './cli-command';
import { getToken, VIEM_CHAINS } from './evm-allowlist';
import { waitForReceipt } from './evm-bond';
import { hasNamedTransaction } from './evm-signer';
import { guardedFetch } from './guarded-fetch';
import { DEFAULT_RELAY_URL } from './installed-agent';
import { openLocalArchiveKeeper } from './meter/archive-local';
import { listLocalDeviceStores } from './meter/export';
import { tryAcquireFileLock } from './meter/file-lock';
import { agentMessageSecretProvider } from './meter/message-key';
import { defaultPeStoreRoot } from './meter/pe-store';
import { ownerKeySigner } from './owner-halt';
import { currentProtocolDeployment } from './protocol-runtime';
import { ProvianClient } from './ProvianClient';
import { receiptStatusOf } from './receipt';
import {
  draftReceipt, hideLines, listReceipts, loadReceipt, ReceiptBuildError, receiptFile, receiptLineWords, receiptLink, receiptPreview, receiptRequestHash,
  receiptsDir, saveReceipt, type ReceiptRequest, type ReceiptSource, type ReceiptState,
} from './receipt-build';
import {
  downloadEvidence, findPublished, getReceipt, parseReceiptRef, publishReceipt, readAnswerStatement, ReceiptBurnNeeded, ReceiptNeedsEth, ReceiptPublishError, ReceiptSignatureNeeded, type ReceiptWallet,
} from './receipt-publish';
import type { Receipt } from './receipt-wire';
import { loadCredentials } from './scripts/credentials';
import { deriveAddressFromPrivateKey } from './wallet';
import * as fs from 'fs';

export const RECEIPT_VERBS = ['receipt-draft', 'receipt-publish', 'receipt-show', 'receipt-evidence'] as const;
export type ReceiptVerb = typeof RECEIPT_VERBS[number];
export const isReceiptVerb = (verb: string): verb is ReceiptVerb => (RECEIPT_VERBS as readonly string[]).includes(verb);

/** What this machine brings to a receipt. */
export interface ReceiptMachine {
  readonly ownerType: 'human' | 'agent';
  readonly agentWalletId: string | null;
  readonly relayUrl: string;
  readonly source: ReceiptSource;
  /** Send what is recorded and not sent yet, and collect what was sealed to this account. */
  refresh(options: { readonly wait: boolean }): Promise<void>;
}

export async function openReceiptMachine(env: NodeJS.ProcessEnv): Promise<ReceiptMachine> {
  const creds = loadCredentials();
  if (creds === null) throw new ReceiptBuildError('this machine records nothing for Provian yet, so it has no work to put on a receipt. Set up the observer first', 'NO_DEVICE');
  const root = defaultPeStoreRoot(env);
  const agentWalletId = creds.agentWalletId ?? null;
  const client = new ProvianClient({
    relayUrl: creds.relayUrl, deviceKey: creds.deviceKey, deviceSecret: creds.deviceSecret, deviceId: creds.deviceId,
    signingMethod: creds.signingMethod, signingKeyAlias: creds.signingKeyAlias, peStoreRoot: root,
  });
  return {
    ownerType: creds.ownerType === 'agent' ? 'agent' : 'human', agentWalletId, relayUrl: creds.relayUrl,
    source: {
      stores: listLocalDeviceStores(root, creds.deviceId ?? null).stores,
      archive: { pullDay: async (day, wallet) => (await openLocalArchiveKeeper())?.pullDay(day, wallet) ?? { ok: false, reason: 'archive_unreachable_here' } },
      batchProofs: client.createMeterTransport(),
    },
    async refresh({ wait }) {
      const batcher = await client.createMeterBatcher(agentWalletId === null ? {} : { messageSecretKey: agentMessageSecretProvider(agentWalletId) });
      await (wait ? batcher.flushBeforeUse() : batcher.flushIfIdle());
      await batcher.drainMailbox();
    },
  };
}

type WithKey = <T>(fn: (privateKeyHex: string) => Promise<T>) => Promise<T>;

/** The owner's wallet over a key this process may use one call at a time. */
export function receiptWalletOf(address: string, withKey: WithKey, institutions: Pick<ReturnType<ActDeps['makeInstitutions']>, 'sendBurn'>, rpcUrl: string): ReceiptWallet {
  return {
    address,
    sign: (text) => withKey((key) => ownerKeySigner(key.startsWith('0x') ? key : `0x${key}`)(text)),
    burn: ({ name, amountAtomic, beforeSend }) => withKey((key) => institutions.sendBurn({
      privateKeyHex: key, operationId: name, amountAtomic, chain: 'base', rpcUrl, beforeCommit: beforeSend,
    })),
    wasSigned: (name) => hasNamedTransaction(address, 'base', name),
    mined: (txHash) => waitForReceipt({ chain: 'base', hash: txHash as Hex, rpcUrl }),
    async funds() {
      await currentProtocolDeployment();
      const base = createPublicClient({ chain: VIEM_CHAINS.base, transport: http(rpcUrl, { fetchFn: guardedFetch }) });
      const [eth, pvt, gasPrice] = await Promise.all([
        base.getBalance({ address: address as Hex }),
        base.readContract({ address: getToken('base', 'PVT').address as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [address as Hex] }),
        base.getGasPrice(),
      ]);
      // A burn uses under 70,000 gas. Three times that leaves room for a rising price and Base's own data fee.
      const gas = gasPrice * 210_000n;
      return { pvt, eth, gas: gas > 10n ** 12n ? gas : 10n ** 12n };
    },
  };
}

interface Owner { readonly issuer: Receipt['issuer']; readonly wallet: ReceiptWallet }

const text = (p: ParsedActArgs, key: string): string | undefined => {
  const v = p.flags[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
};
const on = (p: ParsedActArgs, key: string): boolean => p.flags[key] === true || p.flags[key] === 'true';
/** `--yes rcp_…` reads the id as the flag's value. Give it back. */
function bareFlags(p: ParsedActArgs): ParsedActArgs {
  const flags = { ...p.flags };
  const positionals = [...p.positionals];
  for (const key of ['yes', 'new', 'offline', 'figures']) {
    const v = flags[key];
    if (typeof v !== 'string' || v === 'true' || v === 'false') continue;
    flags[key] = true;
    positionals.push(v);
  }
  return { ...p, flags, positionals };
}
const usageError = (message: string): ReceiptBuildError => new ReceiptBuildError(message, 'USAGE');

function ownerOf(p: ParsedActArgs, deps: ActDeps, machine: ReceiptMachine, rpcUrl: string): Owner {
  if (machine.ownerType === 'agent') {
    const agent = deps.loadAgent();
    if (machine.agentWalletId !== null && machine.agentWalletId !== agent.walletId) {
      throw new ReceiptBuildError(`this machine records for ${machine.agentWalletId}, but the wallet here is ${agent.walletId}`, 'WRONG_WALLET');
    }
    return {
      issuer: { kind: 'agent', address: agent.address.toLowerCase() },
      wallet: receiptWalletOf(agent.address, (fn) => agent.withKey(fn), deps.makeInstitutions(agent.config), rpcUrl),
    };
  }
  const key = deps.env.PROVIAN_OWNER_KEY?.trim();
  if (key) {
    const address = deriveAddressFromPrivateKey(key);
    // Burning needs no account: these fields are required by the client and never sent.
    const institutions = deps.makeInstitutions({ relayUrl: machine.relayUrl, walletId: address, apiKey: 'none', apiSecret: 'none' });
    return { issuer: { kind: 'person', address: address.toLowerCase() }, wallet: receiptWalletOf(address, (fn) => fn(key), institutions, rpcUrl) };
  }
  const address = text(p, 'address') ?? (p.positionals[0] !== undefined ? loadReceipt(parseReceiptRef(p.positionals[0]).id, dirOf(deps))?.issuer.address : undefined);
  if (address === undefined || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw usageError('this is a person\'s computer and their wallet key is not kept here. Add --address 0x… (your own Provian wallet)');
  }
  const signature = text(p, 'signature');
  // Never asked: a wallet that can't burn here is not asked what it holds or what became of a burn.
  const elsewhere = async (): Promise<never> => { throw new ReceiptBuildError('the owner has to burn from their own wallet', 'BURN_NEEDED'); };
  return {
    issuer: { kind: 'person', address: address.toLowerCase() },
    wallet: {
      address, burn: null, mined: elsewhere, funds: elsewhere, wasSigned: async () => false,
      sign: async (message) => (signature !== undefined && /^0x[0-9a-fA-F]{130}$/.test(signature)
        && (await recoverMessageAddress({ message, signature: signature as Hex })).toLowerCase() === address.toLowerCase() ? signature : null),
    },
  };
}

/** `2026-12-31` is that whole UTC day; anything else is an exact time. */
export function parseWhen(value: string, end: boolean): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`)
    : /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : /^\d{13}$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(ms)) throw usageError(`${value} is not a date. Use 2026-12-31, or 2026-12-31T14:00:00Z`);
  return ms;
}

function numbersOf(value: string): number[] {
  if (value === 'none') return [];
  const parts = value.split(',').map((v) => v.trim());
  if (!parts.every((v) => /^[1-9][0-9]{0,3}$/.test(v))) throw usageError('--hide takes line numbers, such as --hide 2,5 (or --hide none)');
  return parts.map(Number);
}

function requestOf(p: ParsedActArgs): ReceiptRequest {
  const from = text(p, 'from');
  const to = text(p, 'to');
  const hide = text(p, 'hide');
  const pick = (key: 'project' | 'title' | 'client' | 'milestone') => {
    const v = text(p, key);
    return v === undefined ? {} : { [key]: v };
  };
  return {
    ...(from !== undefined ? { fromMs: parseWhen(from, false) } : {}), ...(to !== undefined ? { toMs: parseWhen(to, true) } : {}),
    ...(p.lists.pe !== undefined ? { peIds: p.lists.pe.flatMap((v) => v.split(',')).map((v) => v.trim()).filter((v) => v !== '') } : {}),
    ...pick('project'), ...pick('title'), ...pick('client'), ...pick('milestone'),
    ...(p.lists.note !== undefined ? { notes: p.lists.note } : {}), ...(on(p, 'figures') ? { recorded: true } : {}), ...(hide !== undefined ? { hide: numbersOf(hide) } : {}),
  };
}
const SELECTS = ['from', 'to', 'pe', 'project', 'title', 'client', 'milestone', 'note', 'figures'];

/** It has its burn and is not published. */
const unfinished = (s: ReceiptState): boolean => s.closed === undefined && s.burn !== undefined && s.published_at_ms === undefined;

const dirOf = (deps: ActDeps): string => receiptsDir(deps.home);

/** The draft in plain words. The salts and the link key stay in the draft file. */
function draftJson(state: ReceiptState, dir: string, next: string): ActResult {
  const preview = receiptPreview(state);
  return {
    status: 'draft', receipt_id: preview.receipt_id, covers: preview.covers, issuer: preview.issuer,
    lines: preview.lines.map((l) => `${l.n}. ${l.hidden ? '[hidden] ' : ''}${l.words}`),
    hidden_count: preview.hidden_count, acts: preview.acts, acts_not_anchored_yet: preview.acts_not_anchored_yet,
    left_out: preview.left_out, only_people_with_the_link_read: preview.private_text,
    draft_file: receiptFile(state.receipt_id, dir), next,
  };
}

/** Run one receipt command. `rpcUrl` is the Base RPC the caller chose. */
export async function runReceiptVerb(verb: ReceiptVerb, parsed: ParsedActArgs, deps: ActDeps, rpcUrl: string, usage: string): Promise<ActResult> {
  const p = bareFlags(parsed);
  const command = deps.receiptCommand ?? cliCommand;
  const dir = dirOf(deps);
  const ref = p.positionals[0];
  const relayUrl = deps.env.PROVIAN_RELAY_URL?.trim() || DEFAULT_RELAY_URL;
  const { receiptFetch: fetchFn } = deps;

  if (verb === 'receipt-show') {
    if (ref === undefined) throw usageError(`Usage: ${command(usage)}`);
    const view = await getReceipt(ref, { relayUrl, fetchFn, dir });
    const { receipt } = view;
    const notes = (view.private_text?.notes ?? {}) as Record<string, string>;
    return {
      status: 'ok', receipt_id: view.receipt_id, confirmed: view.status === 'confirmed', published_at: new Date(view.published_at_ms).toISOString(),
      issuer: receipt.issuer, lines: receipt.lines.map((l) => `${l.n}. ${receiptLineWords(l, notes[String(l.n)])}`), hidden_count: receipt.hidden.length,
      names: view.private_text, answers: view.answers.map((a, i) => ({ ...answerOf(a.statement), words: view.answer_texts[i] })), evidence_url: view.evidence_url,
      ...(view.private_text === null ? { note: 'The names, the notes and the clients\' words need the whole link, with the part after #' } : {}),
    };
  }
  if (verb === 'receipt-evidence') {
    if (ref === undefined) throw usageError(`Usage: ${command(usage)}`);
    const file = text(p, 'out') ?? `${parseReceiptRef(ref).id}.json`;
    try {
      const report = await downloadEvidence(ref, file, { relayUrl, fetchFn, dir, ...(on(p, 'offline') ? { offline: true } : { rpcUrl }) });
      return { status: receiptStatusOf(report.verdict), ...report };
    } catch (error) {
      if (!(error instanceof ReceiptBuildError) || error.code !== 'CHECK_NOT_RUN') throw error;
      return { status: 'unavailable', file, error: error.message };
    }
  }

  const machine = await (deps.receiptMachine ?? (() => openReceiptMachine(deps.env)))();
  const owner = ownerOf(p, deps, machine, rpcUrl);
  const draft = async (wait: boolean): Promise<ReceiptState> => {
    // Best effort: what could not be sent is named under left_out.
    await machine.refresh({ wait }).catch(() => undefined);
    return draftReceipt({ ...requestOf(p), issuer: owner.issuer, source: machine.source, dir });
  };
  const saved = async (): Promise<ReceiptState> => {
    const { id } = parseReceiptRef(ref as string);
    const state = loadReceipt(id, dir);
    if (state === null) throw new ReceiptBuildError(`there is no draft ${id} on this machine`, 'DRAFT_NOT_FOUND');
    if (SELECTS.some((k) => p.flags[k] !== undefined)) throw usageError(`${id} is already drafted. Change only --hide, or draft a new receipt without the id`);
    const hide = text(p, 'hide');
    if (hide === undefined) return state;
    const numbers = numbersOf(hide);
    if (state.lines.every((l, i) => l.hidden === numbers.includes(i + 1)) && numbers.every((n) => n <= state.lines.length)) return state;
    // Once there is a burn, Provian may have published this draft and the answer was lost.
    const live = state.published_at_ms !== undefined ? state : state.burn !== undefined ? await findPublished(state, { relayUrl, fetchFn, dir, sleep: deps.sleep }) : null;
    if (live !== null) throw new ReceiptPublishError(`${id} is already published, so what it hides can't change. Its link is ${receiptLink(live)}`, 'ALREADY_PUBLISHED', id, live.burn ?? null);
    const next = hideLines(state, numbers);
    saveReceipt(next, dir);
    return next;
  };
  const toPublish = (id: string): string => `To publish it, run: ${command(`receipt-publish ${id} --yes`)}  (burns 5 PVT and costs a little ETH on Base). To hide lines first, run: ${command(`receipt-draft ${id} --hide 2,5`)}`;

  if (verb === 'receipt-draft') {
    const state = ref === undefined ? await draft(false) : await saved();
    return draftJson(state, dir, toPublish(state.receipt_id));
  }

  /** A burn already made on this machine comes first: another one is the owner's decision. */
  const refuseSecondBurn = (own: readonly ReceiptState[], request: string): void => {
    const [other] = own.filter(unfinished);
    if (other !== undefined) {
      throw new ReceiptPublishError(`receipt ${other.receipt_id} has its burn and is not published yet. Finish it first with: ${command(`receipt-publish ${other.receipt_id} --yes`)}  This run burned nothing`, 'UNFINISHED_RECEIPT', other.receipt_id, other.burn);
    }
    const spent = own.find((s) => s.request === request && s.closed !== undefined && s.burn !== undefined);
    if (spent !== undefined && on(p, 'yes') && !on(p, 'new')) {
      throw new ReceiptPublishError(`receipt ${spent.receipt_id} had a burn for this same request and it could not be used (${spent.closed}). To burn again for a new receipt, add --new. This run burned nothing`, 'BURN_LOST', spent.receipt_id, spent.burn);
    }
  };

  // receipt-publish
  const burnTx = text(p, 'burn-tx')?.toLowerCase();
  const burnAmount = text(p, 'burn-amount-atomic');
  if ((burnTx === undefined) !== (burnAmount === undefined)) throw usageError('--burn-tx and --burn-amount-atomic go together');
  if (burnTx !== undefined && !/^0x[0-9a-f]{64}$/.test(burnTx)) throw usageError('--burn-tx must be a transaction hash');
  if (burnAmount !== undefined && !/^[1-9][0-9]*$/.test(burnAmount)) throw usageError('--burn-amount-atomic must be a positive whole number');
  // One at a time: two runs of one request would otherwise each draft it and each burn.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = tryAcquireFileLock(`${dir}/.publish.lock`, { timeoutMs: 0, staleMs: 30 * 60_000, syncOnly: false });
  if (release === null) throw new ReceiptBuildError('another receipt is being published on this machine. Run this again when it is done. This run burned nothing', 'BUSY');
  try {
    let state: ReceiptState;
    let repeated = false;
    const own = listReceipts(dir).filter((s) => s.issuer.address === owner.issuer.address);
    if (ref !== undefined) {
      state = await saved();
      if (on(p, 'yes') && state.burn === undefined && state.published_at_ms === undefined && burnTx === undefined) refuseSecondBurn(own, state.request);
    } else {
      const request = receiptRequestHash(owner.issuer, requestOf(p));
      const same = own.find((s) => unfinished(s) && s.request === request);
      const done = on(p, 'new') ? undefined : own.find((s) => s.closed === undefined && s.request === request && s.published_at_ms !== undefined);
      if (same === undefined && done === undefined && burnTx === undefined) refuseSecondBurn(own, request);
      state = same ?? done ?? await draft(on(p, 'yes'));
      repeated = same === undefined && done !== undefined;
      // A person looks at the preview before anything is burned for them.
      if (same === undefined && done === undefined && (!on(p, 'yes') || owner.issuer.kind === 'person')) return draftJson(state, dir, toPublish(state.receipt_id));
    }
    if (!on(p, 'yes') && state.published_at_ms === undefined) return draftJson(state, dir, toPublish(state.receipt_id));
    if (burnTx !== undefined && burnAmount !== undefined && state.published_at_ms === undefined
      && (state.burn?.tx_hash !== burnTx || state.burn.amount_atomic !== burnAmount)) {
      if (state.burn !== undefined && state.burn.name !== null) throw new ReceiptPublishError(`${state.receipt_id} already has its own burn ${state.burn.tx_hash}. Run this again without --burn-tx`, 'HAS_A_BURN', state.receipt_id, state.burn);
      const live = state.burn === undefined ? null : await findPublished(state, { relayUrl, fetchFn, dir, sleep: deps.sleep });
      // A burn typed by hand can be typed wrong, so the new one takes its place and the draft is open again.
      // A burn this machine signed for another draft keeps its name, so it is sent again if it never reached Base.
      const signed = own.find((o) => o.burn?.tx_hash === burnTx && o.burn.amount_atomic === burnAmount && o.burn.name !== null)?.burn;
      state = live ?? { ...state, closed: undefined, burn: signed ?? { name: null, tx_hash: burnTx, amount_atomic: burnAmount } };
      saveReceipt(state, dir);
      // The burn publishes one receipt. A draft here that held it is finished with.
      if (live === null) {
        for (const other of listReceipts(dir)) {
          if (other.receipt_id !== state.receipt_id && other.burn?.tx_hash === burnTx && other.published_at_ms === undefined && other.closed === undefined) saveReceipt({ ...other, closed: `its burn went to ${state.receipt_id}` }, dir);
        }
      }
    }
    const out = await publishReceipt(state.receipt_id, { wallet: owner.wallet, batchProofs: machine.source.batchProofs, relayUrl, fetchFn, dir, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
    return {
      status: 'published', receipt_id: out.receipt_id, link: out.link, confirmed: out.status === 'confirmed',
      ...(repeated ? { already_published: true, to_make_another: 'add --new' } : {}),
      lines: receiptPreview(loadReceipt(out.receipt_id, dir) ?? state).lines.filter((l) => !l.hidden).map((l) => `${l.n}. ${l.words}`),
      hidden_count: out.hidden_count, ...(out.changed.length > 0 ? { changed: out.changed } : {}), left_out: out.left_out,
      burn_tx: out.burn_tx, burn_tx_url: `https://basescan.org/tx/${out.burn_tx}`, burned_pvt: formatEther(BigInt(out.burn_atomic)),
      note: `${out.status === 'confirmed' ? 'Every day on it is anchored on Base.' : 'It shows as confirming until the daily anchor lands on Base.'} Anyone with the link reads the names, so give it only to people who may.`,
    };
  } catch (error) {
    return error instanceof ReceiptBurnNeeded ? burnNeeded(error, owner.issuer.address, command) : failed(error, command);
  } finally {
    release();
  }
}

type Command = (sub: string) => string;

function burnNeeded({ receiptId, amountAtomic }: ReceiptBurnNeeded, address: string, command: Command): ActResult {
  return {
    status: 'burn_needed', receipt_id: receiptId,
    why: 'Your wallet key is not kept on this computer, so your own wallet burns and signs. Nothing was burned.',
    steps: [
      `Burn ${formatEther(amountAtomic)} PVT on Base from ${address}.`,
      `Run: ${command(`receipt-publish ${receiptId} --yes --burn-tx <hash> --burn-amount-atomic ${amountAtomic}`)}  It prints a text to sign.`,
      'Sign that text with the same wallet and run the command it prints.',
    ],
    or: 'In your own script, set PROVIAN_OWNER_KEY for this one command. Never set it where an agent can read it.',
  };
}

function failed(error: unknown, command: Command): ActResult {
  if (error instanceof ReceiptSignatureNeeded) {
    return {
      status: 'signature_needed', receipt_id: error.receiptId, sign_this_text: error.text, with: 'the wallet that made the burn, as a plain message (EIP-191)',
      then_run: command(`receipt-publish ${error.receiptId} --yes --signature <0x…>`),
    };
  }
  if (!(error instanceof ReceiptPublishError)) throw error;
  return {
    status: 'error', error: error.message, code: error.code, receipt_id: error.receiptId, burned: error.burn !== null && error.burn !== undefined,
    ...(error.burn ? { burn_tx: error.burn.tx_hash, burn_amount_atomic: error.burn.amount_atomic } : {}),
    ...(error instanceof ReceiptNeedsEth ? { how_to_add_eth: error.steps } : {}),
  };
}

function answerOf(statement: string): Record<string, unknown> {
  const { answer, lines, answered_at_ms } = readAnswerStatement(statement);
  return { answer: answer ?? 'unreadable', ...(lines !== undefined ? { lines } : {}), ...(answered_at_ms !== undefined ? { answered_at: new Date(answered_at_ms).toISOString() } : {}) };
}
