/**
 * The act-key commit backfill: every key whose row names a commit gets the indexed top-level
 * commit_sha, so the forge cross-witness lookup finds it without scanning rows.
 */
import { makeWitnessFakeDeps } from '../witnesses/__test-helpers__/witness-fake-deps';
import { findPEsByCommitSha } from '../witnesses/pe-lookup';
import { backfillActKeyCommitSha } from './act-key-commit-sha-backfill';
import { METER_ACT_KEYS_COLLECTION } from './meter-store';

function setup() {
  const { deps, store } = makeWitnessFakeDeps();
  if (!store.has(METER_ACT_KEYS_COLLECTION)) store.set(METER_ACT_KEYS_COLLECTION, new Map());
  const keys = store.get(METER_ACT_KEYS_COLLECTION) as Map<string, Record<string, unknown>>;
  return { db: deps.db as never, keys };
}

describe('backfillActKeyCommitSha', () => {
  it('finds keys by the indexed top-level commit_sha only; a key whose commit is only in its row is found once the backfill lifts it (RED: before the backfill it is not)', async () => {
    const { db, keys } = setup();
    const sha = 'f'.repeat(40);
    keys.set('pe_m_new', { commit_sha: sha, row: { commit_sha: sha }, actor_id: 'a1', pe_hash: 'h1', action_type: 'coding_session' });
    keys.set('pe_m_old', { row: { commit_sha: sha }, actor_id: 'a2', pe_hash: 'h2', action_type: 'coding_session' });
    keys.set('pe_m_other', { commit_sha: 'e'.repeat(40), row: { commit_sha: 'e'.repeat(40) }, actor_id: 'a3', pe_hash: 'h3', action_type: 'coding_session' });
    // RED baseline: no scan of rows, so the pre-lift key is invisible until it carries the field.
    expect((await findPEsByCommitSha(db, sha)).map((m) => m.envelopeId)).toEqual(['pe_m_new']);
    const dry = await backfillActKeyCommitSha(db as never, { apply: false });
    expect(dry).toEqual({ scanned: 3, missing: 1, lifted: 0, mismatched: [] });
    expect(keys.get('pe_m_old')!.commit_sha).toBeUndefined();
    const run = await backfillActKeyCommitSha(db as never, { apply: true });
    expect(run).toEqual({ scanned: 3, missing: 1, lifted: 1, mismatched: [] });
    expect((await findPEsByCommitSha(db, sha)).map((m) => m.envelopeId).sort()).toEqual(['pe_m_new', 'pe_m_old']);
    // A second run finds nothing left to lift.
    expect(await backfillActKeyCommitSha(db as never, { apply: true })).toEqual({ scanned: 3, missing: 0, lifted: 0, mismatched: [] });
  });
  it('the backfill never overwrites a top-level commit_sha and reports one that differs from its row; a key with no commit is left alone', async () => {
    const { db, keys } = setup();
    keys.set('pe_m_diff', { commit_sha: 'a'.repeat(40), row: { commit_sha: 'b'.repeat(40) }, actor_id: 'a1', pe_hash: 'h1', action_type: 'coding_session' });
    keys.set('pe_m_none', { row: { note: 'no commit' }, actor_id: 'a2', pe_hash: 'h2', action_type: 'ai_conversation' });
    const run = await backfillActKeyCommitSha(db as never, { apply: true });
    expect(run).toEqual({ scanned: 2, missing: 0, lifted: 0, mismatched: ['pe_m_diff'] });
    expect(keys.get('pe_m_diff')!.commit_sha).toBe('a'.repeat(40));
    expect(keys.get('pe_m_none')!.commit_sha).toBeUndefined();
  });
});
