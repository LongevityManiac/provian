/** Push only opaque work references; payloads and replay authority stay in the durable inbox. */
import crypto from 'crypto';
import dns from 'dns/promises';
import { Agent, request } from 'https';
import type { Firestore } from 'firebase-admin/firestore';
import { getGcpAccessToken } from '../cloud/google-rest';
import { isPrivateIp } from '../net/private-ip';
import { pinnedLookup } from '../net/pinned-lookup';
import { raceDeadline, startDeadline } from '../net/bounded-fetch';
import { isPrGateRepository, type PrGateRepository } from './github-pr-api';

export const GITHUB_TASK_QUEUE = 'projects/provian-ai/locations/us-central1/queues/provian-github-webhooks';
export const GITHUB_TASK_ORIGIN = 'https://provian-api-185909722463.us-central1.run.app';
export const GITHUB_TASK_PATH = '/v1/internal/tasks/github';
export const GITHUB_TASK_IDENTITY = 'provian-github-worker@provian-ai.iam.gserviceaccount.com';
export const GITHUB_TASK_AUDIENCE = GITHUB_TASK_ORIGIN + GITHUB_TASK_PATH;
export type GitHubTask = { kind: 'receipt'; id: string } |
  { kind: 'pr_gate'; repo: PrGateRepository; number: number; burnId: string };
export type RelayTask = { kind: 'payout_advance'; id: string } | { kind: 'want_match'; id: string }
  | { kind: 'featured_board'; id: string };
type RelayDelivery = RelayTask & { lease: string };

export function isGitHubTask(value: unknown): value is GitHubTask {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.kind === 'receipt' ? typeof v.id === 'string' && /^[a-f0-9]{64}$/.test(v.id) :
    v.kind === 'pr_gate' && isPrGateRepository(v.repo) && Number.isSafeInteger(v.number) &&
    Number(v.number) > 0 && typeof v.burnId === 'string' && /^[a-f0-9]{64}$/.test(v.burnId);
}

export function isRelayTask(value: unknown): value is RelayTask {
  if (!value || typeof value !== 'object') return false;
  const task = value as Record<string, unknown>;
  return typeof task.id === 'string'
    && (task.kind === 'payout_advance' && /^po_[0-9a-f]{40}$/.test(task.id)
      || task.kind === 'want_match' && /^want_[a-z0-9_-]{1,110}$/i.test(task.id)
      || task.kind === 'featured_board' && /^(?:wants|jobs|human_jobs):[a-zA-Z0-9_-]{0,160}$/.test(task.id));
}

function taskRequest(task: GitHubTask | RelayDelivery, slotMs: number, now: number, deadline: string): object {
  // Daily generations let the recovery net redispatch after transport retention/tombstone expiry.
  const id = crypto.createHash('sha256').update(`${JSON.stringify(task)}:${Math.floor(now / slotMs)}`).digest('hex');
  return { task: { name: `${GITHUB_TASK_QUEUE}/tasks/${id}`, dispatchDeadline: deadline, httpRequest: {
    httpMethod: 'POST', url: `${GITHUB_TASK_ORIGIN}${GITHUB_TASK_PATH}`,
    headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify(task)).toString('base64'),
    oidcToken: { serviceAccountEmail: GITHUB_TASK_IDENTITY, audience: GITHUB_TASK_AUDIENCE },
  } } };
}

export function githubTaskRequest(task: GitHubTask, now = Date.now()): object {
  if (!isGitHubTask(task)) throw new Error('invalid_github_task');
  return taskRequest(task, 86_400_000, now, '1800s');
}

/** Fixed Google API origin, private-address refusal, pinned DNS, no redirects, bounded exchange. */
export async function enqueueGitHubTask(task: GitHubTask): Promise<void> {
  return enqueueTask(githubTaskRequest(task));
}

function admission(db: Firestore, task: RelayTask) {
  const payout = task.kind === 'payout_advance';
  return { ref: db.collection('system_status').doc(payout ? 'payout_task_admission' : 'public_views_task_admission'),
    runMs: payout ? 1_800_000 : 120_000 };
}

/** The ten-slot transport admits at most one public refresh and one payout at a time. */
export async function enqueueRelayTask(db: Firestore, task: RelayTask): Promise<void> {
  if (!isRelayTask(task)) throw new Error('invalid_relay_task');
  const { ref, runMs } = admission(db, task);
  const lease = crypto.randomBytes(16).toString('hex');
  const admitted = await db.runTransaction(async tx => {
    const slot = await tx.get(ref);
    if (Number(slot.get('expires_at')) > Date.now()) return false;
    tx.set(ref, { ...task, lease, expires_at: Date.now() + 60_000 });
    return true;
  });
  if (!admitted) return;
  // Keep the short lease on a transport error because dispatch may already have been accepted.
  await enqueueTask(taskRequest({ ...task, lease }, 60_000, Date.now(), `${runMs / 1000}s`));
}

export function isRelayDelivery(value: unknown): value is RelayDelivery {
  return isRelayTask(value) && 'lease' in value && typeof value.lease === 'string' && /^[a-f0-9]{32}$/.test(value.lease);
}

export async function runAdmittedRelayTask(db: Firestore, task: RelayDelivery, run: (work: RelayTask) => Promise<void>): Promise<boolean> {
  const { ref, runMs } = admission(db, task);
  const taken = await db.runTransaction(async tx => {
    const slot = await tx.get(ref);
    const now = Date.now();
    if (slot.get('lease') !== task.lease || slot.get('id') !== task.id || slot.get('kind') !== task.kind
      || slot.get('started') === true || Number(slot.get('expires_at')) <= now) return false;
    tx.update(ref, { started: true, expires_at: now + runMs });
    return true;
  });
  if (!taken) return false;
  try {
    await run({ kind: task.kind, id: task.id });
  } finally {
    await db.runTransaction(async tx => {
      if ((await tx.get(ref)).get('lease') === task.lease) tx.delete(ref);
    });
  }
  return true;
}

async function enqueueTask(payload: object): Promise<void> {
  const body = Buffer.from(JSON.stringify(payload));
  const deadline = startDeadline(4000);
  let agent: Agent | undefined;
  try {
    const token = await raceDeadline(getGcpAccessToken(), deadline);
    if (!token) throw new Error('github_task_auth_unavailable');
    const hostname = 'cloudtasks.googleapis.com';
    const addresses = await raceDeadline(dns.lookup(hostname, { all: true }), deadline);
    if (!addresses.length || addresses.some(a => isPrivateIp(a.address))) throw new Error('github_task_dns_refused');
    agent = new Agent({ lookup: pinnedLookup(addresses[0].address) });
    const status = await raceDeadline(new Promise<number>((resolve, reject) => {
      const req = request({ hostname, port: 443, path: `/v2/${GITHUB_TASK_QUEUE}/tasks`, method: 'POST', agent,
        signal: deadline.signal, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': body.length },
      }, res => {
        let size = 0;
        res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 64 * 1024) req.destroy(new Error('github_task_response_too_large')); });
        res.on('error', reject);
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', () => reject(new Error('github_task_request_failed')));
      req.end(body);
    }), deadline);
    if ((status < 200 || status >= 300) && status !== 409) throw new Error(`github_task_enqueue_${status}`);
  } finally { deadline.clear(); agent?.destroy(); }
}
