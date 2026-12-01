import { describe, it, expect, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

import { distributionFor, storeOfThisBuild } from './distribution';

describe('which distribution a build is', () => {
    it('every iOS and every Android build is a store build', () => {
        expect(distributionFor('ios')).toBe('store');
        expect(distributionFor('android')).toBe('store');
        expect(storeOfThisBuild()).toBe('google_play');
    });
    it('RED: anything else (the web app, an unknown platform) is never a store build', () => {
        expect(distributionFor('web')).toBe('web');
        expect(distributionFor('')).toBe('web');
        expect(distributionFor('Android')).toBe('web');
    });
});
