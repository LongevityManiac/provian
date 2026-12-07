/**
 * Pinned authority for the signed daemon release channel. ONE key, compiled in, never fetched or
 * overridable by environment. Rotation is a hard cutover: a replaced key is trusted for nothing.
 */
export const RELEASE_PUBLIC_KEY = '2c7555655c152d8c328b1647a0b06d38a26dd32e48b91fb0e0354d563e7805ce';
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}
