import { createFakeFirestore, type FakeFirestore } from './__test-helpers__/fake-firestore';
import {
  ACTOR_STATS_COLLECTION, applyActorStatsBump, coerceActorStats, emptyActorStats, serializeActorStats, withInboundPayer,
} from './actor-stats';
import { recountRepeatPayers } from './actor-stats-recount';

const path = ACTOR_STATS_COLLECTION + '/a';
const legacy = {
  schema_version: 'actor-stats/v2', payers: { same: 2, old: 2, single: 1, both: 2 },
  days: { '2026-12-01': '{"py":{"same":2,"both":1}}', '2026-12-02': '{"py":{"both":1}}' },
  untouched: { extra: true }, updated_at_ms: 123,
};
const run = (db: FakeFirestore, execute?: boolean) =>
  recountRepeatPayers(db as unknown as Parameters<typeof recountRepeatPayers>[0], execute);

it('previews counts, writes only missing payer_days once and reports unknowns on rerun', async () => {
  const db = createFakeFirestore();
  db.store.set(path, legacy);
  db.store.set(ACTOR_STATS_COLLECTION + '/b', serializeActorStats(emptyActorStats('b')));
  db.store.set(ACTOR_STATS_COLLECTION + '/c', { ...legacy, payer_days: { old: 'repeat' } });
  const counts = {
    documents: 3, with_payers: 2, written: 0, already_recounted: 1,
    repeat_payers_before: 6, repeat_payers_after: 3, unresolved: 1,
  };
  expect(await run(db)).toEqual(counts);
  expect(db.store.get(path)).toEqual(legacy);
  expect(db.ops.filter(op => op.startsWith('txn.'))).toEqual([]);
  expect(await run(db, true)).toEqual({ ...counts, written: 1 });
  expect(db.store.get(path)).toEqual({ ...legacy, payer_days: { same: '2026-12-01', both: 'repeat' } });
  expect(await run(db, true)).toEqual({ ...counts, already_recounted: 2 });
  expect(db.ops.filter(op => op.startsWith('txn.'))).toEqual(['txn.update:' + path]);
});

it.each([true, false])('re-reads a competing bump on retry (writer stores days: %s)', async storesDays => {
  const now = Date.UTC(2026, 11, 3);
  const live = applyActorStatsBump(coerceActorStats('a', legacy), {
    actorId: 'a', actionType: 'receive', family: 'financial', witnessClass: 'chain_witnessed',
    timestampMs: now, attestationTier: 'software', witnessObservedTokens: null, bodyDeclaredTokens: null,
    independentOriginCount: 0, approvalsCited: 0, composition: withInboundPayer(null, 'same'),
  }, now);
  const competing = serializeActorStats(live);
  if (!storesDays) delete competing.payer_days;
  const db = createFakeFirestore({ retryFirstTxn: { beforeRetry: store => store.set(path, competing) } });
  db.store.set(path, legacy);
  expect(await run(db, true)).toEqual({
    documents: 1, with_payers: 1, written: storesDays ? 0 : 1, already_recounted: storesDays ? 1 : 0,
    repeat_payers_before: 3, repeat_payers_after: 2, unresolved: 1,
  });
  expect(db.store.get(path)).toEqual(serializeActorStats(live));
  expect(db.ops.filter(op => op.startsWith('txn.'))).toEqual(storesDays ? [] : ['txn.update:' + path]);
});
