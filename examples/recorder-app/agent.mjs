/**
 * Which agent a computer belongs to. A recorder on an agent's own computer names the agent's public host
 * and signs with the key the agent published there. Look the key up yourself: the message alone proves
 * nothing.
 */
import { createPublicKey, verify } from 'node:crypto'
import { publicKeyOf, thumbprintOf } from './signature.mjs'

// Only names directly on provian.ai, so a message can't make this app call an address of its choosing.
const AGENT_HOST = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.provian\.ai$/
const MAX_BYTES = 64 * 1024

/** The keys an agent has published, by thumbprint. */
export async function publishedKeys(host, fetchFn = fetch) {
  if (!AGENT_HOST.test(host)) return new Map()
  const res = await fetchFn(`https://${host}/.well-known/http-message-signatures-directory`, { redirect: 'error', signal: AbortSignal.timeout(5_000) })
  const text = res.ok ? await res.text() : ''
  if (!text || text.length > MAX_BYTES) return new Map()
  const keys = JSON.parse(text).keys
  return new Map((Array.isArray(keys) ? keys : []).map(publicKeyOf).filter(Boolean).map((k) => [thumbprintOf(k), k]))
}

/** The agent's host when the proof in a status message holds, else null. `app` is this app's host name. */
export async function provenAgent(status, { app, connectionKey, fetchFn }) {
  if (!status.agent_host || !status.agent_proof) return null
  let key
  try { key = (await publishedKeys(status.agent_host, fetchFn)).get(status.agent_proof.keyid) } catch { return null }
  if (!key) return null
  const text = [
    'provian-recorder-status-v1', `app: ${app}`, `connection_id: ${status.connection_id}`, `connection_key: ${thumbprintOf(connectionKey)}`,
    `agent_host: ${status.agent_host}`, `seq: ${status.seq}`, `sent_at_ms: ${status.sent_at_ms}`,
  ].join('\n')
  return verify(null, Buffer.from(text), createPublicKey({ key, format: 'jwk' }), Buffer.from(status.agent_proof.signature, 'base64url')) ? status.agent_host : null
}
