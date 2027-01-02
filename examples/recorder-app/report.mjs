/** The shapes a recorder sends. A field that is not here makes the whole request invalid. */
const MEASURES = [
  'active_ms', 'hands_on_ms', 'sessions', 'model_responses', 'input_tokens', 'output_tokens', 'commits',
  'files_changed', 'lines_added', 'lines_removed', 'person_messages', 'directed_share_bps',
]
const ACTION_TYPES = ['command', 'read', 'edit', 'web', 'mcp', 'agent', 'other']
const REF = /^prj_[0-9a-f]{32}$/
const LABEL = /^[\x20-\x7e]{1,80}$/

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const only = (v, keys) => isObject(v) && Object.keys(v).every((k) => keys.includes(k))
const whole = (v) => Number.isSafeInteger(v) && v >= 0
const labels = (v) => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === 'string' && LABEL.test(x))
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))

function envelope(v, extra) {
  return only(v, ['v', 'connection_id', 'seq', 'sent_at_ms', ...extra]) && v.v === 1
    && typeof v.connection_id === 'string' && whole(v.seq) && v.seq > 0 && whole(v.sent_at_ms)
}

export function isGoodbye(v) { return envelope(v, ['ended']) && v.ended === true }

export function isReport(v) {
  if (!envelope(v, ['recorder_version', 'proof_since_ms', 'projects', 'days', 'found'])) return false
  if (typeof v.recorder_version !== 'string' || !LABEL.test(v.recorder_version)) return false
  if (v.proof_since_ms !== null && !whole(v.proof_since_ms)) return false
  if (!Array.isArray(v.projects) || v.projects.length > 2_000 || !Array.isArray(v.days) || v.days.length > 2_000) return false
  const refs = new Set()
  for (const p of v.projects) {
    if (!only(p, ['ref', 'name']) || !REF.test(p.ref) || typeof p.name !== 'string' || !p.name || p.name.length > 120) return false
    refs.add(p.ref)
  }
  const valid = (d, measures) => only(d, ['day', 'project_ref', 'measures', 'tools', 'models', 'person_unknown', 'from_ms', 'to_ms'])
    && isDay(d.day) && refs.has(d.project_ref) && whole(d.from_ms) && whole(d.to_ms)
    && only(d.measures, measures) && Object.values(d.measures).every(whole) && (d.measures.directed_share_bps ?? 0) <= 10_000
    && labels(d.tools) && labels(d.models) && labels(d.person_unknown)
  const found = ['active_ms', 'sessions', 'model_responses', 'input_tokens', 'output_tokens']
  return v.days.every(d => valid(d, MEASURES)) &&
    (v.found === undefined || (Array.isArray(v.found) && v.found.length <= 200 && v.found.every(d => valid(d, found))))
}

const AGENT_HOST = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.provian\.ai$/

export function isStatus(v) {
  if (!envelope(v, ['recorder_version', 'name', 'agent_host', 'agent_proof', 'recording', 'dropped', 'unread'])) return false
  if (typeof v.recorder_version !== 'string' || !LABEL.test(v.recorder_version)) return false
  if (v.name !== undefined && (typeof v.name !== 'string' || !v.name || v.name.length > 80)) return false
  // An agent is named with its proof or not at all.
  if ((v.agent_host === undefined) !== (v.agent_proof === undefined)) return false
  if (v.agent_host !== undefined && !(typeof v.agent_host === 'string' && AGENT_HOST.test(v.agent_host) && only(v.agent_proof, ['keyid', 'signature'])
    && /^[\w-]{43}$/.test(v.agent_proof.keyid) && /^[\w-]{86}$/.test(v.agent_proof.signature))) return false
  const r = v.recording
  return only(r, ['on', 'since_ms', 'sources']) && typeof r.on === 'boolean' && (r.on ? whole(r.since_ms) : r.since_ms === null)
    && Array.isArray(r.sources) && r.sources.length <= 100
    && r.sources.every((s) => only(s, ['tool', 'covered']) && typeof s.tool === 'string' && LABEL.test(s.tool) && typeof s.covered === 'boolean')
    && only(v.dropped, ['actions']) && whole(v.dropped.actions) && only(v.unread, ['records']) && whole(v.unread.records)
}

export function isActions(v) {
  return envelope(v, ['actions']) && Array.isArray(v.actions) && v.actions.length > 0 && v.actions.length <= 500
    && v.actions.every((a) => only(a, ['at_ms', 'type', 'tool', 'result', 'agent']) && whole(a.at_ms) && ACTION_TYPES.includes(a.type)
      && typeof a.tool === 'string' && LABEL.test(a.tool) && ['ok', 'error', 'unknown'].includes(a.result)
      && typeof a.agent === 'string' && LABEL.test(a.agent))
}
