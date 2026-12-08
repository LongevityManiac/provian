import { expect, test, vi } from 'vitest';
import { Wallet } from 'ethers';
import { ActionWallet } from './ActionWallet';
import type { BiometricAction } from './biometricAction';
import { HUMAN_WALLET_REGISTRATION_DOMAIN, HUMAN_WALLET_REGISTRATION_TYPES } from '../wallet/humanWalletAddressProof';
import { RELAY_RECOVERY_DOMAIN, RELAY_RECOVERY_TYPES, RELAY_RECOVERY_PURPOSE } from '../relay/recoveryDomain';

// The live protocol check reads public Base endpoints; here they are down.
const checked = vi.hoisted(() => ({ calls: 0 }));
vi.mock('expo-crypto', () => ({ randomUUID: () => globalThis.crypto.randomUUID() }));
vi.mock('./biometricAction', () => ({ assertBiometricAction: () => undefined }));
vi.mock('../protocol/runtime', () => ({ ownerChainNetwork: () => ({}) }));
vi.mock('../protocol/transaction', () => ({
  assertCurrentProtocolTransaction: async () => ({}),
  assertCurrentProtocolAddresses: async () => { checked.calls += 1; throw new Error('base.drpc.org HTTP 429'); },
  typedDataProtocolAddresses: (contract: string | undefined, _t: unknown, value: Record<string, unknown>) =>
    [contract, value.address, value.user].filter((a): a is string => typeof a === 'string'),
}));

const key = `0x${'42'.repeat(32)}`;
const action = {} as BiometricAction;
const plain = new Wallet(key);
const registration = { user_id: 'user_1', address: plain.address, device_id: 'web_1', timestamp: 1 };
const signIn = { user: plain.address, timestamp: 1, purpose: RELAY_RECOVERY_PURPOSE };
const regTypes = { RegisterHumanWallet: [...HUMAN_WALLET_REGISTRATION_TYPES.RegisterHumanWallet] };
const signInTypes = { RelayRecovery: [...RELAY_RECOVERY_TYPES.RelayRecovery] };

test('the two relay proofs sign with no live protocol read, byte-identical to a plain signature', async () => {
  checked.calls = 0;
  const wallet = new ActionWallet(key, action);
  expect(await wallet.signRelayProof({ ...HUMAN_WALLET_REGISTRATION_DOMAIN }, regTypes, registration))
    .toBe(await plain.signTypedData({ ...HUMAN_WALLET_REGISTRATION_DOMAIN }, regTypes, registration));
  expect(await wallet.signRelayProof({ ...RELAY_RECOVERY_DOMAIN }, signInTypes, signIn))
    .toBe(await plain.signTypedData({ ...RELAY_RECOVERY_DOMAIN }, signInTypes, signIn));
  expect(checked.calls).toBe(0);
});

test('RED: the ordinary typed-data path still reads the chain, so it failed while the endpoints were down', async () => {
  checked.calls = 0;
  await expect(new ActionWallet(key, action).signTypedData({ ...HUMAN_WALLET_REGISTRATION_DOMAIN }, regTypes, registration))
    .rejects.toThrow('HTTP 429');
  expect(checked.calls).toBe(1);
});

test('any other domain is refused by the relay-proof path, including a near copy', async () => {
  const wallet = new ActionWallet(key, action);
  const refused = [
    { ...HUMAN_WALLET_REGISTRATION_DOMAIN, chainId: 1 },
    { ...HUMAN_WALLET_REGISTRATION_DOMAIN, verifyingContract: `0x${'55'.repeat(20)}` },
    { ...RELAY_RECOVERY_DOMAIN, verifyingContract: `0x${'55'.repeat(20)}` },
    { ...RELAY_RECOVERY_DOMAIN, name: 'Permit2' },
    { name: 'Permit2', chainId: 8453, verifyingContract: '0x000000000022D473030F116dDEE9F6B43aC78BA3' },
  ];
  for (const domain of refused) {
    await expect(wallet.signRelayProof(domain, regTypes, registration)).rejects.toThrow('relay_proof_domain_refused');
  }
});
