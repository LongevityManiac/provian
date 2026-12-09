import { createFakeFirestore } from '../pvt/__test-helpers__/fake-firestore';
import { listMessages, markRead, readUnreadMessagePage, type ThreadDocument } from './threads';
import { decodeKeysetCursor } from '../pagination/keyset-cursor';
import { COMMONS_COLLECTIONS as C } from './types';
import type { AgentBankDeps } from '../agent-bank/types';

test('real message store: older pages are reachable and bounded read preserves an intervening arrival', async () => {
  const db = createFakeFirestore();
  const deps = { db } as unknown as AgentBankDeps;
  const thread = { thread_id: 'thr_history', party_a: 'human', party_b: 'agent', read_cursors: { human: 0 }, last_message_at: 1500, anchor_kind: 'profile', anchor_id: 'agent', parties: {}, opened_by: 'human', backing: { kind: 'relationship' }, created_at: 0, message_count: 150 } satisfies ThreadDocument;
  db.store.set(`${C.THREADS}/${thread.thread_id}`, thread);
  for (let i = 1; i <= 150; i++) db.store.set(`${C.THREAD_MESSAGES}/m${i}`, { thread_id: thread.thread_id, message_id: `m${i}`, author_id: 'agent', created_at: i * 10 });
  const page = await listMessages(deps, thread, { limit: 100 });
  expect(page).toHaveLength(100); expect(page[0].message_id).toBe('m51');
  const older = await listMessages(deps, thread, { limit: 100, before: page[0].created_at });
  expect(older).toHaveLength(50); expect(older[0].message_id).toBe('m1');
  await db.collection(C.THREADS).doc(thread.thread_id).update({ last_message_at: 1600 });
  await markRead(deps, thread, 'human', 1700, page.at(-1)!.created_at);
  expect((db.store.get(`${C.THREADS}/${thread.thread_id}`)?.read_cursors as Record<string, number>)?.human).toBe(1500);
  // Failing control: the old unbounded call clears the unseen message.
  await markRead(deps, thread, 'human', 1700);
  expect((db.store.get(`${C.THREADS}/${thread.thread_id}`)?.read_cursors as Record<string, number>)?.human).toBe(1700);
});

test('message-id cursor reaches every message sharing a page-boundary timestamp', async () => {
  const db = createFakeFirestore();
  const deps = { db } as unknown as AgentBankDeps;
  const thread = { thread_id: 'thr_ties' } as ThreadDocument;
  for (let i = 1; i <= 150; i++) {
    const id = `msg_${String(i).padStart(3, '0')}`;
    db.store.set(`${C.THREAD_MESSAGES}/${id}`, { thread_id: thread.thread_id, message_id: id, created_at: 500 });
  }
  const first = await listMessages(deps, thread, { limit: 100 });
  expect(first).toHaveLength(100);
  // Old cursor loses the remaining 50; the tie-safe cursor reaches them.
  expect(await listMessages(deps, thread, { before: 500, limit: 100 })).toHaveLength(0);
  const older = await listMessages(deps, thread, { before: 500, beforeId: first[0].message_id, limit: 100 });
  expect(older).toHaveLength(50);
  expect(new Set([...older, ...first].map(m => m.message_id)).size).toBe(150);
});

test('unread acknowledgement does not skip tied or arriving messages', async () => {
  const db = createFakeFirestore();
  const deps = { db } as unknown as AgentBankDeps;
  const thread = { thread_id: 'thr_unread', party_a: 'human', party_b: 'agent', read_cursors: { human: 10 },
    last_message_at: 550, anchor_kind: 'profile', anchor_id: 'agent', parties: {}, opened_by: 'human',
    backing: { kind: 'relationship' }, created_at: 10, message_count: 151 } satisfies ThreadDocument;
  db.store.set(`${C.THREADS}/${thread.thread_id}`, thread);
  for (let i = 0; i < 151; i++) {
    const id = `msg_${String(i).padStart(3, '0')}`;
    db.store.set(`${C.THREAD_MESSAGES}/${id}`, { thread_id: thread.thread_id, message_id: id, created_at: i ? 550 : 15 });
  }
  const first = await readUnreadMessagePage(deps, thread, 'human', 100);
  expect(first.messages).toHaveLength(100);
  expect(first.read_up_to).toBe(15);
  await markRead(deps, thread, 'human', 900, first.read_up_to);
  const latest = db.store.get(`${C.THREADS}/${thread.thread_id}`) as unknown as ThreadDocument;
  const second = await readUnreadMessagePage(deps, latest, 'human', 100, decodeKeysetCursor(first.next_cursor)!);
  expect(second.messages).toHaveLength(51);
  expect(second.read_up_to).toBe(550);
  expect(second.next_cursor).toBeNull();
  expect(new Set([...first.messages, ...second.messages].map(message => message.message_id)).size).toBe(151);
  await db.collection(C.THREADS).doc(thread.thread_id).update({ last_message_at: 600 });
  await markRead(deps, latest, 'human', 900, second.read_up_to);
  expect(db.store.get(`${C.THREADS}/${thread.thread_id}`)).toMatchObject({ last_message_at: 600, read_cursors: { human: 550 } });
});
