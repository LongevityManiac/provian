/**
 * Blocked-jurisdiction pins: a monthly DB-IP release can never move a pinned address out of the
 * blocked set, and the bundled release may not block a range the pin file does not pin.
 * Each guard here has an in-suite control that shows it failing on a violating input.
 */
jest.unmock('./country');
jest.unmock('./blocked-pins');
jest.unmock('./blocked-pins-audit');
import { describe, it, expect } from '@jest/globals';
import { applyPin, countryFromIp, pinnedJurisdiction } from './country';
import { BLOCKED_JURISDICTIONS, buildPinIndex, extendPins, formatAddress, parseAddress, pinnedCode, type PinFile } from './blocked-pins';
import { blockedRangesOf, readPinFile, unpinnedBlockedRanges, describeRange } from './blocked-pins-audit';
import { INITIAL_JURISDICTION_POLICIES } from './jurisdiction-policy';

const KP_FIRST = parseAddress('175.45.176.0')!.value;
const KP_LAST = parseAddress('175.45.179.255')!.value;

describe("North Korea's national allocation", () => {
  it('resolves to KP at every one of its 1,024 addresses, whatever the bundled database says', () => {
    let checked = 0;
    for (let value = KP_FIRST; value <= KP_LAST; value++) {
      const ip = formatAddress(4, value);
      expect([ip, countryFromIp(ip).country]).toEqual([ip, 'KP']);
      checked++;
    }
    expect(checked).toBe(1024);
  });

  it('resolves to KP through the IPv6 forms the database aliases to IPv4', () => {
    // 175.45.178.1 = af2d:b201: IPv4-mapped, 6to4 (2002::/16) and Teredo (2001::/32).
    for (const ip of ['::ffff:175.45.178.1', '2002:af2d:b201::1', '2001:0:af2d:b201::1']) {
      expect([ip, pinnedJurisdiction(ip), countryFromIp(ip).country]).toEqual([ip, 'KP', 'KP']);
    }
  });
});

describe('a pin wins over a database answer that moved the address', () => {
  it('a pinned country or occupied region replaces an unblocked answer', () => {
    expect(applyPin({ country: 'DE', region: 'DE-Hesse' }, 'KP')).toEqual({ country: 'KP', region: null });
    expect(applyPin({ country: null, region: null }, 'IR')).toEqual({ country: 'IR', region: null });
    expect(applyPin({ country: 'RU', region: 'RU-Moscow' }, 'UA-43')).toEqual({ country: 'UA', region: 'UA-43' });
  });
  it('an unpinned or already-blocked answer is left as the database gave it (control)', () => {
    expect(applyPin({ country: 'DE', region: 'DE-Hesse' }, null)).toEqual({ country: 'DE', region: 'DE-Hesse' });
    expect(applyPin({ country: 'UA', region: 'UA-09' }, 'UA-14')).toEqual({ country: 'UA', region: 'UA-09' });
  });
});

describe('the pin file', () => {
  const pins = readPinFile();
  it('pins only blocked jurisdictions, with no overlap, and covers the KP allocation', () => {
    const index = buildPinIndex(pins);
    expect(index.v4.length + index.v6.length).toBe(pins.ranges.length);
    expect(new Set(pins.ranges.map(r => r[2]))).toEqual(new Set(BLOCKED_JURISDICTIONS));
    expect(pinnedCode(index, '175.45.176.1')).toBe('KP');
    expect(pinnedCode(index, '8.8.8.8')).toBeNull();
  });
  it('the policy seed blocks exactly the pinned jurisdictions', () => {
    const blocked = Object.entries(INITIAL_JURISDICTION_POLICIES).filter(([, e]) => e.policy === 'blocked').map(([code]) => code);
    expect(new Set(blocked)).toEqual(new Set(BLOCKED_JURISDICTIONS));
  });
  it('refuses an overlapping, inverted or non-blocked pin (control)', () => {
    expect(() => buildPinIndex({ ranges: [['1.0.0.0', '1.0.0.255', 'KP'], ['1.0.0.128', '1.0.1.0', 'IR']] })).toThrow('blocked_pin_overlap');
    expect(() => buildPinIndex({ ranges: [['1.0.0.9', '1.0.0.1', 'KP']] })).toThrow('blocked_pin_invalid');
    expect(() => buildPinIndex({ ranges: [['1.0.0.0', '1.0.0.255', 'DE']] })).toThrow('blocked_pin_invalid');
  });
  it('only grows: extending never changes or removes a pin, and an overlap keeps the first code', () => {
    const before: PinFile = { ranges: [['10.0.0.0', '10.0.0.255', 'IR']] };
    expect(extendPins(before, [])).toEqual(before);
    const after = extendPins(before, [{ family: 4, lo: parseAddress('10.0.0.128')!.value, hi: parseAddress('10.0.1.255')!.value, code: 'KP' }]);
    expect(after.ranges).toEqual([['10.0.0.0', '10.0.0.255', 'IR'], ['10.0.1.0', '10.0.1.255', 'KP']]);
    const adjacent = extendPins(before, [{ family: 4, lo: parseAddress('10.0.1.0')!.value, hi: parseAddress('10.0.1.255')!.value, code: 'IR' }]);
    expect(adjacent.ranges).toEqual([['10.0.0.0', '10.0.1.255', 'IR']]);
  });
  it('round-trips IPv6 text', () => {
    for (const ip of ['2001:db8::1', '::', '2a0d:8d80::', '1:2:3:4:5:6:7:8', '2002:af2d:b201::1']) {
      expect(formatAddress(6, parseAddress(ip)!.value)).toBe(ip);
    }
  });
});

describe('the bundled database against the pins', () => {
  it('blocks no range the pin file does not pin', () => {
    const blocked = blockedRangesOf();
    // A pass over an empty population proves nothing: the database must block something.
    console.log(`blocked ranges in the bundled database: ${blocked.length}`);
    expect(blocked.length).toBeGreaterThan(1000);
    expect(blocked.some(r => r.code === 'KP')).toBe(true);
    expect(unpinnedBlockedRanges().map(describeRange)).toEqual([]);
  }, 120_000);

  it('reports the KP allocation once its pin is removed (control)', () => {
    const pins = readPinFile();
    const without: PinFile = { ranges: pins.ranges.filter(([first]) => first !== '175.45.176.0') };
    expect(without.ranges.length).toBe(pins.ranges.length - 1);
    const missing = unpinnedBlockedRanges(undefined, without);
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.every(r => r.code === 'KP' && r.family === 4 && r.lo >= KP_FIRST && r.hi <= KP_LAST)).toBe(true);
  }, 120_000);
});
