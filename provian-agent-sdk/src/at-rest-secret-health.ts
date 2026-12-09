import { guardedFetch as fetch, guardedFetcher } from './guarded-fetch';
/**
 * at-rest-secret-health — the daemon's pre-flight check that its wallet
 * key is still usable AND recoverable.
 *
 * The agent wallet keystore is encrypted at rest under a random local secret
 * (`~/.provian/agent-keystore.secret`). If that secret is lost with the keystore
 * still present, the key can neither be used locally NOR — absent a phone escrow
 * recovered. The daemon refuses to earn without the secret and raises a
 * durable alarm, preventing accrual to an unusable wallet key.
 *
 * This module is pure + injectable so the verdict is unit-testable without a real
 * HOME. The daemon calls `checkAtRestSecretHealth()` before it registers any
 * earning plugin; `reportRecoveryAlarm()` posts the durable relay alarm the
 * Command Center surfaces.
 *
 * DELIBERATE non-trigger: a MISSING keystore is `ok`. A capture-only agent device
 * (registered by a device invite, no local wallet) legitimately runs without one;
 * the rule targets the Atlas shape — keystore PRESENT, secret GONE.
 *
 * A keystore its operator encrypted under a passphrase of their own (`create-agent-wallet` with
 * PROVIAN_KEYSTORE_PASSPHRASE) never had an at-rest secret, and its key is not lost: the operator
 * holds the passphrase. It is `ok` when PROVIAN_KEYSTORE_PASSPHRASE opens it, or when the
 * operator-passphrase record names this wallet (operator-passphrase-marker.ts); the observer does not
 * need the passphrase to earn. The record never outlives the passphrase it describes: once the at-rest
 * secret opens the keystore (here, or whenever the keystore is saved) the record is deleted, so a later
 * loss of that secret still refuses to earn and alarms. A deletion that fails is reported.
 */

import { hostname } from 'node:os';
import { loadKeystore, decryptKeystore, getDefaultKeystorePath, type AgentKeystore } from './keystore';
import { readLocalKeystoreSecret, LOCAL_KEYSTORE_SECRET_PATH } from './local-keystore-secret';
import { forgetOperatorPassphraseKeystore, isOperatorPassphraseKeystore, OPERATOR_PASSPHRASE_MARKER_PATH } from './operator-passphrase-marker';

export type AtRestSecretReason =
  | 'at_rest_secret_missing'
  | 'at_rest_secret_nondecrypting';

export type AtRestSecretHealth =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AtRestSecretReason };

export interface AtRestSecretHealthDeps {
  /** Load the agent keystore (or null if absent). Defaults to the real keystore file. */
  loadKeystore?: (path?: string) => AgentKeystore | null;
  /** Read the at-rest secret (or null if absent/malformed). Defaults to the real file. */
  readSecret?: (path?: string) => string | null;
  /** Try to decrypt; throws on a wrong secret. Defaults to the real cipher. */
  tryDecrypt?: (keystore: AgentKeystore, secret: string) => void;
  keystorePath?: string;
  secretPath?: string;
  /** The operator's passphrase from the environment, if any. Defaults to PROVIAN_KEYSTORE_PASSPHRASE. */
  envPassphrase?: () => string | null;
  /** Where the operator-passphrase record lives. Defaults to the real record. */
  markerPath?: string;
  /** A previously unreadable wallet must become readable before earning resumes. */
  previousFailure?: AtRestSecretReason;
  /** Where a failed record deletion is reported. Defaults to console.error. */
  log?: (line: string) => void;
}

/**
 * Verdict for whether this machine's agent wallet key is usable + recoverable.
 * `ok` when there is no keystore to protect, when a secret this daemon can reach (the at-rest secret,
 * or PROVIAN_KEYSTORE_PASSPHRASE) opens the keystore, or when the keystore is recorded as encrypted
 * under its operator's own passphrase. Otherwise a specific reason the daemon alarms on and refuses
 * to earn under.
 */
export function checkAtRestSecretHealth(deps: AtRestSecretHealthDeps = {}): AtRestSecretHealth {
  const load = deps.loadKeystore ?? loadKeystore;
  const readSecret = deps.readSecret ?? readLocalKeystoreSecret;
  const tryDecrypt = deps.tryDecrypt ?? ((ks: AgentKeystore, secret: string) => { decryptKeystore(ks, secret); });
  const keystorePath = deps.keystorePath ?? getDefaultKeystorePath();
  const secretPath = deps.secretPath ?? LOCAL_KEYSTORE_SECRET_PATH;
  const markerPath = deps.markerPath ?? OPERATOR_PASSPHRASE_MARKER_PATH;
  const log = deps.log ?? ((line: string) => console.error(line));

  const keystore = load(keystorePath);
  if (!keystore) return deps.previousFailure
    ? { ok: false, reason: deps.previousFailure }
    : { ok: true }; // nothing to protect — capture-only device.

  const opens = (candidate: string): boolean => {
    try {
      tryDecrypt(keystore, candidate);
      return true;
    } catch {
      return false;
    }
  };

  const secret = readSecret(secretPath);
  if (secret && opens(secret)) {
    // The key is under this machine's at-rest secret now: a record saying the operator holds its
    // passphrase no longer applies, and a later loss of this secret must alarm.
    try {
      forgetOperatorPassphraseKeystore(markerPath);
    } catch (error) {
      log(`[observer] could not delete the outdated operator-passphrase record ${markerPath}: ${(error as Error).message}. Delete it by hand: while it exists, a lost at-rest secret would not raise the recovery alarm.`);
    }
    return { ok: true };
  }

  const envPassphrase = (deps.envPassphrase ?? (() => {
    const value = process.env.PROVIAN_KEYSTORE_PASSPHRASE;
    return value && value.length > 0 ? value : null;
  }))();
  if (envPassphrase && opens(envPassphrase)) return { ok: true };

  // The operator holds the passphrase: nothing was lost (the record is deleted whenever the at-rest
  // secret opens the keystore, so it never stands in for a lost secret).
  if (isOperatorPassphraseKeystore(keystore, markerPath)) return { ok: true };
  return { ok: false, reason: secret ? 'at_rest_secret_nondecrypting' : 'at_rest_secret_missing' };
}

/** Human-readable one-liner for the loud daemon log. Never prints any key material. */
export function describeAtRestSecretFailure(reason: AtRestSecretReason): string {
  if (reason === 'at_rest_secret_missing') {
    return `Your agent wallet keystore is present but nothing on this machine opens it: its at-rest secret (${LOCAL_KEYSTORE_SECRET_PATH}) is not there. If the wallet was created under your own passphrase, set PROVIAN_KEYSTORE_PASSPHRASE for this daemon. Otherwise the secret is GONE — the key cannot be used on this machine and, without a phone escrow, cannot be recovered. This daemon will NOT earn until the key opens again (re-key or restore from the Provian app).`;
  }
  return `Your agent wallet keystore cannot be decrypted with the at-rest secret on this machine — the two do not match. This daemon will NOT earn until the key is recovered (re-key or restore from the Provian app).`;
}

/** Leave a blocked observer idle instead of having its supervisor restart it. */
export async function awaitUsableAgentWallet(options: {
  check: (previous?: AtRestSecretReason) => AtRestSecretHealth;
  report: (reason: AtRestSecretReason) => Promise<boolean>;
  wait: (ms: number) => Promise<unknown>;
  now?: () => number;
}): Promise<void> {
  const now = options.now ?? (() => performance.now());
  let previous: AtRestSecretReason | undefined;
  let nextReportAt = 0;
  for (;;) {
    const health = options.check(previous);
    if (health.ok) return;
    const at = now();
    if (health.reason !== previous || at >= nextReportAt) {
      previous = health.reason;
      const reported = await options.report(health.reason);
      nextReportAt = at + (reported ? 60 : 5) * 60_000;
    }
    await options.wait(60_000);
  }
}

/**
 * Best-effort durable alarm to the relay so the Command Center surfaces this
 * unrecoverable agent. Uses the agent API credentials on this machine
 * (`~/.provian/agent-credentials.json`); when they are absent it cannot post
 * (the local refusal still stands). Never throws.
 */
export async function reportRecoveryAlarm(
  input: { relayUrl: string; walletId: string; apiKey: string; apiSecret: string; reason: AtRestSecretReason },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  fetchImpl = guardedFetcher(fetchImpl);
  try {
    const url = `${input.relayUrl.replace(/\/+$/, '')}/v1/agent/wallet/${input.walletId}/recovery-alarm`;
    const res = await fetchImpl(url, {
      method: 'POST',
      signal: AbortSignal.timeout(8_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${input.apiKey}:${input.apiSecret}` },
      body: JSON.stringify({ reason: input.reason, host: hostname().slice(0, 120) }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Best-effort "healthy again" report. Called on a HEALTHY agent-device daemon start so any
 * outstanding recovery alarm auto-clears from the Command Center without manual intervention. The
 * relay endpoint is idempotent (no-op when no alarm is active), so this is safe to post on every
 * start. Never throws.
 */
export async function reportRecoveryHealthy(
  input: { relayUrl: string; walletId: string; apiKey: string; apiSecret: string },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  fetchImpl = guardedFetcher(fetchImpl);
  try {
    const url = `${input.relayUrl.replace(/\/+$/, '')}/v1/agent/wallet/${input.walletId}/recovery-alarm/clear`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${input.apiKey}:${input.apiSecret}` },
      body: JSON.stringify({ host: hostname().slice(0, 120) }),
    });
    if (!res.ok) return false;
    // Report whether an alarm was ACTUALLY cleared (`cleared:true`), not merely that the idempotent
    // no-op POST returned 200 — so the daemon only logs "cleared" when there was something to clear.
    const body = (await res.json().catch(() => ({}))) as { cleared?: boolean };
    return body.cleared === true;
  } catch {
    return false;
  }
}
