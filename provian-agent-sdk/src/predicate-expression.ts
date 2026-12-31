/** Read one question written the way a person types it. The SDK, both command lines and the MCP server share it. */
import type { PredicateRequest } from './presentation';

const FIELD = '([A-Za-z0-9_.-]+)';
const NUMBER_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const COMPARISON_RE = new RegExp(`^\\s*${FIELD}\\s*(>=|<=|==|=|>|<)\\s*(\\S+)\\s*$`);
const MEMBERSHIP_RE = new RegExp(`^\\s*${FIELD}(?:\\s+|\\s*=\\s*)in:\\s*\\{([^}]*)\\}\\s*$`);
const OP_MAP: Record<string, PredicateRequest['op']> = { '>=': 'gte', '>': 'gt', '<=': 'lte', '<': 'lt', '=': 'eq', '==': 'eq' };

function parseNumber(tok: string, expr: string): number {
  const t = tok.trim();
  if (!NUMBER_RE.test(t)) throw new Error(`predicate "${expr}": "${t}" is not a number`);
  return Number(t);
}

/**
 * Parse one predicate expression:
 *   work.total>=10   work.total>10   work.total<=10   work.total<10   work.total=10
 *   'standing.adverse_events in:{0}'   (membership in a numeric set)
 */
export function parsePredicateExpression(expr: string): PredicateRequest {
  const m = MEMBERSHIP_RE.exec(expr);
  if (m) {
    const items = m[2].split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (items.length === 0) throw new Error(`predicate "${expr}": in:{…} needs at least one number`);
    return { field: m[1], op: 'in', set: items.map((i) => parseNumber(i, expr)) };
  }
  const c = COMPARISON_RE.exec(expr);
  if (c) {
    if (c[3].startsWith('in:')) throw new Error(`predicate "${expr}": write membership as '<field> in:{a,b}'`);
    return { field: c[1], op: OP_MAP[c[2]], threshold: parseNumber(c[3], expr) };
  }
  throw new Error(`predicate "${expr}" is not understood — use <field><op><number> with op one of >= > <= < =, or '<field> in:{a,b}'`);
}
