/**
 * The one-time forge backfills: Bitbucket heads snapshots for repositories registered
 * before the relay kept them, and the per-commit forge ledger seeded from every forge
 * commit witness the relay still holds a SHA for. Both idempotent, both dry-run first.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { backfillBitbucketRefSnapshots, backfillForgeCommitLedger } from './forge-backfills';
import { readBitbucketRefHeads, recordBitbucketRefSnapshot } from './bitbucket-ref-heads';
import { claimForgeCommit, FORGE_COMMIT_LEDGER_COLLECTION, recordForgeCommitPe } from './forge-commit-ledger';
import { createServiceInstall } from './service-installs';
import { makeWitnessFakeDeps } from './__test-helpers__/witness-fake-deps';
import { makeMeterActKeyDoc } from '../../__test-helpers__/pe-doc-fixtures';

const sha = (n: number): string => n.toString(16).padStart(40, 'd');
const proof = (path: string) => ({ method: 'deploy_key', key_fingerprint: 'SHA256:' + 'C'.repeat(43), verified_at: 1, project_path: path }) as const;

describe('backfillBitbucketRefSnapshots', () => {
  it('snapshots every registered repository without one, reports the unreadable, and is idempotent', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const uuid = (n: number) => `0000000${n}-1111-2222-3333-444455556666`;
    await createServiceInstall(db, { user_id: 'w1', provider: 'bitbucket', installation_id: uuid(1), control_proof: proof('ws/public') });
    await createServiceInstall(db, { user_id: 'w2', provider: 'bitbucket', installation_id: uuid(2), control_proof: proof('ws/private') });
    await createServiceInstall(db, { user_id: 'w3', provider: 'bitbucket', installation_id: uuid(3), control_proof: proof('ws/done') });
    await recordBitbucketRefSnapshot(db, { projectPath: 'ws/done', repoUuid: uuid(3), heads: [sha(9)], source: 'registration_ssh' });
    const fetchImpl = (async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('https://api.bitbucket.org/2.0/repositories/ws/public/refs')) {
        return new Response(JSON.stringify({ values: [{ type: 'branch', name: 'main', target: { hash: sha(1) } }, { type: 'tag', name: 'v1', target: { hash: sha(2) } }] }), { status: 200 });
      }
      return new Response('{}', { status: 403 });
    }) as unknown as typeof fetch;
    const dry = await backfillBitbucketRefSnapshots(db, { apply: false, fetchImpl });
    expect(dry).toMatchObject({ scanned: 3, already: 1, would_snapshot: 1, snapshotted: 0 });
    expect(await readBitbucketRefHeads(db, 'ws/public', uuid(1))).toBeNull();
    const applied = await backfillBitbucketRefSnapshots(db, { apply: true, fetchImpl });
    expect(applied).toMatchObject({ scanned: 3, already: 1, snapshotted: 1 });
    expect(applied.unreadable).toEqual([{ project_path: 'ws/private', reason: 'refs_http_403' }]);
    expect((await readBitbucketRefHeads(db, 'ws/public', uuid(1)))?.heads).toEqual([sha(1), sha(2)]);
    expect((await readBitbucketRefHeads(db, 'ws/public', uuid(1)))?.snapshot_source).toBe('backfill');
    // Idempotent: a second run snapshots nothing more and never replaces a snapshot.
    expect(await backfillBitbucketRefSnapshots(db, { apply: true, fetchImpl })).toMatchObject({ already: 2, snapshotted: 0 });
    expect((await readBitbucketRefHeads(db, 'ws/done', uuid(3)))?.snapshot_heads).toEqual([sha(9)]);
  });
});

describe('backfillForgeCommitLedger', () => {
  type Store = Map<string, Map<string, Record<string, unknown>>>;
  const put = (store: Store, name: string, id: string, doc: Record<string, unknown>) => {
    if (!store.has(name)) store.set(name, new Map());
    store.get(name)!.set(id, doc);
  };
  const act = (peId: string, actorId: string, actionType: string, commitSha: string | null, row: Record<string, unknown> = {}, held: string | null = null) =>
    ({ ...makeMeterActKeyDoc({ peId, actorId, peHash: 'h', actionType, commitSha: commitSha ?? undefined, row }), held_reason: held }) as unknown as Record<string, unknown>;
  const confirmation = (peId: string, sha: string, state: string) => ({
    provider: 'bitbucket', pe_id: peId, commit_sha: sha, economic_actor_id: 'dave', project_path: 'ws/r', corroboration_state: state,
  });

  it('seeds only witnesses that minted: refused, held and record-only ones never lock a commit (RED: they would have)', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    // Minted: a confirmed GitHub act (eligible), a pre-meter GitLab envelope whose row minted,
    // and a Bitbucket PE held at intake, confirmed later, its act eligible.
    put(store, 'meter_act_keys_v1', 'pe_gh', act('pe_gh', 'alice', 'service:github_commit', sha(1)));
    put(store, 'provenance_envelopes', 'pe_legacy', { action_type: 'service:gitlab_push', user_id: 'carol', metadata: { commit_sha: sha(3), repo: 'g/p' } });
    put(store, 'pe_history', 'pe_legacy', { mint_status: 'minted' });
    put(store, 'forge_commit_confirmations_v1', 'pe_bb_ok', confirmation('pe_bb_ok', sha(4), 'emitted'));
    put(store, 'meter_act_keys_v1', 'pe_bb_ok', act('pe_bb_ok', 'dave', 'service:bitbucket_push', sha(4)));
    // Not minted: a refused delivery (wrong author), a still-held one, a confirmed PE whose act was
    // outranked (record_only), a held act key, a pre-meter envelope whose row never minted.
    put(store, 'forge_commit_confirmations_v1', 'pe_refused', confirmation('pe_refused', sha(5), 'refuted'));
    put(store, 'meter_act_keys_v1', 'pe_refused', act('pe_refused', 'dave', 'service:bitbucket_push', null, { mint_status: 'record_only' }));
    put(store, 'forge_commit_confirmations_v1', 'pe_held', confirmation('pe_held', sha(6), 'pending'));
    put(store, 'meter_act_keys_v1', 'pe_held', act('pe_held', 'dave', 'service:bitbucket_push', null, { mint_status: 'pending_evidence' }, 'pending_evidence'));
    put(store, 'forge_commit_confirmations_v1', 'pe_outranked', confirmation('pe_outranked', sha(7), 'emitted'));
    put(store, 'meter_act_keys_v1', 'pe_outranked', act('pe_outranked', 'dave', 'service:bitbucket_push', sha(7), { mint_status: 'record_only' }));
    put(store, 'meter_act_keys_v1', 'pe_gl_held', act('pe_gl_held', 'erin', 'service:gitlab_push', sha(8), { mint_status: 'pending_evidence' }, 'pending_evidence'));
    put(store, 'provenance_envelopes', 'pe_legacy_ineligible', { action_type: 'service:github_commit', user_id: 'frank', metadata: { commit_sha: sha(9) } });
    put(store, 'pe_history', 'pe_legacy_ineligible', { mint_status: 'ineligible' });
    // A device act is not a forge witness: never seeded (the cross-actor check reads it live).
    put(store, 'meter_act_keys_v1', 'pe_device', act('pe_device', 'bob', 'coding_session', sha(2)));

    const dry = await backfillForgeCommitLedger(db, { apply: false });
    expect(dry.would_claim).toBe(3);
    expect(store.get(FORGE_COMMIT_LEDGER_COLLECTION)?.size ?? 0).toBe(0);
    const applied = await backfillForgeCommitLedger(db, { apply: true });
    expect(applied.conflicts).toEqual([]);
    expect([...store.get(FORGE_COMMIT_LEDGER_COLLECTION)!.keys()].sort()).toEqual([`c_${sha(1)}`, `c_${sha(3)}`, `c_${sha(4)}`]);
    // The refused, held and outranked commits stay open to their real author.
    for (const n of [5, 6, 7, 8, 9]) {
      expect(await claimForgeCommit(db, { commitSha: sha(n), holderKey: `gitlab:real:${n}`, provider: 'gitlab', repo: 'x', actorId: 'real-author' }))
        .toBe('claimed');
    }
    // After it, an act key's expiry no longer matters: the ledger holds a minted commit for good.
    store.get('meter_act_keys_v1')!.clear();
    expect(await claimForgeCommit(db, { commitSha: sha(1), holderKey: 'github:dy:y', provider: 'github', repo: 'x', actorId: 'mallory' }))
      .toBe('held_by_other');
    // A held PE that confirms later finds its own claim (the resolver claims under `pe:<id>`).
    expect(await claimForgeCommit(db, { commitSha: sha(4), holderKey: 'pe:pe_bb_ok', provider: 'bitbucket', repo: 'ws/r', actorId: 'dave', peId: 'pe_bb_ok' }))
      .toBe('already_held');
  });

  it('the same PE under its delivery\'s key is the same holder, not a conflict; two different minted PEs are one (RED)', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    // After deploy, a delivery claimed the commit under its own key and noted its PE.
    expect(await claimForgeCommit(db, { commitSha: sha(20), holderKey: 'github:d1:x', provider: 'github', repo: 'o/r', actorId: 'alice' })).toBe('claimed');
    await recordForgeCommitPe(db, sha(20), 'github:d1:x', 'pe_same');
    put(store, 'meter_act_keys_v1', 'pe_same', act('pe_same', 'alice', 'service:github_commit', sha(20)));
    expect((await backfillForgeCommitLedger(db, { apply: false })).conflicts).toEqual([]);
    const applied = await backfillForgeCommitLedger(db, { apply: true });
    expect(applied).toMatchObject({ claimed: 0, already_held: 1, conflicts: [] });
    // RED: a different PE that also minted the commit (a pre-ledger double) is a real conflict.
    put(store, 'meter_act_keys_v1', 'pe_other', act('pe_other', 'bob', 'service:gitlab_push', sha(20)));
    expect((await backfillForgeCommitLedger(db, { apply: true })).conflicts).toEqual([{ commit_sha: sha(20), pe_id: 'pe_other' }]);
    // Idempotent for the rest.
    expect((await backfillForgeCommitLedger(db, { apply: true })).already_held).toBe(1);
  });
});
