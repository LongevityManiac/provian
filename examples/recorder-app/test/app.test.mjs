import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect as connectTo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { resendMailer } from '../mailer.mjs'
import { createApp } from '../server.mjs'
import { thumbprintOf } from '../signature.mjs'
import { fileStore } from '../store.mjs'

const ORIGIN = 'https://work.example.com'
const REF = `prj_${'a'.repeat(32)}`
const dirs = []
let clock, mail, base, server, store, published

beforeEach(async () => {
  server?.close()
  clock = Date.now(); mail = []; published = {}
  const dir = mkdtempSync(join(tmpdir(), 'recorder-app-')); dirs.push(dir)
  store = fileStore(dir)
  server = createServer(createApp({ origin: ORIGIN, name: 'Work', store, now: () => clock, mailer: async (m) => { mail.push(m) }, fetchFn: async (url) => (published[url] ? Response.json(published[url]) : new Response('', { status: 404 })) }))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server?.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const form = (path, fields, cookie = '', headers = {}) => fetch(base + path, {
  method: 'POST', redirect: 'manual', body: new URLSearchParams(fields).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN, cookie, ...headers },
})

async function signIn(email = 'ana@example.com') {
  await form('/sign-in', { email })
  const code = /\d{6}/.exec(mail.at(-1).text)[0]
  const res = await form('/sign-in/code', { email, code })
  assert.equal(res.status, 303)
  assert.match(res.headers.get('set-cookie'), /^__Host-session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/)
  return res.headers.get('set-cookie').split(';')[0]
}

const newCode = async (cookie) => /PROVIAN_RECORDER_CODE=([A-Z0-9-]{14}) sh/.exec(await (await form('/connect-code', {}, cookie)).text())[1]

function computer() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const { x } = publicKey.export({ format: 'jwk' })
  const jwk = { kty: 'OKP', crv: 'Ed25519', x }
  const post = (path, value, { edit, at = clock, host = 'work.example.com' } = {}) => {
    const body = JSON.stringify(value), created = Math.floor(at / 1000)
    const digest = `sha-256=:${createHash('sha256').update(body).digest('base64')}:`
    const params = `("@method" "@authority" "@path" "content-digest");created=${created};expires=${created + 60};nonce="${randomBytes(32).toString('base64url')}";keyid="${thumbprintOf(jwk)}";alg="ed25519";tag="web-bot-auth"`
    const text = `"@method": POST\n"@authority": ${host}\n"@path": ${path}\n"content-digest": ${digest}\n"@signature-params": ${params}`
    const signature = sign(null, Buffer.from(text), privateKey).toString('base64')
    return fetch(base + path, { method: 'POST', body: edit ? edit(body) : body, headers: { 'content-type': 'application/json', 'content-digest': digest, 'signature-input': `sig1=${params}`, signature: `sig1=:${signature}:` } })
  }
  return { jwk, post, connect: (code) => post('/recorder/connect', { v: 1, code, public_key: jwk, recorder_version: '1.0.0', scope: 'activity' }) }
}

const report = (connection_id, seq, activeMs = 60_000, over = {}) => ({
  v: 1, connection_id, seq, sent_at_ms: clock, recorder_version: '1.0.0', proof_since_ms: null, projects: [{ ref: REF, name: '<b>Shop</b>' }],
  days: [{ day: new Date(clock).toISOString().slice(0, 10), project_ref: REF, measures: { active_ms: activeMs, sessions: 1, model_responses: 2 }, tools: ['claude-code'], models: ['model-x'], person_unknown: [], from_ms: 1, to_ms: 2 }], ...over,
})

async function connected() {
  const cookie = await signIn(), pc = computer()
  const { connection_id: id } = await (await pc.connect(await newCode(cookie))).json()
  return { cookie, pc, id }
}

test('a person signs in by email, connects a computer and sees its project', async () => {
  const about = await (await fetch(`${base}/.well-known/provian-recorder`)).json()
  assert.deepEqual(about, { v: 1, name: 'Work', found: true, measures: ['hands_on_ms'], connect_url: `${ORIGIN}/recorder/connect`, reports_url: `${ORIGIN}/recorder/reports`, actions_url: `${ORIGIN}/recorder/actions`, status_url: `${ORIGIN}/recorder/status` })
  const { cookie, pc, id } = await connected()
  const first = report(id, 1, 3_600_000)
  first.days[0].measures.hands_on_ms = 900_000
  assert.deepEqual(await (await pc.post('/recorder/reports', first)).json(), { last_seq: 1 })
  const html = await (await fetch(base, { headers: { cookie } })).text()
  assert.match(html, /AI time<.*1 h 0 min/)
  assert.match(html, /Hands-on time<.*15 min/)
  // A name is shown as text, never as markup.
  assert.match(html, /&lt;b&gt;Shop&lt;\/b&gt;/)
  assert.doesNotMatch(html, /<b>Shop/)
})

test('a report sent again, or late, never counts twice', async () => {
  const { cookie, pc, id } = await connected()
  await pc.post('/recorder/reports', report(id, 1, 60_000))
  assert.deepEqual(await (await pc.post('/recorder/reports', report(id, 1, 60_000))).json(), { last_seq: 1 })
  await pc.post('/recorder/reports', report(id, 3, 180_000))
  assert.deepEqual(await (await pc.post('/recorder/reports', report(id, 2, 120_000))).json(), { last_seq: 3 })
  const html = await (await fetch(base, { headers: { cookie } })).text()
  assert.match(html, /<dd>3 min<\/dd>/)
})

test('only the connected key is believed: a changed body, another key, another host and an old signature are refused', async () => {
  const { pc, id } = await connected()
  const status = async (p) => { const r = await p; return [r.status, (await r.json()).error] }
  assert.deepEqual(await status(pc.post('/recorder/reports', report(id, 1), { edit: (b) => b.replace('60000', '90000') })), [403, 'signature'])
  assert.deepEqual(await status(computer().post('/recorder/reports', report(id, 1))), [403, 'signature'])
  assert.deepEqual(await status(pc.post('/recorder/reports', report(id, 1), { host: 'other.example.com' })), [403, 'signature'])
  assert.deepEqual(await status(pc.post('/recorder/reports', report(id, 1), { at: clock - 600_000 })), [400, 'clock'])
  assert.equal((await fetch(`${base}/recorder/reports`, { method: 'POST', body: JSON.stringify(report(id, 1)) })).status, 403)
  // The control: the same report, properly signed.
  assert.equal((await pc.post('/recorder/reports', report(id, 1))).status, 200)
})

test('a code connects one computer, once; the same computer may ask again', async () => {
  const cookie = await signIn(), code = await newCode(cookie), pc = computer()
  const first = await (await pc.connect(code)).json()
  assert.deepEqual(await (await pc.connect(code)).json(), first)
  assert.equal((await computer().connect(code)).status, 403)
  const late = await newCode(cookie)
  clock += 16 * 60_000
  assert.equal((await computer().connect(late)).status, 403)
})

test('a connection the person ended, or the computer ended, answers 410', async () => {
  const { cookie, pc, id } = await connected()
  const other = await signIn('eve@example.com')
  await form('/disconnect', { connection: id }, other)
  assert.equal((await pc.post('/recorder/reports', report(id, 1))).status, 200, 'another account cannot end it')
  await form('/disconnect', { connection: id }, cookie)
  assert.equal((await pc.post('/recorder/reports', report(id, 2))).status, 410)
  const b = await connected()
  assert.equal((await b.pc.post('/recorder/reports', { v: 1, connection_id: b.id, seq: 1, sent_at_ms: clock, ended: true })).status, 200)
  assert.equal((await b.pc.post('/recorder/reports', report(b.id, 2))).status, 410)
})

test('a report with a field nobody described is refused whole', async () => {
  const { pc, id } = await connected()
  assert.equal((await pc.post('/recorder/reports', { ...report(id, 1), prompt: 'x' })).status, 400)
  const day = report(id, 1).days[0]
  assert.equal((await pc.post('/recorder/reports', report(id, 1, 1, { days: [{ ...day, measures: { ...day.measures, active_ms: -1 } }] }))).status, 400)
  assert.equal((await pc.post('/recorder/reports', report(id, 1, 1, { days: [{ ...day, project_ref: `prj_${'b'.repeat(32)}` }] }))).status, 400)
})

test('a body past the limit is refused', async () => {
  const { pc, id } = await connected()
  const res = await pc.post('/recorder/reports', report(id, 1, 1, { recorder_version: 'x'.repeat(1_100_000) })).catch(() => null)
  assert.ok(res === null || res.status === 413)
})

test('actions are shown to their owner, once', async () => {
  const { cookie, pc, id } = await connected()
  const actions = { v: 1, connection_id: id, seq: 5, sent_at_ms: clock, actions: [{ at_ms: clock, type: 'command', tool: 'Bash', result: 'ok', agent: 'claude-code' }] }
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await pc.post('/recorder/actions', actions)).json(), { last_seq: 5 })
  const html = await (await fetch(base, { headers: { cookie } })).text()
  assert.equal(html.match(/<td>Bash<\/td>/g).length, 1)
  assert.equal((await pc.post('/recorder/actions', { ...actions, seq: 6, actions: [{ ...actions.actions[0], command: 'ls' }] })).status, 400)
})

const status = (connection_id, seq, over = {}) => ({
  v: 1, connection_id, seq, sent_at_ms: clock, recorder_version: '1.0.0', name: '<i>Studio</i>',
  recording: { on: true, since_ms: clock - 3_600_000, sources: [{ tool: 'claude-code', covered: true }, { tool: 'gemini', covered: false }] },
  dropped: { actions: 0 }, unread: { records: 0 }, ...over,
})

test('a status shows what is recorded and what is missed, and silence is shown as silence', async () => {
  const { cookie, pc, id } = await connected()
  const html = async () => (await fetch(base, { headers: { cookie } })).text()
  assert.doesNotMatch(await html(), /Recording since|Nothing heard/)
  assert.deepEqual(await (await pc.post('/recorder/status', status(id, 7))).json(), { last_seq: 7 })
  assert.match(await html(), /&lt;i&gt;Studio&lt;\/i&gt;.*Recording since .*Not recorded: gemini/s)
  // An older one changes nothing.
  assert.deepEqual(await (await pc.post('/recorder/status', status(id, 6, { name: 'Old' }))).json(), { last_seq: 7 })
  assert.doesNotMatch(await html(), /Old/)
  await pc.post('/recorder/status', status(id, 8, { recording: { on: false, since_ms: null, sources: [] }, dropped: { actions: 1200 }, unread: { records: 30 } }))
  assert.match(await html(), /not recording\. 1,200 actions were dropped\. 30 records could not be read/)
  clock += 12 * 60_000
  assert.match(await html(), /Nothing heard since .*off or offline, or the recorder stopped/)
  // Turned off by the person: no gap is shown, and the connection goes on.
  assert.equal((await pc.post('/recorder/status', { v: 1, connection_id: id, seq: 9, sent_at_ms: clock, ended: true })).status, 200)
  assert.doesNotMatch(await html(), /Nothing heard/)
  assert.equal((await pc.post('/recorder/reports', report(id, 1))).status, 200)
})

test('a status with anything else in it, or half an agent, is refused whole', async () => {
  const { pc, id } = await connected()
  const good = status(id, 1)
  for (const bad of [{ prompt: 'x' }, { recording: { ...good.recording, files: [] } }, { recording: { on: true, since_ms: null, sources: [] } }, { dropped: {} }, { dropped: { actions: -1 } }, { agent_host: 'atlas.provian.ai' }, { name: '' }]) {
    assert.equal((await pc.post('/recorder/status', { ...good, ...bad })).status, 400, JSON.stringify(bad))
  }
  assert.equal((await computer().post('/recorder/status', good)).status, 403)
  assert.equal((await pc.post('/recorder/status', good)).status, 200)
})

test('an agent is named only when the key it published signed for this connection', async () => {
  const { cookie, pc, id } = await connected(), agent = generateKeyPairSync('ed25519')
  const { x } = agent.publicKey.export({ format: 'jwk' }), jwk = { kty: 'OKP', crv: 'Ed25519', x }
  const host = 'atlas.provian.ai', url = `https://${host}/.well-known/http-message-signatures-directory`
  let seq = 0
  const shown = async ({ app = 'work.example.com', key = pc.jwk, keys = [{ ...jwk, kid: thumbprintOf(jwk) }] } = {}) => {
    published[url] = { keys }
    const s = status(id, ++seq)
    const text = ['provian-recorder-status-v1', `app: ${app}`, `connection_id: ${id}`, `connection_key: ${thumbprintOf(key)}`, `agent_host: ${host}`, `seq: ${s.seq}`, `sent_at_ms: ${s.sent_at_ms}`].join('\n')
    assert.equal((await pc.post('/recorder/status', { ...s, agent_host: host, agent_proof: { keyid: thumbprintOf(jwk), signature: sign(null, Buffer.from(text), agent.privateKey).toString('base64url') } })).status, 200)
    return (await (await fetch(base, { headers: { cookie } })).text()).includes(host)
  }
  assert.equal(await shown(), true)
  assert.equal(await shown({ keys: [] }), false, 'a key the agent does not publish')
  assert.equal(await shown({ app: 'other.example.com' }), false, 'signed for another app')
  assert.equal(await shown({ key: computer().jwk }), false, 'signed for another connection')
  assert.equal(await shown(), true)
})

test('sign-in codes: five wrong tries end one, it expires, and requests are limited', async () => {
  const email = 'ana@example.com'
  await form('/sign-in', { email })
  const right = /\d{6}/.exec(mail.at(-1).text)[0], wrong = right === '000000' ? '000001' : '000000'
  for (let i = 0; i < 5; i++) assert.equal((await form('/sign-in/code', { email, code: wrong })).status, 400)
  assert.equal((await form('/sign-in/code', { email, code: right })).status, 400)
  await form('/sign-in', { email })
  clock += 11 * 60_000
  assert.equal((await form('/sign-in/code', { email, code: /\d{6}/.exec(mail.at(-1).text)[0] })).status, 400)
  for (let i = 0; i < 3; i++) await form('/sign-in', { email })
  assert.equal(mail.length, 5)
  assert.equal((await form('/sign-in', { email })).status, 429)
  assert.equal(mail.length, 5)
})

test('a form from another site does nothing', async () => {
  const cookie = await signIn()
  assert.equal((await form('/connect-code', {}, cookie, { origin: 'https://elsewhere.example' })).status, 403)
})

test('codes and session tokens are not kept as they are', async () => {
  const cookie = await signIn()
  await form('/sign-in', { email: 'bo@example.com' })
  const code = /\d{6}/.exec(mail.at(-1).text)[0]
  const dir = dirs.at(-1)
  const all = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n')
  assert.ok(all.includes('expires_at'))
  assert.ok(!all.includes(cookie.split('=')[1]))
  assert.ok(!all.includes(`"${code}"`))
})

test('the Resend mailer sends one message and fails loudly', async () => {
  const calls = []
  const send = resendMailer({ apiKey: 'test-key', from: 'Work <work@example.com>', fetchFn: async (url, init) => { calls.push([url, JSON.parse(init.body)]); return new Response('{}', { status: calls.length === 1 ? 200 : 422 }) } })
  await send({ to: 'ana@example.com', subject: 's', text: 't' })
  assert.deepEqual(calls[0], ['https://api.resend.com/emails', { from: 'Work <work@example.com>', to: ['ana@example.com'], subject: 's', text: 't' }])
  await assert.rejects(send({ to: 'ana@example.com', subject: 's', text: 't' }), /422/)
})

test('a request that is no address, or whose answer fails, does not end the app', async () => {
  const raw = (text) => new Promise((resolve) => {
    let got = ''
    const s = connectTo(server.address().port, '127.0.0.1', () => s.write(text))
    s.setTimeout(2_000, () => s.destroy())
    s.on('data', (d) => { got += d }).on('close', () => resolve(got)).on('error', () => resolve(got))
  })
  for (const target of ['//', 'http://', '//:80/x']) assert.match(await raw(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 400 /, target)
  // An answer that can't be written: the connection ends and nothing is left unhandled.
  const handle = createApp({ origin: ORIGIN, store, mailer: async () => {} })
  let destroyed = false
  await handle({ method: 'GET', url: '/', headers: {} , socket: {} }, { writeHead() { throw new Error('gone') }, destroy() { destroyed = true } })
  assert.equal(destroyed, true)
  assert.equal((await fetch(base)).status, 200)
})

test('only an allowed code and a button press ask for a search, and found days replace separately', async () => {
  const { cookie, pc, id } = await connected()
  await form('/find', { connection: id }, cookie)
  const send = async r => (await pc.post('/recorder/reports', r)).json()
  assert.deepEqual(await send(report(id, 1)), { last_seq: 1 })
  const page = await (await form('/connect-code', { find: 'yes' }, cookie)).text()
  const code = /PROVIAN_RECORDER_CODE=([A-Z0-9-]{14}) sh/.exec(page)[1]
  const { connection_id: other, find } = await (await pc.connect(code)).json()
  assert.equal(find, true)
  await form('/find', { connection: other }, await signIn('other@example.com'))
  assert.deepEqual(await send(report(other, 1)), { last_seq: 1 })
  await form('/find', { connection: other }, cookie)
  const request = await send(report(other, 2))
  assert.ok(request.find.id)
  assert.deepEqual(await send(report(other, 2)), request)
  const found = report(other, 3, 300_000).days
  await send(report(other, 3, 60_000, { found }))
  found[0].measures.active_ms = 420_000
  await send(report(other, 4, 60_000, { found }))
  const key = other + '/' + REF + '/' + found[0].day
  assert.equal((await store.get('days', key)).measures.active_ms, 60_000)
  assert.equal((await store.get('found', key)).measures.active_ms, 420_000)
  const html = await (await fetch(base, { headers: { cookie } })).text()
  assert.match(html, /Found on this computer[\s\S]*7 min/)
  for (const k of ['hands_on_ms', 'commits', 'person_messages', 'path']) {
    const invalid = [{ ...found[0], measures: { ...found[0].measures, [k]: 1 } }]
    assert.equal((await pc.post('/recorder/reports', report(other, 5, 1, { found: invalid }))).status, 400)
  }
})
