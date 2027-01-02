/**
 * A small app that receives a person's work figures from the Provian recorder.
 *
 * A person signs in with a code sent to their email, gets an install line with a one-time code, runs it
 * on their computer, and sees their projects here. It uses only what docs/RECORDER.md describes, so any
 * app can do the same.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { provenAgent } from './agent.mjs'
import { consoleMailer, resendMailer } from './mailer.mjs'
import { dashboardPage, messagePage, signInPage, codePage } from './pages.mjs'
import { isActions, isGoodbye, isReport, isStatus } from './report.mjs'
import { publicKeyOf, signatureProblem, thumbprintOf } from './signature.mjs'
import { fileStore, firestoreStore } from './store.mjs'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR
const SIGN_IN_CODE_MS = 10 * MINUTE
const SIGN_IN_TRIES = 5
const SESSION_MS = 30 * DAY
const CONNECT_CODE_MS = 15 * MINUTE
const ACTIONS_KEPT_MS = 30 * DAY
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** An answer thrown from anywhere in a request. */
class Answer extends Error {
  constructor(status, reason) { super(reason); this.status = status }
}

async function bodyOf(req, limit) {
  const parts = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > limit) throw new Answer(413, 'too_large')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

/**
 * The app, as a Node request handler. `origin` is where people reach it, like `https://work.example.com`.
 * `fetchFn` is only for looking up an agent's published key.
 * `trustProxy` says a proxy you run (Cloud Run's, for one) adds the caller's address to X-Forwarded-For.
 */
export function createApp({ origin, name = 'Recorder app', store, mailer, now = Date.now, trustProxy = false, fetchFn = fetch }) {
  const site = new URL(origin)
  const secure = site.protocol === 'https:'
  const cookieName = secure ? '__Host-session' : 'session'

  /** Count one try and refuse it past the limit. */
  async function limit(what, who, most, within) {
    const at = now()
    const r = await store.update('limits', `${what}|${who}`, (cur) => (
      cur && cur.expires_at > at ? { ...cur, count: cur.count + 1 } : { count: 1, expires_at: at + within }))
    if (r.count > most) throw new Answer(429, 'too_many_tries')
  }

  function callerOf(req) {
    const forwarded = trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim() : ''
    return forwarded || req.socket.remoteAddress || 'unknown'
  }

  // ─── the recorder's side ────────────────────────────────────────────────────

  /** A signed JSON request from a connection this app still knows, or an answer that says why not. */
  async function signedRequest(req, url, limitBytes) {
    const body = await bodyOf(req, limitBytes)
    let json
    try { json = JSON.parse(body.toString('utf8')) } catch { throw new Answer(400, 'not_json') }
    const check = (jwk) => {
      const problem = signatureProblem({ method: req.method, authority: site.host, path: url.pathname, query: url.search.slice(1), headers: req.headers, body }, jwk, now() / 1000)
      // Never 401 here: that tells a recorder its connection is over.
      if (problem) throw new Answer(problem === 'clock' ? 400 : 403, problem)
    }
    return { json, check }
  }

  async function connect(req, url) {
    await limit('connect', callerOf(req), 30, HOUR)
    const { json, check } = await signedRequest(req, url, 16 * 1024)
    const key = publicKeyOf(json?.public_key)
    if (json?.v !== 1 || json.scope !== 'activity' || typeof json.code !== 'string' || !key) throw new Answer(400, 'not_a_connection')
    // The caller must hold the key it names.
    check(key)
    const thumbprint = thumbprintOf(key), at = now()
    let account = null, id = null, find = false
    await store.update('codes', json.code.toUpperCase(), (code) => {
      if (!code || code.expires_at <= at || (code.used_by && code.used_by !== thumbprint)) return undefined
      // The same computer may ask again when the answer was lost.
      id = code.connection_id ?? `con_${randomBytes(16).toString('hex')}`
      account = code.account
      find = code.find === true
      return { ...code, used_by: thumbprint, connection_id: id }
    })
    if (!account) throw new Answer(403, 'code')
    await store.update('connections', id, (cur) => cur ?? {
      id, account, find, key, connected_at: at, last_seq: 0, last_actions_seq: 0, last_seen: null, proof_since: null, projects: [], ended_at: null,
    })
    return { connection_id: id, account, ...(find ? { find } : {}) }
  }

  /** The connection a report names, once its signature is checked. */
  async function connectionOf(json, check) {
    const id = json?.connection_id
    const connection = typeof id === 'string' ? await store.get('connections', id) : null
    if (!connection) throw new Answer(410, 'no_such_connection')
    check(connection.key)
    if (connection.ended_at) throw new Answer(410, 'disconnected')
    return connection
  }

  async function reports(req, url) {
    const { json, check } = await signedRequest(req, url, 1024 * 1024)
    const c = await connectionOf(json, check)
    if (isGoodbye(json)) {
      await store.update('connections', c.id, (cur) => ({ ...cur, ended_at: cur.ended_at ?? now() }))
      return { last_seq: json.seq }
    }
    if (!isReport(json)) throw new Answer(400, 'not_a_report')
    const ack = cur => ({ last_seq: cur.last_seq, ...(cur.find && cur.request ? { find: cur.request } : {}) })
    // A lost answer must include the same search id on retry.
    if (json.seq <= c.last_seq) return ack(c)
    for (const collection of ['days', 'found']) {
      const rows = json[collection] ?? []
      for (let i = 0; i < rows.length; i += 20) {
        await Promise.all(rows.slice(i, i + 20).map(d => store.update(collection, `${c.id}/${d.project_ref}/${d.day}`, cur => (
          cur && cur.seq > json.seq ? undefined : {
            bucket: `${c.account}|${d.day.slice(0, 7)}`, account: c.account, connection_id: c.id, seq: json.seq, ...d,
          }))))
      }
    }
    // The number moves last, so a crash before here only means the same report comes again.
    const saved = await store.update('connections', c.id, (cur) => (json.seq <= cur.last_seq ? undefined : {
      ...cur, last_seq: json.seq, last_seen: now(), proof_since: json.proof_since_ms, projects: json.projects,
    }))
    return ack(saved)
  }

  async function actions(req, url) {
    const { json, check } = await signedRequest(req, url, 256 * 1024)
    const c = await connectionOf(json, check)
    if (!isActions(json)) throw new Answer(400, 'not_actions')
    if (json.seq <= c.last_actions_seq) return { last_seq: c.last_actions_seq }
    const at = now()
    await store.update('actions', `${c.id}/${json.seq}`, () => ({ connection_id: c.id, bucket: `${c.account}|${new Date(at).toISOString().slice(0, 10)}`, rows: json.actions, expires_at: at + ACTIONS_KEPT_MS }))
    const saved = await store.update('connections', c.id, (cur) => (json.seq <= cur.last_actions_seq ? undefined : { ...cur, last_actions_seq: json.seq, last_seen: at }))
    return { last_seq: saved.last_actions_seq }
  }

  async function status(req, url) {
    const { json, check } = await signedRequest(req, url, 32 * 1024)
    const c = await connectionOf(json, check)
    const last = c.last_status_seq ?? 0
    // Turned off by the person. Silence from now on says nothing about the computer.
    const off = isGoodbye(json)
    if (!off && !isStatus(json)) throw new Answer(400, 'not_a_status')
    if (json.seq <= last) return { last_seq: last }
    const agent = off ? null : await provenAgent(json, { app: site.hostname, connectionKey: c.key, fetchFn })
    const saved = await store.update('connections', c.id, (cur) => (json.seq <= (cur.last_status_seq ?? 0) ? undefined : {
      ...cur, last_status_seq: json.seq,
      status: off ? null : { at: now(), name: json.name ?? null, agent, recording: json.recording, dropped: json.dropped.actions, unread: json.unread.records },
    }))
    return { last_seq: saved.last_status_seq }
  }

  // ─── the person's side ──────────────────────────────────────────────────────

  function sessionTokenOf(req) {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [k, v] = part.trim().split('=')
      if (k === cookieName && /^[a-f0-9]{64}$/.test(v ?? '')) return v
    }
    return null
  }

  async function accountOf(req) {
    const token = sessionTokenOf(req)
    const session = token && await store.get('sessions', sha256(token))
    return session && session.expires_at > now() ? session.account : null
  }

  const cookie = (value, seconds) => `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`

  async function requestCode(req, form) {
    const email = String(form.get('email') ?? '').trim().toLowerCase()
    if (email.length > 254 || !/^[^\s@<>",;:\\]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return { status: 400, html: signInPage(name, 'Enter an email address.') }
    await limit('mail-from', callerOf(req), 20, HOUR)
    await limit('mail-to', email, 5, HOUR)
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0'), salt = randomBytes(16).toString('hex')
    await store.update('sign_ins', email, () => ({ salt, hash: sha256(`${salt}${code}`), tries: 0, expires_at: now() + SIGN_IN_CODE_MS }))
    await mailer({ to: email, subject: `Your ${name} code`, text: `Your code is ${code}. It works for 10 minutes. If you didn't ask for it, ignore this message.` })
    return { status: 200, html: codePage(name, email) }
  }

  async function signIn(req, form) {
    const email = String(form.get('email') ?? '').trim().toLowerCase(), code = String(form.get('code') ?? '').replace(/\s/g, '')
    await limit('code-from', callerOf(req), 30, HOUR)
    let ok = false
    await store.update('sign_ins', email, (cur) => {
      if (!cur || cur.expires_at <= now() || cur.tries >= SIGN_IN_TRIES) return undefined
      ok = same(cur.hash, sha256(`${cur.salt}${code}`))
      return ok ? null : { ...cur, tries: cur.tries + 1 }
    })
    if (!ok) return { status: 400, html: codePage(name, email, 'That code is not right, or it has expired.') }
    const token = randomBytes(32).toString('hex')
    await store.update('sessions', sha256(token), () => ({ account: email, expires_at: now() + SESSION_MS }))
    return { status: 303, location: '/', cookie: cookie(token, SESSION_MS / 1000) }
  }

  async function dashboard(account, connectCode = null) {
    const month = (ms) => new Date(ms).toISOString().slice(0, 7)
    const first = new Date(now()); first.setUTCDate(1)
    const months = [month(now()), month(first.getTime() - DAY)]
    const connections = (await store.find('connections', 'account', account)).sort((a, b) => b.connected_at - a.connected_at)
    const days = (await Promise.all(months.map((m) => store.find('days', 'bucket', `${account}|${m}`)))).flat()
    const found = await store.find('found', 'account', account)
    const acts = (await store.find('actions', 'bucket', `${account}|${new Date(now()).toISOString().slice(0, 10)}`))
      .flatMap((b) => b.rows).sort((a, b) => b.at_ms - a.at_ms).slice(0, 50)
    return { status: 200, html: dashboardPage({ now: now(), name, account, host: site.hostname, connections, days, found, actions: acts, connectCode }) }
  }

  async function newConnectCode(account, find) {
    await limit('new-code', account, 20, HOUR)
    const code = Array.from({ length: 12 }, () => LETTERS[randomInt(LETTERS.length)]).join('').replace(/(.{4})(?=.)/g, '$1-')
    await store.update('codes', code, () => ({ account, find, used_by: null, connection_id: null, expires_at: now() + CONNECT_CODE_MS }))
    return dashboard(account, code)
  }

  async function page(req, url) {
    const account = await accountOf(req)
    if (req.method === 'GET' && url.pathname === '/') return account ? dashboard(account) : { status: 200, html: signInPage(name) }
    if (req.method !== 'POST') throw new Answer(404, 'not_found')
    // A form on another site can't act for the person.
    if (req.headers.origin !== site.origin) throw new Answer(403, 'wrong_origin')
    const form = new URLSearchParams((await bodyOf(req, 8 * 1024)).toString('utf8'))
    if (url.pathname === '/sign-in') return requestCode(req, form)
    if (url.pathname === '/sign-in/code') return signIn(req, form)
    if (!account) return { status: 303, location: '/' }
    if (url.pathname === '/connect-code') return newConnectCode(account, form.get('find') === 'yes')
    if (url.pathname === '/find') {
      const request = { id: randomBytes(16).toString('hex'), since_ms: now() - 365 * DAY }
      await store.update('connections', String(form.get('connection') ?? ''), cur =>
        cur?.account === account && cur.find && !cur.ended_at ? { ...cur, request } : undefined)
      return { status: 303, location: '/' }
    }
    if (url.pathname === '/disconnect') {
      await store.update('connections', String(form.get('connection') ?? ''), (cur) => (cur?.account === account ? { ...cur, ended_at: cur.ended_at ?? now() } : undefined))
      return { status: 303, location: '/' }
    }
    if (url.pathname === '/sign-out') {
      await store.update('sessions', sha256(sessionTokenOf(req)), () => null)
      return { status: 303, location: '/', cookie: cookie('', 0) }
    }
    throw new Answer(404, 'not_found')
  }

  // ─── routes ─────────────────────────────────────────────────────────────────

  const api = { '/recorder/connect': connect, '/recorder/reports': reports, '/recorder/actions': actions, '/recorder/status': status }

  async function handle(req, res) {
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value)) }
    let forRecorder = false
    try {
      // `//` and the like are not addresses.
      if (!URL.canParse(req.url, origin)) throw new Answer(400, 'not_an_address')
      const url = new URL(req.url, origin)
      forRecorder = Object.hasOwn(api, url.pathname)
      if (req.method === 'GET' && url.pathname === '/.well-known/provian-recorder') {
        return json(200, { v: 1, name, found: true, measures: ['hands_on_ms'], connect_url: `${site.origin}/recorder/connect`, reports_url: `${site.origin}/recorder/reports`, actions_url: `${site.origin}/recorder/actions`, status_url: `${site.origin}/recorder/status` })
      }
      if (forRecorder) {
        if (req.method !== 'POST') throw new Answer(405, 'post_only')
        return json(200, await api[url.pathname](req, url))
      }
      const r = await page(req, url)
      res.writeHead(r.status, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        // `no-referrer` would also blank the Origin header the form check needs.
        'referrer-policy': 'same-origin', 'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        ...(r.location ? { location: r.location } : {}), ...(r.cookie ? { 'set-cookie': r.cookie } : {}),
      })
      res.end(r.html ?? '')
    } catch (err) {
      const status = err instanceof Answer ? err.status : 500
      if (status === 500) console.error(err)
      // What was not read of a body that is too long is not waited for.
      if (status === 413) res.setHeader('connection', 'close')
      if (forRecorder) return json(status, { error: status === 500 ? 'try_again' : err.message })
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(messagePage(name, status === 429 ? 'Too many tries. Wait an hour and try again.' : status === 404 ? 'There is nothing here.' : 'That did not work. Go back and try again.'))
    }
  }

  // No request may end the process, not even one whose answer can't be written.
  return (req, res) => handle(req, res).catch((err) => { console.error(err); res.destroy() })
}

async function main(env = process.env) {
  const port = Number(env.PORT ?? 8080)
  const origin = env.APP_ORIGIN ?? `http://localhost:${port}`
  const production = env.NODE_ENV === 'production'
  if (production && !origin.startsWith('https://')) throw new Error('Set APP_ORIGIN to the https address people use')
  if (production && !(env.RESEND_API_KEY && env.MAIL_FROM)) throw new Error('Set RESEND_API_KEY and MAIL_FROM: without them, sign-in codes would be printed in the log')
  const app = createApp({
    origin, name: env.APP_NAME ?? 'Recorder app', trustProxy: env.TRUST_PROXY === '1',
    store: env.STORE === 'firestore' ? await firestoreStore() : fileStore(env.DATA_DIR ?? join(process.cwd(), 'data')),
    mailer: env.RESEND_API_KEY && env.MAIL_FROM ? resendMailer({ apiKey: env.RESEND_API_KEY, from: env.MAIL_FROM }) : consoleMailer,
  })
  createServer(app).listen(port, () => console.log(`Listening on ${origin}`))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
