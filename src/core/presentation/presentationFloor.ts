/**
 * The relay's presentation floors, as `GET /v1/present/floor` answers them.
 *
 * The relay sends each tier as `{ floor_atomic, floor_pvt }` (whole-PVT string) under `floors`, plus
 * `talking_pass` — the floor of a presentation to the Commons, which is what a Post button shows.
 * Older relays sent bare numbers. Both shapes parse here; anything else is null, and the caller
 * falls back to its mirrored default.
 */
export interface PresentationFloor {
    reputation: number;
    pe_fact: number;
    /** The Commons talking-pass floor, when the relay names it (else the reputation floor applies). */
    talking_pass?: number;
}

/** One floor in whole PVT: a positive finite number, or `{ floor_pvt: "15" }`. Null otherwise. */
function wholePvt(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
    if (value === null || typeof value !== 'object') return null;
    const pvt = (value as { floor_pvt?: unknown }).floor_pvt;
    if (typeof pvt === 'number') return Number.isFinite(pvt) && pvt > 0 ? pvt : null;
    if (typeof pvt !== 'string' || !/^\d+(\.\d+)?$/.test(pvt)) return null;
    const n = Number(pvt);
    return Number.isFinite(n) && n > 0 ? n : null;
}

export function parsePresentationFloor(body: unknown): PresentationFloor | null {
    if (body === null || typeof body !== 'object') return null;
    const root = body as { floors?: unknown; reputation?: unknown; pe_fact?: unknown; talking_pass?: unknown };
    const src = (root.floors !== null && typeof root.floors === 'object' ? root.floors : root) as { reputation?: unknown; pe_fact?: unknown };
    const reputation = wholePvt(src.reputation);
    const peFact = wholePvt(src.pe_fact);
    if (reputation === null || peFact === null) return null;
    const pass = wholePvt(root.talking_pass);
    return { reputation, pe_fact: peFact, ...(pass !== null ? { talking_pass: pass } : {}) };
}

/**
 * The price a talking pass opens at, from one floor answer: the relay's talking-pass floor (its
 * reputation floor when it names no talking-pass floor), never below `minimum`, the lowest floor the
 * relay accepts. Null when the relay gave no answer: the caller decides what to show then, and a
 * price is never made up here.
 */
export function talkingPassPriceOf(floor: PresentationFloor | null, minimum: number): number | null {
    if (floor === null) return null;
    return Math.max(minimum, floor.talking_pass ?? floor.reputation);
}
