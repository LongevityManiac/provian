/**
 * The tool calls already offered to the apps that see actions, by a hash of the id the model's provider
 * gave each. A session that is forked holds its parent's calls again, days later or after a restart.
 * Two files are kept, each up to 1 MB, and the older one is dropped when the newer is full.
 */
import fs from 'fs';
import path from 'path';
import { linesFrom, rowId } from './activity-ledger';
import { appendLines } from './home';

const FILE_BYTES = 1024 * 1024;

export class SeenCalls {
  private readonly file: string;
  private ids = new Set<string>();
  private older = new Set<string>();
  private unsaved: string[] = [];

  constructor(dir: string) {
    this.file = path.join(dir, 'calls.txt');
    for (const { text } of linesFrom(`${this.file}.old`, 0)) this.older.add(text);
    for (const { text } of linesFrom(this.file, 0)) this.ids.add(text);
  }

  /** False when the call was offered before. */
  add(callId: string): boolean {
    const id = rowId('call', callId);
    if (this.ids.has(id) || this.older.has(id)) return false;
    this.ids.add(id); this.unsaved.push(id);
    return true;
  }

  save(): void {
    if (!this.unsaved.length) return;
    appendLines(this.file, this.unsaved); this.unsaved = [];
    if (fs.statSync(this.file).size < FILE_BYTES) return;
    fs.renameSync(this.file, `${this.file}.old`);
    this.older = this.ids; this.ids = new Set();
  }
}
