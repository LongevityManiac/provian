/**
 * Provian as an ERC-8004 validator on Base: the parts of `ask_validator` and `check_validation`
 * that decide something. An agent signs only a request document it has read and hashed itself, and
 * an answer counts only when Provian signed it and the registry on Base holds that exact answer.
 *
 * SHARED CORE — canonical in `provian-mcp/src/core/`, mirrored into `provian-backend/src/mcp/core/`.
 */
import { Interface, getAddress } from 'ethers';
import { verifyEd25519, type RequesterJwk } from './challenge';
import { keccak256 } from './keccak256';
import { predicateMatchesRequest, type PredicateRequest } from './presentation';

export const VALIDATION_REGISTRY = '0x8004Cc8439f36fd5F9F049D9fF86523Df6dAAB58';
/** The one address Provian answers from. The registry lets no other address write an answer under it. */
export const PROVIAN_VALIDATOR = '0xb106cC87dbDCD64EA88A410D804ceAeC6d0A0358';
export const VALIDATIONS_URL = 'https://api.provian.ai/v1/validations';
export const VALIDATION_PAGE = 'https://provian.ai/validations/?id=';
const ANSWER_TYP = 'provian-erc8004-answer+jwt';
const HASH_RE = /^0x[0-9a-f]{64}$/;
const REGISTRY = new Interface([
  'function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
]);
const TOKEN = new Interface(['function burn(uint256 amount)']);

/** The only two calls this server ever signs, by function selector. */
export const VALIDATION_REQUEST_SELECTOR = REGISTRY.getFunction('validationRequest')!.selector;
export const BURN_SELECTOR = TOKEN.getFunction('burn')!.selector;
export const burnAmountOf = (data: string): string => String(TOKEN.decodeFunctionData('burn', data)[0]);
export const burnCallData = (amountAtomic: bigint): string => TOKEN.encodeFunctionData('burn', [amountAtomic]);

const hashOf = (json: string): string => `0x${keccak256(Buffer.from(json, 'utf8')).toString('hex')}`;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A request hash, bare or inside an answer link. */
export function requestHashOf(raw: unknown): string | null {
  return typeof raw === 'string' ? /0x[0-9a-f]{64}(?![0-9a-f])/i.exec(raw)?.[0].toLowerCase() ?? null : null;
}

/** The registry call for a request the relay wrote, or null when it does not ask exactly this. */
export function validationRequestCall(opened: Record<string, unknown>, agentId: string, question: PredicateRequest): { requestHash: string; to: string; data: string } | null {
  const requestHash = String(opened.request_hash);
  const json = String(opened.request_json);
  let document: unknown;
  try { document = JSON.parse(json); } catch { return null; }
  if (!HASH_RE.test(requestHash) || hashOf(json) !== requestHash || !isRecord(document) || document.agent_id !== agentId
    || document.validation_registry !== `eip155:8453:${VALIDATION_REGISTRY}` || typeof document.validator !== 'string'
    || !isRecord(document.question) || !predicateMatchesRequest(document.question as unknown as PredicateRequest, question)) return null;
  return { requestHash, to: VALIDATION_REGISTRY,
    data: REGISTRY.encodeFunctionData('validationRequest', [document.validator, agentId, `${VALIDATIONS_URL}/${requestHash}/request`, requestHash]) };
}

export type AnswerCheck = { readonly valid: true; readonly answer: Record<string, unknown>;
  /** `registry`: the key that signed this has since been replaced, so the fingerprint Provian's own address posted to Base is the proof. */
  readonly proof: 'signature' | 'registry' } | { readonly valid: false; readonly reason: 'bad_signature' | 'registry_mismatch' };

/** Check the exact published bytes. `readStatus` is one eth_call to the registry; it throws when Base cannot be read. */
export async function checkValidationAnswer(requestHash: string, json: string, keys: readonly RequesterJwk[], readStatus: (data: string) => Promise<string | null>): Promise<AnswerCheck> {
  let answer: Record<string, unknown>;
  let signed: boolean;
  try {
    const parsed = JSON.parse(json) as { answer: Record<string, unknown>; provian_jws: string };
    const [header, payload, signature, extra] = parsed.provian_jws.split('.');
    const h = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<string, unknown>;
    const key = keys.find((k) => k.kid === h.kid);
    if (extra !== undefined || h.alg !== 'EdDSA' || h.typ !== ANSWER_TYP || typeof h.kid !== 'string'
      || (key && !verifyEd25519(`${header}.${payload}`, signature, key))
      || Buffer.from(payload, 'base64url').toString('utf8') !== JSON.stringify(parsed.answer)) return { valid: false, reason: 'bad_signature' };
    answer = parsed.answer;
    signed = key !== undefined;
  } catch { return { valid: false, reason: 'bad_signature' }; }
  // A replaced key no longer vouches by itself; only an answer from Provian's own address still can.
  if (!signed && String(answer.validator).toLowerCase() !== PROVIAN_VALIDATOR.toLowerCase()) return { valid: false, reason: 'bad_signature' };
  if (answer.request_hash !== requestHash || answer.response !== (answer.met === true ? 100 : 0)) return { valid: false, reason: 'bad_signature' };
  const raw = await readStatus(REGISTRY.encodeFunctionData('getValidationStatus', [requestHash]));
  if (raw === null) return { valid: false, reason: 'registry_mismatch' };
  const [validator, agentId, response, responseHash] = REGISTRY.decodeFunctionResult('getValidationStatus', raw);
  const same = getAddress(String(answer.validator)) === validator && String(agentId) === answer.agent_id
    && Number(response) === answer.response && String(responseHash).toLowerCase() === hashOf(json);
  return same ? { valid: true, answer, proof: signed ? 'signature' : 'registry' } : { valid: false, reason: 'registry_mismatch' };
}
