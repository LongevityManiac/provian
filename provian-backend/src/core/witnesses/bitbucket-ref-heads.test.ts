/**
 * The relay's own record of a Bitbucket repository's heads: what it keeps, how it
 * only ever grows in what it excludes, and how it stays small.
 */
import type { Firestore } from 'firebase-admin/firestore';
import {
  BITBUCKET_RECORDED_HEADS_MAX,
  bitbucketReplacementHeads,
  parseLsRemoteHeads,
  readBitbucketRefHeads,
  recordBitbucketPushedHeads,
  recordBitbucketRefSnapshot,
} from './bitbucket-ref-heads';
import { makeWitnessFakeDeps } from './__test-helpers__/witness-fake-deps';

const sha = (n: number): string => n.toString(16).padStart(40, 'e');
const PATH = 'ws/repo';
const UUID = 'a1b2c3d4-1111-2222-3333-444455556666';

describe('the Bitbucket heads record', () => {
  it('reads every branch and tag head from ls-remote, the commit an annotated tag names, and nothing else', () => {
    const out = [
      `${sha(1)}\trefs/heads/main`,
      `${sha(2)}\trefs/heads/feature/x`,
      `${sha(3)}\trefs/tags/v1`, // the annotated tag's own object…
      `${sha(4)}\trefs/tags/v1^{}`, // …and the commit it names
      `${sha(5)}\trefs/pull-requests/7/from`,
      `${sha(6)}\tHEAD`,
      'not a line',
    ].join('\n');
    expect(parseLsRemoteHeads(out)).toEqual([sha(1), sha(2), sha(4)].sort());
  });

  it('a pushed tip never creates a record; a snapshot does; the snapshot is never replaced, only added to', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    expect(await recordBitbucketPushedHeads(db, { projectPath: PATH, repoUuid: UUID, tip: sha(1) })).toBe('no_record');
    expect(await readBitbucketRefHeads(db, PATH, UUID)).toBeNull();
    expect(await recordBitbucketRefSnapshot(db, { projectPath: PATH, repoUuid: UUID, heads: [sha(1)], source: 'registration_ssh', nowMs: 10 })).toBe('created');
    expect(await recordBitbucketRefSnapshot(db, { projectPath: PATH, repoUuid: UUID, heads: [sha(2)], source: 'backfill', nowMs: 20 })).toBe('merged');
    const record = await readBitbucketRefHeads(db, PATH, UUID);
    expect(record).toMatchObject({ snapshot_heads: [sha(1)], snapshot_at_ms: 10, snapshot_source: 'registration_ssh' });
    expect(record?.heads).toEqual([sha(1), sha(2)]);
  });

  it('a new tip covers the recorded heads it descends from; a gone head gives its covered heads back, never nothing', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    await recordBitbucketRefSnapshot(db, { projectPath: PATH, repoUuid: UUID, heads: [sha(1), sha(2), sha(9)], source: 'api' });
    await recordBitbucketPushedHeads(db, { projectPath: PATH, repoUuid: UUID, tip: sha(3), ancestors: [sha(1), sha(3)], missing: [sha(9)] });
    let record = await readBitbucketRefHeads(db, PATH, UUID);
    expect(record?.heads).toEqual([sha(2), sha(3)]);
    expect(record?.covered).toEqual({ [sha(3)]: [sha(1)] });
    // 3 covers 1; 4 then covers 3. 4 and 3 both disappear: 1 comes back, through the chain.
    await recordBitbucketPushedHeads(db, { projectPath: PATH, repoUuid: UUID, tip: sha(4), ancestors: [sha(3)] });
    expect((await readBitbucketRefHeads(db, PATH, UUID))?.heads).toEqual([sha(2), sha(4)]);
    record = await readBitbucketRefHeads(db, PATH, UUID);
    expect(bitbucketReplacementHeads(record!, [sha(4), sha(3)])).toEqual([sha(1)]);
    await recordBitbucketPushedHeads(db, { projectPath: PATH, repoUuid: UUID, missing: [sha(4), sha(3)] });
    expect((await readBitbucketRefHeads(db, PATH, UUID))?.heads).toEqual([sha(1), sha(2)]);
  });

  it('RED: a record past its bound takes no more heads (its pushes are then held), never silently drops one', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    const full = Array.from({ length: BITBUCKET_RECORDED_HEADS_MAX }, (_, i) => sha(0x1000 + i));
    expect(await recordBitbucketRefSnapshot(db, { projectPath: PATH, repoUuid: UUID, heads: full, source: 'api' })).toBe('created');
    expect(await recordBitbucketPushedHeads(db, { projectPath: PATH, repoUuid: UUID, tip: sha(1) })).toBe('full');
    expect((await readBitbucketRefHeads(db, PATH, UUID))?.heads).toHaveLength(BITBUCKET_RECORDED_HEADS_MAX);
  });
});
