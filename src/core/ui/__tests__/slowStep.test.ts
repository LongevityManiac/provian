/**
 * A slow step is visible while it runs and gone once it ends, however it ends; the wallet's
 * ownership recording on Base runs as one, so its wait is never a bare spinner.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { asSlowStep, currentSlowStep, onSlowStepChange } from '../slowStep';

describe('a slow step', () => {
    it('RED: is current while it runs and cleared when it ends', async () => {
        let release: () => void = () => undefined;
        const seen: Array<string | null> = [];
        const stop = onSlowStepChange(() => { seen.push(currentSlowStep()?.kind ?? null); });
        const work = asSlowStep('ownership_on_chain', () => new Promise<void>(resolve => { release = resolve; }));
        expect(currentSlowStep()?.kind).toBe('ownership_on_chain');
        release();
        await work;
        expect(currentSlowStep()).toBeNull();
        expect(seen).toEqual(['ownership_on_chain', null]);
        stop();
    });

    it('is cleared when its work fails, and the failure still reaches the caller', async () => {
        await expect(asSlowStep('ownership_on_chain', async () => { throw new Error('chain_unreachable'); })).rejects.toThrow('chain_unreachable');
        expect(currentSlowStep()).toBeNull();
    });

    it('the ownership recording during registration runs as a slow step, and the notice is mounted at the app root', () => {
        const root = join(__dirname, '..', '..', '..', '..');
        const relay = readFileSync(join(root, 'src/services/RelayAPIService.ts'), 'utf8');
        expect(relay).toMatch(/asSlowStep\('ownership_on_chain', \(\) => this\.bindRecourseOwnership\(address, biometricAction\)\)/);
        expect(readFileSync(join(root, 'App.tsx'), 'utf8')).toMatch(/<SlowStepNotice \/>/);
    });
});

describe('the slow-step notice hold', () => {
    it('RED: holds while any hold is open and releases once, however often release is called', async () => {
        const { holdSlowStepNotice, slowStepNoticeHeld } = await import('../slowStep');
        expect(slowStepNoticeHeld()).toBe(false);
        const a = holdSlowStepNotice();
        const b = holdSlowStepNotice();
        expect(slowStepNoticeHeld()).toBe(true);
        a(); a();
        expect(slowStepNoticeHeld()).toBe(true);
        b();
        expect(slowStepNoticeHeld()).toBe(false);
    });

    it('wallet setup shows registration as its own step, holding the notice only for that wait', () => {
        const root = join(__dirname, '..', '..', '..', '..');
        const screen = readFileSync(join(root, 'src/screens/Onboarding/BiometricSetupScreen.tsx'), 'utf8');
        expect(screen).toMatch(/id: 'register', label: t\('biometricSetup\.stepRegisterWallet'\)/);
        expect(screen).toMatch(/updateStep\('register', 'active', t\('slowStep\.ownership_on_chain'\)\);\s*const releaseNotice = holdSlowStepNotice\(\);/);
        expect(screen).toMatch(/finally \{\s*releaseNotice\(\);\s*\}/);
    });
});
