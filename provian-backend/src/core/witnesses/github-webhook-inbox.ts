/** Authenticated durable receipt and push dispatch before acknowledgement; retries survive scale-to-zero. */
import crypto from 'crypto';
import { Timestamp, FieldValue, FieldPath } from 'firebase-admin/firestore';
import type { AgentBankDeps } from '../agent-bank/types';
import type { GeneratePEParams } from '../agent-bank/pe-utils';
import { bumpOpsCounter, flushOpsCounters } from '../observability/ops-counters';
import { handleGitHubWebhook, verifyGitHubSignature, type GitHubWebhookInput, type GitHubWebhookResult } from './github-webhook';
import { loadGitHubAppConfig } from './github-app-config';
import { checkAndMarkDelivery } from './github-webhook';
import { enqueueGitHubTask, type GitHubTask } from './github-task-queue';

export const GITHUB_INBOX = 'github_webhook_inbox_v1';
const LEASE_MS = 30 * 60_000; // longer than Cloud Run's maximum request duration
const RETENTION_MS = 90 * 86_400_000;
/** Anyone may install the App without linking a wallet. Its deliveries wait this long for one, looked at once a day. */
const UNLINKED_WAIT_MS = 3 * 86_400_000;
/** Receipts one installation may have waiting for a link at a time. Past it, new ones are closed. */
const UNLINKED_PER_INSTALLATION = 50;
/** The longest a receipt that is being worked on sits before it is due again. */
const ACTIVE_WINDOW_MS = LEASE_MS + 60_000;
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const PREPARED_KEY_RE = /^(?:event|[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The frozen PE input for one witness of a receipt. A receipt prepared before a push
 * became one witness per commit holds a single `prepared_pe`: it stands for the commit it
 * names (or the single non-commit event), so a retry of such a receipt reuses it.
 */
function preparedFor(row: Record<string, unknown>, key: string): GeneratePEParams | undefined {
  const map = row.prepared_pes;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    const hit = (map as Record<string, unknown>)[key];
    if (hit && typeof hit === 'object') return hit as GeneratePEParams;
  }
  const legacy = row.prepared_pe as GeneratePEParams | undefined;
  if (!legacy || typeof legacy !== 'object') return undefined;
  const sha = (legacy.metadata as Record<string, unknown> | undefined)?.commit_sha;
  if (typeof sha === 'string') return sha.toLowerCase() === key ? legacy : undefined;
  return key === 'event' ? legacy : undefined;
}

export async function acceptGitHubWebhook(deps: Pick<AgentBankDeps, 'db'>, input: GitHubWebhookInput,
  enqueue: (task: GitHubTask) => Promise<void> = enqueueGitHubTask): Promise<GitHubWebhookResult> {
  if (!input.config.enabled || !input.config.webhookSecret) return { status: 503, body: { error: 'github_webhook_not_configured' } };
  if (!verifyGitHubSignature(input.rawBody, input.signatureHeader, input.config.webhookSecret)) {
    bumpOpsCounter('gitwitness.invalid_signature');
    return { status: 401, body: { error: 'invalid_signature' } };
  }
  if (!input.eventType || !/^[a-z][a-z0-9_]{0,63}$/.test(input.eventType) ||
      !input.deliveryId || !/^[a-zA-Z0-9-]{1,100}$/.test(input.deliveryId)) return { status: 400, body: { error: 'invalid_delivery_headers' } };
  try {
    const payload = JSON.parse(input.rawBody);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('shape');
  } catch { return { status: 400, body: { error: 'invalid_payload' } }; }
  const ref = deps.db.collection(GITHUB_INBOX).doc(digest(input.deliveryId));
  const bodyHash = digest(`${input.eventType}\n${input.rawBody}`);
  let deadline: NodeJS.Timeout | undefined;
  try {
    const receipt = deps.db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      if (snap.exists) return snap.data()?.body_hash !== bodyHash ? 'conflict' : snap.data()?.status === 'done' ? 'done' : 'duplicate';
      const now = Date.now();
      tx.set(ref, {
        delivery_id: input.deliveryId, event_type: input.eventType, raw_body: input.rawBody,
        body_hash: bodyHash, received_at: now, available_at: now, status: 'pending', attempts: 0,
        // No expiry on unprocessed work. The private-store facade encrypts payload and plan.
      });
      return 'accepted';
    }, { maxAttempts: 2 }).then(async result => {
      if (result === 'accepted' || result === 'duplicate') await enqueue({ kind: 'receipt', id: ref.id });
      return result;
    });
    // A late commit is safe: a retry reads the same durable receipt. Never send a success
    // before commit, and return a retryable failure before GitHub's ten-second deadline.
    const result = await Promise.race([receipt, new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error('github_receipt_deadline')), 5000);
    })]);
    if (result === 'conflict') return { status: 400, body: { error: 'delivery_content_conflict' } };
    return { status: 200, body: { ok: true, durable: true, idempotent: result !== 'accepted' } };
  } catch (error) {
    bumpOpsCounter('gitwitness.receipt_failed');
    // The reason (storage deadline, queue status, token) is what an operator needs to tell a
    // stalled save from a refused hand-off; a saved receipt still waits in the inbox either way.
    console.error('[GitHubWebhook] receipt hand-off failed', {
      reason: error instanceof Error ? error.message : String(error), delivery_id: input.deliveryId, event_type: input.eventType,
    });
    return { status: 503, body: { error: 'github_receipt_unavailable' } };
  } finally { if (deadline) clearTimeout(deadline); }
}

/** Counts an installation's unlinked receipts over the time one may wait. The count lives beside them and expires with them. */
async function takeUnlinkedPlace(deps: Pick<AgentBankDeps, 'db'>, payload: { installation?: { id?: unknown } }): Promise<boolean> {
  const installation = payload.installation?.id;
  if (typeof installation !== 'number' || !Number.isSafeInteger(installation)) return false;
  const ref = deps.db.collection(GITHUB_INBOX).doc(`unlinked-${installation}`);
  return deps.db.runTransaction(async tx => {
    const now = Date.now(); const saved = (await tx.get(ref)).data();
    const current = saved && now - Number(saved.since) < UNLINKED_WAIT_MS ? { since: Number(saved.since), taken: Number(saved.taken) } : { since: now, taken: 0 };
    if (current.taken >= UNLINKED_PER_INSTALLATION) return false;
    tx.set(ref, { status: 'done', since: current.since, taken: current.taken + 1, expire_at: Timestamp.fromMillis(current.since + 2 * UNLINKED_WAIT_MS) });
    return true;
  });
}

/** A retry reuses the exact frozen PE input and id, including after seal-before-completion crashes. */
export async function processGitHubReceipt(deps: AgentBankDeps, id: string,
  config = loadGitHubAppConfig(), now = Date.now()): Promise<boolean> {
  const ref = deps.db.collection(GITHUB_INBOX).doc(id);
  const token = crypto.randomUUID();
  const row = await deps.db.runTransaction(async tx => {
    const snap = await tx.get(ref); const value = snap.data();
    if (!value || value.status === 'done' || (value.status === 'awaiting_install' ? value.install_check_at : value.available_at) > now) return null;
    tx.update(ref, { status: 'processing', lease: token, available_at: now + LEASE_MS, install_check_at: FieldValue.delete(), attempts: (value.attempts ?? 0) + 1 });
    return value;
  });
  if (!row) return false;
  const ownedWrite = async (patch: Record<string, unknown>) => deps.db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (snap.data()?.lease !== token) throw new Error('github_receipt_lease_lost');
    tx.update(ref, patch);
  });
  try {
    if (!config.enabled || !config.webhookSecret) throw new Error('github_worker_not_configured');
    // Only the trusted encrypted inbox is read here. Re-signing with the current secret permits
    // secret rotation without stranding receipts already authenticated at ingress.
    const signatureHeader = `sha256=${crypto.createHmac('sha256', config.webhookSecret).update(row.raw_body).digest('hex')}`;
    const result = await handleGitHubWebhook(deps, {
      rawBody: row.raw_body, eventType: row.event_type, deliveryId: row.delivery_id, signatureHeader, config,
      durable: {
        receivedAt: row.received_at,
        prepared: key => preparedFor(row, key),
        // One frozen PE input per witness: `event` for a single-witness delivery, the commit
        // sha for each commit a push lists. A retry reuses each one exactly, PE id included.
        preparePE: async (params, key) => {
          const existing = preparedFor(row, key);
          if (existing) return existing;
          if (!PREPARED_KEY_RE.test(key)) throw new Error('github_prepared_key_invalid');
          const prepared = JSON.parse(JSON.stringify({ ...params, peIdOverride: key === 'event' ? `pe_gh_${id}` : `pe_gh_${id}_${key}`, timestampOverride: row.received_at }));
          await ownedWrite({ [`prepared_pes.${key}`]: prepared });
          row.prepared_pes = { ...(row.prepared_pes ?? {}), [key]: prepared };
          return prepared;
        },
      },
    });
    // A missing/revoked installation is not silently thrown away; linking it within three days still
    // counts. After that the delivery is closed, so installs nobody links never pile up.
    const unlinked = result.body.error === 'install_not_found' || result.body.error === 'install_revoked';
    if (unlinked && Date.now() - row.received_at < UNLINKED_WAIT_MS &&
        (row.unlinked_place === true || await takeUnlinkedPlace(deps, JSON.parse(row.raw_body)))) {
      // It leaves the line of work that is ours to finish, so it can neither delay that nor hide it from the alarm.
      await ownedWrite({ status: 'awaiting_install', unlinked_place: true, available_at: Number.MAX_SAFE_INTEGER, install_check_at: Date.now() + 86_400_000 });
      return false;
    }
    if (result.status !== 200 && !unlinked) throw new Error(`github_processing_${result.status}`);
    // Keep the old receipt namespace for compatibility with deliveries processed before this change.
    // Deterministic PE identity protects the seal if this completion write is interrupted.
    const installation = JSON.parse(row.raw_body).installation;
    if (installation?.id) {
      const { getServiceInstallByInstallationId } = await import('./service-installs');
      const install = await getServiceInstallByInstallationId(deps.db, 'github', String(installation.id));
      if (install) await checkAndMarkDelivery(deps, { userId: install.user_id, provider: 'github', deliveryId: row.delivery_id });
    }
    await ownedWrite({ status: 'done', completed_at: Date.now(), available_at: Number.MAX_SAFE_INTEGER,
      result: result.body, raw_body: FieldValue.delete(), prepared_pe: FieldValue.delete(), prepared_pes: FieldValue.delete(), expire_at: Timestamp.fromMillis(Date.now() + RETENTION_MS) });
    bumpOpsCounter('gitwitness.processed');
    return true;
  } catch {
    const attempts = (row.attempts ?? 0) + 1;
    await ownedWrite({ status: 'pending', available_at: Date.now() + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10)), last_failure_at: Date.now() });
    bumpOpsCounter('gitwitness.processing_retry');
    return false;
  }
}

export async function drainGitHubWebhookInbox(deps: AgentBankDeps): Promise<{ processed: number; pending_sample: number; alarm: boolean }> {
  const started = Date.now(); let processed = 0;
  const rows = await deps.db.collection(GITHUB_INBOX).where('available_at', '<=', started).orderBy('available_at').limit(20).get();
  for (const row of rows.docs) {
    if (Date.now() - started > 45_000) break;
    if (await processGitHubReceipt(deps, row.id)) processed++;
  }
  return { processed, ...await publishGitHubWebhookInboxHealth(deps) };
}

/** Event-driven health plus the daily recovery snapshot; no empty-queue timer. */
export async function publishGitHubWebhookInboxHealth(deps: Pick<AgentBankDeps, 'db'>): Promise<{ pending_sample: number; alarm: boolean }> {
  // Only work that is ours to finish has an `available_at` this near: a delivery waiting for its
  // owner to link a wallet is not a fault of ours, and never fills this sample.
  const late = (await deps.db.collection(GITHUB_INBOX).where('available_at', '<', Date.now() + ACTIVE_WINDOW_MS).limit(100).get()).docs;
  const oldest = late.reduce((min, row) => Math.min(min, Number(row.data().received_at)), Date.now());
  const alarm = late.length > 0 && Date.now() - oldest > 10 * 60_000;
  await deps.db.collection('system_status').doc('github_webhook_inbox').set({
    checked_at: Date.now(), timestamp: Date.now(), pending_sample: late.length,
    oldest_pending_at: late.length ? oldest : null, alarm,
    verdict: alarm ? 'GitHub deliveries are durably retained but processing is delayed' : 'GitHub durable worker healthy',
  });
  await flushOpsCounters(deps.db);
  return { pending_sample: late.length, alarm };
}

/** Daily lost-event net. Requeue due rows without making the scheduler the processing path. */
export async function redispatchGitHubWebhookInbox(deps: Pick<AgentBankDeps, 'db'>,
  enqueue: (task: GitHubTask) => Promise<void> = enqueueGitHubTask): Promise<number> {
  let count = 0;
  const started = Date.now();
  // Work that is ours to finish goes first; deliveries waiting for a link take what time is left.
  for (const due of ['available_at', 'install_check_at']) {
    let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
    while (Date.now() - started < 45_000) {
      let query = deps.db.collection(GITHUB_INBOX).where(due, '<=', started)
        .orderBy(due).orderBy(FieldPath.documentId()).limit(100);
      if (cursor) query = query.startAfter(cursor);
      const rows = await query.get();
      for (const row of rows.docs) { await enqueue({ kind: 'receipt', id: row.id }); count++; }
      if (rows.docs.length < 100) break;
      cursor = rows.docs[rows.docs.length - 1];
    }
  }
  await publishGitHubWebhookInboxHealth(deps);
  return count;
}
