import { readFileSync } from 'node:fs';
import { scriptDb } from './lib/script-db';
import { backfillAgentEarnings, EarningsRefusal } from '../src/core/agent-wallet/agent-earnings-paid';

let phase = 'members_file';
async function main(): Promise<void> {
  const args = process.argv.slice(2), index = args.indexOf('--members');
  const backup = index < 0 ? [] : JSON.parse(readFileSync(args[index + 1], 'utf8'));
  phase = 'store_access';
  console.log(JSON.stringify(await backfillAgentEarnings(scriptDb(), args.includes('--apply'), backup)));
}
main().catch(error => {
  // Never echo the exception. Store and parser errors may contain private data.
  const counts = error instanceof EarningsRefusal ? error.counts : { [phase]: 1 };
  console.error(JSON.stringify({ refused: true, counts }));
  process.exitCode = 1;
});
