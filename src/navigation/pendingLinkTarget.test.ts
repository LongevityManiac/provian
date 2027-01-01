import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { landAfterUnlock } from './afterUnlock';
import { holdLinkTarget, holdProtectedNav, replayLinkTarget } from './pendingLinkTarget';
import { consumeProtectedNav } from './pendingProtectedNav';

const targets = [{ screen: 'ReceiptRequest', params: { r: 'abc' } }, { screen: 'AgentHaltLink', params: { a: 'atlas.provian.ai' } }];
const navigate = vi.fn();
const replay = (onboardingComplete: boolean, isAuthenticated: boolean, ...routes: string[]): void =>
    replayLinkTarget({ navigate }, { onboardingComplete, isAuthenticated }, routes.map((name) => ({ name })));

beforeEach(() => {
    replay(true, true, 'MainTabs'); // whatever a test before left
    consumeProtectedNav();
    navigate.mockReset();
});

describe.each(targets)('a link opened before there is a wallet: $screen', (target) => {
    it('RED: waits through every setup screen, and opens once the app itself is there', () => {
        holdLinkTarget(target);
        replay(false, false, 'Onboarding');
        // The wallet exists from here on, but these screens are about to be replaced with all on top of them.
        for (const screen of ['Attestation', 'StayInTheLoop', 'CloudBackupConfirm']) replay(true, true, screen);
        expect(navigate).not.toHaveBeenCalled();
        replay(true, true, 'MainTabs');
        expect(navigate.mock.calls).toEqual([[target.screen, target.params]]);
        replay(true, true, 'MainTabs');
        expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('on a locked wallet goes to the lock, which holds it', () => {
        holdLinkTarget(target);
        replay(true, false, 'WalletLock');
        expect(navigate.mock.calls).toEqual([['WalletLock']]);
        expect(consumeProtectedNav()).toEqual(target);
    });
});

describe.each(targets)('a link the lock holds: $screen', (target) => {
    /** AppNavigator's effect when the wallet opens, over these screens. */
    const opens = (...routes: string[]): void => {
        holdProtectedNav();
        replay(true, true, ...routes);
    };
    beforeEach(() => {
        holdLinkTarget(target);
        replay(true, false, 'WalletLock');
        expect(navigate.mock.calls).toEqual([['WalletLock']]);
        navigate.mockReset();
    });

    it('RED: waits while the person restores from the lock, and opens once the app is there', () => {
        opens('WalletLock', 'RecoveryStart', 'CloudRecovery');
        replay(true, true, 'MainTabs', 'WalletLock', 'RecoveryStart', 'ImportRecoveryPhrase'); // locked while the app was open
        expect(navigate).not.toHaveBeenCalled();
        replay(true, true, 'MainTabs');
        expect(navigate.mock.calls).toEqual([[target.screen, target.params]]);
        replay(true, true, 'MainTabs');
        expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('RED: waits through the setup after this wallet is removed from the browser', () => {
        replay(false, false, 'Onboarding');
        opens('Onboarding', 'Attestation');
        replay(true, true, 'CloudBackupConfirm');
        expect(navigate).not.toHaveBeenCalled();
        replay(true, true, 'MainTabs');
        expect(navigate.mock.calls).toEqual([[target.screen, target.params]]);
    });

    it('control: a plain unlock opens it once', () => {
        const reset = vi.fn();
        landAfterUnlock({ navigate, reset }, 'app', () => undefined);
        opens('MainTabs', target.screen);
        expect(navigate.mock.calls).toEqual([[target.screen, target.params]]);
    });
});

it('RED: when the wallet opens, AppNavigator holds the lock\'s target and never opens it directly', () => {
    const navigator = readFileSync(resolve(__dirname, 'AppNavigator.tsx'), 'utf8');
    expect(navigator).toMatch(/if \(!isAuthenticated\) return;[^}]*?holdProtectedNav\(\);\s*replayHeldLink\(\);\s*\}, \[isAuthenticated, replayHeldLink\]\);/);
    expect(navigator).not.toContain('consumeProtectedNav');
});

describe('a link to an agent\'s halt control', () => {
    it('RED: is held like the rest, and opens the screen that asks whose agent it is, never the agent\'s page', () => {
        const navigator = readFileSync(resolve(__dirname, 'AppNavigator.tsx'), 'utf8');
        const held = navigator.slice(navigator.indexOf('if (isChallengeLink(parsed)'), navigator.indexOf('// Agent-to-human link invitation handler'));
        expect(held).toMatch(/^if \([^{]*isAgentHaltLink\(parsed\)\) \{/);
        expect(held).toMatch(/isAgentHaltLink\(parsed\)\) \{\s*target = \{ screen: 'AgentHaltLink', params: \{ a: parsed\.params\.a \} \};/);
        expect(held).toMatch(/holdLinkTarget\(target\);\s*replayHeldLink\(\);\s*return;/);
        expect(held).not.toContain('AgentDetail');
    });
});
