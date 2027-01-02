import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApp } from '../server.mjs'
import { isReport } from '../report.mjs'
import { dashboardPage } from '../pages.mjs'

test('the document, report validator and dashboard agree about hands-on time', async () => {
  const app = createApp({ origin: 'https://app.example.com' })
  let document
  await app({ method: 'GET', url: '/.well-known/provian-recorder' }, {
    writeHead(status) { assert.equal(status, 200) },
    end(body) { document = JSON.parse(body) },
  })
  assert.deepEqual(document.measures, ['hands_on_ms'])
  const ref = 'prj_' + '1'.repeat(32)
  const projects = [{ ref, name: 'Shop' }]
  const day = { day: '2027-01-01', project_ref: ref, from_ms: 1, to_ms: 2, tools: [], models: [], person_unknown: [] }
  const report = (measures) => ({
    v: 1, connection_id: 'a', seq: 1, sent_at_ms: 2, recorder_version: '1.35.0', proof_since_ms: null,
    projects, days: [{ ...day, measures }],
  })
  assert.ok(isReport(report({ active_ms: 1 })))
  assert.ok(!isReport(report({ hands_on_ms: -1 })))
  assert.ok(!isReport(report({ hands_on_ms: 1, path: 'private' })))
  const work = report({ active_ms: 3_600_000, hands_on_ms: 900_000 })
  assert.ok(isReport(work))
  const html = dashboardPage({ connections: [{ projects, ended_at: 1 }], days: work.days, actions: [] })
  assert.match(html, /AI time<.*1 h 0 min/)
  assert.match(html, /Hands-on time<.*15 min/)
})
