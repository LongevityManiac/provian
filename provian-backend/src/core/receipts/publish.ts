/**
 * WORK RECEIPTS — publishing one.
 *
 * The issuer's wallet signature and burn are the whole authorization, so every app, the CLI and the
 * SDK send the same requests and none is trusted more than another.
 *
 *   start    the signed receipt and the burn → an upload token
 *   acts     the acts in parts, each act whole
 *   publish  every check, then the burn is spent and the receipt becomes readable, in one commit
 *
 * What Provian vouches for beyond what anyone can recompute, and so checks here: the acts belong to
 * the issuer's own account; a `relay` act was one the relay checked with someone else; a `chain` act
 * was read from a chain; a `hardware` act's report verifies against its maker's root. The finished
 * evidence then has to pass the published verifier itself before anything is spent.
 *
 * An act whose pricing inputs are readable is replaced by its leaf before anything is published, and
 * the uploaded parts are deleted.
 */
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature } from 'crypto';
import { ethers } from 'ethers';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  assertBurnRowUsable, buildBurnConsumptionMarker, BurnConsumptionError, BURN_ALREADY_CONSUMED,
  BURN_CONSUMPTIONS_COLLECTION, PVT_BURN_RECORDS_COLLECTION, resolvePresentationFloorAtomic,
} from '../commons/burn-consumption';
import { actorKeyFingerprints, admitHardwareWitness } from '../hardware/admit';
import { METER_ACT_KEYS_COLLECTION } from '../meter/meter-store';
import { readBatchProofs, MAX_BATCH_PROOF_HASHES, type MeterBatchAnchoringRecord } from '../meter/batch-proofs';
import { batchLeafOf, hardwareNonceOfAct, type ActRecord } from '../meter/meter-wire';
import { anchoredLeafOf, foldAnchorProof, meterAnchorBatchIdOf, PE_EXPORT_BASE_CHAIN_ID } from '../meter/pe-export-wire';
import {
  actPricingIsSealed, receiptDigestOf, receiptRedactedDigestOf, receiptShapeError, receiptSigningText, redactAct,
  RECEIPT_EVIDENCE_SCHEMA, RECEIPT_ISS, RECEIPT_MAX_ACTS, RECEIPT_SPEC_URL, RECEIPT_STATEMENT_TYP,
  verifyReceiptEvidence,
  type Receipt, type ReceiptAct, type ReceiptBatch, type ReceiptCrypto, type ReceiptEvidence, type ReceiptStatement,
  type RedactedAct, type WorkLine,
} from '../meter/receipt-wire';
import { NATIVE_WALLET_ADDRESS_INDEX_COLLECTION, nativeWalletAddressIndexId } from '../pvt/native-wallet-registration';
import { deriveEmitterWitnessClass } from '../pvt/policy/emitter-witness';
import { isTransientBurnRefusal, recordFirstPartyBurn } from '../presentation/burn-record';
import { loadPresentationSigningKey, signCompactJws, type PresentationSigningKey } from '../presentation/signer';
import {
  deleteChunkSet, deleteOtherChunks, deleteParts, readAnswers, readChunk, readChunkText, readReceiptRow, ReceiptError, rewriteChunk,
  WORK_RECEIPTS_COLLECTION, WORK_RECEIPT_PARTS_COLLECTION, writeChunks, type ReceiptRow,
} from './store';

export const RECEIPT_MAX_PARTS = 120;
/** The evidence file's limit, so what the relay serves is what the verifier accepts. */
export const RECEIPT_MAX_EVIDENCE_CHARS = 24 * 1024 * 1024;
/** Kept free at publish for the answers that come later. */
const ANSWERS_RESERVE_CHARS = 2 * 1024 * 1024;
const DRAFT_LIFETIME_MS = 24 * 3_600_000;
const BASE_READS_AT_ONCE = 8;
const BURN_WAIT_MS = 45_000;
const FIVE_PVT = '5000000000000000000';

export interface ReceiptDeps {
  readonly db: Firestore;
  /** The root stored for an anchor id on Base, or null when there is none. Throws when Base can't be read. */
  readonly readAnchorRoot: (anchorBatchId: string) => Promise<string | null>;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly recordBurn?: typeof recordFirstPartyBurn;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export const relayReceiptCrypto: ReceiptCrypto = {
  recoverEip191(text, signature) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
    try {
      return ethers.verifyMessage(text, signature).toLowerCase();
    } catch {
      return null;
    }
  },
  verifyEd25519(signingInput, signatureB64url, jwkX) {
    try {
      const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwkX }, format: 'jwk' });
      return verifySignature(null, Buffer.from(signingInput, 'utf8'), key, Buffer.from(signatureB64url, 'base64url'));
    } catch {
      return false;
    }
  },
  decodeBase64Url: (value) => Buffer.from(value, 'base64url').toString('utf8'),
};

export function receiptSigner(env: NodeJS.ProcessEnv): { key: PresentationSigningKey; jwk: { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string } } {
  const loaded = loadPresentationSigningKey(env);
  if (!loaded.ok) throw new ReceiptError(503, 'signing_unavailable');
  const { x } = createPublicKey(loaded.key.privateKey).export({ format: 'jwk' }) as { x: string };
  return { key: loaded.key, jwk: { kty: 'OKP', crv: 'Ed25519', x, kid: loaded.key.kid } };
}

interface Issuer { readonly walletId: string; readonly actorId: string; readonly ownerKind: 'human' | 'agent' }

/**
 * The account behind the issuer's address: an active agent wallet, or a person's own wallet. A
 * person's address may be stored with capitals, so it is found through the index that ignores case.
 */
async function resolveIssuer(db: Firestore, issuer: Receipt['issuer']): Promise<Issuer> {
  if (issuer.kind === 'agent') {
    const snap = await db.collection('agent_wallets').where('address', '==', issuer.address).get();
    const live = snap.docs.filter((d) => d.data().status === 'active' && typeof d.data().agent_id === 'string');
    if (live.length === 1) return { walletId: live[0].id, actorId: live[0].data().agent_id as string, ownerKind: 'agent' };
  } else {
    const indexed = (await db.collection(NATIVE_WALLET_ADDRESS_INDEX_COLLECTION).doc(nativeWalletAddressIndexId(issuer.address)).get()).data();
    const id: unknown = indexed?.owner_type === 'human' ? indexed.wallet_id : undefined;
    const found = typeof id === 'string' && id !== '' && !id.includes('/')
      ? [await db.collection('wallets').doc(id).get()]
      : (await db.collection('wallets').where('address', 'in', [issuer.address, ethers.getAddress(issuer.address)]).get()).docs;
    const live = found.flatMap((d) => {
      const w = d.data();
      return w !== undefined && w.type === 'human' && typeof w.user_id === 'string' && w.released_at_ms === undefined && w.displaced_at_ms === undefined
        && typeof w.address === 'string' && w.address.trim().toLowerCase() === issuer.address ? [{ id: d.id, data: () => w }] : [];
    });
    if (live.length === 1) return { walletId: live[0].id, actorId: live[0].data().user_id as string, ownerKind: 'human' };
  }
  throw new ReceiptError(403, 'issuer_not_found');
}

/**
 * What a client asks before it burns: would this issuer be accepted, for acts of this account, and
 * how much is the burn? A refusal here costs nothing.
 */
export async function preflightReceipt(db: Firestore, body: unknown): Promise<{ ok: true; minimum_burn_atomic: string }> {
  const { issuer, actor_id: actorId } = isRec(body) ? body : {} as Rec;
  if (!isRec(issuer) || (issuer.kind !== 'person' && issuer.kind !== 'agent') || typeof issuer.address !== 'string'
    || !/^0x[0-9a-f]{40}$/.test(issuer.address) || typeof actorId !== 'string' || actorId === '') throw new ReceiptError(400, 'request_malformed');
  const account = await resolveIssuer(db, { kind: issuer.kind, address: issuer.address });
  if (account.actorId !== actorId) throw new ReceiptError(403, 'act_of_another_account');
  return { ok: true, minimum_burn_atomic: (await resolvePresentationFloorAtomic(db, 'pe_fact')).toString() };
}

export interface ReceiptStarted { readonly receipt_id: string; readonly status: ReceiptRow['status']; readonly upload_token: string | null }

/** Start publishing, or replace the issuer's own unpublished draft of the same receipt. */
export async function startReceipt(deps: ReceiptDeps, body: unknown): Promise<ReceiptStarted> {
  const b = isRec(body) ? body : {};
  const shape = safely(() => receiptShapeError(b.receipt), 'receipt_malformed');
  if (shape !== null) throw new ReceiptError(400, shape);
  const receipt = b.receipt as Receipt;
  const burnTx = typeof b.burn_tx_hash === 'string' ? b.burn_tx_hash.toLowerCase() : '';
  const burnAtomic = b.burn_atomic ?? FIVE_PVT;
  if (!/^0x[0-9a-f]{64}$/.test(burnTx) || typeof b.signature !== 'string'
    || typeof burnAtomic !== 'string' || !/^[1-9][0-9]{0,40}$/.test(burnAtomic)) throw new ReceiptError(400, 'request_malformed');
  if (relayReceiptCrypto.recoverEip191(receiptSigningText(receipt, burnTx), b.signature) !== receipt.issuer.address) {
    throw new ReceiptError(403, 'signature_not_by_issuer');
  }
  const { db } = deps;
  const digest = receiptDigestOf(receipt);
  const answered = (row: ReceiptRow | null): ReceiptStarted | null => {
    if (row === null) return null;
    if (row.issuer_address !== receipt.issuer.address) throw new ReceiptError(409, 'receipt_id_taken');
    if (row.status === 'draft') return null;
    if (row.digest !== digest) throw new ReceiptError(409, 'receipt_already_published');
    return { receipt_id: row.receipt_id, status: row.status, upload_token: null };
  };
  const done = answered(await readReceiptRow(db, receipt.receipt_id));
  if (done !== null) return done;

  const issuer = await resolveIssuer(db, receipt.issuer);
  const burn = await (deps.recordBurn ?? recordFirstPartyBurn)({ db }, {
    walletId: issuer.walletId, address: receipt.issuer.address, ownerKind: issuer.ownerKind, ownerId: issuer.actorId,
    txHash: burnTx, chain: 'base', amountAtomic: burnAtomic, waitMs: BURN_WAIT_MS,
  });
  if (!burn.ok) {
    if (isTransientBurnRefusal(burn.reason)) throw new ReceiptError(503, 'burn_not_mined_yet');
    throw new ReceiptError(burn.status, burn.reason === 'burn_revoked' ? 'burn_revoked' : burn.status === 409 ? 'burn_not_available' : 'burn_not_verified');
  }
  if (BigInt(burnAtomic) < await resolvePresentationFloorAtomic(db, 'pe_fact')) throw new ReceiptError(400, 'burn_below_minimum');
  await assertBurnedExactly(db, burn.burnId, burnAtomic);
  const spent = await db.collection(BURN_CONSUMPTIONS_COLLECTION).doc(burn.burnId).get();
  if (spent.exists) {
    // Spent by this very receipt: it was published since the first look, and that is the answer.
    const published = spent.data()?.ref === receipt.receipt_id ? answered(await readReceiptRow(db, receipt.receipt_id)) : null;
    if (published !== null) return published;
    throw new ReceiptError(409, 'burn_already_used');
  }

  const now = (deps.now ?? Date.now)();
  const token = `rut_${randomBytes(32).toString('base64url')}`;
  const ref = db.collection(WORK_RECEIPTS_COLLECTION).doc(receipt.receipt_id);
  const row: ReceiptRow = {
    schema: 'work-receipt/v1', receipt_id: receipt.receipt_id, digest, status: 'draft',
    issuer_address: receipt.issuer.address, issuer_kind: receipt.issuer.kind, wallet_id: issuer.walletId, actor_id: issuer.actorId,
    receipt_json: JSON.stringify(receipt), signature: b.signature, burn_id: burn.burnId, burn_tx: burnTx, burn_atomic: burnAtomic,
    created_at_ms: now, token_sha256: sha256(token), draft_until_ms: now + DRAFT_LIFETIME_MS,
  };
  // Read again with the write: another request may have published it meanwhile.
  return db.runTransaction(async (txn): Promise<ReceiptStarted> => {
    const snap = await txn.get(ref);
    const already = answered(snap.exists ? (snap.data() as unknown as ReceiptRow) : null);
    if (already !== null) return already;
    txn.set(ref, row as unknown as FirebaseFirestore.DocumentData);
    return { receipt_id: receipt.receipt_id, status: 'draft', upload_token: token };
  });
}

/** Provian signs the amount, so it has to be the amount the chain shows, not the one a request names. */
async function assertBurnedExactly(db: Firestore, burnId: string, burnAtomic: string): Promise<void> {
  const recorded: unknown = (await db.collection(PVT_BURN_RECORDS_COLLECTION).doc(burnId).get()).data()?.amount_atomic;
  if (recorded !== burnAtomic) throw new ReceiptError(409, 'burn_amount_mismatch');
}

async function openDraft(db: Firestore, receiptId: string, token: string, now: number): Promise<ReceiptRow> {
  const row = await readReceiptRow(db, receiptId);
  const given = Buffer.from(sha256(token), 'hex');
  const held = Buffer.from(row?.token_sha256 ?? '', 'hex');
  if (row === null || held.length !== given.length || !timingSafeEqual(held, given)) throw new ReceiptError(401, 'upload_token_invalid');
  if (row.status === 'draft' && (row.draft_until_ms ?? 0) <= now) throw new ReceiptError(410, 'draft_expired');
  return row;
}

const partId = (row: ReceiptRow, part: number): string => `${row.receipt_id}.${row.digest}.${part}`;

/** Keep one part. The same part again replaces it. Everything in it is checked at publish. */
export async function putActs(deps: ReceiptDeps, receiptId: string, token: string, body: unknown): Promise<{ part: number }> {
  const row = await openDraft(deps.db, receiptId, token, (deps.now ?? Date.now)());
  const { part, batches, acts } = isRec(body) ? body : {} as Rec;
  if (typeof part !== 'number' || !Number.isInteger(part) || part < 0 || part >= RECEIPT_MAX_PARTS
    || !Array.isArray(batches) || !Array.isArray(acts) || acts.length < 1 || acts.length > RECEIPT_MAX_ACTS) {
    throw new ReceiptError(400, 'part_malformed');
  }
  if (row.status !== 'draft') return { part };
  await deps.db.collection(WORK_RECEIPT_PARTS_COLLECTION).doc(partId(row, part)).set({
    receipt_id: receiptId, json: JSON.stringify({ batches, acts }), expire_at: Timestamp.fromMillis(row.draft_until_ms ?? 0),
  });
  return { part };
}

function safely<T>(run: () => T, broken: T): T {
  try {
    return run();
  } catch {
    return broken;
  }
}

interface Uploaded { readonly batches: ReceiptBatch[]; readonly acts: { readonly n: number; readonly batch: number; readonly act: ActRecord; readonly act_proof: readonly string[] }[] }

async function readParts(db: Firestore, row: ReceiptRow, parts: number): Promise<Uploaded> {
  const batches: ReceiptBatch[] = [];
  const at = new Map<string, number>();
  const acts: Uploaded['acts'][number][] = [];
  for (let part = 0; part < parts; part += 1) {
    const snap = await db.collection(WORK_RECEIPT_PARTS_COLLECTION).doc(partId(row, part)).get();
    if (!snap.exists) throw new ReceiptError(409, 'part_missing');
    const body = JSON.parse((snap.data() as { json: string }).json) as { batches: unknown[]; acts: unknown[] };
    const index: number[] = [];
    // A batch no act names is never looked up.
    const named = new Set(body.acts.map((a) => (isRec(a) ? a.batch : undefined)));
    for (const [k, raw] of body.batches.entries()) {
      if (!named.has(k)) {
        index.push(-1);
        continue;
      }
      if (!isRec(raw) || typeof raw.batch_hash !== 'string' || !/^[0-9a-f]{64}$/.test(raw.batch_hash)) throw new ReceiptError(400, 'acts_malformed');
      let i = at.get(raw.batch_hash);
      if (i === undefined) {
        i = batches.push(raw as unknown as ReceiptBatch) - 1;
        at.set(raw.batch_hash, i);
      }
      index.push(i);
    }
    for (const raw of body.acts) {
      if (!isRec(raw) || !isRec(raw.act) || !isRec(raw.act.pricing) || !Array.isArray(raw.act_proof)
        || typeof raw.n !== 'number' || typeof raw.batch !== 'number' || index[raw.batch] === undefined) throw new ReceiptError(400, 'acts_malformed');
      acts.push({ n: raw.n, batch: index[raw.batch], act: raw.act as unknown as ActRecord, act_proof: raw.act_proof as string[] });
    }
    if (acts.length > RECEIPT_MAX_ACTS) throw new ReceiptError(400, 'too_many_acts');
  }
  return { batches, acts };
}

const anchorOf = (a: MeterBatchAnchoringRecord['anchor']): ReceiptBatch['anchor'] => (a === null ? undefined : {
  day: a.day, ...(a.segment !== undefined ? { segment: a.segment } : {}), proof: a.proof, merkle_root: a.merkle_root,
});

/** Each batch as the relay accepted it, or as its own anchor on Base proves it once the relay's record is gone. */
async function resolveBatches(deps: ReceiptDeps, actorId: string, uploaded: readonly ReceiptBatch[]): Promise<ReceiptBatch[]> {
  const known = new Map<string, MeterBatchAnchoringRecord>();
  for (let i = 0; i < uploaded.length; i += MAX_BATCH_PROOF_HASHES) {
    const read = await readBatchProofs(deps.db, uploaded.slice(i, i + MAX_BATCH_PROOF_HASHES).map((b) => b.batch_hash));
    if (!read.ok) throw new ReceiptError(400, 'acts_malformed');
    for (const b of read.value.batches) known.set(b.batch_hash, b);
  }
  // An anchor that is really on Base is asked for once; the first that isn't ends the work.
  const roots = new Map<string, Promise<string | null>>();
  return inTurn(uploaded, BASE_READS_AT_ONCE, async (b): Promise<ReceiptBatch> => {
    const record = known.get(b.batch_hash);
    if (b.actor_id !== actorId || (record !== undefined && record.actor_id !== actorId)) throw new ReceiptError(403, 'act_of_another_account');
    const identity = { device_id: b.device_id, actor_id: b.actor_id, seq: b.seq, batch_hash: b.batch_hash, acts_root: b.acts_root };
    const leaf = safely(() => batchLeafOf(identity), '');
    if (record !== undefined) {
      if (leaf !== record.batch_leaf) throw new ReceiptError(409, 'batch_mismatch');
      const anchor = anchorOf(record.anchor);
      return { ...identity, ...(anchor !== undefined ? { anchor } : {}) };
    }
    const { anchor } = b;
    if (anchor === undefined) throw new ReceiptError(409, 'batch_unknown');
    const proven = safely(() => foldAnchorProof(anchoredLeafOf(leaf), anchor.proof) === anchor.merkle_root, false);
    if (!proven) throw new ReceiptError(409, 'batch_anchor_mismatch');
    const id = safely(() => meterAnchorBatchIdOf(anchor.day, anchor.segment), '');
    const root = roots.get(id) ?? deps.readAnchorRoot(id).catch(() => { throw new ReceiptError(503, 'base_unavailable'); });
    roots.set(id, root);
    if ((await root)?.toLowerCase() !== anchor.merkle_root) throw new ReceiptError(409, 'batch_not_on_base');
    return {
      ...identity,
      anchor: { day: anchor.day, ...(anchor.segment !== undefined ? { segment: anchor.segment } : {}), proof: [...anchor.proof], merkle_root: anchor.merkle_root },
    };
  });
}

/** Run over every item, a few at a time, in order. The first failure stops the rest. */
async function inTurn<T, R>(items: readonly T[], atOnce: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += atOnce) out.push(...await Promise.all(items.slice(i, i + atOnce).map(run)));
  return out;
}

const CHECKED = new Set(['relay_verified', 'forge_witnessed', 'chain_witnessed']);

/** How the relay itself came to record this act: from its own row while that is kept, then from the act. */
async function relayWitnessOf(db: Firestore, act: ActRecord): Promise<string> {
  const snap = await db.collection(METER_ACT_KEYS_COLLECTION).doc(act.pe_id).get();
  const key = snap.exists ? (snap.data() as Rec) : null;
  const row = key !== null && key.pe_hash === act.pe_hash && isRec(key.row) ? key.row : null;
  if (typeof row?.witness_class === 'string') return row.witness_class;
  const metadata = isRec(act.pricing.metadata) ? act.pricing.metadata : {};
  const derived = deriveEmitterWitnessClass({ metadata });
  // A Solana signature is not a hash the rule above knows. The verifier has the act come from the
  // relay's own batch, where only a transaction the relay read there is written this way.
  return derived === 'relay_verified' && metadata.chain === 'solana' && typeof metadata.signature === 'string' ? 'chain_witnessed' : derived;
}

/** Provian's own word on each line's witness. Refuses with the acts that don't hold, so the issuer can move them. */
async function checkWitnesses(db: Firestore, lines: ReadonlyMap<number, WorkLine>, uploaded: Uploaded, batches: readonly ReceiptBatch[], env: NodeJS.ProcessEnv): Promise<void> {
  const unchecked: string[] = [];
  const reports: string[] = [];
  let unanswered = false;
  const deviceKeys = new Map<string, Promise<string | null>>();
  const keyOf = (deviceId: string): Promise<string | null> => {
    const held = deviceKeys.get(deviceId) ?? db.collection('devices').doc(deviceId).get()
      .then((d) => (typeof d.data()?.signing_public_key === 'string' ? d.data()?.signing_public_key as string : null));
    deviceKeys.set(deviceId, held);
    return held;
  };
  await inTurn(uploaded.acts, 25, async (entry) => {
    const witness = lines.get(entry.n)?.witness;
    if (witness === 'relay' || witness === 'chain') {
      const seen = await relayWitnessOf(db, entry.act);
      if (witness === 'chain' ? seen !== 'chain_witnessed' : !CHECKED.has(seen)) unchecked.push(entry.act.pe_hash);
    } else if (witness === 'hardware') {
      const admission = await admitHardwareWitness(entry.act.pricing.hardware_witness, {
        bindingNonce: Buffer.from(hardwareNonceOfAct(entry.act), 'hex'),
        actorKeyFingerprints: actorKeyFingerprints([await keyOf(batches[entry.batch].device_id)]),
        nowMs: entry.act.timestamp,
        clockMs: Date.now(),
        appleAppId: env.APPLE_APP_ATTEST_APP_ID ?? null,
      });
      if (!admission.admitted) reports.push(entry.act.pe_hash);
      if (/^jwks_/.test(admission.verdict?.reason ?? '')) unanswered = true;
    }
  });
  if (unanswered) throw new ReceiptError(503, 'hardware_check_unavailable');
  if (unchecked.length > 0) throw new ReceiptError(409, 'act_witness_not_confirmed', unchecked.slice(0, 500));
  if (reports.length > 0) throw new ReceiptError(409, 'hardware_report_not_confirmed', reports.slice(0, 500));
}

/** Check everything, spend the burn and publish. Repeating it after it succeeded returns the same answer. */
export async function publishReceipt(deps: ReceiptDeps, receiptId: string, token: string, body: unknown): Promise<{ receipt_id: string; status: 'confirming' | 'confirmed' }> {
  const { db } = deps;
  const env = deps.env ?? process.env;
  const row = await openDraft(db, receiptId, token, (deps.now ?? Date.now)());
  if (row.status !== 'draft') return { receipt_id: receiptId, status: row.status };
  const parts = isRec(body) ? body.parts : undefined;
  if (typeof parts !== 'number' || !Number.isInteger(parts) || parts < 0 || parts > RECEIPT_MAX_PARTS) throw new ReceiptError(400, 'request_malformed');

  const receipt = JSON.parse(row.receipt_json) as Receipt;
  const work = new Map(receipt.lines.filter((l): l is WorkLine => l.kind === 'work').map((l) => [l.n, l]));
  const uploaded = await readParts(db, row, parts);
  const batches = await resolveBatches(deps, row.actor_id, uploaded.batches);
  await checkWitnesses(db, work, uploaded, batches, env);

  const redacted: RedactedAct[] = [];
  const acts: ReceiptAct[] = uploaded.acts.map(({ n, batch, act, act_proof }) => {
    if (actPricingIsSealed(act)) return { n, batch, act, act_proof };
    const shown = safely(() => redactAct(act), null);
    if (shown === null) throw new ReceiptError(400, 'acts_malformed');
    redacted.push(shown);
    return { n, batch, redacted: shown, act_proof };
  });

  const burnRef = db.collection(PVT_BURN_RECORDS_COLLECTION).doc(row.burn_id);
  const burnToken = (await burnRef.get()).data()?.token_address as unknown;
  if (typeof burnToken !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(burnToken)) throw new ReceiptError(409, 'burn_not_verified');
  const signer = receiptSigner(env);
  const now = (deps.now ?? Date.now)();
  const statement: ReceiptStatement = {
    iss: RECEIPT_ISS, receipt_id: receiptId, digest: row.digest, issuer: row.issuer_address,
    burn_tx: row.burn_tx, burn_token: burnToken.toLowerCase(), burn_atomic: row.burn_atomic,
    published_at_ms: now, actor_id: row.actor_id, redacted_digest: receiptRedactedDigestOf(redacted),
  };
  const published: ReceiptRow = {
    ...row, burn_token: statement.burn_token, statement: signCompactJws(statement, signer.key, RECEIPT_STATEMENT_TYP), signer_jwk: signer.jwk,
    published_at_ms: now,
  };
  // The published verifier decides. Nothing it would fail is ever published, or costs the burn.
  const evidence = evidenceOf(published, batches, acts, []);
  const floor = await resolvePresentationFloorAtomic(db, 'pe_fact');
  const report = await verifyReceiptEvidence(evidence, { keys: { [signer.jwk.kid]: signer.jwk.x }, minimumBurnAtomic: FIVE_PVT }, relayReceiptCrypto, null);
  const failed = report.checks.find((c) => c.result === 'fail');
  if (failed !== undefined) throw new ReceiptError(409, failed.reason ?? failed.check);
  if (JSON.stringify(evidence).length > RECEIPT_MAX_EVIDENCE_CHARS - ANSWERS_RESERVE_CHARS) throw new ReceiptError(413, 'evidence_too_large');

  const set = `${receiptId}.${randomBytes(8).toString('hex')}`;
  const status = batches.every((b) => b.anchor !== undefined) ? 'confirmed' : 'confirming';
  const { token_sha256, draft_until_ms: _draftOnly, ...kept } = published;
  const receiptRef = db.collection(WORK_RECEIPTS_COLLECTION).doc(receiptId);
  const consumptionRef = db.collection(BURN_CONSUMPTIONS_COLLECTION).doc(row.burn_id);
  let outcome: { status: 'confirming' | 'confirmed'; live: string };
  try {
    const actChunks = await writeChunks(db, receiptId, set, 'acts', acts);
    const batchChunks = await writeChunks(db, receiptId, set, 'batches', batches);
    outcome = await db.runTransaction(async (txn) => {
      const [receiptSnap, burnSnap, consumed] = await Promise.all([txn.get(receiptRef), txn.get(burnRef), txn.get(consumptionRef)]);
      const current = receiptSnap.exists ? (receiptSnap.data() as unknown as ReceiptRow) : null;
      if (current === null || current.digest !== row.digest || current.burn_id !== row.burn_id) throw new ReceiptError(409, 'receipt_changed');
      // The other of two requests finished first. Its evidence stands.
      if (current.status !== 'draft') return { status: current.status, live: current.chunk_set ?? '' };
      assertBurnRowUsable(burnSnap.exists ? (burnSnap.data() as Rec) : undefined, row.wallet_id, floor);
      if (burnSnap.data()?.amount_atomic !== row.burn_atomic) throw new ReceiptError(409, 'burn_amount_mismatch');
      if (consumed.exists) throw new BurnConsumptionError(409, BURN_ALREADY_CONSUMED);
      txn.create(consumptionRef, buildBurnConsumptionMarker({
        burnId: row.burn_id, product: 'work_receipt', walletId: row.wallet_id, ref: receiptId, nowMs: now,
      }) as unknown as FirebaseFirestore.DocumentData);
      // The token still answers a repeat of this request; it can change nothing now.
      txn.set(receiptRef, { ...kept, token_sha256, status, chunk_set: set, act_chunks: actChunks, batch_chunks: batchChunks });
      return { status, live: set };
    });
  } catch (error) {
    // An error that hides a commit must not take the live pieces with it.
    const after = await readReceiptRow(db, receiptId).catch(() => undefined);
    if (after !== undefined && after?.chunk_set !== set) await deleteChunkSet(db, receiptId, set).catch(() => undefined);
    if (error instanceof BurnConsumptionError) {
      throw new ReceiptError(error.status, error.message === BURN_ALREADY_CONSUMED ? 'burn_already_used' : 'burn_not_available');
    }
    throw error;
  }
  await Promise.all([deleteParts(db, receiptId), deleteOtherChunks(db, receiptId, outcome.live)])
    .catch((error: unknown) => console.warn('[receipts] cleanup left pieces behind', error instanceof Error ? error.message : error));
  return { receipt_id: receiptId, status: outcome.status };
}

function evidenceOf(row: ReceiptRow, batches: readonly ReceiptBatch[], acts: readonly ReceiptAct[], answers: ReceiptEvidence['answers']): ReceiptEvidence {
  return {
    schema: RECEIPT_EVIDENCE_SCHEMA, spec: RECEIPT_SPEC_URL, receipt: JSON.parse(row.receipt_json) as Receipt, digest: row.digest,
    signature: { scheme: 'eip191_secp256k1', address: row.issuer_address, value: row.signature },
    burn: { chain_id: PE_EXPORT_BASE_CHAIN_ID, token: row.burn_token ?? '', tx_hash: row.burn_tx, from: row.issuer_address, amount_atomic: row.burn_atomic },
    batches, acts, statement: row.statement ?? '', answers, keys: row.signer_jwk !== undefined ? [row.signer_jwk] : [],
  };
}

/** The evidence file as text, one kept piece at a time: a large one never sits in memory whole. */
export async function* evidenceText(db: Firestore, row: ReceiptRow): AsyncGenerator<string> {
  const { batches: _batches, acts: _acts, ...rest } = evidenceOf(row, [], [], await readAnswers(db, row));
  yield JSON.stringify(rest).slice(0, -1);
  for (const [kind, count] of [['batches', row.batch_chunks ?? 0], ['acts', row.act_chunks ?? 0]] as const) {
    yield `,"${kind}":[`;
    for (let i = 0; i < count; i += 1) {
      const items = (await readChunkText(db, row.chunk_set ?? '', kind, i)).slice(1, -1);
      yield i > 0 ? `,${items}` : items;
    }
    yield ']';
  }
  yield '}';
}

/**
 * Add the day's anchor to receipts published before it landed. Runs after the daily anchor; the
 * relay keeps a batch's proof for 30 days, so a missed run is made up by the next.
 */
export async function completeReceiptAnchors(db: Firestore): Promise<{ checked: number; confirmed: number; failed: number }> {
  const waiting = await db.collection(WORK_RECEIPTS_COLLECTION).where('status', '==', 'confirming').get();
  let confirmed = 0;
  let failed = 0;
  for (const doc of waiting.docs) {
    const row = doc.data() as unknown as ReceiptRow;
    try {
      let open = false;
      for (let i = 0; i < (row.batch_chunks ?? 0); i += 1) {
        const batches = await readChunk(db, row.chunk_set ?? '', 'batches', i) as ReceiptBatch[];
        const missing = batches.filter((b) => b.anchor === undefined).map((b) => b.batch_hash);
        if (missing.length === 0) continue;
        const proofs = new Map<string, NonNullable<ReceiptBatch['anchor']>>();
        for (let at = 0; at < missing.length; at += MAX_BATCH_PROOF_HASHES) {
          const read = await readBatchProofs(db, missing.slice(at, at + MAX_BATCH_PROOF_HASHES));
          for (const b of read.ok ? read.value.batches : []) {
            const anchor = anchorOf(b.anchor);
            if (anchor !== undefined) proofs.set(b.batch_hash, anchor);
          }
        }
        if (proofs.size < missing.length) open = true;
        if (proofs.size === 0) continue;
        await rewriteChunk(db, row.receipt_id, row.chunk_set ?? '', 'batches', i, batches.map((b) => {
          const anchor = b.anchor ?? proofs.get(b.batch_hash);
          return anchor === undefined ? b : { ...b, anchor };
        }));
      }
      if (open) continue;
      await db.runTransaction(async (txn) => {
        const current = (await txn.get(doc.ref)).data() as unknown as ReceiptRow | undefined;
        if (current?.status === 'confirming' && current.chunk_set === row.chunk_set) txn.update(doc.ref, { status: 'confirmed' });
      });
      confirmed += 1;
    } catch (error) {
      failed += 1;
      console.error('[receipts] anchor completion failed for one receipt:', error instanceof Error ? error.message : error);
    }
  }
  return { checked: waiting.docs.length, confirmed, failed };
}
