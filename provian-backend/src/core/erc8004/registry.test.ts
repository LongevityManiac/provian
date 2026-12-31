import { AbiCoder, computeAddress, id, JsonRpcProvider } from 'ethers';
import * as rpc from '../onchain/rpc-provider';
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

describe('reading the registries on Base', () => {
  /** A real provider and contract, with only the JSON-RPC reply stood in for. */
  function answering(reply: { result: string } | { error: { code: number; message: string; data?: string } } | 'dropped') {
    const provider = new JsonRpcProvider('http://base.test', 8453, { staticNetwork: true, batchMaxCount: 1 });
    provider._send = async (payload) => {
      if (reply === 'dropped') throw new Error('socket hang up');
      const { id: request } = Array.isArray(payload) ? payload[0] : payload;
      return [{ id: request, ...reply }] as never;
    };
    jest.spyOn(rpc, 'getVerifierProvider').mockReturnValue(provider as never);
    return createValidationRegistry(asEnv({}));
  }
  afterEach(() => jest.restoreAllMocks());
  const revert = (data: string) => ({ error: { code: 3, message: 'execution reverted', data } });
  const errorString = (text: string) => id('Error(string)').slice(0, 10) + AbiCoder.defaultAbiCoder().encode(['string'], [text]).slice(2);
  const HASH = '0x' + 'ab'.repeat(32);

  it('reads an owner and a record', async () => {
    const owner = '0x' + 'ab'.repeat(20);
    await expect(answering({ result: AbiCoder.defaultAbiCoder().encode(['address'], [owner]) }).ownerOf('1')).resolves.toBe(owner);
    const record = AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'uint8', 'bytes32', 'string', 'uint256'], [owner, 7, 100, HASH, 't', 9]);
    await expect(answering({ result: record }).status(HASH)).resolves.toEqual({ validator: owner, agentId: '7', response: 100, responseHash: HASH, lastUpdate: 9 });
  });
  it('absent is only the contract’s own word for it', async () => {
    const missing = id('ERC721NonexistentToken(uint256)').slice(0, 10) + AbiCoder.defaultAbiCoder().encode(['uint256'], [1]).slice(2);
    await expect(answering(revert(missing)).ownerOf('1')).resolves.toBeNull();
    await expect(answering(revert(errorString('unknown'))).status(HASH)).resolves.toBeNull();
  });
  it.each([
    ['a dropped connection', 'dropped' as const],
    ['a rate limit', { error: { code: -32005, message: 'rate limited' } }],
    ['a revert with no data', { error: { code: 3, message: 'execution reverted' } }],
    ['another revert', revert(errorString('paused'))],
    ['an empty reply', { result: '0x' }],
  ])('RED: %s is an error, never an absent owner or record', async (_name, reply) => {
    await expect(answering(reply).ownerOf('1')).rejects.toBeDefined();
    await expect(answering(reply).status(HASH)).rejects.toBeDefined();
  });
});
