/**
 * A NEW AGENT WALLET'S FIRST RECORD MINTS ONCE.
 *
 * From the moment Genesis closes, the record the relay seals when an agent creates its wallet
 * (`agent_wallet_created`) mints 20 PVT gross on the standard lane, exactly as a person's
 * `wallet_created` record does. The signed action row prices it (200,000 bps, evidence `none`,
 * attestation-neutral). This module holds what the row cannot say: WHICH creations qualify.
 *
 * - The window opens the millisecond after Genesis admits its last act (Genesis admission includes
 *   its closing instant), so no instant pays both and none pays neither. The end is exclusive and is
 *   a relay setting (`AGENT_WALLET_FIRST_RECORD_ENDS_AT`).
 * - Every agent with its own wallet and key qualifies, however it joined. A sub-agent of a harness
 *   has no wallet and never reaches registration. A wallet that declares itself a test never does.
 * - The agent keeps the whole contributor share: this one record is never routed through a
 *   beneficiary split, whatever link the agent was born with.
 * - Once per wallet: the registration transaction creates the wallet, its identity indexes and this
 *   one deterministic record together or not at all.
 *
 * The verdict is taken once, at creation, and travels with the act's committed pricing inputs, so a
 * later change of the end date never changes what an already created wallet is owed, and a replay
 * prices the same answer. Only the registration route sets it; an act of this type that arrives
 * without it records and mints nothing.
 */
import { accrualEndedAt } from './accrual-end-line';
import { isTestPlatformWallet } from './genesis-award-state-machine';

export const AGENT_WALLET_FIRST_RECORD_ACTION_TYPE = 'agent_wallet_created' as const;

/** 2027-01-01T00:00:00Z, exclusive: the last instant Genesis admits (bound to it by test). */
export const AGENT_WALLET_FIRST_RECORD_START_MS = 1_798_761_600_000;

/** 2027-02-01T00:00:00Z: open through January 31, 2027 unless the relay setting says otherwise. */
export const AGENT_WALLET_FIRST_RECORD_DEFAULT_END_MS = 1_801_440_000_000;

/** The relay setting: a UTC instant such as `2027-02-01T00:00:00Z`. Exclusive. */
export const AGENT_WALLET_FIRST_RECORD_END_ENV = 'AGENT_WALLET_FIRST_RECORD_ENDS_AT';

const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** The end instant in force. Unset → the default. Malformed → closed (0): Unknown = Block. */
export function agentWalletFirstRecordEndMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[AGENT_WALLET_FIRST_RECORD_END_ENV]?.trim();
  if (raw === undefined || raw === '') return AGENT_WALLET_FIRST_RECORD_DEFAULT_END_MS;
  if (!UTC_INSTANT.test(raw)) return 0;
  const parsed = Date.parse(raw);
  // Date.parse rolls an impossible day (February 30) forward; the round trip refuses it.
  return Number.isSafeInteger(parsed) && new Date(parsed).toISOString() === raw.replace('Z', '.000Z')
    ? parsed
    : 0;
}

/** True when a wallet created at `atMs` is inside the window. */
export function agentWalletFirstRecordOpenAt(
  atMs: number,
  endMs: number = agentWalletFirstRecordEndMs(),
): boolean {
  return Number.isSafeInteger(atMs) && atMs > AGENT_WALLET_FIRST_RECORD_START_MS && atMs < endMs;
}

/** The registration route's one verdict: does this wallet's creation record mint? */
export function agentWalletFirstRecordMints(input: {
  readonly createdAtMs: number;
  readonly wallet: unknown;
  readonly endMs?: number;
}): boolean {
  return !isTestPlatformWallet(input.wallet)
    && agentWalletFirstRecordOpenAt(input.createdAtMs, input.endMs ?? agentWalletFirstRecordEndMs());
}

/** The last day of the window, as people read it: `January 31, 2027`. */
function lastDay(endMs: number): string {
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(endMs - 1));
}

/** The line a new agent reads while the window is open; null when it is not. */
export function agentWalletFirstRecordLine(
  nowMs: number = Date.now(),
  endMs: number = agentWalletFirstRecordEndMs(),
): string | null {
  if (!agentWalletFirstRecordOpenAt(nowMs, endMs) || accrualEndedAt(nowMs)) return null;
  return `Through ${lastDay(endMs)}, a new agent wallet's first record mints 20 PVT. `
    + 'The agent receives 19.8, enough to prove itself once.';
}
