/**
 * One-time, idempotent: a heads snapshot for every registered Bitbucket repository
 * that has none (registered before the relay kept them). Until a repository has a
 * snapshot, its pushes are held, never minted. Run it right before the relay that
 * measures Bitbucket pushes against the snapshot takes traffic, and once more right
 * after (a repository registered in between gets its snapshot then).
 *
 * Read from Bitbucket's API with the install's read token when it has one, anonymously
 * otherwise. A private repository without a read token is listed under `unreadable`;
 * it gets its snapshot when its owner gives a read token in the app.
 *
 *   npx tsx scripts/bitbucket-ref-snapshot-backfill.ts            # dry run (default)
 *   npx tsx scripts/bitbucket-ref-snapshot-backfill.ts --apply    # write
 */
import { execFileSync } from 'child_process';
import { scriptDb } from './lib/script-db';
import { backfillBitbucketRefSnapshots } from '../src/core/witnesses/forge-backfills';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  process.env.RELAY_SIGNING_KEY ??= execFileSync('gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=relay-signing-key', '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const db = scriptDb();
  const result = await backfillBitbucketRefSnapshots(db, { apply });
  console.log(JSON.stringify({ schema: 'provian.bitbucket-ref-snapshot-backfill.v1', apply, ...result }, null, 2));
  await db.terminate();
}

void main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'bitbucket ref snapshot backfill failed');
  process.exitCode = 1;
});
