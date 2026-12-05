/**
 * Send and Swap start coercion monitoring when they open. Where the motion sensor cannot be
 * reached (a browser: adding an accelerometer listener throws) the screens must still open.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const sensor = vi.hoisted(() => ({ addListener: vi.fn(), setUpdateInterval: vi.fn() }));
vi.mock('expo-sensors', () => ({ Accelerometer: sensor }));
vi.mock('../../../i18n/translate', () => ({ translate: (_key: string, fallback?: string) => fallback ?? '' }));

import CoercionDetectorModule from '../CoercionDetector';

afterEach(() => { vi.clearAllMocks(); });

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
});
