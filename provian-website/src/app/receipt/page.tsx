'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { BadgeCheck, CircleHelp, Clock, TriangleAlert } from 'lucide-react'
import { route } from '@/lib/routes'
import { readEvidence, readReceipt, ReceiptApiError } from '@/lib/receipt/api'
import { readLink } from '@/lib/receipt/private'
import type { Receipt, ReceiptAnswerEntry, ReceiptEvidence } from '@/lib/receipt/receipt-wire'
import { checkReceipt, PUBLIC_BASE_RPCS, RECEIPT_MAX_FILE_BYTES, type Outcome } from '@/lib/receipt/verify'
import { AnswerForm } from './AnswerForm'
import { CHECKS, RESULT } from './copy'
import { Answers, CARD, H2, LINK, ReceiptView } from './ReceiptView'

/**
 * /receipt?id=rcp_…#k=…: one work receipt, checked in the reader's own browser with the published
 * verifier. The link's key opens the names and notes here and is sent nowhere. A reader can also
 * check an evidence file, which asks Provian for nothing.
 */
type Shown =
  | { readonly from: 'nothing' | 'loading' | 'missing' | 'unreachable' | 'bad-file' }
  | {
    readonly from: 'link' | 'file'
    /** Null when the receipt itself is malformed, so nothing in it can be shown. */
    readonly receipt: Receipt | null
    readonly evidence: ReceiptEvidence | null
  }
/** `no-evidence`: the evidence file did not load. `wrong`: what came back is not the receipt the link names. */
type Verdict = Outcome | 'checking' | 'no-evidence' | 'wrong'

// Read before the verifier has seen them, so an entry may be anything.
const statementsOf = (answers: readonly ReceiptAnswerEntry[]): Set<string | undefined> => new Set(answers.map((a) => a?.statement))

export default function ReceiptPage() {
  const [link, setLink] = useState<{ id: string | null; key: CryptoKey | null }>({ id: null, key: null })
  const [shown, setShown] = useState<Shown>({ from: 'loading' })
  const [verdict, setVerdict] = useState<Verdict>('checking')
  // Only the newest load or check may write to the page.
  const newest = useRef(0)

  const check = useCallback(async (from: 'link' | 'file', evidence: ReceiptEvidence, rpcs?: readonly string[]) => {
    const mine = ++newest.current
    setVerdict('checking')
    // Let the page say so before the hashing starts.
    await new Promise((resolve) => setTimeout(resolve, 0))
    let outcome: Verdict
    try { outcome = await checkReceipt(evidence, rpcs) } catch { outcome = 'no-evidence' }
    if (mine !== newest.current) return
    const readable = typeof outcome !== 'string' && outcome.report.hidden_count !== null
    setShown({ from, receipt: readable ? evidence.receipt : null, evidence })
    setVerdict(outcome)
  }, [])

  const load = useCallback(async (id: string) => {
    const mine = ++newest.current
    setVerdict('checking')
    const wrong = (): void => {
      setShown({ from: 'link', receipt: null, evidence: null })
      setVerdict('wrong')
    }
    let read: Awaited<ReturnType<typeof readReceipt>>
    try {
      read = await readReceipt(id)
    } catch (error) {
      if (mine !== newest.current) return
      const reason = error instanceof ReceiptApiError ? error.reason : ''
      if (reason === 'wrong_receipt') wrong()
      else setShown({ from: reason === 'receipt_not_found' ? 'missing' : 'unreachable' })
      return
    }
    if (mine !== newest.current) return
    setShown({ from: 'link', receipt: read.receipt, evidence: null })
    let evidence: ReceiptEvidence
    try {
      evidence = await readEvidence(id) as ReceiptEvidence
    } catch {
      if (mine === newest.current) setVerdict('no-evidence')
      return
    }
    if (mine !== newest.current) return
    if (evidence?.receipt?.receipt_id !== id) return wrong()
    // An answer given while the file was loading is checked with the rest.
    if (Array.isArray(evidence.answers)) {
      const known = statementsOf(evidence.answers)
      evidence = { ...evidence, answers: [...evidence.answers, ...read.answers.filter((a) => !known.has(a?.statement))] }
    }
    await check('link', evidence)
  }, [check])

  useEffect(() => {
    let live = true
    const start = async (): Promise<void> => {
      const read = await readLink(window.location.search, window.location.hash)
      if (!live) return
      setLink(read)
      if (read.id === null) setShown({ from: 'nothing' })
      else await load(read.id)
    }
    const again = (): void => { void start() }
    again()
    window.addEventListener('hashchange', again)
    return () => { live = false; newest.current += 1; window.removeEventListener('hashchange', again) }
  }, [load])

  async function chooseFile(file: File | undefined): Promise<void> {
    if (file === undefined) return
    const mine = ++newest.current
    try {
      if (file.size > RECEIPT_MAX_FILE_BYTES) throw new Error('too large')
      const evidence = JSON.parse(await file.text()) as ReceiptEvidence
      if (mine !== newest.current) return
      setShown({ from: 'loading' })
      await check('file', evidence)
    } catch {
      if (mine === newest.current) setShown({ from: 'bad-file' })
    }
  }

  const receipt = 'receipt' in shown ? shown.receipt : null
  const evidence = 'evidence' in shown ? shown.evidence : null
  const checked = typeof verdict === 'string' ? null : verdict
  // Provian's statement repeats the burn, so a burn it covers is well formed.
  const burn = checked?.checks.some((c) => c.check === 'provian_statement' && c.result === 'pass') ? evidence?.burn ?? null : null
  return (
    <div className="mx-auto max-w-4xl px-6 py-16 text-text-primary md:py-24">
      <h1 className="font-display text-4xl font-semibold leading-tight tracking-[-0.03em] md:text-6xl">Work receipt</h1>
      <p className="mt-5 max-w-2xl text-lg leading-8 text-text-secondary">A signed account of work. It says who witnessed each line. Checking it is free and needs no account or wallet.</p>

      {shown.from === 'loading' && <p role="status" className="mt-8 text-lg">Loading the receipt…</p>}
      {shown.from === 'nothing' && link.id === null && <Message title="Open a receipt" body="Use the whole link you were sent, or choose an evidence file below." />}
      {shown.from === 'missing' && <Message title="There is no receipt under this link." body="Check that the whole link was copied." />}
      {shown.from === 'unreachable' && <Message title="The receipt could not be loaded." body="This says nothing about the receipt. Reload the page in a moment." />}
      {shown.from === 'bad-file' && <Message title="This file could not be read." body="Choose the evidence file of a work receipt. It is a JSON file of at most 24 MB." />}

      {'receipt' in shown && (
        <VerdictCard
          verdict={verdict} fromFile={shown.from === 'file'}
          onAgain={(rpcs) => { if (evidence !== null) void check(shown.from as 'link' | 'file', evidence, rpcs); else if (link.id !== null) void load(link.id) }}
        />
      )}
      {receipt !== null && (
        <>
          <ReceiptView receipt={receipt} burn={burn} linkKey={link.key} />
          {checked !== null && evidence !== null && Array.isArray(evidence.answers) && (
            <Answers receiptId={receipt.receipt_id} checked={checked.report.answers} answers={evidence.answers} linkKey={link.key} />
          )}
          {shown.from === 'link' && checked?.kind !== 'failed' && (link.key !== null ? (
            <AnswerForm
              receipt={receipt} linkKey={link.key}
              onAnswered={(entry) => {
                if (entry === null || evidence === null) void load(receipt.receipt_id)
                else if (!statementsOf(evidence.answers).has(entry.statement)) void check('link', { ...evidence, answers: [...evidence.answers, entry] })
              }}
            />
          ) : (
            <>
              <h2 className={H2}>Answer this receipt</h2>
              <p className="mt-3 max-w-2xl leading-7 text-text-secondary">To answer, open the full link its owner sent you. The end of that link encrypts your words and address, and it is missing or cut short here.</p>
            </>
          ))}
        </>
      )}

      <h2 className={H2}>Check it yourself</h2>
      <p className="mt-3 max-w-2xl leading-7 text-text-secondary">One evidence file holds everything a check needs. This command checks it on your own computer. It reads Base and contacts no Provian server.</p>
      <code className="mt-4 block overflow-x-auto whitespace-pre rounded-xl border border-white/10 bg-black/45 p-3.5 font-mono text-sm text-provian-blue-bright" tabIndex={0}>npx @provian/agent-sdk@latest receipt-check receipt.json</code>
      {evidence !== null && shown.from === 'link' && <button type="button" className="btn-ghost mt-4" onClick={() => download(evidence)}>Download the evidence file</button>}
      <FileChoice onFile={(file) => void chooseFile(file)} />
      <p className="mt-14 border-t border-white/10 pt-6 leading-7 text-text-secondary">
        <a className={LINK} href={`${route.library}/work-receipts/`}>How work receipts are made and checked</a>
      </p>
    </div>
  )
}

function download(evidence: ReceiptEvidence): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(evidence)], { type: 'application/json' }))
  Object.assign(document.createElement('a'), { href: url, download: 'receipt.json' }).click()
  URL.revokeObjectURL(url)
}

function Message({ title, body }: { title: string; body: string }) {
  return (
    <div role="status" className={`mt-10 ${CARD}`}>
      <h2 className="font-display text-2xl font-semibold">{title}</h2>
      <p className="mt-2 max-w-2xl leading-7 text-text-secondary">{body}</p>
    </div>
  )
}

function words(verdict: Verdict, fromFile: boolean): { icon: typeof Clock; tone: string; title: string; body: string } {
  if (verdict === 'checking') return { icon: Clock, tone: 'border-white/10', title: 'Checking in your browser…', body: 'This page runs every check itself, then reads Base.' }
  if (verdict === 'no-evidence') return { icon: CircleHelp, tone: 'border-white/30', title: 'Couldn’t check this receipt.', body: 'Its evidence file did not load. This says nothing about the receipt. Try again.' }
  if (verdict === 'wrong') return { icon: TriangleAlert, tone: 'border-provian-gold', title: 'Failed. Do not rely on this receipt.', body: 'What Provian’s server sent is not the receipt this link names, or it was changed.' }
  switch (verdict.kind) {
    case 'verified': return {
      icon: BadgeCheck, tone: 'border-provian-blue-bright', title: 'Verified.',
      body: 'Every check passed, the reads from Base included. This covers the witnessed work. It does not cover the owner’s notes or the figures from the owner’s own machine.',
    }
    case 'confirming': return {
      icon: Clock, tone: 'border-white/30', title: 'Confirming.',
      body: 'Nothing failed. Provian writes a fingerprint of each day’s work to Base once a day, and at least one day in this receipt is not there yet.',
    }
    case 'failed': return {
      icon: TriangleAlert, tone: 'border-provian-gold', title: 'Failed. Do not rely on this receipt.',
      body: 'At least one check failed.',
    }
    case 'unread': return {
      icon: CircleHelp, tone: 'border-white/30', title: fromFile ? 'Consistent. Base was not read.' : 'Couldn’t check this receipt against Base.',
      body: 'No Base RPC answered, so the owner’s burn and the daily fingerprints are not checked. Nothing else failed. Try again, or use another RPC.',
    }
  }
}

function VerdictCard({ verdict, fromFile, onAgain }: { verdict: Verdict; fromFile: boolean; onAgain: (rpcs?: readonly string[]) => void }) {
  const [rpc, setRpc] = useState('')
  const { icon: Icon, tone, title, body } = words(verdict, fromFile)
  const outcome = typeof verdict === 'string' ? null : verdict
  const failed = outcome?.checks.filter((c) => c.result === 'fail') ?? []
  const again = (event: FormEvent): void => { event.preventDefault(); onAgain([rpc.trim()]) }
  return (
    <section aria-label="Result of the check" className={`mt-10 rounded-2xl border-2 bg-surface p-6 ${tone}`}>
      <div role="status">
        <h2 className="flex items-center gap-3 font-display text-3xl font-semibold tracking-[-0.02em]"><Icon className="h-7 w-7 shrink-0" aria-hidden />{title}</h2>
        <p className="mt-3 max-w-2xl leading-7">{body}</p>
        {failed.length > 0 && (
          <ul className="mt-3 list-disc space-y-1 pl-5 leading-7">
            {failed.map((c) => <li key={c.check}>Failed: {CHECKS[c.check]} <code className="break-all font-mono text-sm text-text-secondary">{c.reason}</code></li>)}
          </ul>
        )}
      </div>
      {(verdict === 'no-evidence' || outcome?.kind === 'unread') && <button type="button" className="btn-ghost mt-4" onClick={() => onAgain()}>Try again</button>}
      {outcome !== null && (
        <details className="mt-5">
          <summary className="cursor-pointer text-provian-blue-bright">What was checked</summary>
          <ul className="mt-3 divide-y divide-white/10">
            {outcome.checks.map((c) => (
              <li key={c.check} className="flex flex-wrap justify-between gap-x-6 py-2"><span>{CHECKS[c.check]}</span><span className="text-text-secondary">{RESULT[c.result]}</span></li>
            ))}
          </ul>
          <p className="mt-3 break-words text-sm text-text-secondary">
            {outcome.rpc !== undefined ? `Base was read through ${new URL(outcome.rpc).host}.` : `This page asks ${PUBLIC_BASE_RPCS.map((u) => new URL(u).host).join(', ')} in turn.`}
          </p>
          <form onSubmit={again} className="mt-4 flex flex-wrap items-end gap-3">
            <label className="min-w-0 flex-1 basis-64 text-sm">
              Read Base through another RPC
              <input
                type="url" required pattern="https://.*" title="An address that starts with https://" placeholder="https://" value={rpc} onChange={(e) => setRpc(e.target.value)}
                className="mt-2 block w-full rounded-xl border border-white/20 bg-black/30 px-4 py-3 text-base text-text-primary focus:border-provian-blue-bright focus:outline-none focus:ring-2 focus:ring-provian-blue-bright"
              />
            </label>
            <button type="submit" className="btn-ghost">Check again</button>
          </form>
        </details>
      )}
    </section>
  )
}

function FileChoice({ onFile }: { onFile: (file: File | undefined) => void }) {
  const [over, setOver] = useState(false)
  return (
    <div
      className={`mt-8 rounded-2xl border-2 border-dashed p-6 ${over ? 'border-provian-blue-bright bg-surface-raised' : 'border-white/20'}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); onFile(e.dataTransfer.files[0]) }}
    >
      <label className="block font-semibold" htmlFor="evidence">Check an evidence file here</label>
      <p id="evidence-about" className="mt-1 leading-7 text-text-secondary">Choose a file or drop it in this box. It stays in your browser. Only Base is read.</p>
      <input
        id="evidence" type="file" accept=".json,application/json" aria-describedby="evidence-about"
        className="mt-4 block w-full text-sm text-text-secondary file:mr-4 file:cursor-pointer file:rounded-full file:border file:border-solid file:border-white/20 file:bg-transparent file:px-5 file:py-2.5 file:font-semibold file:text-text-primary"
        // Cleared so the same file can be chosen again.
        onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = '' }}
      />
    </div>
  )
}
