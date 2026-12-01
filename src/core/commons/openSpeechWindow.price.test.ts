/**
 * The two price reads, run against a stubbed relay floor read: `relaySpeechWindowPrice` is what a
 * button may show (the relay's answer or nothing), `currentSpeechWindowPrice` is what a sheet states
 * (the relay's answer, or the built-in floor when the relay gave none).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresentationFloor } from '../presentation/presentationFloor';

const relay = vi.hoisted(() => ({ floor: null as PresentationFloor | null }));

vi.mock('../../services/RelayAPIService', () => ({
  default: { getPresentationFloor: async () => relay.floor },
  PresentationRefusedError: class extends Error {},
}));
vi.mock('ethers', () => ({ ethers: {} }));
vi.mock('expo-crypto', () => ({ getRandomBytes: () => new Uint8Array(32) }));
vi.mock('../wallet/SeedManager', () => ({ default: {} }));
vi.mock('../wallet/TransactionService', () => ({ default: {} }));
vi.mock('../meter/phoneMeterRuntime', () => ({ getPhoneMeter: () => ({}) }));
vi.mock('../presentation/humanPresentation', () => ({}));
vi.mock('../presentation/pendingBurns', () => ({}));
vi.mock('../security/biometricAction', () => ({ assertBiometricAction: () => undefined }));
vi.mock('../security/ActionWallet', () => ({ ActionWallet: class {} }));
vi.mock('./talkingPassBus', () => ({ noteTalkingPassUsed: () => undefined }));
vi.mock('./speechGate', () => ({ PRESENTATION_FLOOR_PVT: 15 }));

import { currentSpeechWindowPrice, relaySpeechWindowPrice } from './openSpeechWindow';

beforeEach(() => { relay.floor = null; });

describe('the talking-pass price reads', () => {
  it('both follow the relay when it answers', async () => {
    relay.floor = { reputation: 15, pe_fact: 5, talking_pass: 22 };
    expect(await relaySpeechWindowPrice()).toBe(22);
    expect(await currentSpeechWindowPrice()).toBe(22);
    relay.floor = { reputation: 18, pe_fact: 5 };
    expect(await relaySpeechWindowPrice()).toBe(18);
    expect(await currentSpeechWindowPrice()).toBe(18);
  });

  it('RED: with no answer from the relay, the button read is null; only the sheet read falls back', async () => {
    relay.floor = null;
    expect(await relaySpeechWindowPrice()).toBeNull();
    expect(await currentSpeechWindowPrice()).toBe(15);
  });
});
