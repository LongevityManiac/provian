import { describe, expect, it } from 'vitest';
import { formatAgentPvt, parseAgentEarnings, showAgentEarningsSummary } from './agentEarnings';

const paid = { atomic: '100000000000000000000', formatted: '100' };
const pending = { atomic: '1', formatted: '< 0.01' };
const earned = { atomic: '100000000000000000001', formatted: '100' };
const zero = { atomic: '0', formatted: '0' };
const old = { agent_id: 'former', display_name: 'Former', linked: false, paid, pending: zero, earned: paid };
const current = { agent_id: 'new', display_name: 'New', linked: true, paid: zero, pending, earned: pending };
const data = { paid, pending, earned, agents: [old, current] };

describe('Your Agents', () => {
    it('keeps the last decimal place and includes former and unidentified agents', () => {
        expect(parseAgentEarnings(data)).toEqual(data);
        const other = { ...old, agent_id: null, display_name: null };
        expect(parseAgentEarnings({ ...data, agents: [current, other] }).agents[1]).toEqual(other);
    });
    it('distinguishes unavailable estimates from zero', () => {
        const unavailable = { earned: null, pending: null };
        expect(parseAgentEarnings({ paid, ...unavailable, agents: [{ ...old, ...unavailable }] }).pending).toBeNull();
        expect(parseAgentEarnings({ paid: zero, pending: zero, earned: zero, agents: [] }).earned).toEqual(zero);
    });
    it.each([null, {}, { ...data, agents: [old] }, { ...data, agents: [old, old] },
        { ...data, earned: paid }, { ...data, paid: { ...paid, formatted: '1' } },
        { ...data, pending: null }, { ...data, agents: [{ ...old, linked: true, agent_id: null }, current] },
    ])('rejects broken responses instead of rendering partial earnings %#', value => {
        expect(() => parseAgentEarnings(value)).toThrow(/agent_earnings/);
    });
});

it('rounds only for display, including fractional carry and grouping in the selected language', () => {
    expect(formatAgentPvt('0', 'en')).toBe('0');
    expect(formatAgentPvt('1', 'en')).toBe('< 0.01');
    expect(formatAgentPvt('9999999999999999', 'fr')).toBe('< 0,01');
    expect(formatAgentPvt('10000000000000000', 'en')).toBe('0.01');
    expect(formatAgentPvt('1234567000000000000000', 'en')).toBe('1,234.57');
    expect(formatAgentPvt('1234567000000000000000', 'pt-BR')).toBe('1.234,57');
    expect(formatAgentPvt('999995000000000000000', 'en')).toBe('1,000');
    expect(formatAgentPvt('123456789123456789300000000000000000', 'en')).toBe('123,456,789,123,456,789.3');
});

it('validates exact sums even when rounded rows differ from the rounded total', () => {
    const unit = { atomic: '14500000000000000', formatted: '0.01' };
    const total = { atomic: '29000000000000000', formatted: '0.03' };
    const report = { paid: total, earned: total, pending: zero,
        agents: [old, current].map(row => ({ ...row, paid: unit, earned: unit, pending: zero })) };
    expect(parseAgentEarnings(report)).toEqual(report);
    const offByOne = { ...total, atomic: '29000000000000001' };
    expect(() => parseAgentEarnings({ ...report, paid: offByOne, earned: offByOne })).toThrow('incomplete_agent_earnings');
});

it('keeps summary cards hidden until there is content or a known agent read fails', () => {
    for (const known of [false, true]) {
        expect(showAgentEarningsSummary(undefined, false, known)).toBe(false);
        expect(showAgentEarningsSummary(null, false, known)).toBe(false);
        expect(showAgentEarningsSummary({ ...data, agents: [] }, false, known)).toBe(false);
        expect(showAgentEarningsSummary(undefined, true, known)).toBe(known);
        expect(showAgentEarningsSummary(data, false, known)).toBe(true);
    }
});
