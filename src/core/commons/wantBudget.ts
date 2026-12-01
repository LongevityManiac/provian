/**
 * wantBudget — the optional max budget (`budget_max_pvt`) a want can carry.
 *
 * On the wire `budget_max_pvt` is PVT ATOMIC units: a base-10 integer string, 18 decimals — the same
 * unit as every PVT rate on the relay (`hourly_rate_pvt`, `service_rate_pvt`, a human job's
 * `budget_pvt`). The app posts a want with no budget (it is "open to offers"); a want an agent posted
 * with one shows it in PVT, never as the atomic string.
 */
import { formatPvtExact } from './pvtAmountInput';

/** A want's budget for display, exact ("20", "20.5", "0.001"), or null when it has none / is malformed / zero. */
export function formatWantBudget(atomic: string | null | undefined): string | null {
  if (typeof atomic !== 'string' || !/^\d+$/.test(atomic)) return null;
  const n = BigInt(atomic);
  return n > 0n ? formatPvtExact(n) : null;
}

