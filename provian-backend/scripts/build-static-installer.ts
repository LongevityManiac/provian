/**
 * Write the canonical installer into the website: provian-website/public/install.sh and
 * install.ps1, which the website serves at https://provian.ai/install.sh and /install.ps1.
 *
 *   npx tsx scripts/build-static-installer.ts           # write both files
 *   npx tsx scripts/build-static-installer.ts --check   # exit 1 when a committed file differs
 *
 * The files are generated from src/core/static-installer.ts, never edited by hand;
 * src/core/static-installer.test.ts refuses a committed copy that differs from the builder.
 */
import * as fs from 'fs';
import * as path from 'path';
import { STATIC_INSTALLER_OUTPUTS } from '../src/core/static-installer';

function main(): void {
  const check = process.argv.includes('--check');
  const repoRoot = path.resolve(__dirname, '../..');
  let stale = 0;
  for (const { repoPath, build } of STATIC_INSTALLER_OUTPUTS) {
    const file = path.join(repoRoot, repoPath);
    const want = build();
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (have === want) {
      console.log(`current: ${repoPath}`);
      continue;
    }
    if (check) {
      console.error(`stale: ${repoPath} (run: npx tsx scripts/build-static-installer.ts)`);
      stale += 1;
      continue;
    }
    fs.writeFileSync(file, want, { mode: 0o644 });
    console.log(`wrote: ${repoPath}`);
  }
  if (stale > 0) process.exit(1);
}

main();
