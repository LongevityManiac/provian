/**
 * On a Node.js with no `node:sqlite`, a tool that keeps its sessions in a database can't be read, and the
 * status says so. Its session files beside the database don't hide that.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderSessionPlugin } from '../observer/plugins/transcript/ProviderSessionPlugin';
import { ActivityLedger } from './activity-ledger';
import { recorderSources } from './heartbeat';
import { ProjectStore } from './projects';
import { SessionActivity } from './session-activity';

vi.mock('../observer/plugins/transcript/record-store', async (original) => ({
  ...(await original<typeof import('../observer/plugins/transcript/record-store')>()), sqliteAvailability: () => ({ available: false, reason: 'no node:sqlite here' }),
}));

let home: string, dir: string;
beforeEach(() => { home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'provian-no-sqlite-'))); dir = path.join(home, '.provian', 'recorder'); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

/** Where the desktop app keeps its chats: one table, and a file for each chat of its agent host. */
const STORES: ReadonlyArray<readonly [string, () => string]> = [
  ['the chat table', () => path.join(home, 'app', 'state.vscdb')],
  ['an agent host chat', () => path.join(home, '.grok', 'agent-host-daemon', 'sessions', 'c1', 'session.sqlite')],
];
const put = (file: string, text = 'x'): string => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
async function look(): Promise<{ on: boolean; sources: ReturnType<typeof recorderSources>['sources'] }> {
  const activity = new SessionActivity({ ledger: new ActivityLedger(dir), projects: new ProjectStore(dir), enabled: () => true });
  const lane = new ProviderSessionPlugin({ home, tableStores: () => [path.join(home, 'app', 'state.vscdb')], processes: () => [], recordOnly: true, statePath: path.join(dir, 'session-state.json'), activity, log: () => undefined });
  await lane.start(); await lane.stop();
  return { on: activity.recording().on, sources: recorderSources(dir, Date.now()).sources };
}

describe.each(STORES)('%s', (_what, store) => {
  it('alone: the tool is not covered and nothing is being recorded', async () => {
    put(store());
    expect(await look()).toEqual({ on: false, sources: [{ tool: 'grok-build', covered: false }] });
  });
  it('beside session files that are read: the tool is still not covered', async () => {
    put(store());
    put(path.join(home, '.cursor', 'projects', 'x', 's.jsonl'), '{"a":1}\n');
    expect(await look()).toEqual({ on: true, sources: [{ tool: 'grok-build', covered: false }] });
  });
  it('left untouched longer than a session is read: nothing is missed', async () => {
    const old = Date.now() / 1000 - 40 * 24 * 60 * 60;
    fs.utimesSync(put(store()), old, old);
    expect(await look()).toEqual({ on: true, sources: [] });
  });
});
