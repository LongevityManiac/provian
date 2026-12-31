/**
 * The published answer: a small public document signed with Provian's presentation key.
 *
 * A presentation is a bearer credential that expires in minutes. This is a statement about the past
 * ("on this date the record met, or did not meet, this question"), so it carries no expiry, and its
 * own JWS `typ` keeps either from being used as the other. The exact bytes are stored and served
 * unchanged, and the registry holds their keccak256 as `responseHash`.
 */
import { ethers } from 'ethers';
import type { CanonicalPredicate } from '../presentation/disclosure';
import { signCompactJws, type PresentationSigningKey } from '../presentation/signer';
import { PRESENTATION_ISSUER } from '../presentation/types';
import { ERC8004_CHAIN_ID, ERC8004_IDENTITY_REGISTRY, ERC8004_VALIDATION_REGISTRY } from './registry';

export const VALIDATION_ANSWER_TYP = 'provian-erc8004-answer+jwt';
export const VALIDATION_ANSWER_SCHEMA = 'provian.erc8004-answer/v1';

export interface ValidationAnswer {
  readonly schema: typeof VALIDATION_ANSWER_SCHEMA;
  readonly iss: string;
  readonly validation_registry: string;
  readonly identity_registry: string;
  readonly validator: string;
  readonly agent_id: string;
  readonly request_hash: string;
  readonly question: CanonicalPredicate & { readonly text: string };
  /** Did the record meet the question? */
  readonly met: boolean;
  /** What the registry records: 100 when met, 0 when not, never anything between. */
  readonly response: 0 | 100;
  /** Unix seconds. */
  readonly answered_at: number;
  readonly burn: {
    readonly token: 'PVT';
    readonly chain_id: number;
    readonly amount_atomic: string;
    /** Absent when naming it would publicly connect a linked wallet to the agent's Provian wallet. */
    readonly tx_hash?: string;
  };
  /** Every `standing.*` fact the presentation carried. No other fact from the record is published. */
  readonly standing: Readonly<Record<string, number>>;
}

export interface SignedValidationAnswer { readonly answer: ValidationAnswer; readonly provian_jws: string }

const caip10 = (address: string): string => `eip155:${ERC8004_CHAIN_ID}:${address}`;

export function buildValidationAnswer(fields: Pick<ValidationAnswer,
  'validator' | 'agent_id' | 'request_hash' | 'question' | 'met' | 'answered_at' | 'burn' | 'standing'>): ValidationAnswer {
  return {
    schema: VALIDATION_ANSWER_SCHEMA,
    iss: PRESENTATION_ISSUER,
    validation_registry: caip10(ERC8004_VALIDATION_REGISTRY),
    identity_registry: caip10(ERC8004_IDENTITY_REGISTRY),
    validator: fields.validator,
    agent_id: fields.agent_id,
    request_hash: fields.request_hash,
    question: fields.question,
    met: fields.met,
    response: fields.met ? 100 : 0,
    answered_at: fields.answered_at,
    burn: fields.burn,
    standing: Object.fromEntries(Object.entries(fields.standing).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

/** The document's exact bytes, and the hash the registry records for them. */
export function signValidationAnswer(answer: ValidationAnswer, key: PresentationSigningKey): { json: string; hash: string } {
  const signed: SignedValidationAnswer = { answer, provian_jws: signCompactJws(answer, key, VALIDATION_ANSWER_TYP) };
  const json = JSON.stringify(signed);
  return { json, hash: ethers.keccak256(ethers.toUtf8Bytes(json)) };
}
