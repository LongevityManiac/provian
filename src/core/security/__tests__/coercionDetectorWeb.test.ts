/**
 * Send and Swap start coercion monitoring when they open. Where the motion sensor cannot be
 * reached (a browser: adding an accelerometer listener throws) the screens must still open, and the
 * person's ordinary taps on the form — not only the final review press — reach the tap check.
 *
 * RED controls: a listener that attached before the interval setting threw is removed on stop (it
 * used to be dropped and left running); rapid form taps on a sensorless browser are flagged and slow
 * ones are not; every input on both screens sits inside the touch watch (the source with the watch
 * removed is caught).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sensor = vi.hoisted(() => ({ addListener: vi.fn(), setUpdateInterval: vi.fn() }));
vi.mock('expo-sensors', () => ({ Accelerometer: sensor }));
vi.mock('../../../i18n/translate', () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' }));
vi.mock('react-native', () => ({ View: 'View', StyleSheet: { create: (s: unknown) => s } }));

import CoercionDetectorModule from '../CoercionDetector';
import CoercionWatch, { recordCoercionTap } from '../CoercionWatch';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => { CoercionDetectorModule.stopMonitoring(); vi.useRealTimers(); vi.clearAllMocks(); sensor.addListener.mockReset(); sensor.setUpdateInterval.mockReset(); });

describe('coercion monitoring without a motion sensor', () => {
    it('RED: a sensor whose listener throws does not stop the screen from opening', () => {
        sensor.addListener.mockImplementation(() => { throw new TypeError('this._nativeModule.addListener is not a function'); });
        const detector = CoercionDetectorModule;
        expect(() => detector.startMonitoring()).not.toThrow();
        expect(() => detector.stopMonitoring()).not.toThrow();
    });

    it('a working sensor is still listened to and released', () => {
        const remove = vi.fn();
        sensor.addListener.mockImplementation(() => ({ remove }));
        const detector = CoercionDetectorModule;
        detector.startMonitoring();
        expect(sensor.addListener).toHaveBeenCalledTimes(1);
        expect(sensor.setUpdateInterval).toHaveBeenCalledWith(100);
        detector.stopMonitoring();
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it('RED: a listener that attached before the interval setting threw is still removed on stop', () => {
        const remove = vi.fn();
        sensor.addListener.mockImplementation(() => ({ remove }));
        sensor.setUpdateInterval.mockImplementation(() => { throw new Error('interval unavailable'); });
        expect(() => CoercionDetectorModule.startMonitoring()).not.toThrow();
        CoercionDetectorModule.stopMonitoring();
        expect(remove).toHaveBeenCalledTimes(1);
    });

    it('opening the screen again never leaves the earlier listener running', () => {
        const removes = [vi.fn(), vi.fn()];
        let n = 0;
        sensor.addListener.mockImplementation(() => ({ remove: removes[n++] }));
        CoercionDetectorModule.startMonitoring();
        CoercionDetectorModule.startMonitoring();
        expect(removes[0]).toHaveBeenCalledTimes(1);
        CoercionDetectorModule.stopMonitoring();
        expect(removes[1]).toHaveBeenCalledTimes(1);
    });
});

describe('ordinary form taps reach the tap check', () => {
    const sensorless = () => {
        sensor.addListener.mockImplementation(() => { throw new TypeError('no sensor in a browser'); });
        CoercionDetectorModule.startMonitoring();
    };
    const tapEvery = (ms: number, count: number) => {
        for (let i = 0; i < count; i++) {
            expect(recordCoercionTap()).toBe(false); // the watch never claims the touch
            vi.advanceTimersByTime(ms);
        }
    };

    it('rapid taps on the form are flagged on a browser with no motion sensor', () => {
        sensorless();
        tapEvery(120, 6);
        expect(CoercionDetectorModule.analyze()).toMatchObject({ isCoerced: true, riskLevel: 'high' });
    });

    it('RED: unhurried taps are not flagged', () => {
        sensorless();
        tapEvery(900, 8);
        expect(CoercionDetectorModule.analyze().isCoerced).toBe(false);
    });

    it('RED: one tap seen by the watch and by the button handler counts once', () => {
        sensorless();
        for (let i = 0; i < 4; i++) {
            recordCoercionTap();
            CoercionDetectorModule.recordInteraction(); // the review handler, same tap
            vi.advanceTimersByTime(300);
        }
        recordCoercionTap();
        // Five real taps 300 ms apart are unhurried; counted twice each they would average 150 ms.
        expect(CoercionDetectorModule.analyze().isCoerced).toBe(false);
    });

    it('the watch wraps the screen in a view whose touch-capture handler is the recorder', () => {
        const element = CoercionWatch({ children: 'form' }) as unknown as { type: unknown; props: Record<string, unknown> };
        expect(element.type).toBe('View');
        expect(element.props.onStartShouldSetResponderCapture).toBe(recordCoercionTap);
        expect(element.props.children).toBe('form');
    });
});

/** Every TextInput in a screen, and whether a CoercionWatch element encloses it. */
function inputsAndWatch(source: string): { inputs: number; outside: number } {
    const file = ts.createSourceFile('screen.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let inputs = 0;
    let outside = 0;
    const tagOf = (node: ts.Node): string | null => {
        if (ts.isJsxElement(node)) return node.openingElement.tagName.getText(file);
        if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText(file);
        return null;
    };
    const visit = (node: ts.Node): void => {
        if (tagOf(node) === 'TextInput') {
            inputs++;
            let p: ts.Node | undefined = node.parent;
            let watched = false;
            while (p) { if (tagOf(p) === 'CoercionWatch') { watched = true; break; } p = p.parent; }
            if (!watched) outside++;
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return { inputs, outside };
}

describe('Send and Swap put their whole form inside the touch watch', () => {
    for (const [name, minimum] of [['SendScreen', 3], ['SwapScreen', 1]] as const) {
        const source = readFileSync(resolve(__dirname, '../../../screens/Action', `${name}.tsx`), 'utf8');
        it(`${name}: every input is inside CoercionWatch (and checks a real population)`, () => {
            const found = inputsAndWatch(source);
            expect(found.inputs).toBeGreaterThanOrEqual(minimum);
            expect(found.outside).toBe(0);
        });
        it(`RED: ${name} without the watch is caught`, () => {
            const unwatched = source.replace(/<CoercionWatch>/g, '<>').replace(/<\/CoercionWatch>/g, '</>');
            expect(unwatched).not.toBe(source);
            expect(inputsAndWatch(unwatched).outside).toBeGreaterThanOrEqual(minimum);
        });
    }
});
