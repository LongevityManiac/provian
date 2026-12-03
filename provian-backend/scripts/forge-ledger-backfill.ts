/**
 * One-time, idempotent: seed the per-commit forge ledger (`forge_commit_witnesses_v1`)
 * from every forge commit witness that MINTED (sealed eligible, or minted), so a commit
 * a forge already minted can never be witnessed again once its act key expires:
 *   - metered forge acts (`meter_act_keys_v1`);
 *   - pre-meter forge envelopes (`provenance_envelopes`, by their `pe_history` row);
 *   - GitLab/Bitbucket PEs held at intake and confirmed later (`forge_commit_confirmations_v1`).
 * Refused, held and non-minting witnesses are never seeded. Device-lane acts are not
 * seeded (the cross-actor check reads them live while their keys last). Exit 2 means a
 * real conflict: two different PEs minted the same commit (listed, never resolved).
 *
 *   npx tsx scripts/forge-ledger-backfill.ts            # dry run (default)
 *   npx tsx scripts/forge-ledger-backfill.ts --apply    # write
 */
import { execFileSync } from 'child_process';
import { scriptDb } from './lib/script-db';
import { backfillForgeCommitLedger } from '../src/core/witnesses/forge-backfills';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  process.env.RELAY_SIGNING_KEY ??= execFileSync('gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=relay-signing-key', '--project=provian-ai'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const db = scriptDb();
  const result = await backfillForgeCommitLedger(db, { apply });
  console.log(JSON.stringify({ schema: 'provian.forge-ledger-backfill.v1', apply, ...result }, null, 2));
  if (result.conflicts.length > 0) process.exitCode = 2;
  await db.terminate();
}

void main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'forge ledger backfill failed');
  process.exitCode = 1;
});
