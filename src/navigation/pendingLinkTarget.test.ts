import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { holdLinkTarget, replayLinkTarget } from './pendingLinkTarget';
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
