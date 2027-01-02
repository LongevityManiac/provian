/**
 * RECEIPT REQUESTS: the link any app opens to ask a person to publish a work receipt in their own
 * Provian app, and the address the person comes back to (docs/WORK_RECEIPTS.md, "Ask a person to
 * publish one").
 *
 *   https://app.provian.ai/receipt-request#r=<base64url of the request's JSON>
 *
 * The request rides the fragment, which a browser sends to no server. Coming back, the receipt's id
 * is in the query and its link key is in the fragment, so the app's server sees the key only when
 * the app's own page sends it.
 *
 * This is the one definition. The app keeps a byte-identical copy in `src/core/meter/`
 * (`scripts/check-pe-export-wire-parity.sh`). It is pure: nothing is fetched, stored or opened.
 */
import { RECEIPT_MEASURES, type ReceiptMeasures } from './receipt-wire';

export const RECEIPT_REQUEST_LINK = 'https://app.provian.ai/receipt-request';
/** The longest `r` a link may carry, in characters. */
export const RECEIPT_REQUEST_MAX_CHARS = 32_768;
const NAME_MAX = 200;
const NOTE_MAX = 2_000;
const RETURN_URL_MAX = 2_000;
/** Longer than this, the chosen project names are left out of the return address. */
const RETURN_RECORDS_MAX = 2_000;

/** Figures the app holds from the person's recorder. Each becomes a `measure` line. */
export interface ReceiptRequestFigures {
  readonly from_ms: number;
  readonly to_ms: number;
  readonly measures: ReceiptMeasures;
  readonly models?: readonly string[];
}

/** What an app asks a person to publish. */
export interface ReceiptLinkRequest {
  readonly v: 1;
  /** The app's own name for itself, 1 to 60 characters with at least one letter or digit. Shown as a claim beside the return address's host. */
  readonly app: string;
  /** Where the person goes back to: `https`, a domain name, no port, no user name and no fragment. */
  readonly return_url: string;
  /** Where to ask for the network fee at Publish. HTTPS on the return host, up to 500 characters. */
  readonly network_fee?: string;
  /** 1 to 200 letters, digits, `.`, `_`, `~` and `-`. Names this request, and comes back unchanged. */
  readonly state: string;
  readonly from_ms: number;
  readonly to_ms: number;
  readonly title?: string;
  readonly project?: string;
  readonly client?: string;
  readonly milestone?: string;
  /** The person's recorded code projects to include, up to 20. Left out or empty, the person is asked. */
  readonly records?: readonly string[];
  readonly figures?: readonly ReceiptRequestFigures[];
  /** Notes to put on the receipt as the owner's own words, if they agree. */
  readonly notes?: readonly string[];
}

/** Why a request is refused: the part of it that is wrong. */
export type ReceiptRequestProblem =
  | 'link' | 'version' | 'unknown_field' | 'app' | 'return_url' | 'network_fee' | 'state' | 'dates' | 'names' | 'records' | 'figures' | 'notes';

export type ParsedReceiptRequest =
  | { readonly ok: true; readonly request: ReceiptLinkRequest; /** The return address's host. */ readonly host: string }
  | { readonly ok: false; readonly problem: ReceiptRequestProblem };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Rec, keys: readonly string[]): boolean => Object.keys(v).every((k) => keys.includes(k));
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/**
 * Characters that can't be seen or that reorder the text around them, and halves of a character:
 * control characters, Unicode's Default_Ignorable_Code_Point, the direction marks and the blank
 * Braille cell. Written out, so every JavaScript engine refuses the same ones.
 */
const UNSEEN = new RegExp(`[${[
  '\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\u2800\\u3164',
  '\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufffb\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}\\ud800-\\udfff',
].join('')}]`, 'u');
/** Joiners and variation selectors that belong to the character before them: Persian and Indic words and emoji are spelled with them. */
const SPELLED = /([^\s\u200c\u200d\ufe00-\ufe0f])(?:[\ufe00-\ufe0f]?[\u200c\u200d](?=[^\s\u200c\u200d\ufe00-\ufe0f])|[\ufe00-\ufe0f])/gu;
const isText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && !UNSEEN.test(v.replace(SPELLED, '$1'));
const isNote = (v: unknown): v is string => typeof v === 'string' && v.length <= NOTE_MAX && v.trim() !== '' && isText(v.replace(/[\n\r\t]/g, ' '), NOTE_MAX);

// ─── the return address ─────────────────────────────────────────────────────────

const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HTTPS_URL = /^https:\/\/([^/?]+)(?:\/[^?]*)?(?:\?(.*))?$/;
const ANSWER_FIELDS = ['state', 'receipt_id', 'status', 'records', 'error'] as const;

/** A query's fields in order, or null when one can't be read. */
function queryFields(query: string): [string, string][] | null {
  try {
    return query.split('&').filter((p) => p !== '').map((pair) => {
      const at = pair.indexOf('=');
      const read = (text: string): string => decodeURIComponent(text.replace(/\+/g, ' '));
      return at < 0 ? [read(pair), ''] : [read(pair.slice(0, at)), read(pair.slice(at + 1))];
    });
  } catch {
    return null;
  }
}

/**
 * The host a return address leads to, or null when the address can't be one. Only plain ASCII passes,
 * so a name in another alphabet is always read and shown in its `xn--` form. A browser and a phone
 * read what passes the same way.
 */
function httpsAddress(url: unknown, max: number): RegExpExecArray | null {
  if (typeof url !== 'string' || url.length > max || !/^[\x21-\x7e]+$/.test(url) || /[\\#"<>]/.test(url)) return null;
  const parts = HTTPS_URL.exec(url);
  if (parts === null || !HOST.test(parts[1])) return null;
  // Provian's own site, app, API and feed ask nobody for a receipt, so a link that names one is somebody else's.
  if (['provian.ai', 'app.provian.ai', 'api.provian.ai', 'feed.provian.ai'].includes(parts[1])) return null;
  return parts;
}

/** The fee address receives no return parameters, so its query has no reserved names. */
export function receiptNetworkFeeOk(url: unknown, host: string): url is string {
  const parts = httpsAddress(url, 500);
  return parts !== null && parts[1] === host && queryFields(parts[2] ?? '') !== null;
}

export function receiptReturnHost(url: unknown): string | null {
  const parts = httpsAddress(url, RETURN_URL_MAX);
  if (parts === null) return null;
  const fields = queryFields(parts[2] ?? '');
  if (fields === null || fields.some(([name]) => (ANSWER_FIELDS as readonly string[]).includes(name))) return null;
  return parts[1];
}

// ─── the request ────────────────────────────────────────────────────────────────

function figuresOk(v: unknown, from: number, to: number): v is ReceiptRequestFigures {
  if (!isRec(v) || !onlyKeys(v, ['from_ms', 'to_ms', 'measures', 'models'])) return false;
  const { from_ms, to_ms, measures, models } = v;
  return isTime(from_ms) && isTime(to_ms) && from_ms <= to_ms && from_ms >= from && to_ms <= to
    && isRec(measures) && Object.keys(measures).length > 0 && onlyKeys(measures, RECEIPT_MEASURES)
    && Object.values(measures).every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
    && (measures.directed_share_bps === undefined || (measures.directed_share_bps as number) <= 10_000)
    && (models === undefined || (Array.isArray(models) && models.length > 0 && models.length <= 20
      && models.every((m) => typeof m === 'string' && /^[\x20-\x7e]{1,80}$/.test(m))));
}

const NAMES = ['title', 'project', 'client', 'milestone'] as const;
const FIELDS = ['v', 'app', 'return_url', 'network_fee', 'state', 'from_ms', 'to_ms', ...NAMES, 'records', 'figures', 'notes'];

/** Check a request as the app does. Anything it does not know, or that has the wrong shape, refuses the whole request. */
export function checkReceiptRequest(raw: unknown, nowMs: number): ParsedReceiptRequest {
  const no = (problem: ReceiptRequestProblem): ParsedReceiptRequest => ({ ok: false, problem });
  if (!isRec(raw)) return no('link');
  if (raw.v !== 1) return no('version');
  if (!onlyKeys(raw, FIELDS)) return no('unknown_field');
  const { app, state, from_ms, to_ms, records, figures, notes } = raw;
  // A name of marks, symbols or emoji alone can look like no name at all.
  if (!isText(app, 60) || !/[\p{L}\p{N}]/u.test(app)) return no('app');
  const host = receiptReturnHost(raw.return_url);
  if (host === null) return no('return_url');
  if (raw.network_fee !== undefined && !receiptNetworkFeeOk(raw.network_fee, host)) return no('network_fee');
  if (typeof state !== 'string' || !/^[A-Za-z0-9._~-]{1,200}$/.test(state)) return no('state');
  if (!isTime(from_ms) || !isTime(to_ms) || from_ms > to_ms || from_ms > nowMs) return no('dates');
  if (NAMES.some((k) => raw[k] !== undefined && !isText(raw[k], NAME_MAX))) return no('names');
  if (records !== undefined && !(Array.isArray(records) && records.length <= 20
    && records.every((r) => isText(r, NAME_MAX) && r.trim() !== ''))) return no('records');
  if (figures !== undefined && !(Array.isArray(figures) && figures.length <= 40
    && figures.every((f) => figuresOk(f, from_ms, to_ms) && f.from_ms <= nowMs))) return no('figures');
  if (notes !== undefined && !(Array.isArray(notes) && notes.length <= 10 && notes.every(isNote))) return no('notes');
  return { ok: true, request: raw as unknown as ReceiptLinkRequest, host };
}

/** Read the `r` of a request link. */
export function readReceiptRequest(r: string, nowMs: number): ParsedReceiptRequest {
  const broken: ParsedReceiptRequest = { ok: false, problem: 'link' };
  if (r.length > RECEIPT_REQUEST_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(r)) return broken;
  try {
    const binary = atob(r.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(r.length / 4) * 4, '='));
    const text = new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    // Bytes that are not UTF-8 would read as something the app never wrote.
    return encodeText(text) === r ? checkReceiptRequest(JSON.parse(text), nowMs) : broken;
  } catch {
    return broken;
  }
}

function encodeText(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The link that asks a person to publish a receipt. Open it from a button, in the same tab or a new
 * one. The answer may open in another tab, or in the phone's browser after the phone app, so keep
 * `state` where that page finds it: in `localStorage` or on your server, not in `sessionStorage`. Throws when the Provian app would refuse the request; the message names the part that is wrong.
 */
export function receiptRequestLink(request: ReceiptLinkRequest, nowMs: number = Date.now()): string {
  // Through JSON first, so what is checked is what is sent.
  const text = JSON.stringify(request) ?? '';
  const checked = checkReceiptRequest(text === '' ? null : JSON.parse(text), nowMs);
  if (!checked.ok) throw new Error(`receipt_request_invalid: ${checked.problem}`);
  const r = encodeText(text);
  if (r.length > RECEIPT_REQUEST_MAX_CHARS) throw new Error(`receipt_request_invalid: the link is longer than ${RECEIPT_REQUEST_MAX_CHARS} characters`);
  return `${RECEIPT_REQUEST_LINK}#r=${r}`;
}

// ─── the way back ───────────────────────────────────────────────────────────────

export type ReceiptReturn =
  | {
    readonly status: 'confirming' | 'confirmed';
    readonly receipt_id: string;
    /** Opens the names and notes. Null on a server, which never gets the fragment. */
    readonly link_key: string | null;
    /** The code projects the person chose, empty when they chose none. Null when the receipt takes everything in its dates, or when the names were too long to send. */
    readonly records: readonly string[] | null;
  }
  | { readonly status: 'declined' };

/** The address that takes the person back. `return_url` and `state` are the request's own. */
export function receiptReturnUrl(request: Pick<ReceiptLinkRequest, 'return_url' | 'state'>, answer: ReceiptReturn): string {
  const fields: [string, string][] = [['state', request.state]];
  let key = '';
  if (answer.status === 'declined') fields.push(['error', 'declined']);
  else {
    fields.push(['receipt_id', answer.receipt_id], ['status', answer.status]);
    // Each name is encoded before the comma joins them, so a comma inside a name is not a separator.
    // Half a character can't be encoded, and a recorded name may hold one.
    const records = answer.records?.map((name) => encodeURIComponent(name.replace(/[\ud800-\udfff]/gu, '\ufffd'))).join(',');
    if (records !== undefined && encodeURIComponent(records).length <= RETURN_RECORDS_MAX) fields.push(['records', records]);
    if (answer.link_key !== null) key = `#k=${answer.link_key}`;
  }
  const query = fields.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&');
  return `${request.return_url}${request.return_url.includes('?') ? '&' : '?'}${query}${key}`;
}

/**
 * Read the address a person came back to. Null when it does not answer the request `expectedState`
 * names. Use `window.location.href` in the page to get the link key too. What an address says is only
 * a claim: read the receipt by its id and check it before you show it as published.
 */
export function readReceiptReturn(url: string, expectedState: string): ReceiptReturn | null {
  const [address, ...fragment] = url.split('#');
  const at = address.indexOf('?');
  const fields = at < 0 ? null : queryFields(address.slice(at + 1));
  if (fields === null || expectedState === '') return null;
  /** A field's value, undefined when it is missing, null when it is there twice. */
  const one = (name: string): string | undefined | null => {
    const found = fields.filter(([k]) => k === name);
    return found.length > 1 ? null : found[0]?.[1];
  };
  const [state, receipt_id, status, records, error] = ANSWER_FIELDS.map(one);
  if (state !== expectedState || [receipt_id, status, records, error].includes(null)) return null;
  if (error !== undefined) return error === 'declined' && receipt_id === undefined ? { status: 'declined' } : null;
  if (typeof receipt_id !== 'string' || !/^rcp_[0-9a-f]{32}$/.test(receipt_id) || (status !== 'confirming' && status !== 'confirmed')) return null;
  try {
    return {
      status, receipt_id, link_key: /^k=([A-Za-z0-9_-]{43})$/.exec(fragment.join('#'))?.[1] ?? null,
      records: typeof records !== 'string' ? null : records === '' ? [] : records.split(',').map(decodeURIComponent),
    };
  } catch {
    return null;
  }
}
