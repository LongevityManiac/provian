/** The page's words, and how it writes figures and times. */
import type { ReceiptAnswer, ReceiptCheck, ReceiptCheckName, ReceiptLine, ReceiptMeasure, ReceiptMeasures, ReceiptWitness } from '../../lib/receipt/receipt-wire'

export const WITNESS: Record<ReceiptWitness, string> = {
  device: 'Seen by the machine that recorded it, as it happened.',
  hardware: 'Seen by the machine that recorded it, with a hardware report checked against its maker’s public root.',
  relay: 'Checked by Provian with someone else, such as a code host, a merchant or a gate.',
  chain: 'Read from a public blockchain.',
  recorder: 'Recorded on the owner’s machine and signed by the owner. Not anchored on Base, so not proven.',
  owner: 'The owner’s own words. Nobody else vouches for them.',
}

export const CHECKS: Record<ReceiptCheckName, string> = {
  receipt: 'The receipt’s contents and line count',
  owner_signature: 'The owner’s signature',
  provian_statement: 'Provian’s signed statement',
  acts: 'The acts behind each line of work',
  answers: 'The signature on each client answer',
  burn_on_base: 'The owner’s burn, on Base',
  anchors_on_base: 'Each day’s fingerprint, on Base',
}

export const RESULT: Record<ReceiptCheck['result'], string> = {
  pass: 'Passed', fail: 'Failed', waiting: 'Waiting for the daily anchor', not_run: 'Not run',
}

const MEASURE: Record<ReceiptMeasure, string> = {
  active_ms: 'Active time', sessions: 'Sessions', model_responses: 'Model responses', input_tokens: 'Input tokens',
  output_tokens: 'Output tokens', commits: 'Commits', files_changed: 'Files changed', lines_added: 'Lines added',
  lines_removed: 'Lines removed', person_messages: 'Messages from a person', directed_share_bps: 'Directed by a person',
}

export const number = (n: number): string => n.toLocaleString('en-US')

function duration(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'Under a minute'
  const hours = Math.floor(minutes / 60)
  return [hours > 0 ? `${number(hours)} h` : '', minutes % 60 > 0 ? `${minutes % 60} min` : ''].filter(Boolean).join(' ')
}

export const measuresOf = (measures: ReceiptMeasures): { label: string; value: string }[] =>
  (Object.entries(measures) as [ReceiptMeasure, number][]).map(([name, n]) => ({
    label: MEASURE[name],
    value: name === 'active_ms' ? duration(n) : name === 'directed_share_bps' ? `${number(n / 100)}%` : number(n),
  }))

const FORMAT = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
/** A time the format allows but a date can't hold is shown as written. */
const isDate = (ms: number): boolean => ms <= 8.64e15
export const time = (ms: number): string => (isDate(ms) ? `${FORMAT.format(ms)} UTC` : String(ms))
export const range = (from: number, to: number): string =>
  (isDate(to) ? `${FORMAT.formatRange(from, to)} UTC` : `${time(from)} to ${time(to)}`)

/** `agent_tool_orchestration` reads as “Agent tool orchestration”. */
export const typeName = (type: string): string => type.charAt(0).toUpperCase() + type.slice(1).replace(/_/g, ' ')

export const lineName = (line: ReceiptLine): string =>
  line.kind === 'work' ? `${typeName(line.action_type)}, ${number(line.count)} ${line.count === 1 ? 'act' : 'acts'}`
    : line.kind === 'measure' ? 'Recorder figures' : 'Owner’s note'

export const answerName = ({ answer, lines }: Pick<ReceiptAnswer, 'answer' | 'lines'>): string =>
  answer === 'approved' ? 'Approved this receipt'
    : answer === 'milestone_accepted' ? 'Accepted the milestone'
      : lines === undefined || lines.length === 0 ? 'Asked a question'
        : `Asked about ${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}`

export function pvt(atomic: string): string {
  const digits = atomic.padStart(19, '0')
  const fraction = digits.slice(-18).replace(/0+$/, '')
  return `${BigInt(digits.slice(0, -18)).toLocaleString('en-US')}${fraction ? `.${fraction}` : ''} PVT`
}

/** What went wrong with an answer, and what to do next. `reason` is the relay's own word. */
const PROBLEM: Record<string, string> = {
  code_wrong: 'That code is not right. Check the email and try again.',
  code_malformed: 'The code is six digits.',
  code_expired: 'That code has expired. Send a new one.',
  too_many_attempts: 'That code was tried too many times. Send a new one.',
  rate_limited: 'There were too many requests. Wait a while and try again.',
  email_invalid: 'Check the email address.',
  email_not_sent: 'The email could not be sent. Try again.',
  burn_not_final_yet: 'This receipt was published a few minutes ago and Base has not settled its burn yet. Your code still works. Try again shortly.',
  temporarily_unavailable: 'Provian could not finish this just now. Try again.',
  unreachable: 'Provian did not answer. Try again.',
  answer_not_found: 'This answer is no longer waiting for a code. Send a new one.',
  receipt_not_found: 'This receipt is no longer published.',
  receipt_has_too_many_answers: 'This receipt cannot take any more answers.',
  answer_malformed: 'This answer is too long or incomplete. Go back and change it.',
}
export const problem = (reason: string): string => PROBLEM[reason] ?? 'This answer was not accepted. Reload the page and start again.'
