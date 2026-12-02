/**
 * presentmentCharge — the fee a presentation burns, read from the relay at the charge.
 *
 * The presentment screen may show its built-in tier fee while the relay's floor is still loading
 * or could not be read, so the person sees what a presentation usually costs. The burn never runs
 * at that built-in number: just before it, the relay's floor is read again, and
 *   - an unreadable floor burns nothing (`price_unavailable`);
 *   - a fee that differs from the one the person saw burns nothing (`price_changed`), and the
 *     screen shows the new fee for the person to accept;
 *   - otherwise the burn runs at the relay's fee, which equals the fee shown.
 */
import type { PresentationFloor } from './presentationFloor';
import type { PresentationTier } from './humanPresentation';

export type PresentmentCharge =
    | { ok: true; fee: number; floor: PresentationFloor }
    | { ok: false; reason: 'price_unavailable' }
    | { ok: false; reason: 'price_changed'; fee: number; floor: PresentationFloor };

/** The fee for `tier` under a floor the relay answered: its tier floor, or a verified gate price above it. */
export function presentmentFeeOf(floor: PresentationFloor, tier: PresentationTier, gatePrice: number | null): number {
    return Math.max(floor[tier], gatePrice ?? 0);
}

/** Read the relay's floor at the charge and decide whether the shown fee may be burned. */
export async function readPresentmentCharge(
    readFloor: () => Promise<PresentationFloor | null>,
    tier: PresentationTier,
    gatePrice: number | null,
    shownFee: number,
): Promise<PresentmentCharge> {
    const floor = await readFloor().catch(() => null);
    if (floor === null) return { ok: false, reason: 'price_unavailable' };
    const fee = presentmentFeeOf(floor, tier, gatePrice);
    if (fee !== shownFee) return { ok: false, reason: 'price_changed', fee, floor };
    return { ok: true, fee, floor };
}
