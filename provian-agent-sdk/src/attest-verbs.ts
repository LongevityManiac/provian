/**
 * `provian attest` and `provian verify-attestation`. Neither needs a wallet, an account or Provian's
 * servers: one asks this machine's hardware, the other reads a file. docs/ATTESTATION.md explains both.
 */
import * as fs from 'fs';
import type { ParsedActArgs } from './act-verbs';
import { attestationNonce, collectHardwareReport, verifyHardwareReport } from './attest';
import { MAX_REPORT_CHARS } from './attest/verify';

export interface AttestVerbDeps {
  readonly collect?: typeof collectHardwareReport;
  readonly verify?: typeof verifyHardwareReport;
  readonly readFile: (file: string) => string;
}

/** A mistake in the arguments, in plain words. */
export class AttestUsageError extends Error {
  constructor(message: string) { super(message); this.name = 'AttestUsageError'; }
}

export const isAttestVerb = (verb: string): verb is 'attest' | 'verify-attestation' => verb === 'attest' || verb === 'verify-attestation';

function nonceOf(p: ParsedActArgs, usage: string): string {
  const nonce = p.flags.nonce;
  if (typeof nonce !== 'string') throw new AttestUsageError(`Missing --nonce. Usage: provian ${usage}. A new one: openssl rand -hex 32`);
  try { attestationNonce(nonce); } catch (err) { throw new AttestUsageError((err as Error).message); }
  return nonce.toLowerCase();
}

function text(p: ParsedActArgs, key: string): string | undefined {
  const v = p.flags[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') throw new AttestUsageError(`--${key} needs a value`);
  return v;
}

export async function runAttestVerb(verb: 'attest' | 'verify-attestation', p: ParsedActArgs, deps: AttestVerbDeps, usage: string): Promise<Record<string, unknown>> {
  const nonce = nonceOf(p, usage), audience = text(p, 'audience');
  if (verb === 'attest') {
    const list = text(p, 'pcrs'), out = text(p, 'out');
    const pcrs = list?.split(',').map((n) => (/^\d{1,2}$/.test(n.trim()) ? Number(n) : NaN));
    if (pcrs?.some((n) => !(n <= 23))) throw new AttestUsageError('--pcrs is a list of numbers from 0 to 23, for example 0,1,2,3,4,5,6,7');
    const got = await (deps.collect ?? collectHardwareReport)({ nonce, ...(pcrs ? { pcrs } : {}), ...(audience ? { audience } : {}) });
    if (!got.report) return { status: 'error', error: 'This machine\'s hardware signed nothing.', notes: got.notes };
    if (out) fs.writeFileSync(out, `${JSON.stringify(got.report, null, 2)}\n`);
    return { status: 'ok', collected: got.collected, ...(out ? { file: out } : { report: got.report }), notes: got.notes };
  }

  const file = p.positionals[0] ?? text(p, 'file');
  if (!file) throw new AttestUsageError(`Usage: provian ${usage}`);
  const at = text(p, 'at');
  const now = at === undefined ? undefined : Date.parse(at);
  if (now !== undefined && !Number.isFinite(now)) throw new AttestUsageError('--at is a date and time, for example 2026-12-31T12:00:00Z');
  const raw = deps.readFile(file);
  if (raw.length > MAX_REPORT_CHARS) throw new Error('the file is too large to be a hardware report');
  let report: unknown;
  try { report = JSON.parse(raw); } catch { throw new Error('the file is not JSON'); }
  // What `attest` prints without --out holds the report beside its notes.
  if (typeof report === 'object' && report !== null && 'report' in report && !('format' in report) && !('scheme' in report)) report = (report as { report: unknown }).report;
  const result = await (deps.verify ?? verifyHardwareReport)(report, { nonce, ...(audience ? { audience } : {}), ...(now === undefined ? {} : { now }) });
  return { status: result.verified ? 'ok' : 'error', ...result };
}
