import { computeAddress } from 'ethers';
import { ERC8004_VALIDATOR_ADDRESS } from '../pvt/provian-service-wallets';
import { assertValidatorIdentity, createValidationRegistry } from './registry';

const OTHER_KEY = '0x' + '23'.repeat(32);
const asEnv = (e: Record<string, string>): NodeJS.ProcessEnv => e as unknown as NodeJS.ProcessEnv;

describe('the validator key', () => {
  it('is the pinned address, or a named successor, and nothing else', () => {
    expect(() => assertValidatorIdentity(ERC8004_VALIDATOR_ADDRESS.toUpperCase().replace('0X', '0x'), asEnv({}))).not.toThrow();
    // RED: another Provian gas key, or any stranger, cannot answer.
    expect(() => createValidationRegistry(asEnv({ ERC8004_VALIDATOR_KEY: OTHER_KEY }))).toThrow('erc8004_validator_key_unpinned');
    const named = asEnv({ ERC8004_VALIDATOR_KEY: OTHER_KEY, ERC8004_VALIDATOR_ADDRESS: computeAddress(OTHER_KEY) });
    expect(createValidationRegistry(named).validatorAddress()).toBe(computeAddress(OTHER_KEY));
    expect(createValidationRegistry(asEnv({})).validatorAddress()).toBeNull();
  });
  it('an unreadable key is no validator, and its bytes never reach an error', async () => {
    const registry = createValidationRegistry(asEnv({ ERC8004_VALIDATOR_KEY: 'not-a-key-secret' }));
    expect(registry.validatorAddress()).toBeNull();
    await expect(registry.hasGas()).resolves.toBe(false);
    await expect(registry.respond({ requestHash: '0x', response: 0, responseUri: '', responseHash: '0x', tag: '' })).rejects.toThrow('erc8004_validator_unconfigured');
  });
});
