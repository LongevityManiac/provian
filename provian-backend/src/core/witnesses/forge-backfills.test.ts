/**
 * The one-time forge backfills: Bitbucket heads snapshots for repositories registered
 * before the relay kept them, and the per-commit forge ledger seeded from every forge
 * commit witness the relay still holds a SHA for. Both idempotent, both dry-run first.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { backfillBitbucketRefSnapshots, backfillForgeCommitLedger } from './forge-backfills';
import { readBitbucketRefHeads, recordBitbucketRefSnapshot } from './bitbucket-ref-heads';
import { claimForgeCommit, FORGE_COMMIT_LEDGER_COLLECTION } from './forge-commit-ledger';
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
  function seed(store: Map<string, Map<string, Record<string, unknown>>>): void {
    const put = (name: string, id: string, doc: Record<string, unknown>) => {
      if (!store.has(name)) store.set(name, new Map());
      store.get(name)!.set(id, doc);
    };
    put('meter_act_keys_v1', 'pe_gh', makeMeterActKeyDoc({
      peId: 'pe_gh', actorId: 'alice', peHash: 'h', actionType: 'service:github_commit', commitSha: sha(1),
    }) as unknown as Record<string, unknown>);
    // A device act is not a forge witness: it is never seeded (the cross-actor check reads it live).
    put('meter_act_keys_v1', 'pe_device', makeMeterActKeyDoc({
      peId: 'pe_device', actorId: 'bob', peHash: 'h', actionType: 'coding_session', commitSha: sha(2),
    }) as unknown as Record<string, unknown>);
    put('provenance_envelopes', 'pe_legacy', {
      action_type: 'service:gitlab_push', user_id: 'carol', metadata: { commit_sha: sha(3), repo: 'g/p' },
    });
    put('forge_commit_confirmations_v1', 'pe_held', {
      provider: 'bitbucket', pe_id: 'pe_held', commit_sha: sha(4), economic_actor_id: 'dave', project_path: 'ws/r',
    });
    // A second forge witness of an already-held commit (two PEs, one commit): a conflict, reported.
    put('provenance_envelopes', 'pe_legacy_dup', {
      action_type: 'service:github_commit', user_id: 'erin', metadata: { commit_sha: sha(1) },
    });
  }

  it('seeds the ledger from every forge witness on record, once, and reports conflicts (RED: an unseeded commit stays open)', async () => {
    const { deps, store } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    seed(store);
    const dry = await backfillForgeCommitLedger(db, { apply: false });
    expect(dry.would_claim).toBe(4);
    expect(store.get(FORGE_COMMIT_LEDGER_COLLECTION)?.size ?? 0).toBe(0);
    // RED: before the backfill, another witness can take a commit an expired act key no longer shows.
    expect(await claimForgeCommit(db, { commitSha: sha(3), holderKey: 'gitlab:dx:x', provider: 'gitlab', repo: 'g/p', actorId: 'mallory' }))
      .toBe('claimed');
    store.get(FORGE_COMMIT_LEDGER_COLLECTION)!.clear();

    const applied = await backfillForgeCommitLedger(db, { apply: true });
    expect(applied).toMatchObject({
      scanned: { metered_acts: 2, legacy_envelopes: 2, held_confirmations: 1 }, claimed: 3, already_held: 0,
    });
    expect(applied.conflicts).toEqual([{ commit_sha: sha(1), pe_id: 'pe_legacy_dup' }]);
    expect([...store.get(FORGE_COMMIT_LEDGER_COLLECTION)!.keys()].sort()).toEqual([`c_${sha(1)}`, `c_${sha(3)}`, `c_${sha(4)}`]);
    // After it: the act key's expiry no longer matters, the ledger holds the commit for good.
    store.get('meter_act_keys_v1')!.clear();
    expect(await claimForgeCommit(db, { commitSha: sha(1), holderKey: 'github:dy:y', provider: 'github', repo: 'x', actorId: 'mallory' }))
      .toBe('held_by_other');
    // A held PE that confirms later finds its own claim (the resolver claims under `pe:<id>`).
    expect(await claimForgeCommit(db, { commitSha: sha(4), holderKey: 'pe:pe_held', provider: 'bitbucket', repo: 'ws/r', actorId: 'dave' }))
      .toBe('already_held');
    // Idempotent.
    const again = await backfillForgeCommitLedger(db, { apply: true });
    expect(again).toMatchObject({ claimed: 0, already_held: 2 });
  });
});
