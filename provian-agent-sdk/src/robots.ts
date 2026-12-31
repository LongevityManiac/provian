/**
 * robots.txt for signed requests (RFC 9309). An agent has one name, sent as its User-Agent, and
 * follows the rules a site writes for that name. Rules for every bot (`User-agent: *`) are for
 * crawlers, and an agent visiting one page is not one, so they are not read as naming it.
 *
 * Unknown means not sent: when a site's robots.txt can't be read, nobody can say whether it names
 * this agent. A site that has none (any 4xx but 429) has no rules.
 */
import { ProvianError } from './errors';
import { EgressRefusedError } from './guarded-fetch';

/** RFC 9309 asks for at least 500 KiB. Past it, the rest is not read. */
const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10_000;

/** A name a site can write after `User-agent:`. */
const NAME_RE = /^[A-Za-z0-9_-]{1,80}$/;

export function requireAgentName(name: string): string {
  if (!NAME_RE.test(name)) throw new ProvianError('an agent name is 1 to 80 letters, digits, hyphens and underscores', 'AGENT_NAME_INVALID');
  return name;
}

export interface RobotsRule {
  readonly allow: boolean;
  /** As the site wrote it. */
  readonly path: string;
}

/** The rules of every group that names `agentName`. A group may name several bots. */
export function robotsRulesFor(text: string, agentName: string): RobotsRule[] {
  const name = agentName.toLowerCase();
  const rules: RobotsRule[] = [];
  let named = false;
  // Agent lines in a row share one group. The first rule after them ends the run.
  let naming = false;
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    // No pattern here: a site writes these lines, and a long one must not take long to read.
    const [line] = raw.split('#', 1);
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === 'user-agent') {
      if (!naming) named = false;
      naming = true;
      // `Provian-Atlas/1.0` names Provian-Atlas.
      if (/^[A-Za-z0-9_-]*/.exec(value)?.[0].toLowerCase() === name) named = true;
    } else if (key === 'allow' || key === 'disallow') {
      naming = false;
      if (named && value !== '') rules.push({ allow: key === 'allow', path: value });
    }
  }
  return rules;
}

/** The octets a path stands for, one character each. `%7Eme` and `~me` are one path, and so are `?u=https%3A%2F%2Fa` and `?u=https://a`. */
const octets = (path: string): string => Buffer.from(path, 'utf8').toString('latin1')
  .replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** How many octets of rule cover `path`, or null when it doesn't. In a rule `*` is any run and a final `$` is the end; `%2A` and `%24` are the characters. */
function covers(rule: string, path: string): number | null {
  const ends = rule.endsWith('$');
  const parts = (ends ? rule.slice(0, -1) : rule).split('*').map(octets);
  const length = parts.reduce((n, part) => n + part.length, parts.length - 1 + (ends ? 1 : 0));
  if (!path.startsWith(parts[0])) return null;
  if (parts.length === 1) return !ends || path.length === parts[0].length ? length : null;
  let at = parts[0].length;
  const last = parts.length - 1;
  for (let i = 1; i <= last; i += 1) {
    if (i === last && ends) return path.length - parts[i].length >= at && path.endsWith(parts[i]) ? length : null;
    const found = path.indexOf(parts[i], at);
    if (found < 0) return null;
    at = found + parts[i].length;
  }
  return length;
}

/** The rule that disallows `path` (path and query), or null. The longest match wins, and Allow wins a tie. */
export function disallowedBy(rules: readonly RobotsRule[], path: string): RobotsRule | null {
  const target = octets(path);
  if (target === '/robots.txt') return null;
  let best: { rule: RobotsRule; length: number } | null = null;
  for (const rule of rules) {
    const length = covers(rule.path, target);
    if (length !== null && (best === null || length > best.length || (length === best.length && rule.allow))) best = { rule, length };
  }
  return best === null || best.rule.allow ? null : best.rule;
}

/** The site told this agent not to open the page. */
export class RobotsDisallowedError extends ProvianError {
  constructor(readonly agentName: string, readonly robotsUrl: string, readonly rule: RobotsRule) {
    super(`${robotsUrl} tells ${agentName} not to open this page (Disallow: ${rule.path.length > 200 ? `${rule.path.slice(0, 200)}…` : rule.path}). The request was not sent and nothing was burned`, 'ROBOTS_DISALLOWED');
    this.name = 'RobotsDisallowedError';
  }
}

/** Nobody can say whether the site names this agent. */
export class RobotsUnreadableError extends ProvianError {
  constructor(readonly agentName: string, readonly robotsUrl: string, why: string) {
    super(`${robotsUrl} could not be read (${why}), so it can't be said whether the site lets ${agentName} open this page. The request was not sent and nothing was burned. Try again later`, 'ROBOTS_UNREADABLE');
    this.name = 'RobotsUnreadableError';
  }
}

async function textOf(res: Response): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    chunks.push(value);
    size += value.length;
    if (size >= MAX_BYTES) {
      void reader.cancel().catch(() => undefined);
      const text = Buffer.concat(chunks).subarray(0, MAX_BYTES).toString('utf8');
      // The last line may be cut short, and half a path would match more than the site wrote.
      return text.slice(0, Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1);
    }
  }
}

/**
 * The rules `origin` wrote for this agent. `get` sends one GET through the egress guard and returns a
 * redirect instead of following it, so every hop is checked like the first.
 */
export async function readRobots(origin: string, agentName: string, get: (url: URL, signal: AbortSignal) => Promise<Response>): Promise<RobotsRule[]> {
  const robotsUrl = `${origin}/robots.txt`;
  const fail = (why: string): RobotsUnreadableError => new RobotsUnreadableError(agentName, robotsUrl, why);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let text: string | null = null;
  const first = new URL(robotsUrl);
  let at = first;
  try {
    for (let hop = 0; text === null; hop += 1) {
      const res = await get(at, signal);
      if (res.status >= 300 && res.status < 400) {
        const to = res.headers.get('location');
        if (hop >= MAX_REDIRECTS || to === null) throw fail(`it redirects ${to === null ? 'nowhere' : 'too many times'}`);
        const next = new URL(to, at);
        if (at.protocol === 'https:' && next.protocol !== 'https:') throw fail('it redirects away from https');
        at = next;
      } else if (res.ok) {
        text = await textOf(res);
      } else {
        void res.body?.cancel().catch(() => undefined);
        if (res.status === 429 || res.status >= 500) throw fail(`the site answered ${res.status}`);
        return [];
      }
    }
  } catch (error) {
    // The site itself is a place no request may go: say that, not that its rules are unknown.
    if (error instanceof EgressRefusedError && at === first) throw error;
    throw error instanceof RobotsUnreadableError ? error : fail((error as Error).message);
  }
  return robotsRulesFor(text, agentName);
}

/** Refuse when a rule naming this agent disallows the page. */
export function refuseDisallowed(url: URL, agentName: string, rules: readonly RobotsRule[]): void {
  const rule = disallowedBy(rules, `${url.pathname}${url.search}`);
  if (rule !== null) throw new RobotsDisallowedError(agentName, `${url.origin}/robots.txt`, rule);
}
