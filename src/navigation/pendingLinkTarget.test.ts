import { beforeEach, describe, expect, it, vi } from 'vitest';
import { holdLinkTarget, replayLinkTarget } from './pendingLinkTarget';
import { consumeProtectedNav } from './pendingProtectedNav';

const target = { screen: 'ReceiptRequest', params: { r: 'abc' } };
const navigate = vi.fn();
const replay = (onboardingComplete: boolean, isAuthenticated: boolean, ...routes: string[]): void =>
    replayLinkTarget({ navigate }, { onboardingComplete, isAuthenticated }, routes.map((name) => ({ name })));

beforeEach(() => {
    replay(true, true, 'MainTabs'); // whatever a test before left
    consumeProtectedNav();
    navigate.mockReset();
});

describe('a link opened before there is a wallet', () => {
    it('RED: waits through every setup screen, and opens once the app itself is there', () => {
        holdLinkTarget(target);
        replay(false, false, 'Onboarding');
        // The wallet exists from here on, but these screens are about to be replaced with all on top of them.
        for (const screen of ['Attestation', 'StayInTheLoop', 'CloudBackupConfirm']) replay(true, true, screen);
        expect(navigate).not.toHaveBeenCalled();
        replay(true, true, 'MainTabs');
        expect(navigate.mock.calls).toEqual([['ReceiptRequest', { r: 'abc' }]]);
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
