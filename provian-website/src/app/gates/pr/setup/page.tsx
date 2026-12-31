'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { PR_GATE_SETUP_API, repositoryName } from '@/lib/prGate'

const INSTALL_URL = 'https://github.com/apps/provian-git-witness/installations/new'
const DEVICE_URL = 'https://github.com/login/device'
const POLL_MS = 10_000
const FIELD = 'w-full min-w-0 rounded-lg border border-white/20 bg-void p-3'
const LINK = 'text-provian-blue-bright underline'

interface Gate {
  repository: string; enabled: boolean; burn_pvt: string | null; exempt_bots: string[]; reviewers: string[]
  minimum_burn_pvt: string; maximum_burn_pvt: string
}

const ERRORS: Record<string, string> = {
  app_not_installed_or_not_a_maintainer: 'Either the app is not installed on this repository, or your GitHub account does not have the Admin or Maintain role there. Install the app in step 2, or ask someone who maintains the repository.',
  gate_is_fixed_here: 'This is one of Provian’s own repositories. Its burn is fixed at 50 PVT.',
  private_repository: 'The gate works on public repositories only.',
  exempt_bots_invalid: 'Write each bot the way GitHub shows it, such as dependabot[bot] or Copilot. You can list up to 20.',
  reviewers_invalid: 'List up to 5 GitHub usernames, separated by commas.',
  reviewer_needs_write_access: 'Every reviewer needs write access to the repository.',
  rate_limited: 'Too many requests. Wait a minute, then try again.',
}
const list = (text: string): string[] => text.split(/[\s,]+/).filter(Boolean)

/** The GitHub sign-in lives in this page's memory only: closing the tab ends it here. */
export default function PullRequestGateSetupPage() {
  const [session, setSession] = useState('')
  const [code, setCode] = useState('')
  const [login, setLogin] = useState('')
  const [repo, setRepo] = useState('')
  const [gate, setGate] = useState<Gate | null>(null)
  const [burn, setBurn] = useState('')
  const [bots, setBots] = useState('')
  const [reviewers, setReviewers] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const name = repositoryName(repo)

  const signOut = () => { setSession(''); setCode(''); setLogin(''); setGate(null) }
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(`${PR_GATE_SETUP_API}${path}`, { cache: 'no-store', ...init,
      headers: { ...(session ? { Authorization: `Bearer ${session}` } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}) } })
    const value = await res.json()
    if (res.ok) return value
    if (value.error === 'github_sign_in_required') { signOut(); throw new Error('Your GitHub sign-in ended. Sign in again.') }
    if (value.error === 'github_authorization_refused_restart_link') { signOut(); throw new Error('GitHub refused or expired that sign-in. Start again.') }
    if (value.error === 'burn_pvt_out_of_range') throw new Error(gate ? `Enter a burn from ${gate.minimum_burn_pvt} to ${gate.maximum_burn_pvt} PVT, with at most two decimals.` : 'That burn is out of range.')
    throw new Error(ERRORS[value.error] ?? 'The gate is temporarily unavailable. Try again shortly.')
  }
  const run = (action: () => Promise<void>) => async () => {
    if (busy) return
    setBusy(true); setMessage('')
    try { await action() }
    catch (e) { setMessage(e instanceof Error ? e.message : 'The gate is temporarily unavailable. Try again shortly.') }
    finally { setBusy(false) }
  }

  useEffect(() => {
    if (!session || login) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      let refused = false
      try {
        const res = await fetch(`${PR_GATE_SETUP_API}/sign-in`, { cache: 'no-store', headers: { Authorization: `Bearer ${session}` } })
        const value = await res.json()
        if (stopped) return
        if (value.status === 'approved') { setLogin(value.github_login); setCode(''); setMessage(''); return }
        refused = res.status === 401 || res.status === 403
      } catch { /* A dropped connection is asked again. */ }
      if (stopped) return
      if (refused) { setSession(''); setCode(''); setMessage('GitHub refused or expired that sign-in. Start again.'); return }
      timer = setTimeout(() => void check(), POLL_MS)
    }
    timer = setTimeout(() => void check(), POLL_MS)
    return () => { stopped = true; clearTimeout(timer) }
  }, [session, login])

  const show = (value: Gate) => {
    setGate(value); setBurn(value.burn_pvt ?? ''); setBots(value.exempt_bots.join(', ')); setReviewers(value.reviewers.join(', '))
  }
  const signIn = run(async () => {
    const value = await call('/sign-in', { method: 'POST' })
    setSession(value.session); setCode(value.user_code)
  })
  const load = run(async () => { setGate(null); show(await call(`/repos/${name}`)) })
  const save = (enabled: boolean) => run(async () => {
    const chosen = list(reviewers)
    const value: Gate = await call(`/repos/${name}`, { method: 'PUT', body: JSON.stringify(enabled
      ? { enabled, burn_pvt: burn.trim(), exempt_bots: list(bots), ...(chosen.length || gate?.reviewers.length ? { reviewers: chosen } : {}) }
      : { enabled }) })
    show(value)
    setMessage(value.enabled
      ? `The gate is on for ${value.repository}. PRs opened from now on by outside authors need a ${value.burn_pvt} PVT burn.`
      : `The gate is off for ${value.repository}. Open and closed PRs stay as they are.`)
  })

  return <main className="mx-auto max-w-4xl px-6 py-16 text-text-primary md:py-24">
    <p className="eyebrow text-provian-blue-bright">For maintainers</p>
    <h1 className="mt-5 font-display text-4xl font-semibold md:text-6xl">Run the PR gate on your repository.</h1>
    <p className="mt-6 max-w-3xl text-lg leading-8 text-text-secondary">When the gate is on, a pull request (PR) from an outside author closes as soon as it opens, with a comment that says how to clear it. The author burns the amount of PVT you set, once. Then the PR reopens and you are asked to review it. The burned PVT is destroyed; nobody receives it.</p>
    <ul className="mt-5 max-w-3xl list-disc space-y-2 pl-6 leading-7 text-text-secondary">
      <li>People with write access need no burn. Neither do the bots you list.</li>
      <li>PRs that are already open are left alone.</li>
      <li>The gate never merges a PR. You do.</li>
      <li>Changing the burn does not change it for a PR whose author already has a signed challenge.</li>
      <li>Turning the gate off, or uninstalling the app, leaves every PR as it is.</li>
    </ul>
    <div className="mt-10 grid min-w-0 grid-cols-1 gap-5 rounded-2xl border border-white/10 bg-surface p-4 sm:p-6">
      <h2 className="font-display text-xl font-semibold">1. Sign in with GitHub</h2>
      {login ? <p>Signed in as <strong>{login}</strong>. The sign-in lasts one hour. <button onClick={signOut} disabled={busy} className={LINK}>Sign out</button></p>
        : session ? <div className="grid gap-3 leading-7">
          <p>Open <a className={LINK} href={DEVICE_URL} target="_blank" rel="noreferrer">github.com/login/device</a>, enter this code, and approve Provian Git Witness:</p>
          <p className="font-mono text-2xl tracking-widest">{code}</p>
          <p className="text-text-secondary">Only enter a code you started here yourself. Never enter one that somebody sent you. This page continues by itself, up to 30 seconds after you approve.</p>
        </div>
        : <>
          <p className="leading-7 text-text-secondary">GitHub tells the gate which account you are. Provian asks GitHub, each time, whether that account has the Admin or Maintain role on the repository. You do not need a Provian wallet.</p>
          <button onClick={() => void signIn()} disabled={busy} className="btn-primary disabled:opacity-50">Sign in with GitHub</button>
        </>}

      <h2 className="mt-4 font-display text-xl font-semibold">2. Install the app</h2>
      <p className="leading-7 text-text-secondary"><a className={LINK} href={INSTALL_URL} target="_blank" rel="noreferrer">Install Provian Git Witness on GitHub</a> and choose the repository. Installing it does not turn the gate on. GitHub will list write access to code, which the app uses to merge on Provian’s own repositories. On yours, the gate asks GitHub for read access to code only.</p>

      <h2 className="mt-4 font-display text-xl font-semibold">3. Choose the repository</h2>
      <label className="grid min-w-0 grid-cols-1 gap-2">Public repository<input value={repo} disabled={busy} placeholder="owner/repository" onChange={(e) => { setRepo(e.target.value); setGate(null); setMessage('') }} autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} /></label>
      <button onClick={() => void load()} disabled={!login || !name || busy} className="btn-primary disabled:opacity-50">{busy ? 'Checking…' : 'Continue'}</button>

      {gate && <>
        <h2 className="mt-4 font-display text-xl font-semibold">4. Set the burn</h2>
        <p>The gate is <strong>{gate.enabled ? 'on' : 'off'}</strong> for {gate.repository}.</p>
        <label className="grid min-w-0 grid-cols-1 gap-2">Burn for each PR, in PVT ({gate.minimum_burn_pvt} to {gate.maximum_burn_pvt})<input inputMode="decimal" value={burn} disabled={busy} onChange={(e) => setBurn(e.target.value)} autoComplete="off" className={FIELD} /></label>
        <label className="grid min-w-0 grid-cols-1 gap-2">Bots that need no burn (optional)<input value={bots} disabled={busy} placeholder="dependabot[bot], renovate[bot]" onChange={(e) => setBots(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} /></label>
        <label className="grid min-w-0 grid-cols-1 gap-2">Who is asked to review (up to 5 GitHub usernames; you, if left empty the first time)<input value={reviewers} disabled={busy} onChange={(e) => setReviewers(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} className={FIELD} /></label>
        <div className="flex flex-wrap gap-4">
          <button onClick={() => void save(true)()} disabled={busy || !burn.trim()} className="btn-primary disabled:opacity-50">{gate.enabled ? 'Save changes' : 'Turn the gate on'}</button>
          {gate.enabled && <button onClick={() => void save(false)()} disabled={busy} className="btn-ghost disabled:opacity-50">Turn the gate off</button>}
        </div>
      </>}
      {message && <p role="status" className="min-w-0 break-words rounded-lg border border-white/15 p-4 leading-7">{message}</p>}
    </div>
    <p className="mt-8 leading-7 text-text-secondary">You can do all of this by API too. <Link className={LINK} href="/library/contributing#any-repository">Read how the gate works on any repository</Link>.</p>
  </main>
}
