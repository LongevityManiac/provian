/**
 * Session-id health: tell the operator when a provider's conversation pages stop yielding a
 * session id from the catalog.
 *
 * The desktop observer splits a provider's sessions by the thread id it reads from the page URL
 * (`session_id_extraction` in ai-providers.json). When a provider changes its chat URLs, the regex
 * stops matching, every thread on that provider merges into one session, and nothing on screen
 * shows it. This module judges each provider page the person works on and tallies, per hour, which
 * page shapes yielded a session id and which did not. The daemon sends the tally to the relay,
 * which keeps one record per provider; the operator's Command Center raises an alarm when a shape's
 * latest verdict is "no session id".
 *
 * A page is judged only when it can be a conversation:
 *   - it yields a session id (judged: with id), or
 *   - it is not one of the provider's non-conversation pages (`non_conversation_url_regex`: new-chat
 *     and home pages, shared links, projects, a GPT's or Gem's start page), AND
 *   - some path segment looks like a generated id (8+ characters with both a letter and a digit).
 *     Every conversation URL carries its thread's id; settings, lists and other pages carry none.
 *
 * What is sent: the provider, and for each page shape how many pages were judged and how many
 * yielded an id. A shape keeps only the first path segment, and only when it is a plain lowercase
 * route word (`chat`, `c`, `session` …); every deeper segment becomes `:id` (it looks like an id) or
 * `:x`, so a name the person chose (a Space, a Gem, a mind) never leaves even when it happens to be
 * an ordinary word. No URL, id, slug, title or text ever leaves, and the relay's tally holds no
 * device, wallet or user.
 */

import { extractSessionId, type ProviderEntry } from './catalog';

export const SESSION_ID_HEALTH_SCHEMA = 'desktop_session_ids/v1';
/** Distinct page shapes per provider per hour. */
export const MAX_SHAPES_PER_REPORT = 8;
/** Path segments kept in a shape. */
export const MAX_SHAPE_SEGMENTS = 6;

/**
 * Every shape this module produces, and the only shapes the relay accepts (its parser carries the
 * same pattern; a relay test binds the two).
 */
export const SESSION_ID_SHAPE_PATTERN = /^\/(?:[a-z]{1,16}|:id|:x)(?:\/(?::id|:x)){0,5}$/;

const HOUR_MS = 60 * 60 * 1000;

export interface PageJudgment {
  shape: string;
  withId: boolean;
}

export interface SessionIdShapeTally {
  shape: string;
  pages: number;
  pages_with_id: number;
}

export interface SessionIdHealthReport {
  schema: typeof SESSION_ID_HEALTH_SCHEMA;
  provider: string;
  shapes: SessionIdShapeTally[];
}

/** A segment that looks like a generated id: 8+ characters with a letter and a digit. */
export function isIdLikeSegment(segment: string): boolean {
  return segment.length >= 8 && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment);
}

/** The page's shape: a plain first route word kept, every other segment `:id` or `:x`. */
export function pageShape(segments: readonly string[]): string {
  const kept = segments.slice(0, MAX_SHAPE_SEGMENTS).map((seg, i) => {
    if (i === 0 && /^[a-z]{1,16}$/.test(seg)) return seg;
    return isIdLikeSegment(seg) ? ':id' : ':x';
  });
  return '/' + kept.join('/');
}

export function isNonConversationPage(url: string, entry: ProviderEntry): boolean {
  if (!entry.non_conversation_url_regex) return false;
  try {
    return new RegExp(entry.non_conversation_url_regex).test(url);
  } catch {
    return false;
  }
}

/** Judge one provider page; null when it cannot be a conversation (or the provider has no URL ids). */
export function judgeConversationPage(url: string, entry: ProviderEntry): PageJudgment | null {
  if (entry.session_boundary !== 'url_session_id' || entry.session_id_extraction === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(s => s.length > 0);
  if (segments.length === 0) return null;
  const shape = pageShape(segments);
  if (extractSessionId(url, entry) !== null) return { shape, withId: true };
  if (isNonConversationPage(url, entry)) return null;
  if (!segments.some(isIdLikeSegment)) return null;
  return { shape, withId: false };
}

export interface SessionIdHealthTallyOptions {
  now: () => number;
  send: (report: SessionIdHealthReport) => void;
}

/**
 * Hourly tally. `record` counts a judged page in the current hour; `flushDue` sends every earlier
 * hour, one report per provider; `flushAll` sends everything (the daemon is stopping).
 */
export class SessionIdHealthTally {
  private readonly now: () => number;
  private readonly send: (report: SessionIdHealthReport) => void;
  private readonly hours = new Map<number, Map<string, Map<string, SessionIdShapeTally>>>();

  constructor(opts: SessionIdHealthTallyOptions) {
    this.now = opts.now;
    this.send = opts.send;
  }

  record(provider: string, judgment: PageJudgment): void {
    const hour = Math.floor(this.now() / HOUR_MS);
    let providers = this.hours.get(hour);
    if (!providers) {
      providers = new Map();
      this.hours.set(hour, providers);
    }
    let shapes = providers.get(provider);
    if (!shapes) {
      shapes = new Map();
      providers.set(provider, shapes);
    }
    let tally = shapes.get(judgment.shape);
    if (!tally) {
      if (shapes.size >= MAX_SHAPES_PER_REPORT) return;
      tally = { shape: judgment.shape, pages: 0, pages_with_id: 0 };
      shapes.set(judgment.shape, tally);
    }
    tally.pages += 1;
    if (judgment.withId) tally.pages_with_id += 1;
  }

  flushDue(): void {
    const hour = Math.floor(this.now() / HOUR_MS);
    for (const h of [...this.hours.keys()]) if (h < hour) this.flushHour(h);
  }

  flushAll(): void {
    for (const h of [...this.hours.keys()]) this.flushHour(h);
  }

  private flushHour(hour: number): void {
    const providers = this.hours.get(hour);
    this.hours.delete(hour);
    if (!providers) return;
    for (const [provider, shapes] of providers) {
      if (shapes.size === 0) continue;
      try {
        this.send({ schema: SESSION_ID_HEALTH_SCHEMA, provider, shapes: [...shapes.values()].map(s => ({ ...s })) });
      } catch {
        // Best-effort: a report that cannot be sent never disturbs capture.
      }
    }
  }
}
