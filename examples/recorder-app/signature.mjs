/**
 * Check that a request was signed with a key you already hold: RFC 9421 HTTP Message Signatures with
 * Ed25519, as the recorder sends them. Node's own crypto, nothing else.
 */
import { createHash, createPublicKey, verify } from 'node:crypto'

const INPUT = /^([a-z][a-z0-9_-]*)=(\(((?:"[a-z@][a-z0-9-]*"(?: |(?=\))))+)\);created=(\d{1,12});expires=(\d{1,12});nonce="([A-Za-z0-9_-]{16,128})";keyid="([A-Za-z0-9_-]{43})";alg="ed25519";tag="web-bot-auth")$/
const CLOCK_SKEW_SECONDS = 30
const MAX_LIFE_SECONDS = 300

/** A public Ed25519 JWK, or null. A private member is refused. */
export function publicKeyOf(raw) {
  if (!raw || typeof raw !== 'object' || raw.kty !== 'OKP' || raw.crv !== 'Ed25519' || 'd' in raw) return null
  if (typeof raw.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.x)) return null
  return { kty: 'OKP', crv: 'Ed25519', x: raw.x }
}

/** The key's RFC 7638 thumbprint: the `keyid` its signatures name. */
export function thumbprintOf(jwk) {
  return createHash('sha256').update(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}"}`).digest('base64url')
}

/** The thumbprint a request says it was signed with, before anything is checked. */
export function keyIdOf(headers) {
  return INPUT.exec(headers['signature-input'] ?? '')?.[7] ?? null
}

/**
 * Null when the request is signed by `jwk`, else why not: `signature` or `clock`.
 * `authority` is the host the request was sent to. Take it from your own settings, never from a header.
 */
export function signatureProblem({ method, authority, path, query = '', headers, body }, jwk, nowSeconds = Date.now() / 1000) {
  const input = INPUT.exec(headers['signature-input'] ?? '')
  const value = /^([a-z][a-z0-9_-]*)=:([A-Za-z0-9+/]{86}==):$/.exec(headers.signature ?? '')
  if (!input || !value || input[1] !== value[1] || input[7] !== thumbprintOf(jwk)) return 'signature'
  const covered = input[3].trim().split(' ').map((c) => c.slice(1, -1))
  const required = ['@method', '@authority', '@path', 'content-digest', ...(query ? ['@query'] : [])]
  if (new Set(covered).size !== covered.length || required.some((c) => !covered.includes(c))) return 'signature'
  if (headers['content-digest'] !== `sha-256=:${createHash('sha256').update(body).digest('base64')}:`) return 'signature'
  const lines = []
  for (const c of covered) {
    const v = c === '@method' ? method : c === '@authority' ? authority : c === '@path' ? path : c === '@query' ? `?${query}` : c.startsWith('@') ? undefined : headers[c]
    if (typeof v !== 'string') return 'signature'
    lines.push(`"${c}": ${v}`)
  }
  lines.push(`"@signature-params": ${input[2]}`)
  const key = createPublicKey({ key: jwk, format: 'jwk' })
  if (!verify(null, Buffer.from(lines.join('\n')), key, Buffer.from(value[2], 'base64'))) return 'signature'
  const created = Number(input[4]), expires = Number(input[5])
  const life = expires - created
  if (life <= 0 || life > MAX_LIFE_SECONDS || created > nowSeconds + CLOCK_SKEW_SECONDS || expires < nowSeconds - CLOCK_SKEW_SECONDS) return 'clock'
  return null
}
