/** The app's pages, as plain HTML. Everything that came from a person or a recorder is escaped. */
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const count = (n) => new Intl.NumberFormat('en-US').format(n)
const time = (ms) => { const m = Math.round(ms / 60_000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min` }
const when = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`

const STYLE = `
:root{color-scheme:light dark;--ink:#17202a;--soft:#5b6875;--line:#d8dee4;--back:#fff;--field:#f5f7f9;--act:#0b5cad;--act-ink:#fff}
@media(prefers-color-scheme:dark){:root{--ink:#e8edf2;--soft:#9aa7b4;--line:#2c3742;--back:#11171d;--field:#1a222a;--act:#7db7f0;--act-ink:#0c1319}}
*{box-sizing:border-box}body{margin:0;background:var(--back);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:60rem;margin:0 auto;padding:2rem 1.25rem 4rem}header{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;flex-wrap:wrap}
h1{font-size:1.5rem;margin:0 0 1rem}h2{font-size:1.125rem;margin:2.5rem 0 .75rem}h3{font-size:1rem;margin:0}p{margin:.5rem 0;max-width:42rem}.soft{color:var(--soft)}
label{display:block;margin:1rem 0 .25rem}input{font:inherit;color:inherit;background:var(--field);border:1px solid var(--line);border-radius:6px;padding:.6rem .75rem;width:100%;max-width:24rem}
input[type=checkbox]{width:auto}
button{font:inherit;border:0;border-radius:6px;padding:.6rem 1rem;background:var(--act);color:var(--act-ink);cursor:pointer;margin-top:1rem}
button.plain{background:none;color:var(--act);padding:.25rem 0;margin:0;text-decoration:underline}:focus-visible{outline:2px solid var(--act);outline-offset:2px}
pre{background:var(--field);border:1px solid var(--line);border-radius:6px;padding:.75rem;overflow-x:auto;font-size:.875rem}
.row{display:flex;justify-content:space-between;gap:1rem;padding:.75rem 0;border-top:1px solid var(--line);flex-wrap:wrap}
.project{border-top:1px solid var(--line);padding:1.25rem 0}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(9rem,1fr));gap:.75rem 1.25rem;margin:1rem 0}
dt{color:var(--soft);font-size:.875rem}dd{margin:0;font-variant-numeric:tabular-nums;font-weight:600}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:.875rem}th,td{text-align:left;padding:.4rem .75rem .4rem 0;border-top:1px solid var(--line);white-space:nowrap}th{color:var(--soft);font-weight:400}
.error{color:#b3261e}@media(prefers-color-scheme:dark){.error{color:#f2a49e}}`

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`
const problem = (text) => (text ? `<p class="error" role="alert">${esc(text)}</p>` : '')

export const messagePage = (name, text) => page(name, `<h1>${esc(name)}</h1><p>${esc(text)}</p><p><a href="/">Start page</a></p>`)

export const signInPage = (name, error) => page(name, `<h1>${esc(name)}</h1><p>See time with AI tools and time coding by hand, by project.</p>${problem(error)}
<form method="post" action="/sign-in"><label for="email">Your email</label><input id="email" name="email" type="email" autocomplete="email" required><button>Email me a code</button></form>`)

export const codePage = (name, email, error) => page(name, `<h1>Enter your code</h1><p>We sent a 6-digit code to ${esc(email)}. It works for 10 minutes.</p>${problem(error)}
<form method="post" action="/sign-in/code"><input type="hidden" name="email" value="${esc(email)}"><label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required><button>Sign in</button></form>
<p><a href="/">Use another email</a></p>`)

function installLines(host, code) {
  return `<p>On the computer you work on, run this in a terminal. It installs the recorder and connects it to your account.</p>
<h3>Mac or Linux</h3><pre>curl -fsSL https://provian.ai/install.sh | PROVIAN_RECORDER_APP=${esc(host)} PROVIAN_RECORDER_CODE=${esc(code)} sh</pre>
<h3>Windows (PowerShell)</h3><pre>$env:PROVIAN_RECORDER_APP='${esc(host)}'; $env:PROVIAN_RECORDER_CODE='${esc(code)}'; irm https://provian.ai/install.ps1 | iex</pre>
<p class="soft">The code works once, for 15 minutes. Then say which folder is which project:</p><pre>provian recorder project add ~/code/shop --name "Shop"</pre>
<p class="soft">This app gets times, counts, tool and model names, and your project's name. Your prompts, code, commands, file names and conversations stay on your computer.</p>`
}

/** One project's days added up. Projects with the same name on two computers are shown together. */
export function projectTotals(connections, days) {
  const names = new Map(connections.flatMap((c) => c.projects.map((p) => [p.ref, p.name])))
  const out = new Map()
  for (const name of names.values()) if (!out.has(name)) out.set(name, { name, measures: {}, judged: 0, directed: 0, tools: new Set(), models: new Set(), unknown: new Set(), days: new Set() })
  for (const d of days) {
    const t = out.get(names.get(d.project_ref))
    if (!t) continue
    for (const [k, v] of Object.entries(d.measures)) if (k !== 'directed_share_bps') t.measures[k] = (t.measures[k] ?? 0) + v
    // A share is averaged over the responses it was taken from.
    if (d.measures.directed_share_bps !== undefined) { const n = d.measures.model_responses ?? 0; t.judged += n; t.directed += n * d.measures.directed_share_bps }
    for (const x of d.tools) t.tools.add(x)
    for (const x of d.models) t.models.add(x)
    for (const x of d.person_unknown) t.unknown.add(x)
    t.days.add(d.day)
  }
  return [...out.values()].sort((a, b) => (b.measures.active_ms ?? 0) - (a.measures.active_ms ?? 0))
}

function projectBlock(p) {
  const m = p.measures
  const figures = [
    ['AI time', time(m.active_ms ?? 0)],
    ...(m.hands_on_ms !== undefined ? [['Hands-on time', time(m.hands_on_ms)]] : []),
    ['Sessions', count(m.sessions ?? 0)], ['Model responses', count(m.model_responses ?? 0)],
    ...(m.input_tokens !== undefined ? [['Tokens in', count(m.input_tokens)]] : []), ...(m.output_tokens !== undefined ? [['Tokens out', count(m.output_tokens)]] : []),
    ['Commits', count(m.commits ?? 0)], ['Files changed', count(m.files_changed ?? 0)], ['Lines added', count(m.lines_added ?? 0)], ['Lines removed', count(m.lines_removed ?? 0)],
    ...(m.person_messages !== undefined ? [['Messages you wrote', count(m.person_messages)]] : []), ...(p.judged ? [['Directed by you', `${Math.round(p.directed / p.judged / 100)}%`]] : []),
  ]
  return `<section class="project"><h3>${esc(p.name)}</h3><p class="soft">${p.days.size ? `${p.days.size} ${p.days.size === 1 ? 'day' : 'days'} with work` : 'No work recorded yet'}${p.tools.size ? `. ${esc([...p.tools].join(', '))}` : ''}${p.models.size ? `. ${esc([...p.models].join(', '))}` : ''}</p>
<dl>${figures.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>${p.unknown.size ? `<p class="soft">For some work with ${esc([...p.unknown].join(', '))}, it isn't known who wrote the messages, so it is left out of the last two figures.</p>` : ''}</section>`
}

/** A status comes every five minutes. Two missed in a row, with a minute to spare, is a gap. */
const STATUS_LATE_MS = 11 * 60_000

/** What a computer last said of itself, or that it has gone quiet. It claims no reason for the silence. */
export function statusLine(s, now) {
  if (!s) return ''
  if (now - s.at > STATUS_LATE_MS) return `Nothing heard since ${when(s.at)}: the computer is off or offline, or the recorder stopped`
  const missed = s.recording.sources.filter((x) => !x.covered).map((x) => x.tool)
  return [
    s.recording.on ? `Recording since ${when(s.recording.since_ms)}` : 'The recorder is running but not recording',
    ...(missed.length ? [`Not recorded: ${missed.join(', ')}`] : []),
    ...(s.dropped ? [`${count(s.dropped)} actions were dropped`] : []), ...(s.unread ? [`${count(s.unread)} records could not be read`] : []),
  ].join('. ')
}

const computerName = (s) => [s?.name, s?.agent].filter(Boolean).join(', ')

export function dashboardPage({ now = Date.now(), name, account, host, connections, days, found = [], actions, connectCode }) {
  const live = connections.filter((c) => !c.ended_at)
  const projects = projectTotals(connections, days)
  return page(name, `<header><h1>${esc(name)}</h1><form method="post" action="/sign-out"><span class="soft">${esc(account)}</span> <button class="plain">Sign out</button></form></header>
<h2>Projects, this month and last</h2>${projects.length ? projects.map(projectBlock).join('') : `<p>${live.length ? 'Your computer is connected. Say which folder is which project to see its work here:</p><pre>provian recorder project add ~/code/shop --name "Shop"</pre>' : 'Connect a computer to see your work here.</p>'}`}
<p class="soft">These figures were recorded on your computer. They are not proof.</p>
${found.length ? `<h2>Found on this computer</h2><p>Old session files show when an AI tool worked. Anyone with the computer could change those times.</p>
<div class="table"><table><thead><tr><th>Project</th><th>Day (UTC)</th><th>AI time</th><th>Sessions</th><th>Tools</th><th>Models</th></tr></thead><tbody>${found.sort((a,b) => b.day.localeCompare(a.day)).map(d => {
  const p = connections.find(c => c.id === d.connection_id)?.projects.find(p => p.ref === d.project_ref)
  return `<tr><td>${esc(p?.name ?? d.project_ref)}</td><td>${esc(d.day)}</td><td>${time(d.measures.active_ms)}</td><td>${count(d.measures.sessions)}</td><td>${esc(d.tools.join(', '))}</td><td>${esc(d.models.join(', '))}</td></tr>`
}).join('')}</tbody></table></div>` : ''}
<h2>Computers</h2>${live.map((c) => `<div class="row"><div>${computerName(c.status) ? `${esc(computerName(c.status))}<br>` : ''}Connected ${esc(when(c.connected_at))}<br><span class="soft">${c.last_seen ? `Last report ${esc(when(c.last_seen))}` : 'No report yet'}${c.status ? `<br>${esc(statusLine(c.status, now))}` : ''}</span></div>${c.find ? `<form method="post" action="/find"><input type="hidden" name="connection" value="${esc(c.id)}"><button>Find earlier AI work in my projects</button></form>` : ''}<form method="post" action="/disconnect"><input type="hidden" name="connection" value="${esc(c.id)}"><button class="plain">Disconnect</button></form></div>`).join('')}
${connectCode ? installLines(host, connectCode) : `<form method="post" action="/connect-code"><label><input type="checkbox" name="find" value="yes"> Let me ask this computer to find up to a year of earlier AI work in my projects and send the daily figures.</label><button>Connect a computer</button></form>`}
${actions.length ? `<h2>Actions today</h2><div class="table"><table><thead><tr><th>Time</th><th>Agent</th><th>Type</th><th>Tool</th><th>Result</th></tr></thead><tbody>${actions.map((a) => `<tr><td>${esc(when(a.at_ms))}</td><td>${esc(a.agent)}</td><td>${esc(a.type)}</td><td>${esc(a.tool)}</td><td>${esc(a.result)}</td></tr>`).join('')}</tbody></table></div>` : ''}`)
}
