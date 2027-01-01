/**
 * What a payee RECEIVES of a projected gross mint.
 *
 * The kernel takes its own two legs off every recipient's gross before the contributor sees it:
 * Provian's `PROVIAN_BPS` and the Foundation rate. The Foundation rate is the immutable human
 * floor for a mint that terminates at a verified human (a person's own work, Genesis, and both
 * legs of a linked agent's act) and the epoch's agent Foundation rate, at or above that floor,
 * for an agent with no linked human. The dashboard projection used to show the gross, so a
 * person with a 75 PVT Genesis grant saw 75 where 74.25 arrives.
 *
 * The rule here is the kernel's, from the constants the settlement path already mirrors; the
 * per-recipient floor rounding of a real batch can only make the paid amount smaller by atomic
 * units, so a projection from this is never above what is paid by more than rounding dust.
 */

import { KERNEL_INTRINSIC_LEGS } from '../mint-claims/payout-legs';
import { HUMAN_FOUNDATION_BPS } from '../mint-claims/settlement-batch';

export const BPS_DENOMINATOR = 10_000n;
const PROVIAN_BPS = BigInt(KERNEL_INTRINSIC_LEGS.provian);

/**
 * `human_resolving`: the payee is a person (their own acts, Genesis, and their share of a linked
 * agent's acts). `autonomous_agent`: an agent with no linked human. `unknown`: not determined;
 * the smaller of the two shares, so a projection never promises more than arrives.
 */
export type ReceivedSharePayee = 'human_resolving' | 'autonomous_agent' | 'unknown';

/** The contributor's basis points of a gross mint, after Provian's and the Foundation's legs. */
export function contributorShareBps(payee: ReceivedSharePayee, agentFoundationBps: bigint): bigint {
  const humanShare = BPS_DENOMINATOR - PROVIAN_BPS - HUMAN_FOUNDATION_BPS;
  // An agent rate below the human floor is not a rate the kernel accepts; never let one raise a share.
  const agentFoundation = agentFoundationBps > HUMAN_FOUNDATION_BPS ? agentFoundationBps : HUMAN_FOUNDATION_BPS;
  const agentShare = BPS_DENOMINATOR - PROVIAN_BPS - agentFoundation;
  if (payee === 'human_resolving') return humanShare;
  if (payee === 'autonomous_agent') return agentShare;
  return agentShare < humanShare ? agentShare : humanShare;
}

/** `grossAtomic` × `shareBps` / 10,000, floored, as a decimal atomic string. */
export function receivedAtomic(grossAtomic: string, shareBps: bigint): string {
  if (!/^\d+$/.test(grossAtomic)) throw new Error('received_share_gross_invalid');
  if (shareBps < 0n || shareBps > BPS_DENOMINATOR) throw new Error('received_share_bps_invalid');
  return ((BigInt(grossAtomic) * shareBps) / BPS_DENOMINATOR).toString(10);
}

/**
 * The share a dashboard viewer receives. With the agent Foundation rate at the human floor every
 * payee keeps the same share and `isHumanWallet` is never asked; otherwise a person keeps the
 * human share and anyone else is shown the smaller one. Null when the rate could not be read: no
 * projection is shown then.
 */
export async function viewerReceivedShareBps(
  agentFoundationBps: bigint | null,
  isHumanWallet: () => Promise<boolean>,
): Promise<bigint | null> {
  if (agentFoundationBps === null) return null;
  const human = contributorShareBps('human_resolving', agentFoundationBps);
  if (human === contributorShareBps('autonomous_agent', agentFoundationBps)) return human;
  return (await isHumanWallet()) ? human : contributorShareBps('unknown', agentFoundationBps);
}

export function humanReceived(gross: bigint): bigint {
  return BigInt(receivedAtomic(String(gross), contributorShareBps('human_resolving', HUMAN_FOUNDATION_BPS)));
}

/** The projection figures the dashboard shows: what arrives, or nothing. */
export interface ReceivedProjection {
  /** The projected total the payee receives, or null: no projection is shown. */
  readonly totalAtomic: string | null;
  /** The same, per category; null exactly when `totalAtomic` is. */
  readonly byCategoryAtomic: Readonly<Record<string, string>> | null;
}

/**
 * The payee's share of a gross projection. No share (the rate could not be read) or no gross (no
 * projection) shows no projection at all: the dashboard falls back to the PE count, never to the
 * gross and never to an error.
 */
export function receivedProjection(
  gross: {
    readonly totalCurrentSettlementProjectionAtomic: string | null;
    readonly currentSettlementProjectionByCategoryAtomic: Readonly<Record<string, string>> | null;
  },
  shareBps: bigint | null,
): ReceivedProjection {
  const total = gross.totalCurrentSettlementProjectionAtomic;
  const byCategory = gross.currentSettlementProjectionByCategoryAtomic;
  if (shareBps === null || total === null || byCategory === null) {
    return { totalAtomic: null, byCategoryAtomic: null };
  }
  return {
    totalAtomic: receivedAtomic(total, shareBps),
    byCategoryAtomic: Object.fromEntries(
      Object.entries(byCategory).map(([category, atomic]) => [category, receivedAtomic(atomic, shareBps)]),
    ),
  };
}
