import { heartbeatLiveMs } from '../agents/agentStatus';

export interface WorkProgress {
    witnessed_acts?: number | null;
    last_batch_at_ms?: number | null;
    capture_reported_at_ms?: number | null;
    capture_report_interval_ms?: number | null;
    meter_halted?: boolean;
    capture_broken?: boolean | null;
}

export function sourceStatus(row: WorkProgress, now = Date.now()) {
    if (row.capture_broken || row.meter_halted === true) return 'overhaul.needsAttention';
    const report = row.capture_reported_at_ms;
    if (!report) return 'uiEnums.registered';
    return now >= report && now - report <= heartbeatLiveMs(row.capture_report_interval_ms)
        ? 'earn.status.connected' : 'progress.quiet';
}

export function afterBatch(row: WorkProgress, work: number | null | undefined) {
    return !!work && !!row.last_batch_at_ms && work > row.last_batch_at_ms
        && work <= (row.capture_reported_at_ms ?? 0);
}

export function workCount(row: WorkProgress): string {
    const n = row.witnessed_acts;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString() : '—';
}

export function localDaysAgo(timestamp: number, now: number): number {
    const localDay = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    return (localDay(new Date(now)) - localDay(new Date(timestamp))) / 86400000;
}

export function projectedAmount(atomic: string | null | undefined, display: string): string {
    // Round before converting for display, so a truncated relay label or a
    // floating point conversion cannot move a value across a rounding boundary.
    if (!atomic || !/^\d+$/.test(atomic)) return display;
    const hundredths = (BigInt(atomic) + 5000000000000000n) / 10000000000000000n;
    if (hundredths > BigInt(Number.MAX_SAFE_INTEGER) / 2n) return display;
    return (Number(hundredths) / 100).toLocaleString(undefined, {
        minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
}
