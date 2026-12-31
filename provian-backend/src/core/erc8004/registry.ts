/**
 * The ERC-8004 registries on Base, and Provian's one write to them: posting an answer to the
 * Validation Registry from the validator key. That key holds gas and nothing else, has no protocol
 * role, and signs only `validationResponse`.
 *
 * Reads need two independent RPC operators to agree. An unreadable chain throws; only the contract's
 * own "no such record" reverts read as absent.
 */
import { Contract, ethers } from 'ethers';
import { CanonicalWallet } from '../onchain/canonical-wallet';
import { firstBlockAtOrAfter } from '../onchain/block-time-search';
import { getAgreedBaseLogs, readAgreedBaseHead } from '../onchain/economic-discovery';
import { getChainProvider, getVerifierProvider } from '../onchain/rpc-provider';
import { ERC8004_VALIDATOR_ADDRESS } from '../pvt/provian-service-wallets';

export const ERC8004_CHAIN_ID = 8453;
export const ERC8004_IDENTITY_REGISTRY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';
export const ERC8004_VALIDATION_REGISTRY = '0x8004Cc8439f36fd5F9F049D9fF86523Df6dAAB58';
export const ERC8004_VALIDATOR_KEY_ENV = 'ERC8004_VALIDATOR_KEY';

const IDENTITY_ABI = [
  'function ownerOf(uint256 tokenId) view returns (address)',
  'error ERC721NonexistentToken(uint256 tokenId)',
];
const VALIDATION_ABI = [
  'function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)',
  'function validationResponse(bytes32 requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
  'event ValidationRequest(address indexed validatorAddress, uint256 indexed agentId, string requestURI, bytes32 indexed requestHash)',
  'event ValidationResponse(address indexed validatorAddress, uint256 indexed agentId, bytes32 indexed requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)',
];
export const VALIDATION_INTERFACE = new ethers.Interface(VALIDATION_ABI);
const NONEXISTENT_TOKEN = new ethers.Interface(IDENTITY_ABI).getError('ERC721NonexistentToken')!.selector;

/** Gas set aside for one answer, about three times what one costs. */
const ANSWER_GAS_RESERVE = 600_000n;
const RECENT_BLOCKS = 499;

export interface OnchainValidation {
  readonly validator: string;
  readonly agentId: string;
  readonly response: number;
  readonly responseHash: string;
  /** Block time (seconds) of the last write to this record. */
  readonly lastUpdate: number;
}

export interface ValidationAnswerCall {
  readonly requestHash: string;
  readonly response: 0 | 100;
  readonly responseUri: string;
  readonly responseHash: string;
  readonly tag: string;
}

export interface ValidationRegistry {
  /** Provian's validator address, or null when no usable key is configured. */
  validatorAddress(): string | null;
  /** Can the validator pay for an answer now? Checked before an agent is asked to burn. */
  hasGas(): Promise<boolean>;
  /** The ERC-8004 ID's owner, lowercased, or null when the ID does not exist. */
  ownerOf(agentId: string): Promise<string | null>;
  /** The registry's record for a request, or null when the request is not on Base (yet). */
  status(requestHash: string): Promise<OnchainValidation | null>;
  /** Post the answer. Returns the transaction hash once it is broadcast. */
  respond(call: ValidationAnswerCall): Promise<string>;
  /** The transaction that wrote this request or answer, or null when it cannot be found. */
  findTransaction(kind: 'ValidationRequest' | 'ValidationResponse', requestHash: string, atSeconds: number): Promise<string | null>;
}

function callExceptionData(error: unknown): { data: string; reason: string } | null {
  const e = error as { code?: unknown; data?: unknown; reason?: unknown };
  if (e?.code !== 'CALL_EXCEPTION') return null;
  return { data: typeof e.data === 'string' ? e.data : '', reason: typeof e.reason === 'string' ? e.reason : '' };
}

/** The key signs only when it derives the pinned validator address, so a key with any other role is refused. */
export function assertValidatorIdentity(address: string, env: NodeJS.ProcessEnv = process.env): void {
  const pinned = env.ERC8004_VALIDATOR_ADDRESS?.trim() || ERC8004_VALIDATOR_ADDRESS;
  if (address.toLowerCase() !== pinned.toLowerCase()) throw new Error('erc8004_validator_key_unpinned');
}

export function createValidationRegistry(env: NodeJS.ProcessEnv = process.env): ValidationRegistry {
  const key = env[ERC8004_VALIDATOR_KEY_ENV]?.trim();
  const address = ((): string | null => {
    if (!key) return null;
    let derived: string;
    // Never surface the library's own error here: it can carry the key.
    try { derived = ethers.computeAddress(key); } catch { return null; }
    assertValidatorIdentity(derived, env);
    return derived;
  })();
  const identity = (): Contract => new Contract(ERC8004_IDENTITY_REGISTRY, IDENTITY_ABI, getVerifierProvider('base'));
  const validation = (): Contract => new Contract(ERC8004_VALIDATION_REGISTRY, VALIDATION_ABI, getVerifierProvider('base'));

  return {
    validatorAddress: () => address,
    async hasGas() {
      if (!address) return false;
      const provider = getChainProvider('base');
      const [balance, fee] = await Promise.all([provider.getBalance(address), provider.getFeeData()]);
      const price = fee.maxFeePerGas ?? fee.gasPrice;
      return price !== null && balance >= price * ANSWER_GAS_RESERVE;
    },
    async ownerOf(agentId) {
      try {
        return String(await identity().ownerOf(BigInt(agentId))).toLowerCase();
      } catch (error) {
        if (callExceptionData(error)?.data.startsWith(NONEXISTENT_TOKEN)) return null;
        throw error;
      }
    },
    async status(requestHash) {
      try {
        const s = await validation().getValidationStatus(requestHash);
        return {
          validator: String(s.validatorAddress).toLowerCase(), agentId: BigInt(s.agentId).toString(),
          response: Number(s.response), responseHash: String(s.responseHash).toLowerCase(), lastUpdate: Number(s.lastUpdate),
        };
      } catch (error) {
        if (callExceptionData(error)?.reason === 'unknown') return null;
        throw error;
      }
    },
    async respond(call) {
      if (!key || !address) throw new Error('erc8004_validator_unconfigured');
      const signer = new CanonicalWallet(key, getChainProvider('base'));
      const registry = new Contract(ERC8004_VALIDATION_REGISTRY, VALIDATION_ABI, signer);
      const tx = await registry.validationResponse(call.requestHash, call.response, call.responseUri, call.responseHash, call.tag);
      return String(tx.hash).toLowerCase();
    },
    async findTransaction(kind, requestHash, atSeconds) {
      const topics = [VALIDATION_INTERFACE.getEvent(kind)!.topicHash, null, null, requestHash];
      const search = async (fromBlock: number, toBlock: number): Promise<string | null> => {
        const logs = await getAgreedBaseLogs({ address: ERC8004_VALIDATION_REGISTRY, topics, fromBlock, toBlock });
        return logs.at(-1)?.transactionHash ?? null;
      };
      const head = await readAgreedBaseHead();
      const recent = await search(Math.max(0, head - RECENT_BLOCKS), head);
      if (recent) return recent;
      const provider = getVerifierProvider('base');
      const read = async (height: number): Promise<{ number: number; timestamp: number } | null> => {
        const block = await provider.getBlock(height);
        return block && { number: block.number, timestamp: block.timestamp };
      };
      const tip = await read(head);
      if (!tip) return null;
      const first = await firstBlockAtOrAfter(read, tip, atSeconds);
      return first > head ? null : search(first, Math.min(head, first + 10));
    },
  };
}
