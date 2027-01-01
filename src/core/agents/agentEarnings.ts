import { displayBalance } from '../../utils/displayBalance';

export interface AgentAmount {
    atomic: string;
    formatted: string;
}

interface Earnings {
    earned: AgentAmount | null;
    paid: AgentAmount;
    pending: AgentAmount | null;
}
export interface AgentEarningsRow extends Earnings {
    agent_id: string | null;
    display_name: string | null;
    linked: boolean;
}
export interface AgentEarnings extends Earnings {
    agents: AgentEarningsRow[];
}

const CENT = 10n ** 16n;

/** Round once from the exact amount. Group the integer separately so even
 * very large balances keep their final two digits in every locale. */
export function formatAgentPvt(atomic: string, language?: string): string {
    const value = BigInt(atomic);
    const tiny = value > 0n && value < CENT;
    const cents = tiny ? 1n : (value + CENT / 2n) / CENT;
    const whole = cents / 100n;
    const fraction = displayBalance('0.' + String(cents % 100n).padStart(2, '0')).slice(1);
    const prefix = tiny ? '< ' : '';
    if (!language) return prefix + String(whole) + fraction;
    const integer = new Intl.NumberFormat(language, { useGrouping: true }).format(whole);
    if (!fraction) return integer;
    const tail = new Intl.NumberFormat(language, { maximumFractionDigits: 2 })
        .formatToParts(Number(fraction)).filter(p => p.type === 'decimal' || p.type === 'fraction').map(p => p.value).join('');
    return prefix + integer + tail;
}

function validAmount(value: AgentAmount): boolean {
    return typeof value?.atomic === 'string' && /^(0|[1-9]\d*)$/.test(value.atomic)
        && value.formatted === formatAgentPvt(value.atomic);
}

export function showAgentEarningsSummary(data: AgentEarnings | null | undefined, failed: boolean, known: boolean) {
    if (data === null) return false;
    return failed ? known : !!data?.agents.length;
}

function validTotal(value: Earnings): boolean {
    if (!validAmount(value?.paid)) return false;
    if (value.pending === null) return value.earned === null;
    return validAmount(value.pending) && value.earned !== null && validAmount(value.earned)
        && BigInt(value.earned.atomic) === BigInt(value.paid.atomic) + BigInt(value.pending.atomic);
}

/** A partial response must not turn into a smaller lifetime total. */
export function parseAgentEarnings(value: unknown): AgentEarnings {
    const report = value as AgentEarnings;
    if (!validTotal(report) || !Array.isArray(report.agents)
        || report.agents.some(row => !validTotal(row) || typeof row.linked !== 'boolean'
            || (row.pending === null) !== (report.pending === null)
            || (row.agent_id === null ? row.linked || row.display_name !== null
                : typeof row.agent_id !== 'string' || !row.agent_id || typeof row.display_name !== 'string'))
        || new Set(report.agents.map(row => row.agent_id)).size !== report.agents.length) {
        throw Error('invalid_agent_earnings');
    }
    for (const field of ['paid', 'pending', 'earned'] as const) {
        if (report[field] && report.agents.reduce((sum, row) => sum + BigInt(row[field]!.atomic), 0n) !== BigInt(report[field].atomic)) {
            throw Error('incomplete_agent_earnings');
        }
    }
    return report;
}
