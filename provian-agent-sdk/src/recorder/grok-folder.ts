/** Grok Build's two indexes belong to the app. Read only the entry for the chat just seen. */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { withReadOnlyDb } from '../observer/plugins/transcript/record-store';

type ObjectValue = Record<string, unknown>;
const object = (v: unknown): v is ObjectValue => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_BYTES = 256 * 1024;

function entry(db: string, sql: string, id: string): ObjectValue | undefined {
  const row = withReadOnlyDb(db, h => h.prepare(sql).all(id)[0]);
  if (!object(row)) return;
  const v = row.value;
  if (!(typeof v === 'string' || v instanceof Uint8Array) || v.length > MAX_BYTES) return;
  const parsed: unknown = JSON.parse(typeof v === 'string' ? v : Buffer.from(v).toString('utf8'));
  return object(parsed) ? parsed : undefined;
}

function local(value: unknown): string | null {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) || value.includes('\0')) return null;
  return value;
}

function folderUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !/^file:\/\//i.test(value)) return null;
  const uri = new URL(value);
  return uri.hostname || uri.search || uri.hash ? null : local(fileURLToPath(uri));
}

/** Undefined means the index may still be catching up. Null means no single local folder. */
export function desktopFolder(db: string, composer: string): string | null | undefined {
  try {
    const header = entry(db, 'SELECT value FROM composerHeaders WHERE composerId = ? LIMIT 1', composer);
    if (!header) return;
    const workspace = header.workspaceIdentifier ?? {};
    if (!object(workspace) || workspace.id === 'empty-window' || 'configPath' in workspace || 'folders' in workspace) return null;
    if ('uri' in workspace) {
      const uri = workspace.uri;
      if (!object(uri) || uri.scheme !== 'file' || uri.authority) return null;
      const external = folderUrl(uri.external);
      if (uri.external !== undefined && !external) return null;
      return local(uri.fsPath) ?? external ?? local(uri.path);
    }
    // Older headers have only an id. Never interpret an id as a path.
    let id = workspace.id;
    if (id === undefined) {
      const row = withReadOnlyDb(db, h => h.prepare('SELECT workspaceId FROM composerHeaders WHERE composerId = ? LIMIT 1').all(composer)[0]);
      if (object(row)) id = row.workspaceId;
    }
    if (typeof id !== 'string') return;
    if (id === 'empty-window' || !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) return null;
    const file = path.join(path.dirname(path.dirname(db)), 'workspaceStorage', id, 'workspace.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const meta: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return object(meta) && !('workspace' in meta) ? folderUrl(meta.folder) : null;
  } catch { return undefined; }
}

export function agentHostFolder(sessionDb: string, composer: string): string | null | undefined {
  try {
    const db = path.resolve(path.dirname(sessionDb), '..', '..', 'data.sqlite');
    const config = entry(db, 'SELECT value FROM ItemTable WHERE key = ? LIMIT 1', 'agentHostDaemon:execConfig:' + composer);
    if (!config) return;
    const paths = config.workspacePaths;
    return Array.isArray(paths) && paths.length === 1 ? local(paths[0]) : null;
  } catch { return undefined; }
}
