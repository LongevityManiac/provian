/**
 * The presentment burn runs only at a fee the relay answered at the charge. These run the real
 * `readPresentmentCharge` against stubbed floor reads, and check that the presentment screen asks it
 * before its burn and stops on a refusal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { presentmentFeeOf, readPresentmentCharge } from './presentmentCharge';
import type { PresentationFloor } from './presentationFloor';

const FLOOR: PresentationFloor = { reputation: 15, pe_fact: 5 };
const answers = (floor: PresentationFloor | null) => async () => floor;

describe('readPresentmentCharge', () => {
    it('RED: an unreadable floor refuses the charge, even when the fee shown is the built-in tier fee', async () => {
        expect(await readPresentmentCharge(answers(null), 'reputation', null, 15)).toEqual({ ok: false, reason: 'price_unavailable' });
        expect(await readPresentmentCharge(answers(null), 'pe_fact', null, 5)).toEqual({ ok: false, reason: 'price_unavailable' });
    });

    it('RED: a floor read that throws refuses the charge', async () => {
        const throws = async (): Promise<PresentationFloor | null> => { throw new Error('network'); };
        expect(await readPresentmentCharge(throws, 'reputation', null, 15)).toEqual({ ok: false, reason: 'price_unavailable' });
    });

    it('control: the relay answering the shown fee allows the charge at that fee', async () => {
        expect(await readPresentmentCharge(answers(FLOOR), 'reputation', null, 15)).toEqual({ ok: true, fee: 15, floor: FLOOR });
        expect(await readPresentmentCharge(answers(FLOOR), 'pe_fact', null, 5)).toEqual({ ok: true, fee: 5, floor: FLOOR });
    });

    it('RED: a relay fee that differs from the one shown refuses the charge and names the new fee', async () => {
        const raised = { reputation: 20, pe_fact: 5 };
        expect(await readPresentmentCharge(answers(raised), 'reputation', null, 15)).toEqual({ ok: false, reason: 'price_changed', fee: 20, floor: raised });
    });

    it('a verified gate price above the floor is the fee', async () => {
        expect(presentmentFeeOf(FLOOR, 'reputation', 40)).toBe(40);
        expect(presentmentFeeOf(FLOOR, 'reputation', 3)).toBe(15);
        expect(await readPresentmentCharge(answers(FLOOR), 'reputation', 40, 40)).toEqual({ ok: true, fee: 40, floor: FLOOR });
        expect((await readPresentmentCharge(answers(null), 'reputation', 40, 40)).ok).toBe(false);
    });
});

describe('the presentment screen asks before it burns', () => {
    const screen = fs.readFileSync(path.resolve(__dirname, '../../screens/Presentment/HumanPresentmentScreen.tsx'), 'utf8');
    const start = screen.indexOf('const doPresent = useCallback(async () => {');
    const body = screen.slice(start, screen.indexOf('}, [ready, address, envelope', start));
    const ASK = 'await readPresentmentCharge(() => RelayAPIService.getPresentationFloor(), tier, prGatePrice, fee);';

    /** Problems with a doPresent body: the ask must come first, and a refusal must say so and return. */
    function askProblems(src: string): string[] {
        const problems: string[] = [];
        const ask = src.indexOf(ASK);
        const burn = src.indexOf('obtainBroadcastBurn(');
        const biometric = src.indexOf('withBiometricAction(');
        if (ask < 0) return ['no ask'];
        if (burn < 0 || biometric < 0) return ['no burn or biometric prompt found'];
        if (burn < ask) problems.push('burn before ask');
        if (biometric < ask) problems.push('biometric before ask');
        const refusal = src.indexOf('if (!charge.ok) {', ask);
        if (refusal < 0) return [...problems, 'no refusal'];
        const block = src.slice(refusal, src.indexOf('\n        }\n', refusal));
        if (!block.includes("t('overhaul.priceUnavailable')")) problems.push('refusal does not say the price is unavailable');
        if (!block.includes('return;')) problems.push('refusal does not return');
        return problems;
    }

    it('readPresentmentCharge runs before the biometric prompt and the burn, and a refusal returns', () => {
        expect(start).toBeGreaterThan(0);
        expect(askProblems(body)).toEqual([]);
    });

    it('RED control: the check reports a burn moved before the ask, and a refusal that falls through', () => {
        const burnFirst = body.replace(ASK, `obtainBroadcastBurn(); ${ASK}`);
        expect(askProblems(burnFirst)).toContain('burn before ask');
        const fallsThrough = body.replace(/(if \(!charge\.ok\) \{[\s\S]*?)return;/, '$1');
        expect(askProblems(fallsThrough)).toContain('refusal does not return');
        expect(askProblems(body.replace(ASK, ''))).toEqual(['no ask']);
    });
});
