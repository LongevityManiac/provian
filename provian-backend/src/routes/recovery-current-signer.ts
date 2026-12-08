import { TypedDataEncoder } from 'ethers';
import { getOperatorBoundRpcLegs } from '../core/onchain/rpc-provider';
import { readAgreedBaseBlockHash } from '../core/onchain/economic-discovery';
import type { EconomicStateRpcLeg } from '../core/onchain/economic-state';
import { verifyHashDestinationDigest } from '../core/recourse/hash-destination-proof';
import { RECOVERY_DOMAIN, RECOVERY_TYPES, recoverRecoverySigner, type RecoveryMessage } from './recovery-eip712';

/**
 * The chain could not answer (a provider was down, malformed, or the two providers disagree on
 * the block both have finalized). Nothing about the signature is known, so the route answers
 * "try again", never "invalid signature".
 */
export class RecoveryChainUnavailableError extends Error {
  constructor(reason: string) {
    super(`recovery_chain_unavailable:${reason}`);
    this.name = 'RecoveryChainUnavailableError';
  }
}

/**
 * The recover route's answer when the signer check throws. A chain that could not be read says
 * nothing about the signature, so it is "try again" (503), never "Invalid signature" (400).
 */
export function recoverySignerFailureResponse(error: unknown): { status: 400 | 503; body: Record<string, unknown> } {
  if (error instanceof RecoveryChainUnavailableError) {
    return { status: 503, body: { error: 'recovery_temporarily_unavailable', retryable: true } };
  }
  return { status: 400, body: { error: 'Invalid signature' } };
}

interface Ports {
  code(address: string): Promise<string>;
  verifyHash: typeof verifyHashDestinationDigest;
}

function heightOf(tip: unknown): number {
  if (!tip || typeof tip !== 'object' || !('number' in tip) || typeof tip.number !== 'string'
    || !/^0x[0-9a-f]+$/i.test(tip.number)) throw new RecoveryChainUnavailableError('finalized_block_invalid');
  const height = Number(BigInt(tip.number));
  if (!Number.isSafeInteger(height) || height < 0) throw new RecoveryChainUnavailableError('finalized_block_invalid');
  return height;
}

/**
 * The account's code at the block BOTH providers have finalized. The two providers learn of a
 * new finalized block at slightly different moments, so their "finalized" tips often differ for
 * a few seconds; comparing the two tips directly refused honest sign-ins whenever one provider
 * was a block ahead. Instead read both tips, take the lower height (finalized on both), require
 * both providers to report the same hash at that height, and read the code there on both.
 */
export async function readAccountCodeAtCommonFinalized(
  address: string,
  legs: readonly [EconomicStateRpcLeg, EconomicStateRpcLeg],
): Promise<string> {
  if (legs[0].operatorId === legs[1].operatorId) throw Error('recovery_rpc_operators_not_independent');
  let blockHash: string | null;
  try {
    const tips = await Promise.all(legs.map(leg => leg.send('eth_getBlockByNumber', ['finalized', false])));
    const height = Math.min(heightOf(tips[0]), heightOf(tips[1]));
    blockHash = await readAgreedBaseBlockHash(height, { rpcLegs: legs });
  } catch (error) {
    if (error instanceof RecoveryChainUnavailableError) throw error;
    throw new RecoveryChainUnavailableError(error instanceof Error ? error.message : 'finalized_block_unavailable');
  }
  if (blockHash === null) throw new RecoveryChainUnavailableError('finalized_block_missing');
  let values: unknown[];
  try {
    values = await Promise.all(legs.map(leg => leg.send('eth_getCode', [address, { blockHash, requireCanonical: true }])));
  } catch (error) {
    throw new RecoveryChainUnavailableError(error instanceof Error ? error.message : 'code_unavailable');
  }
  if (typeof values[0] !== 'string' || values[0] !== values[1] || !/^0x(?:[0-9a-f]{2})*$/.test(values[0])) {
    throw new RecoveryChainUnavailableError('code_disagreement');
  }
  return values[0];
}

async function code(address: string): Promise<string> {
  const configured = getOperatorBoundRpcLegs('base');
  const legs: readonly [EconomicStateRpcLeg, EconomicStateRpcLeg] = [
    { operatorId: configured[0].operatorId, send: (method, params) => configured[0].provider.send(method, [...params]) },
    { operatorId: configured[1].operatorId, send: (method, params) => configured[1].provider.send(method, [...params]) },
  ];
  return readAccountCodeAtCommonFinalized(address, legs);
}

/** Signature choice comes from independently read account code. A caller cannot
 * substitute a curve proof for a recovered hash account. EIP-7702 delegation
 * preserves an EOA's curve ownership; arbitrary contracts do not qualify. */
export async function recoverCurrentRecoverySigner(message: RecoveryMessage, signature: string,
  ports: Ports = { code, verifyHash:verifyHashDestinationDigest }): Promise<string> {
  const address = message.user.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address) || typeof signature !== 'string') throw Error('recovery_signature_invalid');
  const runtime = await ports.code(address);
  if (runtime === '0x' || /^0xef0100[0-9a-f]{40}$/.test(runtime)) {
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw Error('recovery_signature_invalid');
    return recoverRecoverySigner(message, signature);
  }
  await ports.verifyHash(address, TypedDataEncoder.hash(RECOVERY_DOMAIN, RECOVERY_TYPES, message), signature);
  return address;
}
