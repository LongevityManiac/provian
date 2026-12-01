/** Offline IP observation. No caller-supplied location or country headers are used. */
import fs from 'fs';
import path from 'path';
import { Reader, type CityResponse } from 'maxmind';
import { isPrivateIp } from '../net/private-ip';
import { BLOCKED_JURISDICTIONS, bundledPins, pinnedCode } from './blocked-pins';
export interface CountryObservation {
  readonly country: string | null;
  readonly region: string | null;
  readonly database: string;
}
let reader: Reader<CityResponse> | null = null;
let databaseLabel: string | null = null;

/**
 * Names the bundled database's monthly release from the file's own build date, so the label always
 * matches the file the image bundled (the build takes the newest month db-ip still serves).
 */
export function geoDatabaseLabel(buildEpoch: Date): string {
  return Number.isFinite(buildEpoch.getTime())
    ? `dbip-city-lite-${buildEpoch.toISOString().slice(0, 7)}`
    : 'dbip-city-lite-unknown';
}

export const GEO_DATABASE_PATH = path.resolve(__dirname, '../../../data/jurisdiction/city.mmdb');

function bundledDatabase(): { readonly reader: Reader<CityResponse>; readonly database: string } {
  reader ??= new Reader<CityResponse>(fs.readFileSync(GEO_DATABASE_PATH));
  databaseLabel ??= geoDatabaseLabel(reader.metadata.buildEpoch);
  return { reader, database: databaseLabel };
}
/**
 * The occupied Ukrainian regions under US embargo — Crimea and Sevastopol, Donetsk,
 * and Luhansk — matched by the tokens that name each region, not an exact string.
 * DB-IP City Lite carries no subdivision ISO code and reports these regions under
 * either RU or UA with inconsistent names ("Crimea", "Sebastopol City", "Donetsk",
 * "Luhansk", and Oblast / Republic / People's-Republic variants). A name-token match
 * keeps every spelling — those in the current database and any a later one introduces —
 * resolving to the blocked UA code, so a renamed subdivision can never reopen minting
 * there. Kherson and Zaporizhzhia are deliberately absent: the embargo does not reach
 * them, so they resolve to an ordinary UA region and mint.
 */
export function occupiedUaRegion(name: string): string | null {
  const token = name.toLowerCase().replace(/[^a-z]/g, '');
  if (!token) return null;
  if (token.includes('crimea') || token.includes('krym')) return 'UA-43';
  if (token.includes('sevastopol') || token.includes('sebastopol')) return 'UA-40';
  if (token.includes('donets')) return 'UA-14';
  if (token.includes('luhans') || token.includes('lugansk')) return 'UA-09';
  return null;
}
/** The country and region a database record names, with the occupied UA regions resolved. */
export function locationOf(result: CityResponse | null | undefined): { readonly country: string | null; readonly region: string | null } {
  const country = result?.country?.iso_code;
  const subdivision = result?.subdivisions?.[0];
  const name = subdivision?.names?.en ?? '';
  const code = subdivision?.iso_code;
  const region = occupiedUaRegion(name) ?? (country && (code || name) ? `${country}-${code || name}` : null);
  return country && /^[A-Z]{2}$/.test(country)
    ? { country: region?.startsWith('UA-') ? 'UA' : country, region }
    : { country: null, region: null };
}
/** The blocked jurisdiction a location falls in (its region first), or null. */
export function blockedCodeOf(location: { readonly country: string | null; readonly region: string | null }): string | null {
  if (location.region && BLOCKED_JURISDICTIONS.includes(location.region)) return location.region;
  if (location.country && BLOCKED_JURISDICTIONS.includes(location.country)) return location.country;
  return null;
}
/**
 * An address the pin file places in a blocked jurisdiction resolves there whatever the database
 * says, unless the database already places it in a blocked jurisdiction. An unreadable pin file
 * answers unknown, which never mints.
 */
export function countryFromIp(ip: string | undefined): CountryObservation {
  let bundled: ReturnType<typeof bundledDatabase>;
  try {
    bundled = bundledDatabase();
  } catch {
    return { country: null, region: null, database: 'dbip-city-lite-unavailable' };
  }
  const { database } = bundled;
  const unknown = { country: null, region: null, database };
  const address = ip?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!address || isPrivateIp(address)) return unknown;
  let pinned: string | null;
  try { pinned = pinnedCode(bundledPins(), address); } catch { return unknown; }
  let seen: ReturnType<typeof locationOf>;
  try { seen = locationOf(bundled.reader.get(address)); } catch { seen = { country: null, region: null }; }
  const resolved = applyPin(seen, pinned);
  return resolved.country ? { ...resolved, database } : unknown;
}
/** A pin wins over a database answer that is not itself in a blocked jurisdiction. */
export function applyPin(seen: { readonly country: string | null; readonly region: string | null }, pinned: string | null):
  { readonly country: string | null; readonly region: string | null } {
  if (!pinned || blockedCodeOf(seen)) return seen;
  const region = pinned.startsWith('UA-') ? pinned : null;
  return { country: region ? 'UA' : pinned, region };
}
/** The blocked jurisdiction the pin file places an address in, for the operator probe. */
export function pinnedJurisdiction(ip: string | undefined): string | null {
  const address = ip?.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  if (!address) return null;
  try { return pinnedCode(bundledPins(), address); } catch { return null; }
}
