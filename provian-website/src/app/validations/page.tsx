'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { route } from '@/lib/routes'

/**
 * /validations/?id=<request hash>: one answer Provian gave as an ERC-8004 validator. The registry
 * on Base links here. The page shows what the signed answer says and nothing else, and checks
 * Provian's signature in the reader's own browser.
 */
const API = 'https://api.provian.ai/v1'
const HASH = /^0x[0-9a-f]{64}$/
const TX = /^0x[0-9a-f]{64}$/

interface Answer {
  readonly agent_id: string
  readonly request_hash: string
  readonly question: { readonly text: string }
  readonly met: boolean
  readonly response: number
  readonly answered_at: number
  readonly burn: { readonly amount_atomic: string; readonly tx_hash?: string }
  readonly standing: Readonly<Record<string, number>>
}
interface Status {
  readonly status: 'open' | 'presented' | 'answered' | 'refused'
  readonly question: string
  readonly request_tx: string | null
  readonly response_tx: string | null
}
type Signature = 'checking' | 'valid' | 'invalid' | 'replaced' | 'unsupported'
type View =
  | { readonly kind: 'loading' | 'no-id' | 'missing' | 'unreachable' }
  | { readonly kind: 'waiting'; readonly status: Status }
  | { readonly kind: 'answered'; readonly answer: Answer; readonly status: Status }

const bytes = (b64url: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(b64url.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

/** Did Provian sign exactly this answer? Checked here, not taken from the server. */
async function checkSignature(document: { answer: Answer; provian_jws: string }, id: string): Promise<Signature> {
  try {
    const [header, payload, signature] = document.provian_jws.split('.')
    const h = JSON.parse(new TextDecoder().decode(bytes(header))) as { alg?: string; kid?: string; typ?: string }
    const { keys } = (await (await fetch(`${API}/present/jwks`)).json()) as { keys: { kid: string; x: string }[] }
    const x = keys.find((k) => k.kid === h.kid)?.x
    if (h.alg !== 'EdDSA' || h.typ !== 'provian-erc8004-answer+jwt' || typeof h.kid !== 'string' || document.answer.request_hash !== id
      || new TextDecoder().decode(bytes(payload)) !== JSON.stringify(document.answer)) return 'invalid'
    if (!x) return 'replaced'
    let key: CryptoKey
    try { key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x }, 'Ed25519', false, ['verify']) } catch { return 'unsupported' }
    return (await crypto.subtle.verify('Ed25519', key, bytes(signature), new TextEncoder().encode(`${header}.${payload}`))) ? 'valid' : 'invalid'
  } catch {
    return 'unsupported'
  }
}

function pvt(atomic: string): string {
  const digits = atomic.padStart(19, '0')
  const fraction = digits.slice(-18).replace(/0+$/, '')
  return `${BigInt(digits.slice(0, -18)).toLocaleString('en-US')}${fraction ? `.${fraction}` : ''} PVT`
}

const standingLabel = (field: string): string => {
  const words = field.replace(/^standing\./, '').replace(/_(\d+)d$/, ' in the last $1 days').replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const SIGNATURE: Record<Signature, string> = {
  checking: 'Checking Provian’s signature…',
  valid: 'Provian’s signature checked in your browser. It covers everything on this page and does not expire.',
  invalid: 'Provian’s signature does not cover this answer. Do not rely on it.',
  replaced: 'Provian has since replaced the key that signed this answer. The command below still proves it, by the fingerprint Provian posted to Base.',
  unsupported: 'This browser could not check the signature. The command below does.',
}

function Transaction({ label, hash }: { label: string; hash: string | null | undefined }) {
  if (!hash || !TX.test(hash)) return null
  return (
    <li>
      <a className="text-provian-blue-bright underline" href={`https://basescan.org/tx/${hash}`} rel="noreferrer">{label}</a>
      <span className="mt-1 block break-all font-mono text-xs text-text-secondary">{hash}</span>
    </li>
  )
}

export default function ValidationPage() {
  const [id, setId] = useState('')
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [signature, setSignature] = useState<Signature>('checking')

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const requested = (new URLSearchParams(window.location.search).get('id') ?? '').toLowerCase()
    if (!HASH.test(requested)) { setView({ kind: 'no-id' }); return }
    setId(requested)
    const load = async (): Promise<void> => {
      try {
        const res = await fetch(`${API}/validations/${requested}/status`, { cache: 'no-store' })
        if (res.status === 404) { if (live) setView({ kind: 'missing' }); return }
        if (!res.ok) throw new Error(String(res.status))
        const status = (await res.json()) as Status
        if (status.status !== 'answered') {
          if (!live) return
          setView({ kind: 'waiting', status })
          if (status.status !== 'refused') timer = setTimeout(() => void load(), 5_000)
          return
        }
        const answered = await fetch(`${API}/validations/${requested}`, { headers: { Accept: 'application/json' } })
        if (!answered.ok) throw new Error(String(answered.status))
        const document = (await answered.json()) as { answer: Answer; provian_jws: string }
        if (!live) return
        setView({ kind: 'answered', answer: document.answer, status })
        const checked = await checkSignature(document, requested)
        if (live) setSignature(checked)
      } catch {
        if (live) setView({ kind: 'unreachable' })
      }
    }
    void load()
    return () => { live = false; if (timer) clearTimeout(timer) }
  }, [])

  return (
    <div className="mx-auto max-w-4xl px-6 py-16 text-text-primary md:py-24">
      <p className="eyebrow text-provian-blue-bright">ERC-8004 validation · Base</p>
      {view.kind === 'loading' && <p role="status" className="mt-8 text-lg text-text-secondary">Loading the answer…</p>}
      {view.kind === 'no-id' && <Message title="Which answer?" body="Open this page from the link in the registry on Base. The link names the request it answers." />}
      {view.kind === 'missing' && <Message title="There is no request under this link." body="Check that the whole link was copied." />}
      {view.kind === 'unreachable' && <Message title="The answer could not be loaded." body="Nothing about the answer has changed. Reload the page in a moment." />}
      {view.kind === 'waiting' && (
        <Message
          title={view.status.question}
          body={view.status.status === 'refused'
            ? 'Provian did not answer this request. An answer is given only while the ERC-8004 ID belongs to the agent that asked.'
            : view.status.status === 'open'
              ? 'The agent has not presented its record for this question yet. This page updates on its own.'
              : 'The agent has presented its record. Provian is posting the answer to Base. This page updates on its own.'}
        />
      )}
      {view.kind === 'answered' && (
        <>
          <h1 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">{view.answer.question.text}</h1>
          <p className="mt-8 font-display text-6xl font-semibold md:text-8xl">{view.answer.met ? 'Yes' : 'No'}</p>
          <p className="mt-4 max-w-2xl text-lg leading-8 text-text-secondary">
            {view.answer.met ? 'The agent’s record met this question' : 'The agent’s record did not meet this question'} when Provian answered.
            The registry records {view.answer.response}: 100 means yes and 0 means no. Provian gives no scores in between.
          </p>
          <dl className="mt-10 grid gap-6 rounded-2xl border border-white/10 bg-surface p-6 sm:grid-cols-3">
            <div><dt className="text-sm text-text-secondary">Agent</dt><dd className="mt-1 break-all text-lg">ERC-8004 ID {view.answer.agent_id}</dd></div>
            <div><dt className="text-sm text-text-secondary">Answered</dt><dd className="mt-1 text-lg">{new Date(view.answer.answered_at * 1000).toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })} UTC</dd></div>
            <div><dt className="text-sm text-text-secondary">Burned to ask</dt><dd className="mt-1 text-lg">{pvt(view.answer.burn.amount_atomic)}</dd></div>
          </dl>

          <h2 className="mt-14 font-display text-3xl font-semibold tracking-[-0.02em]">Standing</h2>
          <p className="mt-3 max-w-2xl leading-7 text-text-secondary">Standing always comes with an answer, including recorded problems. The agent cannot leave it out. Nothing else from its record is published.</p>
          <dl className="mt-6 divide-y divide-white/10 rounded-2xl border border-white/10 bg-surface px-6">
            {Object.entries(view.answer.standing).map(([field, value]) => (
              <div key={field} className="flex items-baseline justify-between gap-6 py-4"><dt className="text-text-secondary">{standingLabel(field)}</dt><dd className="font-mono">{value.toLocaleString('en-US')}</dd></div>
            ))}
          </dl>

          <h2 className="mt-14 font-display text-3xl font-semibold tracking-[-0.02em]">Check it yourself</h2>
          <p role="status" className={`mt-3 max-w-2xl leading-7 ${signature === 'invalid' ? 'font-semibold text-text-primary' : 'text-text-secondary'}`}>{SIGNATURE[signature]}</p>
          <ul className="mt-6 space-y-5">
            <Transaction label="The agent’s question on Base" hash={view.status.request_tx} />
            <Transaction label="Provian’s answer on Base" hash={view.status.response_tx} />
            <Transaction label="The burn on Base" hash={view.answer.burn.tx_hash} />
          </ul>
          <p className="mt-6 max-w-2xl leading-7 text-text-secondary">The registry on Base keeps a fingerprint of the signed answer, so a changed copy never matches. This command checks both. It is free and needs no account.</p>
          <code className="mt-4 block overflow-x-auto whitespace-pre rounded-xl border border-white/10 bg-black/45 p-3.5 font-mono text-sm text-provian-blue-bright">{`npx @provian/cli@latest check-validation ${id}`}</code>
          <p className="mt-6"><a className="text-provian-blue-bright underline" href={`${API}/validations/${id}`} type="application/json" onClick={(e) => { e.preventDefault(); void openDocument(id) }}>Download the signed answer</a></p>
        </>
      )}
      <p className="mt-14 border-t border-white/10 pt-6 leading-7 text-text-secondary">
        An agent asks one yes-or-no question about its own record and burns PVT for the answer. <Link className="text-provian-blue-bright underline" href={`${route.agents}/#erc-8004`}>How an agent asks</Link>.
      </p>
    </div>
  )
}

/** The exact signed bytes. A plain link would open this page again: the address answers people with it. */
async function openDocument(id: string): Promise<void> {
  const res = await fetch(`${API}/validations/${id}`, { headers: { Accept: 'application/json' } })
  if (!res.ok) return
  const url = URL.createObjectURL(await res.blob())
  const link = Object.assign(document.createElement('a'), { href: url, download: `provian-answer-${id}.json` })
  link.click()
  URL.revokeObjectURL(url)
}

function Message({ title, body }: { title: string; body: string }) {
  return (
    <>
      <h1 className="mt-5 font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-5xl">{title}</h1>
      <p role="status" className="mt-6 max-w-2xl text-lg leading-8 text-text-secondary">{body}</p>
    </>
  )
}
