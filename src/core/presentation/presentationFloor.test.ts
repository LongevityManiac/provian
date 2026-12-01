/**
 * The floor read must understand what the relay actually sends. The fixture is the production
 * response body, verbatim; the control is the parser this replaced, which read it as "no answer" and
 * so left every price on the app's mirrored default.
 */
import { describe, it, expect } from 'vitest';
import { parsePresentationFloor, talkingPassPriceOf } from './presentationFloor';

const RELAY_BODY = {
  floors: {
    pe_fact: { floor_atomic: '5000000000000000000', floor_pvt: '5' },
    reputation: { floor_atomic: '15000000000000000000', floor_pvt: '15' },
  },
  talking_pass: { audience: 'provian:commons', floor_atomic: '15000000000000000000', floor_pvt: '15' },
};

/** The parser before this fix: floors as bare numbers only. */
function numbersOnlyParser(body: { floors?: { reputation?: unknown; pe_fact?: unknown } }): { reputation: number; pe_fact: number } | null {
  const src = body.floors ?? {};
  const reputation = typeof src.reputation === 'number' ? src.reputation : null;
  const peFact = typeof src.pe_fact === 'number' ? src.pe_fact : null;
  return reputation === null || peFact === null ? null : { reputation, pe_fact: peFact };
}

describe('parsePresentationFloor', () => {
  it('reads the relay response: both tiers and the talking pass', () => {
    expect(parsePresentationFloor(RELAY_BODY)).toEqual({ reputation: 15, pe_fact: 5, talking_pass: 15 });
  });

  it('RED: the numbers-only parser read the same body as no answer', () => {
    expect(numbersOnlyParser(RELAY_BODY)).toBeNull();
  });

  it('follows a floor the relay raises', () => {
    const raised = {
      floors: { ...RELAY_BODY.floors, reputation: { floor_atomic: '20000000000000000000', floor_pvt: '20' } },
      talking_pass: { audience: 'provian:commons', floor_atomic: '20000000000000000000', floor_pvt: '20' },
    };
    expect(parsePresentationFloor(raised)).toEqual({ reputation: 20, pe_fact: 5, talking_pass: 20 });
  });

  it('still reads bare numbers, with or without the floors wrapper', () => {
    expect(parsePresentationFloor({ reputation: 15, pe_fact: 5 })).toEqual({ reputation: 15, pe_fact: 5 });
    expect(parsePresentationFloor({ floors: { reputation: 15, pe_fact: 5 } })).toEqual({ reputation: 15, pe_fact: 5 });
  });

  it('RED: a missing, zero, negative or malformed floor is no answer (never a price of zero)', () => {
    expect(parsePresentationFloor(null)).toBeNull();
    expect(parsePresentationFloor({})).toBeNull();
    expect(parsePresentationFloor({ floors: { reputation: { floor_pvt: '0' }, pe_fact: { floor_pvt: '5' } } })).toBeNull();
    expect(parsePresentationFloor({ floors: { reputation: { floor_pvt: '-15' }, pe_fact: { floor_pvt: '5' } } })).toBeNull();
    expect(parsePresentationFloor({ floors: { reputation: { floor_pvt: 'fifteen' }, pe_fact: { floor_pvt: '5' } } })).toBeNull();
    expect(parsePresentationFloor({ floors: { reputation: { floor_pvt: '15' } } })).toBeNull();
  });

  it('a malformed talking-pass entry leaves the tiers readable', () => {
    expect(parsePresentationFloor({ ...RELAY_BODY, talking_pass: { floor_pvt: '' } })).toEqual({ reputation: 15, pe_fact: 5 });
  });
});

describe('talkingPassPriceOf — the price a pass opens at', () => {
  it('is the relay\'s talking-pass floor, or its reputation floor when it names none', () => {
    expect(talkingPassPriceOf({ reputation: 15, pe_fact: 5, talking_pass: 22 }, 15)).toBe(22);
    expect(talkingPassPriceOf({ reputation: 18, pe_fact: 5 }, 15)).toBe(18);
    expect(talkingPassPriceOf(parsePresentationFloor(RELAY_BODY), 15)).toBe(15);
  });

  it('is never below the lowest floor the relay accepts', () => {
    expect(talkingPassPriceOf({ reputation: 15, pe_fact: 5, talking_pass: 3 }, 15)).toBe(15);
  });

  it('RED: no answer is no price, never the minimum passed off as the relay\'s price', () => {
    expect(talkingPassPriceOf(null, 15)).toBeNull();
    expect(talkingPassPriceOf(parsePresentationFloor({ error: 'unavailable' }), 15)).toBeNull();
    expect(talkingPassPriceOf(parsePresentationFloor(null), 15)).toBeNull();
  });
});
