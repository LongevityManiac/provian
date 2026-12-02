/**
 * A program that cold-archives old sessions (OpenClaw: `session_transcript_cold_archives`) empties
 * the archived rows in place. The row under the lane's cursor then changes, the lane replays the
 * session from 0, meets a row with no record, and flags the program's format as broken, which a
 * re-description cannot fix because configure meets the same row. A description that names the
 * archive makes every row the archive covers history: never read, never minted, never a parse
 * failure. Rows after the archive still mint once, and damage after the archive still flags.
 *
 * RED controls: the same store without the archive in the description flags the program and
 * configure refuses it (this is the live notice); an archive named in the description but absent
 * from the store reads as before; a partly named archive is refused.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { configureProgram, parseProgramDescription, ProgramWitnessRegistry, type SessionDescription } from './program-witness';
import { sqliteAvailability } from './plugins/transcript/record-store';
import { TranscriptPlugin } from './plugins/transcript/TranscriptPlugin';
import type { ProvianObserver } from './ProvianObserver';
import { liveAt } from './described-lane.test-support';

const stamp = 1792800000000;
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
const observer = { log: () => {}, observerDeviceWitness: () => ({ type: 'observer_device', identity: 'device', attestation_tier: 'software' }) } as unknown as ProvianObserver;
const rules: SessionDescription['rules'] = [
  { kind: 'user_prompt', where: [{ path: 'kind', equals: 'prompt' }] },
  { kind: 'tool_call', where: [{ path: 'kind', equals: 'call' }], name: 'name', id: 'id' },
  { kind: 'turn_end', where: [{ path: 'kind', equals: 'final' }] },
];
const ARCHIVE = { archiveTable: 'cold_archives', archiveSessionColumn: 'session_id', archiveLastSeqColumn: 'last_seq' };
const spec = (root: string, archive: boolean): SessionDescription => ({
  root, maxDepth: 0, fileNames: ['agent.sqlite'], timestamp: 'timestamp', atomicResponses: false, rules,
  sqlite: { table: 'events', jsonColumn: 'event_json', seqColumn: 'seq', sessionColumn: 'session_id', createdAtColumn: 'created_at', ...(archive ? ARCHIVE : {}) },
});
const program = (session: SessionDescription) => ({ program: 'demo', processNames: ['demo'], lane: 'transcript' as const, session });

type Db = { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void };
function store(withArchiveTable = true): { h: string; root: string; registryFile: string; file: string; db: Db } {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-archive-'));
  homes.push(h);
  const root = path.join(h, 'agents');
  fs.mkdirSync(root);
  const file = path.join(root, 'agent.sqlite');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => Db };
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER)');
  if (withArchiveTable) db.exec('CREATE TABLE cold_archives (session_id TEXT, last_seq INTEGER, archived_at INTEGER)');
  return { h, root, registryFile: path.join(h, '.provian', 'program-witnesses.json'), file, db };
}
const put = (db: Db, session: string, seq: number, record: unknown): void => {
  db.prepare('INSERT INTO events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)').run(session, seq, JSON.stringify(record), stamp + seq);
};
/** One complete tool-calling turn at seq..seq+2. */
const turn = (db: Db, session: string, seq: number, at: number): void => {
  put(db, session, seq, { kind: 'prompt', timestamp: at });
  put(db, session, seq + 1, { kind: 'call', id: `${session}-${seq}`, name: 'Read', timestamp: at });
  put(db, session, seq + 2, { kind: 'final', timestamp: at });
};
/** What the program does when it archives a session: empty the rows in place and list the archive. */
const archive = (db: Db, session: string, lastSeq: number, listed = true): void => {
  db.prepare('UPDATE events SET event_json = NULL WHERE session_id = ? AND seq <= ?').run(session, lastSeq);
  if (listed) db.prepare('INSERT INTO cold_archives (session_id, last_seq, archived_at) VALUES (?, ?, ?)').run(session, lastSeq, stamp);
};
async function pass(h: string, registryFile: string, now: number): Promise<{ pes: number; broken: string[] }> {
  const p = new TranscriptPlugin({ home: h, registry: new ProgramWitnessRegistry(registryFile), now: () => now, ...liveAt(now, 'demo') });
  await p.init(observer);
  await p.start();
  // The observer acknowledges each drained PE once it is persisted; an unacknowledged one is re-queued.
  const drained = p.drainPEs();
  for (const pe of drained) p.onCommitted(pe, 'submitted');
  const out = { pes: drained.length, broken: p.captureHealth().formatBrokenPrograms };
  await p.stop();
  return out;
}
const notice = (h: string): unknown => { try { return JSON.parse(fs.readFileSync(path.join(h, '.provian', 'witness-action-required.json'), 'utf8')); } catch { return null; } };

describe.skipIf(!sqliteAvailability().available)('a described cold archive is history', () => {
  it('RED: without the archive in the description, an archived session flags the program and configure refuses it', async () => {
    const s = store();
    turn(s.db, 'old', 1, stamp - 10);
    configureProgram(program(spec(s.root, false)), s.registryFile, stamp);
    turn(s.db, 'old', 4, stamp + 100);
    expect((await pass(s.h, s.registryFile, stamp + 1000)).pes).toBe(1);
    archive(s.db, 'old', 6);
    turn(s.db, 'live', 1, stamp + 200);
    const r = await pass(s.h, s.registryFile, stamp + 2000);
    expect(r.broken).toEqual(['demo']);
    expect(notice(s.h)).toMatchObject({ programs: ['demo'] });
    expect(() => configureProgram(program(spec(s.root, false)), s.registryFile, stamp + 3000)).toThrow(/record at seq 1 of agent\.sqlite \(matches_no_rule/);
  });

  it('re-describing with the archive clears the flag; archived rows never mint again and later work mints once', async () => {
    const s = store();
    turn(s.db, 'old', 1, stamp - 10);
    configureProgram(program(spec(s.root, false)), s.registryFile, stamp);
    turn(s.db, 'old', 4, stamp + 100);
    expect((await pass(s.h, s.registryFile, stamp + 1000)).pes).toBe(1);
    archive(s.db, 'old', 6);
    turn(s.db, 'live', 1, stamp + 200);
    // A live session mints while the archived one holds the flag (as on the live agent).
    expect(await pass(s.h, s.registryFile, stamp + 2000)).toEqual({ pes: 1, broken: ['demo'] });
    // The re-description configure now accepts: the archived rows are not among the records it checks.
    expect(configureProgram(program(spec(s.root, true)), s.registryFile, stamp + 3000).calls).toBeGreaterThan(0);
    const healed = await pass(s.h, s.registryFile, stamp + 4000);
    expect(healed.broken).toEqual([]);
    // Nothing mints again: not the archived turn, not the live one.
    expect(healed.pes).toBe(0);
    expect(notice(s.h)).toEqual({ programs: [] });
    // Work after the archive in the archived session, and in the live one, mints once each.
    turn(s.db, 'old', 7, stamp + 5000);
    turn(s.db, 'live', 4, stamp + 5000);
    expect(await pass(s.h, s.registryFile, stamp + 6000)).toEqual({ pes: 2, broken: [] });
    expect(await pass(s.h, s.registryFile, stamp + 7000)).toEqual({ pes: 0, broken: [] });
  });

  it('a session archived twice is history through its highest archive (RED: the lower one leaves emptied rows to flag)', async () => {
    const s = store();
    turn(s.db, 'old', 1, stamp - 10);
    configureProgram(program(spec(s.root, true)), s.registryFile, stamp);
    turn(s.db, 'old', 4, stamp + 100);
    expect((await pass(s.h, s.registryFile, stamp + 1000)).pes).toBe(1);
    // Listed 3, 6, 2: the first, the last and the lowest archive all stop short of the highest.
    archive(s.db, 'old', 3);
    archive(s.db, 'old', 6);
    archive(s.db, 'old', 2);
    turn(s.db, 'old', 7, stamp + 2000);
    expect(await pass(s.h, s.registryFile, stamp + 3000)).toEqual({ pes: 1, broken: [] });
  });

  it('a session the program restores and resumes mints only its new work: the restored history never mints again', async () => {
    const s = store();
    turn(s.db, 'old', 1, stamp - 10);
    configureProgram(program(spec(s.root, true)), s.registryFile, stamp);
    turn(s.db, 'old', 4, stamp + 100);
    expect((await pass(s.h, s.registryFile, stamp + 1000)).pes).toBe(1);
    archive(s.db, 'old', 6);
    expect(await pass(s.h, s.registryFile, stamp + 2000)).toEqual({ pes: 0, broken: [] });
    // Restoring puts the original events back in their rows and drops the archive; the session then resumes.
    s.db.prepare('DELETE FROM events WHERE session_id = ? AND seq <= 6').run('old');
    turn(s.db, 'old', 1, stamp - 10);
    turn(s.db, 'old', 4, stamp + 100);
    s.db.prepare('DELETE FROM cold_archives WHERE session_id = ?').run('old');
    turn(s.db, 'old', 7, stamp + 3000);
    expect(await pass(s.h, s.registryFile, stamp + 4000)).toEqual({ pes: 1, broken: [] });
    expect(await pass(s.h, s.registryFile, stamp + 5000)).toEqual({ pes: 0, broken: [] });
  });

  it('an emptied row after the archive still flags: the archive hides only what it covers', async () => {
    const s = store();
    turn(s.db, 'old', 1, stamp - 10);
    configureProgram(program(spec(s.root, true)), s.registryFile, stamp);
    turn(s.db, 'old', 4, stamp + 100);
    expect((await pass(s.h, s.registryFile, stamp + 1000)).pes).toBe(1);
    archive(s.db, 'old', 3);
    // Rows 4..6 were read; emptying row 6 without listing it is damage the archive does not cover.
    s.db.prepare('UPDATE events SET event_json = NULL WHERE session_id = ? AND seq = 6').run('old');
    expect((await pass(s.h, s.registryFile, stamp + 2000)).broken).toEqual(['demo']);
  });

  it('RED: an archive named in the description but absent from the store reads every row as before', async () => {
    const s = store(false);
    turn(s.db, 'old', 1, stamp - 10);
    configureProgram(program(spec(s.root, true)), s.registryFile, stamp);
    turn(s.db, 'old', 4, stamp + 100);
    expect((await pass(s.h, s.registryFile, stamp + 1000)).pes).toBe(1);
    archive(s.db, 'old', 6, false);
    expect((await pass(s.h, s.registryFile, stamp + 2000)).broken).toEqual(['demo']);
  });

  it('RED: a partly named archive is refused', () => {
    for (const drop of Object.keys(ARCHIVE)) {
      const sqlite = { ...spec('/tmp', true).sqlite!, [drop]: undefined };
      expect(() => parseProgramDescription(program({ ...spec('/tmp', true), sqlite }))).toThrow(/cold archive needs archiveTable, archiveSessionColumn and archiveLastSeqColumn/);
    }
    expect(() => parseProgramDescription(program(spec('/tmp', true)))).not.toThrow();
  });
});
