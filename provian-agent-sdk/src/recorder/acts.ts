/**
 * Which Provenance Envelopes belong to which project. While proof is on, each act recorded for work in
 * an assigned folder adds a line `{ pe_id, project_ref, at_ms }` to an append-only file a month under
 * `~/.provian/recorder/acts`. The project was decided when the work was read, so a folder assigned or
 * moved later changes nothing here. These lines are for the person's own receipts: they are not in the
 * envelope and are sent to no one.
 */
import fs from 'fs';
import path from 'path';
import { linesFrom } from './activity-ledger';
import { appendLines, monthOf, recorderDir } from './home';

export interface ProjectAct { readonly pe_id: string; readonly project_ref: string; readonly at_ms: number }

const actsDir = (dir: string): string => path.join(dir, 'acts');

export function noteProjectActs(peId: string, projectRefs: readonly string[], atMs: number, dir: string = recorderDir()): void {
  if (!projectRefs.length) return;
  fs.mkdirSync(actsDir(dir), { recursive: true, mode: 0o700 });
  appendLines(path.join(actsDir(dir), `${monthOf(atMs)}.jsonl`), projectRefs.map((project_ref) => JSON.stringify({ pe_id: peId, project_ref, at_ms: atMs } satisfies ProjectAct)));
}

/** The ids of a project's envelopes between two moments (both included), oldest file first, each once. */
export function projectActs(input: { projectRef: string; fromMs?: number; toMs?: number }, dir: string = recorderDir()): string[] {
  const from = input.fromMs ?? 0, to = input.toMs ?? Number.MAX_SAFE_INTEGER;
  let months: string[] = [];
  try { months = fs.readdirSync(actsDir(dir)).filter((n) => /^\d{4}-\d{2}\.jsonl$/.test(n)).sort(); } catch { return []; }
  const ids = new Set<string>();
  for (const name of months) {
    const month = name.slice(0, 7);
    if (month < monthOf(from) || (input.toMs !== undefined && month > monthOf(to))) continue;
    for (const { text } of linesFrom(path.join(actsDir(dir), name), 0)) {
      try {
        const a = JSON.parse(text) as ProjectAct;
        if (a.project_ref === input.projectRef && typeof a.pe_id === 'string' && a.at_ms >= from && a.at_ms <= to) ids.add(a.pe_id);
      } catch { /* a line cut short by a crash */ }
    }
  }
  return [...ids];
}
