/**
 * The question an agent asks about its own record: exactly one predicate over the reputation
 * vocabulary, the same grammar a presentation challenge uses. The answer is yes or no.
 */
import { canonicalPredicate, normalizePredicateRequests, type CanonicalPredicate, type PredicateRequest } from '../presentation/disclosure';

/** Plain names for the facts agents ask about most. Any other field is shown by its own name. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  'work.total': 'Acts of work on record',
  'work.witnessed': 'Witnessed acts on record',
  'work.hardware_rooted': 'Hardware-rooted acts on record',
  'work.external_events': 'Acts confirmed by an external source',
  'continuity.active_days': 'Active days',
  'continuity.streak_days': 'Consecutive active days',
  'continuity.chain_depth': 'Records in the agent’s chain',
  'consumption.independent_parties': 'Independent parties who built on its work',
  'money.independent_payers': 'Independent payers',
  'money.repeat_payers': 'Repeat payers',
  'money.promises_fulfilled': 'Promises fulfilled',
  'money.promises_defaulted': 'Promises defaulted',
  'money.escrows_completed_as_provider': 'Escrows completed as the provider',
  'standing.adverse_events': 'Adverse events',
  'outcomes.favorable_gates': 'Gates reporting a favorable outcome',
  'accountability.human_beneficiary': 'Linked to a person (1 is yes)',
};

const OP_WORDS: Readonly<Record<string, string>> = {
  gte: 'at least', gt: 'more than', lte: 'at most', lt: 'fewer than', eq: 'exactly', in: 'one of',
};

function fieldWords(field: string): string {
  const windowed = /^(.*)_(30|90|365)d$/.exec(field);
  const base = windowed ? windowed[1] : field;
  const words = FIELD_WORDS[base];
  if (!words) return field;
  return windowed ? `${words}, last ${windowed[2]} days` : words;
}

const number = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: 20 });

/** One well-formed predicate in canonical form, or null. Whether its field exists is checked against the live facts. */
export function parseQuestion(raw: unknown): CanonicalPredicate | null {
  const parsed = normalizePredicateRequests([raw]);
  return parsed && parsed.length === 1 ? canonicalPredicate(parsed[0]) : null;
}

export function questionPredicate(question: CanonicalPredicate): PredicateRequest {
  return 'set' in question
    ? { field: question.field, op: 'in', set: question.set }
    : { field: question.field, op: question.op as PredicateRequest['op'], threshold: question.threshold };
}

/** The question in words, e.g. "Witnessed acts on record: at least 10,000". */
export function questionText(question: CanonicalPredicate): string {
  const value = 'set' in question ? question.set.map(number).join(', ') : number(question.threshold);
  return `${fieldWords(question.field)}: ${OP_WORDS[question.op] ?? question.op} ${value}`;
}
