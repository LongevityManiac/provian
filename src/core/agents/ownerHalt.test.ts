import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';

const KEY = `0x${'11'.repeat(32)}`;
vi.mock('../wallet/SeedManager', () => ({ default: { getEVMPrivateKey: async () => KEY } }));
vi.mock('../security/biometricAction', () => ({ assertBiometricAction: () => undefined }));
vi.mock('../security/ActionWallet', async () => {
    const { Wallet } = await import('ethers');
    return { ActionWallet: class extends Wallet { constructor(key: string) { super(key); } } };
});
import { ownerHaltSigningText, signOwnerHalt } from './ownerHalt';

const AGENT = 'wallet_aw_12345678-aaaa-bbbb-cccc-1234567890ab';

describe('an owner stops their agent from the app', () => {
    it('signs the same text every other surface signs, with the owner\'s wallet', async () => {
        const signed = await signOwnerHalt('halt', AGENT, {} as never, 1_800_000_000_000);
        // Written out: the relay, the SDK and the public docs all carry this exact text.
        const text = `Halt my agent at every gate\nAgent: ${AGENT}\nTime: 2027-01-15T08:00:00.000Z\nProvian`;
        expect(ownerHaltSigningText('halt', AGENT, 1_800_000_000_000)).toBe(text);
        expect(ethers.verifyMessage(text, signed.signature)).toBe(new ethers.Wallet(KEY).address);
        expect(ownerHaltSigningText('lift', AGENT, 1)).toBe(`Lift the halt on my agent\nAgent: ${AGENT}\nTime: 1970-01-01T00:00:00.001Z\nProvian`);
    });
});
