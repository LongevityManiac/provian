/**
 * THE LIVE PRODUCTION CHECKPOINT DOCUMENTS ARE THE LEGACY 3-KEY SHAPE, AND THEY PARSE.
 *
 * Both live checkpoint documents carry three keys — `membership_generation` is absent,
 * because they were last written by a build that predates it. The field sets below are
 * the verbatim production documents. The parser reads the legacy shape as generation 0,
 * the same value it assigns to an ABSENT document; the refusal cases live in
 * `parse-checkpoint-legacy-shape.test.ts`.
 *
 * Refusing this shape breaks three things at once:
 * - every `POST /v1/agent/wallet/create` → 503 `canonical_agent_wallet_registration_failed`
 *   (the agent onboarding path), with `watcher_checkpoint_invalid:shape` in the relay log
 * - the inbound USDC watcher (`genesis_inbound_checkpoints/8453`)
 * - the outbound USDC watcher (`activity_outbound_checkpoints/8453`)
 */

import {
  parseWatcherCheckpointDocument,
  INBOUND_WATCHER_CHECKPOINT_COLLECTION,
} from './watcher-address-admission';

const BASE_CHAIN_ID = 8453;

/**
 * The EXACT field sets read back from production Firestore on 2026-07-27.
 * Declared as the live shape, not as a shape the test invented: the key sets
 * are what the documents actually carry.
 */
const LIVE_PRODUCTION_CHECKPOINTS = [
  {
    collection: INBOUND_WATCHER_CHECKPOINT_COLLECTION, // 'genesis_inbound_checkpoints'
    doc: '8453',
    fields: {
      chain_id: 8453,
      last_processed_block: 49154223,
      updated_at: 1785097805205,
    } as Record<string, unknown>,
  },
  {
    collection: 'activity_outbound_checkpoints',
    doc: '8453',
    fields: {
      chain_id: 8453,
      last_processed_block: 48192123,
      updated_at: 1783173604330,
    } as Record<string, unknown>,
  },
];

describe('the live watcher checkpoints, and the parser that accepts them', () => {
  it('the population is the two real documents — not an empty sweep', () => {
    expect(LIVE_PRODUCTION_CHECKPOINTS).toHaveLength(2);
    for (const cp of LIVE_PRODUCTION_CHECKPOINTS) {
      expect(Object.keys(cp.fields).sort()).toEqual(
        ['chain_id', 'last_processed_block', 'updated_at'],
      );
      expect(Object.keys(cp.fields)).not.toContain('membership_generation');
    }
  });

  it.each(LIVE_PRODUCTION_CHECKPOINTS.map((c) => [`${c.collection}/${c.doc}`, c.fields] as const))(
    '%s — parsing the live document now SUCCEEDS at generation 0 (never throws :shape)',
    (_label, fields) => {
      expect(parseWatcherCheckpointDocument(fields, BASE_CHAIN_ID)).toEqual({
        lastProcessedBlock: fields.last_processed_block,
        membershipGeneration: 0,
        updatedAtMs: fields.updated_at,
      });
    },
  );

  it('the canonical 4-key document parses identically — widening changed nothing for it', () => {
    for (const cp of LIVE_PRODUCTION_CHECKPOINTS) {
      const repaired = { ...cp.fields, membership_generation: 0 };
      expect(parseWatcherCheckpointDocument(repaired, BASE_CHAIN_ID)).toEqual({
        lastProcessedBlock: cp.fields.last_processed_block,
        membershipGeneration: 0,
        updatedAtMs: cp.fields.updated_at,
      });
    }
  });

  it('a MISSING document is admitted at generation 0 — so 0 is the parser\'s own base', () => {
    // This is why the repair value is not an economic choice: `undefined` is
    // exactly the state a fresh chain is in, and the parser answers 0 for it.
    expect(parseWatcherCheckpointDocument(undefined, BASE_CHAIN_ID)).toEqual({
      lastProcessedBlock: null,
      membershipGeneration: 0,
      updatedAtMs: 0,
    });
  });

  it('RED — an EXTRA key is refused too, so the guard is strict in both directions', () => {
    const withExtra = {
      chain_id: 8453,
      last_processed_block: 49154223,
      updated_at: 1785097805205,
      membership_generation: 0,
      generation_fenced_at_registration: 0,
    };
    expect(() => parseWatcherCheckpointDocument(withExtra, BASE_CHAIN_ID))
      .toThrow('watcher_checkpoint_invalid:shape');
  });
});
