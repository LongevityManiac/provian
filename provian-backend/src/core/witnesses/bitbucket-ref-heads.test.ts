/**
 * The relay's own record of a Bitbucket repository's heads: what it keeps, how it
 * only ever grows in what it excludes, and how it stays small.
 */
import type { Firestore } from 'firebase-admin/firestore';
import {
  BITBUCKET_COVERED_CHAIN_MAX,
  BITBUCKET_RECORDED_HEADS_MAX,
  applyBitbucketHeadChanges,
  bitbucketRecordSize,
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

  it('RED control: 10,000 forward pushes on one branch keep the record at most 1 + the chain bound, newest covered first', async () => {
    const { deps } = makeWitnessFakeDeps();
    const db = deps.db as unknown as Firestore;
    await recordBitbucketRefSnapshot(db, { projectPath: PATH, repoUuid: UUID, heads: [sha(0x10000)], source: 'api' });
    let maxSize = 0;
    for (let i = 1; i <= 10_000; i += 1) {
      expect(await recordBitbucketPushedHeads(db, {
        projectPath: PATH, repoUuid: UUID, tip: sha(0x10000 + i), ancestors: [sha(0x10000 + i - 1)],
      })).toBe('recorded');
      maxSize = Math.max(maxSize, bitbucketRecordSize((await readBitbucketRefHeads(db, PATH, UUID))!));
    }
    const record = await readBitbucketRefHeads(db, PATH, UUID);
    expect(record?.heads).toEqual([sha(0x10000 + 10_000)]);
    // Newest first: the 32 pushes before the tip, in order.
    expect(record?.covered[sha(0x10000 + 10_000)]).toEqual(
      Array.from({ length: BITBUCKET_COVERED_CHAIN_MAX }, (_, i) => sha(0x10000 + 10_000 - 1 - i)));
    // A chain: each entry beneath the one before it.
    expect(record?.covered_sizes).toEqual({
      [sha(0x10000 + 10_000)]: Array.from({ length: BITBUCKET_COVERED_CHAIN_MAX }, (_, i) => BITBUCKET_COVERED_CHAIN_MAX - 1 - i),
    });
    expect(maxSize).toBe(1 + BITBUCKET_COVERED_CHAIN_MAX);
    // The tip disappears: the next head comes back with the rest beneath it, and so on.
    expect(bitbucketReplacementHeads(record!, [sha(0x10000 + 10_000)])).toEqual([sha(0x10000 + 9_999)]);
    await recordBitbucketPushedHeads(db, { projectPath: PATH, repoUuid: UUID, missing: [sha(0x10000 + 10_000)] });
    const after = await readBitbucketRefHeads(db, PATH, UUID);
    expect(after?.heads).toEqual([sha(0x10000 + 9_999)]);
    expect(after?.covered[sha(0x10000 + 9_999)]).toHaveLength(BITBUCKET_COVERED_CHAIN_MAX - 1);
    expect(after?.covered[sha(0x10000 + 9_999)]?.[0]).toBe(sha(0x10000 + 9_998));
  });

  it('RED control: a merge tip keeps each side\'s own history; when it and then one side are collected, that side\'s history is still excluded', () => {
    // A covers a1..a40 (bounded to 32); B covers b1..b5; T (a merge) then covers A and B.
    type State = Parameters<typeof applyBitbucketHeadChanges>[0];
    let state: State = { heads: [sha(0xa00), sha(0xb00)], covered: {}, covered_sizes: {} };
    for (let i = 1; i <= 40; i += 1) state = applyBitbucketHeadChanges(state, { tip: sha(0xa00 + i), ancestors: [sha(0xa00 + i - 1)] })!;
    for (let i = 1; i <= 5; i += 1) state = applyBitbucketHeadChanges(state, { tip: sha(0xb00 + i), ancestors: [sha(0xb00 + i - 1)] })!;
    expect(state.heads).toEqual([sha(0xa00 + 40), sha(0xb05)]);
    state = applyBitbucketHeadChanges(state, { tip: sha(0xc00), ancestors: [sha(0xa00 + 40), sha(0xb05)] })!;
    expect(state.heads).toEqual([sha(0xc00)]);
    // Both sides, each with its own history, each bounded.
    expect(state.covered[sha(0xc00)]).toHaveLength(BITBUCKET_COVERED_CHAIN_MAX + 6);
    expect(bitbucketRecordSize(state)).toBe(1 + BITBUCKET_COVERED_CHAIN_MAX + 6);
    // T is collected: both heads it covered directly return, each with its own history.
    const back = applyBitbucketHeadChanges(state, { missing: [sha(0xc00)] })!;
    expect(back.heads).toEqual([sha(0xa00 + 40), sha(0xb05)].sort());
    expect(back.covered[sha(0xb05)]).toEqual([sha(0xb04), sha(0xb03), sha(0xb02), sha(0xb01), sha(0xb00)]);
    expect(back.covered[sha(0xa00 + 40)]?.[0]).toBe(sha(0xa00 + 39));
    // Then B is collected too: B's history comes back, not lost under A.
    expect(bitbucketReplacementHeads(back, [sha(0xb05)])).toEqual([sha(0xb04)]);
    const after = applyBitbucketHeadChanges(back, { missing: [sha(0xb05)] })!;
    expect(after.heads).toEqual([sha(0xa00 + 40), sha(0xb04)].sort());
    expect(after.covered[sha(0xb04)]).toEqual([sha(0xb03), sha(0xb02), sha(0xb01), sha(0xb00)]);
    // A head gone inside a history: the entries beneath it take its place.
    const both = applyBitbucketHeadChanges(state, { missing: [sha(0xc00), sha(0xb05)] })!;
    expect(both.heads).toEqual([sha(0xa00 + 40), sha(0xb04)].sort());
  });

  it('a tip covering more heads than a list keeps leaves the excess in the frontier (nothing let go)', () => {
    const many = Array.from({ length: BITBUCKET_COVERED_CHAIN_MAX + 5 }, (_, i) => sha(0xd00 + i));
    const state = applyBitbucketHeadChanges({ heads: many, covered: {}, covered_sizes: {} }, { tip: sha(0xdff), ancestors: many })!;
    expect(state.heads).toHaveLength(1 + 5);
    expect(state.covered[sha(0xdff)]).toHaveLength(BITBUCKET_COVERED_CHAIN_MAX);
    expect(new Set([...state.heads, ...state.covered[sha(0xdff)]])).toEqual(new Set([...many, sha(0xdff)]));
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
