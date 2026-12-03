/**
 * Web dialogs: closing one without pressing a button (Escape, the browser's back) never presses a
 * button. A button styled as cancel can still be destructive ("Replace backup" was), so dismissal
 * runs only the dialog's own onDismiss, and only when it is cancelable; a notice closes; any other
 * dialog stays open until a button is pressed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Alert: { alert: () => undefined } }));

const webAlert = await import('../webAlert');

let shown: import('../webAlert').WebAlert | null = null;
webAlert.subscribeWebAlerts(alert => { shown = alert; });

beforeEach(() => {
    while (shown) webAlert.pressWebAlert(shown.id, -1);
});

describe('dismissing a web dialog', () => {
    it('RED: never runs a button, not even one styled as cancel, and the dialog stays open', () => {
        const destructive = vi.fn();
        const other = vi.fn();
        webAlert.showWebAlert('Another wallet', 'Keep or replace?', [
            { text: 'Replace backup', style: 'cancel', onPress: destructive },
            { text: 'Keep both', onPress: other },
        ]);
        const id = shown!.id;
        webAlert.dismissWebAlert(id);
        expect(destructive).not.toHaveBeenCalled();
        expect(other).not.toHaveBeenCalled();
        expect(shown?.id).toBe(id);
        // Pressing the button still works.
        webAlert.pressWebAlert(id, 1);
        expect(other).toHaveBeenCalledTimes(1);
        expect(shown).toBeNull();
    });

    it('a cancelable dialog closes and runs only its onDismiss', () => {
        const cancel = vi.fn();
        const onDismiss = vi.fn();
        webAlert.showWebAlert('Delete?', undefined, [
            { text: 'Delete', style: 'destructive', onPress: vi.fn() },
            { text: 'Cancel', style: 'cancel', onPress: cancel },
        ], { cancelable: true, onDismiss });
        webAlert.dismissWebAlert(shown!.id);
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(cancel).not.toHaveBeenCalled();
        expect(shown).toBeNull();
    });

    it('a notice whose buttons do nothing closes', () => {
        webAlert.showWebAlert('Saved');
        webAlert.dismissWebAlert(shown!.id);
        expect(shown).toBeNull();
    });

    it('webConfirm resolves false when closed, and true only for its confirm button', async () => {
        const closed = webAlert.webConfirm({ title: 'Go on?', confirm: 'Yes', cancel: 'No' });
        webAlert.dismissWebAlert(shown!.id);
        await expect(closed).resolves.toBe(false);
        const confirmed = webAlert.webConfirm({ title: 'Go on?', confirm: 'Yes', cancel: 'No' });
        webAlert.pressWebAlert(shown!.id, 1);
        await expect(confirmed).resolves.toBe(true);
    });
});
