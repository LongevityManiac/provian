/**
 * FIRESTORE_DATABASE_ID=relay npx ts-node scripts/recount-repeat-payers.ts [--execute]
 * Dry run by default. Only aggregate counts leave the private store.
 */
import { execFileSync } from 'child_process';
import { scriptDb } from './lib/script-db';
import { recountRepeatPayers } from '../src/core/pvt/actor-stats-recount';

async function main(): Promise<void> {
  process.env.RELAY_SIGNING_KEY ??= execFileSync('gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=relay-signing-key', '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const db = scriptDb();
  try {
    const counts = await recountRepeatPayers(db, process.argv.includes('--execute'));
    console.log(JSON.stringify(counts));
    if (counts.unresolved > 0) process.exitCode = 2;
  } finally {
    await db.terminate();
  }
}

void main().catch(() => { console.error('Repeat payer recount failed'); process.exitCode = 1; });
