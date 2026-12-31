'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { answerRequestOf, confirmAnswer, ReceiptApiError, startAnswer, type AnswerRequest } from '@/lib/receipt/api'
import type { Receipt, ReceiptAnswerEntry, ReceiptAnswerKind } from '@/lib/receipt/receipt-wire'
import { answerName, lineName, problem } from './copy'
import { CARD, H2 } from './ReceiptView'

const INPUT = 'mt-2 block w-full rounded-xl border border-white/20 bg-black/30 px-4 py-3 text-text-primary focus:border-provian-blue-bright focus:outline-none focus:ring-2 focus:ring-provian-blue-bright'
const CHOICE = 'flex cursor-pointer items-start gap-3 rounded-xl border border-white/10 px-4 py-3'
/** The relay sends no second email inside a minute, so the button waits as long. */
const RESEND_AFTER_MS = 60_000
/** The relay takes at most this many lines in one question. */
const MAX_LINES = 100

interface Pending { readonly request: AnswerRequest; readonly answerId: string; readonly expiresAt: number; readonly sends: number }

export function AnswerForm({ receipt, linkKey, onAnswered }: {
  receipt: Receipt
  linkKey: CryptoKey
  /** The signed answer, or null when it is already on the receipt. */
  onAnswered: (entry: ReceiptAnswerEntry | null) => void
}) {
  const [answer, setAnswer] = useState<ReceiptAnswerKind>('approved')
  const [lines, setLines] = useState<readonly number[]>([])
  const [text, setText] = useState('')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [pending, setPending] = useState<Pending | null>(null)
  const [canResend, setCanResend] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  // Kept until something in the answer changes, so trying again repeats the same request.
  const prepared = useRef<{ readonly from: string; readonly request: AnswerRequest } | null>(null)
  const codeInput = useRef<HTMLInputElement>(null)
  const finished = useRef<HTMLParagraphElement>(null)

  const sends = pending?.sends ?? 0
  useEffect(() => {
    if (sends === 0) return
    codeInput.current?.focus()
    setCanResend(false)
    const timer = setTimeout(() => setCanResend(true), RESEND_AFTER_MS)
    return () => clearTimeout(timer)
  }, [sends])
  useEffect(() => { if (done) finished.current?.focus() }, [done])

  async function run(step: () => Promise<void>): Promise<void> {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await step()
    } catch (failure) {
      const reason = failure instanceof ReceiptApiError ? failure.reason : ''
      if (reason === 'already_answered') {
        setDone(true)
        onAnswered(null)
      } else setError(problem(reason))
    } finally {
      setBusy(false)
    }
  }

  async function send(request: AnswerRequest): Promise<void> {
    const started = await startAnswer(receipt.receipt_id, request)
    setCode('')
    setPending({ request, ...started, sends: sends + 1 })
  }

  const submit = (event: FormEvent): Promise<void> => {
    event.preventDefault()
    return run(async () => {
      const draft = { answer, lines, email, text }
      const from = JSON.stringify(draft)
      if (prepared.current?.from !== from) {
        prepared.current = { from, request: await answerRequestOf(linkKey, receipt.receipt_id, draft, navigator.language) }
      }
      await send(prepared.current.request)
    })
  }

  const confirm = (event: FormEvent): Promise<void> => {
    event.preventDefault()
    return run(async () => {
      if (pending === null) return
      const entry = await confirmAnswer(receipt.receipt_id, pending.answerId, code.trim())
      setDone(true)
      onAnswered(entry)
    })
  }

  const kinds: readonly [ReceiptAnswerKind, string][] = [
    ['approved', 'Approve this receipt'],
    ...(receipt.scope.milestone_ref !== undefined ? [['milestone_accepted', 'Accept the milestone'] as [ReceiptAnswerKind, string]] : []),
    ['questioned', 'Ask a question'],
  ]
  const asking = answer === 'questioned'
  const status = <p role="alert" className="mt-4 leading-7 text-provian-gold-bright">{error}</p>

  return (
    <section aria-labelledby="answer">
      <h2 id="answer" className={H2}>Answer this receipt</h2>
      {done ? (
        <p ref={finished} tabIndex={-1} role="status" className={`mt-6 leading-7 ${CARD}`}>Your answer is recorded. It is listed above once this page has checked its signature.</p>
      ) : pending === null ? (
        <form onSubmit={(e) => void submit(e)} className={`mt-6 ${CARD}`}>
          <p className="leading-7 text-text-secondary">If this work was done for you, you can answer here. You need an email address, and no account or wallet.</p>
          <fieldset className="mt-6">
            <legend className="font-semibold">Your answer</legend>
            <div className="mt-3 grid gap-3">
              {kinds.map(([kind, label]) => (
                <label key={kind} className={CHOICE}>
                  <input type="radio" name="answer" className="mt-1.5 accent-provian-blue" checked={answer === kind} onChange={() => setAnswer(kind)} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </fieldset>
          {asking && (
            <fieldset className="mt-6">
              <legend className="font-semibold">Which lines?</legend>
              <p className="mt-1 text-sm text-text-secondary">Leave them all clear to ask about the whole receipt.</p>
              <div className="mt-3 grid max-h-80 gap-3 overflow-y-auto">
                {receipt.lines.map((line) => (
                  <label key={line.n} className={CHOICE}>
                    <input
                      type="checkbox" className="mt-1.5 accent-provian-blue" checked={lines.includes(line.n)}
                      disabled={lines.length >= MAX_LINES && !lines.includes(line.n)}
                      onChange={(e) => setLines(e.target.checked ? [...lines, line.n] : lines.filter((n) => n !== line.n))}
                    />
                    <span className="min-w-0 break-words">Line {line.n}: {lineName(line)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <label className="mt-6 block font-semibold">
            {asking ? 'Your question' : 'Message (optional)'}
            <textarea className={`${INPUT} font-normal`} rows={4} maxLength={4000} required={asking} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <label className="mt-6 block font-semibold">
            Your email address
            <input className={`${INPUT} font-normal`} type="email" autoComplete="email" maxLength={254} required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <p className="mt-6 leading-7">
            Provian will sign and publish your choice, {asking ? 'the lines you picked, ' : ''}the time and a fingerprint of your address, and anyone with the full link can read your address and your {asking ? 'question' : 'message'}.
          </p>
          <button type="submit" disabled={busy} className="btn-primary mt-6 disabled:opacity-60">{busy ? 'Sending…' : 'Email me a code'}</button>
          {status}
        </form>
      ) : (
        <form onSubmit={(e) => void confirm(e)} className={`mt-6 ${CARD}`}>
          <p role="status" className="break-words leading-7">
            {sends > 1 ? 'A new code is on its way to' : 'A six-digit code is on its way to'} {pending.request.email}. It works until {new Date(pending.expiresAt).toLocaleTimeString([], { timeStyle: 'short' })}.
          </p>
          <p className="mt-3 leading-7 text-text-secondary">Your answer: {answerName(pending.request)}. Entering the code signs it.</p>
          <label className="mt-6 block font-semibold">
            Code
            <input
              ref={codeInput} className={`${INPUT} max-w-48 font-mono text-2xl tracking-[0.3em]`} inputMode="numeric" autoComplete="one-time-code"
              pattern="\s*[0-9]{6}\s*" title="Six digits" required value={code} onChange={(e) => setCode(e.target.value)}
            />
          </label>
          <div className="mt-6 flex flex-wrap gap-3">
            <button type="submit" disabled={busy} className="btn-primary disabled:opacity-60">{busy ? 'Working…' : 'Sign my answer'}</button>
            <button type="button" disabled={busy || !canResend} className="btn-ghost disabled:opacity-60" onClick={() => void run(() => send(pending.request))}>Send a new code</button>
            <button type="button" disabled={busy} className="btn-ghost disabled:opacity-60" onClick={() => { setPending(null); setError('') }}>Change my answer</button>
          </div>
          <p className="mt-4 text-sm text-text-secondary">No email yet? Check your spam folder. You can send a new code after a minute.</p>
          {status}
        </form>
      )}
    </section>
  )
}
