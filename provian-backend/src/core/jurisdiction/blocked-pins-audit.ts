/**
 * Compares a DB-IP database with the blocked-jurisdiction pins. The image build and the backend
 * suite refuse a database that places a blocked jurisdiction anywhere the pin file does not pin, so
 * every range a bundled release ever blocked is pinned before that release can serve, and a later
 * release can never move it out of the blocked set.
 */
import fs from 'fs';
import { Reader, type CityResponse } from 'maxmind';
import { BLOCKED_PINS_PATH, blockedRangesInDatabase, buildPinIndex, extendPins, formatAddress, unpinned, type PinFile } from './blocked-pins';
import { GEO_DATABASE_PATH, blockedCodeOf, locationOf } from './country';

export type BlockedRange = ReturnType<typeof blockedRangesInDatabase>[number];

export function blockedRangesOf(databasePath: string = GEO_DATABASE_PATH): BlockedRange[] {
  const bytes = fs.readFileSync(databasePath);
  return blockedRangesInDatabase(bytes, new Reader<CityResponse>(bytes), record => blockedCodeOf(locationOf(record)));
}

export function readPinFile(pinPath: string = BLOCKED_PINS_PATH): PinFile {
  return JSON.parse(fs.readFileSync(pinPath, 'utf8')) as PinFile;
}

export function unpinnedBlockedRanges(databasePath: string = GEO_DATABASE_PATH, pins: PinFile = readPinFile()): BlockedRange[] {
  return unpinned(buildPinIndex(pins), blockedRangesOf(databasePath));
}

export function describeRange(range: BlockedRange): string {
  return `${formatAddress(range.family, range.lo)}-${formatAddress(range.family, range.hi)} ${range.code}`;
}

/** Throws, naming the ranges and the fix, when the bundled database blocks an unpinned range. */
export function assertBundledDatabasePinned(databasePath: string = GEO_DATABASE_PATH): void {
  const missing = unpinnedBlockedRanges(databasePath);
  if (missing.length === 0) return;
  throw new Error(`blocked_ranges_unpinned: the bundled DB-IP database places ${missing.length} range(s) in a blocked `
    + 'jurisdiction that data/jurisdiction/blocked-ranges.json does not pin (first: '
    + `${missing.slice(0, 5).map(describeRange).join(', ')}). Run \`node scripts/bundle-jurisdiction-data.mjs && `
    + 'npx ts-node scripts/pin-blocked-ranges.ts` in provian-backend and commit the pin file.');
}

/** The pin file with every blocked range of the given databases added; nothing is removed. */
export function pinDatabases(databasePaths: readonly string[], pins: PinFile = readPinFile()): PinFile {
  return databasePaths.reduce((file, databasePath) => extendPins(file, blockedRangesOf(databasePath)), pins);
}
