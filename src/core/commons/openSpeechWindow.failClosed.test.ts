/**
 * The talking-pass charge burns only at a price the relay answered with at the charge. When the
 * relay's price cannot be read, nothing is burned and nothing is presented, even when the price the
 * person accepted equals the built-in floor. These run the real `openApprovedSpeechWindow` against a
 * stubbed relay floor read and a recording burn.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PresentationFloor } from '../presentation/presentationFloor';

const relay = vi.hoisted(() => ({
  floor: null as PresentationFloor | null,
  floorThrows: false,
  burns: [] as string[],
  preflights: 0,
  produced: 0,
}));

vi.mock('../../services/RelayAPIService', () => ({
  default: {
    getPresentationFloor: async () => {
      if (relay.floorThrows) throw new Error('network');
      return relay.floor;
    },
    preflightPresentation: async () => { relay.preflights += 1; },
    produceHumanPresentation: async () => { relay.produced += 1; },
  },
  PresentationRefusedError: class extends Error {},
}));
vi.mock('ethers', () => ({ ethers: { parseUnits: (v: string) => BigInt(v) * 10n ** 18n } }));
vi.mock('expo-crypto', () => ({ getRandomBytes: () => new Uint8Array(32) }));
vi.mock('../wallet/SeedManager', () => ({ default: { getEVMPrivateKey: async () => '0x01' } }));
vi.mock('../wallet/TransactionService', () => ({ default: { burnPVT: async () => ({ hash: '0xburn' }), burnTxStatus: async () => 'confirmed' } }));
vi.mock('../meter/phoneMeterRuntime', () => ({ getPhoneMeter: () => ({ preflightPresentation: async () => undefined }) }));
vi.mock('../presentation/humanPresentation', () => ({
  buildHumanPresentationRequest: async () => ({ body: {} }),
  burnIdForTx: () => 'b'.repeat(64),
  validateRequesterBinding: () => ({ ok: true }),
}));
vi.mock('../presentation/pendingBurns', () => ({
  findPendingBurn: async () => null,
  isBurnConsumedError: () => false, isRevokedBurnError: () => false,
  isRevertedBurnError: () => false, isUnusableBurnError: () => false,
  markBurnConsumed: async () => undefined, rememberRecordedBurn: async () => undefined,
  obtainBroadcastBurn: async (req: { amountPvt: string; amountAtomic: string }) => {
    relay.burns.push(req.amountPvt);
    return { txHash: '0xburn', amountAtomic: req.amountAtomic };
  },
}));
vi.mock('../security/biometricAction', () => ({ assertBiometricAction: () => undefined }));
vi.mock('../security/ActionWallet', () => ({ ActionWallet: class { async signMessage() { return '0xsig'; } } }));
vi.mock('./talkingPassBus', () => ({ noteTalkingPassUsed: () => undefined }));
vi.mock('./speechGate', () => ({ PRESENTATION_FLOOR_PVT: 15 }));

import { openApprovedSpeechWindow, SPEECH_PRICE_UNAVAILABLE } from './openSpeechWindow';
import type { BiometricAction } from '../security/biometricAction';

const action = { nativeId: 'test' } as unknown as BiometricAction;

beforeEach(() => {
  relay.floor = null;
  relay.floorThrows = false;
  relay.burns = [];
  relay.preflights = 0;
  relay.produced = 0;
});

describe('the talking-pass charge fails closed on an unreadable price', () => {
  it('the relay answered no price: refused before any burn, even at the built-in floor', async () => {
    relay.floor = null;
    await expect(openApprovedSpeechWindow('0xabc', 'provian:commons', 15, action)).rejects.toThrow(SPEECH_PRICE_UNAVAILABLE);
    expect(relay.burns).toEqual([]);
    expect(relay.preflights).toBe(0);
    expect(relay.produced).toBe(0);
  });

  it('the relay read threw: refused before any burn', async () => {
    relay.floorThrows = true;
    await expect(openApprovedSpeechWindow('0xabc', 'provian:commons', 15, action)).rejects.toThrow(SPEECH_PRICE_UNAVAILABLE);
    expect(relay.burns).toEqual([]);
    expect(relay.preflights).toBe(0);
  });

  it('RED control: with the relay answering the accepted price, the same call does burn it', async () => {
    relay.floor = { reputation: 15, pe_fact: 5, talking_pass: 15 };
    await openApprovedSpeechWindow('0xabc', 'provian:commons', 15, action);
    expect(relay.burns).toEqual(['15']);
    expect(relay.produced).toBe(1);
  });

  it('a relay price that differs from the accepted one is refused as moved, with no burn', async () => {
    relay.floor = { reputation: 15, pe_fact: 5, talking_pass: 20 };
    await expect(openApprovedSpeechWindow('0xabc', 'provian:commons', 15, action)).rejects.toThrow('commons_speech_price_changed');
    expect(relay.burns).toEqual([]);
  });
});
