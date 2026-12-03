/**
 * One-time: give every act key the top-level commit_sha its row names, so a forge push's
 * cross-witness lookup is an indexed query. Dry run by default; `--apply` writes.
 *
 *   FIRESTORE_DATABASE_ID=relay npx ts-node scripts/act-key-commit-sha-backfill.ts [--apply]
 */
import { execFileSync } from 'child_process';
import { scriptDb } from './lib/script-db';
import { backfillActKeyCommitSha } from '../src/core/meter/act-key-commit-sha-backfill';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  process.env.RELAY_SIGNING_KEY ??= execFileSync('gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=relay-signing-key', '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const db = scriptDb();
  const result = await backfillActKeyCommitSha(db, { apply });
  console.log(JSON.stringify({ schema: 'provian.act-key-commit-sha-backfill.v1', apply, ...result }, null, 2));
  if (result.mismatched.length > 0) process.exitCode = 2;
  await db.terminate();
}

void main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'act key commit backfill failed');
  process.exitCode = 1;
});
