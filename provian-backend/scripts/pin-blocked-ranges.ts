/**
 * Adds every range the given DB-IP databases (default: the bundled one) place in a blocked
 * jurisdiction to data/jurisdiction/blocked-ranges.json. Existing pins are never changed or
 * removed. Run after a monthly database refresh and commit the file:
 *   node scripts/bundle-jurisdiction-data.mjs && npx ts-node scripts/pin-blocked-ranges.ts
 */
import fs from 'fs';
import { BLOCKED_PINS_PATH } from '../src/core/jurisdiction/blocked-pins';
import { pinDatabases, readPinFile } from '../src/core/jurisdiction/blocked-pins-audit';
import { GEO_DATABASE_PATH } from '../src/core/jurisdiction/country';

const databases = process.argv.slice(2);
const before = fs.existsSync(BLOCKED_PINS_PATH) ? readPinFile() : { ranges: [] };
const after = pinDatabases(databases.length ? databases : [GEO_DATABASE_PATH], before);
const lines = after.ranges.map(range => `    ${JSON.stringify(range)}`);
fs.writeFileSync(BLOCKED_PINS_PATH, `{\n  "ranges": [\n${lines.join(',\n')}\n  ]\n}\n`);
console.log(`blocked pins: ${before.ranges.length} -> ${after.ranges.length} ranges`);
