/** A receipt line in plain words: what, how much, when, and who saw it. */
import type { TFunction } from 'i18next';
import { getActionTypeDisplay } from '../../utils/actionTypeDisplay';
import type { ReceiptLine } from '../meter/receipt-wire';

export interface LineWords {
    readonly title: string;
    readonly detail: string;
    readonly witness: string;
    readonly extra: string | null;
}

const COUNTS = ['model_responses', 'commits', 'files_changed', 'lines_added', 'lines_removed', 'person_messages'] as const;

export function dayText(ms: number): string {
    return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
/** One day, or the first and last. */
export function spanText(from: number, to: number): string {
    return dayText(from) === dayText(to) ? dayText(from) : `${dayText(from)} – ${dayText(to)}`;
}

/** `from`: the host of the app whose request brought this line. Nobody here saw those figures recorded. */
export function lineWords(line: ReceiptLine, t: TFunction, note?: string, from?: string): LineWords {
    const witness = line.kind === 'measure' && from !== undefined ? t('workReceipts.request.broughtFigures', { host: from }) : t(`workReceipts.witness.${line.witness}`);
    if (line.kind === 'note') return { title: note ?? '', detail: '', witness, extra: null };
    const measures = (line.kind === 'measure' ? line.measures : line.detail?.measures) ?? {};
    const models = (line.kind === 'measure' ? line.models : line.detail?.models) ?? [];
    const facts = [
        ...(measures.active_ms !== undefined
            ? [t('workReceipts.activeTime', { hours: Math.floor(measures.active_ms / 3_600_000), minutes: Math.floor(measures.active_ms / 60_000) % 60 })] : []),
        ...(models.length > 0 ? [t('workReceipts.models', { names: models.join(', ') })] : []),
        ...(measures.input_tokens !== undefined ? [t('workReceipts.tokensIn', { tokens: measures.input_tokens.toLocaleString() })] : []),
        ...(measures.output_tokens !== undefined ? [t('workReceipts.tokensOut', { tokens: measures.output_tokens.toLocaleString() })] : []),
        ...COUNTS.flatMap((k) => (measures[k] !== undefined ? [t(`workReceipts.figure.${k}`, { value: measures[k].toLocaleString() })] : [])),
        ...(measures.directed_share_bps !== undefined ? [t('workReceipts.figure.directed_share_bps', { value: (measures.directed_share_bps / 100).toLocaleString() })] : []),
    ];
    const extra = facts.length > 0 ? facts.join(' · ') : null;
    if (line.kind === 'measure') {
        const sessions = measures.sessions === undefined ? [] : [t('workReceipts.sessions', { count: measures.sessions })];
        return { title: t(from !== undefined ? 'workReceipts.figures' : 'workReceipts.earlier'), detail: [...sessions, spanText(line.from_ms, line.to_ms)].join(' · '), witness, extra };
    }
    return {
        title: getActionTypeDisplay(line.action_type).label,
        detail: `${t('workReceipts.acts', { count: line.count })} · ${spanText(line.first_at_ms, line.last_at_ms)}`, witness, extra,
    };
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Midnight, local time, on a typed `2026-12-01`. Null when there is no such day. */
export function dayStart(text: string): number | null {
    const m = DAY.exec(text.trim());
    if (m === null) return null;
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const at = new Date(year, month - 1, day);
    return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day ? at.getTime() : null;
}
export function dayInput(ms: number): string {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** Both days included, up to now. Null when the dates can't be a range. */
export function rangeOf(from: string, to: string, now: number): { readonly fromMs: number; readonly toMs: number } | null {
    const start = dayStart(from);
    const end = dayStart(to);
    if (start === null || end === null || start > end || start > now || start <= 0) return null;
    const last = new Date(end);
    return { fromMs: start, toMs: Math.min(now, new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime() - 1) };
}
