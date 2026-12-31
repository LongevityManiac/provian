/**
 * When this computer started making Provenance Envelopes. Everything recorded is recorded, not proven;
 * this only says from when the person's proof runs beside it, so nothing earlier can be shown as proven.
 *
 * `proof.jsonl` is append-only: a line when proof starts, and a line when it stops.
 */
import fs from 'fs';
import path from 'path';
import { appendLines, recorderConfigured } from './home';

const fileIn = (dir: string): string => path.join(dir, 'proof.jsonl');

/** The start of the stretch still running, or null while no proof is made here. */
export function proofSince(dir: string): number | null {
  let since: number | null = null;
  let text = '';
  try { text = fs.readFileSync(fileIn(dir), 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    try {
      const l = JSON.parse(line) as { on?: unknown; at?: unknown };
      if (l.on === true && typeof l.at === 'number') since ??= l.at; else if (l.on === false) since = null;
    } catch { /* a line cut short by a crash */ }
  }
  return since;
}

/** Called when the observer starts recording, with this computer registered or not. */
export function noteProof(on: boolean, dir: string, now: number = Date.now()): void {
  if (!recorderConfigured(dir) || (proofSince(dir) !== null) === on) return;
  appendLines(fileIn(dir), [JSON.stringify({ at: now, on })]);
}
