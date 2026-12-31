'use client'

import { useEffect, useState } from 'react'
import { openAnswer, openNames, sealedOf, type OpenedAnswer } from '@/lib/receipt/private'
import type { Receipt, ReceiptAnswer, ReceiptAnswerEntry, ReceiptBurn, ReceiptLine, ReceiptMeasures, ReceiptPrivateText } from '@/lib/receipt/receipt-wire'
import { answerName, lineName, measuresOf, number, pvt, range, time, WITNESS } from './copy'

export const CARD = 'rounded-2xl border border-white/10 bg-surface p-6'
export const H2 = 'mt-14 font-display text-3xl font-semibold tracking-[-0.02em]'
export const LINK = 'text-provian-blue-bright underline'

const SCOPE: Record<Receipt['scope']['kind'], string> = { project: 'One project', range: 'A date range', milestone: 'One milestone' }

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="min-w-0"><dt className="text-sm text-text-secondary">{label}</dt><dd className="mt-1 break-words text-lg">{children}</dd></div>
}

/** What an owner's own machine recorded: tools, models and figures. */
function Recorded({ tools, models, measures }: { tools?: readonly string[]; models?: readonly string[]; measures?: ReceiptMeasures }) {
  const rows = [
    ...(tools ? [{ label: 'Tools', value: tools.join(', ') }] : []),
    ...(models ? [{ label: 'Models', value: models.join(', ') }] : []),
    ...(measures ? measuresOf(measures) : []),
  ]
  return (
    <dl className="mt-3 grid gap-x-8 gap-y-3 sm:grid-cols-2">
      {rows.map(({ label, value }) => (
        <div key={label} className="flex min-w-0 items-baseline justify-between gap-4 border-b border-white/10 pb-2">
          <dt className="shrink-0 text-text-secondary">{label}</dt><dd className="min-w-0 break-words text-right">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

function Line({ line, note }: { line: ReceiptLine; note: string | undefined }) {
  return (
    <li className={CARD}>
      <p className="text-sm text-text-secondary">Line {line.n}</p>
      <h3 className="mt-1 break-words text-xl font-semibold">{lineName(line)}</h3>
      {line.kind === 'work' && <p className="mt-2 text-text-secondary">{range(line.first_at_ms, line.last_at_ms)}</p>}
      {line.kind === 'measure' && <p className="mt-2 text-text-secondary">{range(line.from_ms, line.to_ms)}</p>}
      <p className="mt-2 leading-7">{WITNESS[line.witness]}</p>
      {line.kind === 'note' && (note !== undefined
        ? <blockquote className="mt-3 whitespace-pre-wrap break-words border-l-2 border-white/20 pl-4 leading-7">{note}</blockquote>
        : <p className="mt-3 text-text-secondary">This note is encrypted, and this link does not open it.</p>)}
      {line.kind === 'measure' && <Recorded {...line} />}
      {line.kind === 'work' && line.detail && (
        <>
          <p className="mt-5 text-sm text-text-secondary">Recorded on the owner’s machine about these acts. Not anchored on Base.</p>
          <Recorded {...line.detail} />
        </>
      )}
    </li>
  )
}

export function ReceiptView({ receipt, burn, linkKey }: { receipt: Receipt; burn: ReceiptBurn | null; linkKey: CryptoKey | null }) {
  // undefined while it is being opened, null when this link does not open it.
  const [names, setNames] = useState<ReceiptPrivateText | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void (linkKey === null ? Promise.resolve(null) : openNames(linkKey, receipt)).then((opened) => { if (live) setNames(opened) })
    return () => { live = false }
  }, [receipt, linkKey])

  const { issuer, scope, lines, hidden } = receipt
  const total = lines.length + hidden.length
  const written = names ? ([['Title', names.title], ['Project', names.project], ['Client', names.client], ['Milestone', names.milestone]] as const)
    .filter((entry): entry is readonly [typeof entry[0], string] => Boolean(entry[1])) : []
  return (
    <>
      <h2 className={H2}>What it covers</h2>
      {written.length > 0 && (
        <div className={`mt-6 ${CARD}`}>
          <p className="text-sm text-text-secondary">Names the owner wrote. Only people with the full link can read them.</p>
          <dl className="mt-4 grid gap-6 sm:grid-cols-2">{written.map(([label, value]) => <Field key={label} label={label}>{value}</Field>)}</dl>
        </div>
      )}
      {names === null && (
        <p className="mt-6 max-w-2xl leading-7 text-text-secondary">
          The names and notes in this receipt are encrypted, and this link does not open them. The rest of the receipt is complete. To read them, ask its owner for the full link.
        </p>
      )}
      <dl className={`mt-6 grid gap-6 sm:grid-cols-2 ${CARD}`}>
        <Field label={issuer.kind === 'agent' ? 'Issued by an agent, from wallet' : 'Issued by a person, from wallet'}>
          <a className={`${LINK} break-all font-mono text-sm`} href={`https://basescan.org/address/${issuer.address}`} rel="noreferrer">{issuer.address}</a>
        </Field>
        <Field label="Issued">{time(receipt.issued_at_ms)}</Field>
        <Field label="Scope">{SCOPE[scope.kind]}<span className="mt-1 block text-base text-text-secondary">{range(scope.from_ms, scope.to_ms)}</span></Field>
        {burn && (
          <Field label="Burned to publish it">
            <a className={LINK} href={`https://basescan.org/tx/${burn.tx_hash}`} rel="noreferrer">{pvt(burn.amount_atomic)}</a>
          </Field>
        )}
      </dl>

      <h2 className={H2}>Lines</h2>
      <p className="mt-3 max-w-2xl leading-7">
        {hidden.length === 0
          ? `The owner hid none of the ${number(total)} ${total === 1 ? 'line' : 'lines'}.`
          : `The owner hid ${number(hidden.length)} of the ${number(total)} lines.`}
        <span className="text-text-secondary"> This count covers only this receipt. An owner can also choose a narrower scope.</span>
      </p>
      <ol className="mt-6 space-y-4">{lines.map((line) => <Line key={line.n} line={line} note={names?.notes?.[String(line.n)]} />)}</ol>
    </>
  )
}

function Answer({ receiptId, answer, answers, linkKey }: { receiptId: string; answer: ReceiptAnswer; answers: readonly ReceiptAnswerEntry[]; linkKey: CryptoKey | null }) {
  const [opened, setOpened] = useState<OpenedAnswer | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    const sealed = sealedOf(answers, answer)
    void (linkKey === null || sealed === undefined ? Promise.resolve(null) : openAnswer(linkKey, receiptId, sealed, answer))
      .then((inside) => { if (live) setOpened(inside) })
    return () => { live = false }
  }, [answer, answers, linkKey, receiptId])
  return (
    <li className={CARD}>
      <h3 className="text-xl font-semibold">{answerName(answer)}</h3>
      <p className="mt-1 text-text-secondary">{time(answer.answered_at_ms)}</p>
      {opened && <p className="mt-3 break-words">{opened.email !== null
        ? <>From {opened.email}. Provian emailed a code to this address and got it back.</>
        : 'The address written in this answer is not the one Provian confirmed.'}</p>}
      {opened?.text && <blockquote className="mt-3 whitespace-pre-wrap break-words border-l-2 border-white/20 pl-4 leading-7">{opened.text}</blockquote>}
      {opened === null && <p className="mt-3 text-text-secondary">From an email address Provian confirmed. The address and the words are encrypted, and this link does not open them.</p>}
    </li>
  )
}

/** Only answers whose signature was checked are listed. */
export function Answers({ receiptId, checked, answers, linkKey }: { receiptId: string; checked: readonly ReceiptAnswer[]; answers: readonly ReceiptAnswerEntry[]; linkKey: CryptoKey | null }) {
  if (checked.length === 0) return null
  return (
    <>
      <h2 className={H2}>Answers</h2>
      <ol className="mt-6 space-y-4">
        {checked.map((answer) => <Answer key={answer.answer_id} receiptId={receiptId} answer={answer} answers={answers} linkKey={linkKey} />)}
      </ol>
    </>
  )
}
