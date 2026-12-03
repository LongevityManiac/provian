/**
 * Alerts on the web. react-native-web's `Alert.alert` does nothing, so every confirmation, warning
 * and error the app shows with it would silently vanish in a browser. `installWebAlert()` replaces
 * it with a queue that WebAlertHost draws as an in-app dialog, with the same buttons and callbacks.
 *
 * Closing the dialog without pressing a button (Escape, the browser's back) never presses one:
 * a button's action — "Replace", "Delete", even one styled as cancel — runs only when that button
 * is pressed. As on Android, a dialog closes that way only when it is `cancelable`, and then only
 * its `onDismiss` runs. A dialog whose buttons do nothing (a notice) closes too. Any other dialog
 * stays open until a button is pressed.
 */
import { Alert, type AlertButton, type AlertOptions } from 'react-native';

export interface WebAlert {
    readonly id: number;
    readonly title: string;
    readonly message?: string;
    readonly buttons: AlertButton[];
    readonly options?: AlertOptions;
}

const queue: WebAlert[] = [];
const listeners = new Set<(alert: WebAlert | null) => void>();
let nextId = 1;

function notify(): void {
    for (const listener of listeners) listener(queue[0] ?? null);
}

export function subscribeWebAlerts(listener: (alert: WebAlert | null) => void): () => void {
    listeners.add(listener);
    listener(queue[0] ?? null);
    return () => listeners.delete(listener);
}

export function showWebAlert(title: string, message?: string, buttons?: AlertButton[], options?: AlertOptions): void {
    queue.push({ id: nextId++, title: title ?? '', message, buttons: buttons && buttons.length ? buttons : [{ text: 'OK' }], options });
    notify();
}

export function pressWebAlert(id: number, index: number): void {
    const position = queue.findIndex(alert => alert.id === id);
    if (position < 0) return;
    const [alert] = queue.splice(position, 1);
    notify();
    alert.buttons[index]?.onPress?.();
}

/**
 * What closing a dialog without a button does: nothing, ever, to the buttons. A `cancelable` dialog
 * closes and runs its `onDismiss`; a notice whose buttons do nothing closes; any other stays open.
 */
export function dismissWebAlert(id: number): void {
    const position = queue.findIndex(item => item.id === id);
    if (position < 0) return;
    const alert = queue[position];
    const notice = alert.buttons.every(button => typeof button.onPress !== 'function');
    if (alert.options?.cancelable !== true && !notice) return;
    queue.splice(position, 1);
    notify();
    alert.options?.onDismiss?.();
}

export function installWebAlert(): void {
    (Alert as unknown as { alert: typeof showWebAlert }).alert = showWebAlert;
}

/**
 * A two-button question, resolved with which one was pressed; closing it resolves false. So the
 * `cancel` answer must always be the safe one, never a destructive action.
 */
export function webConfirm(options: { title: string; message?: string; confirm: string; cancel: string }): Promise<boolean> {
    return new Promise(resolve => {
        showWebAlert(options.title, options.message, [
            { text: options.cancel, style: 'cancel', onPress: () => resolve(false) },
            { text: options.confirm, onPress: () => resolve(true) },
        ], { cancelable: true, onDismiss: () => resolve(false) });
    });
}
