import { describe, expect, it } from 'vitest';
import { afterBatch, localDaysAgo, projectedAmount, sourceStatus, workCount } from './progress';

describe('private work progress', () => {
    it('distinguishes a stale registration, a current report, and a failed observer', () => {
        const now = Date.now();
        expect(sourceStatus({})).toBe('uiEnums.registered');
        expect(sourceStatus({capture_reported_at_ms: now - 86400000}, now)).toBe('progress.quiet');
        expect(sourceStatus({capture_reported_at_ms: now, capture_broken: true}, now)).toBe('overhaul.needsAttention');
        expect(sourceStatus({capture_reported_at_ms: now - 7200000, capture_report_interval_ms: 21600000}, now)).toBe('earn.status.connected');
        expect(sourceStatus({capture_reported_at_ms: now + 1}, now)).toBe('progress.quiet');
    });
    it('never treats unknown as zero or claims that a timestamp is a queue length', () => {
        expect(workCount({})).toBe('—');
        expect(workCount({witnessed_acts: 0})).toBe('0');
        expect(workCount({witnessed_acts: 12345})).toBe((12345).toLocaleString());
        const device = {last_batch_at_ms: 10, capture_reported_at_ms: 20};
        expect(afterBatch(device, 16)).toBe(true);
        for (const time of [null, 9, 10, 21]) expect(afterBatch(device, time)).toBe(false);
        expect(afterBatch({}, 16)).toBe(false);
    });
    it('keeps calendar dates and precise projections at large balances', () => {
        expect(localDaysAgo(+new Date(2026,11,25,21),+new Date(2026,11,27,9))).toBe(2);
        expect(projectedAmount('12345249999999999999999','12345.2')).toBe((12345.25).toLocaleString());
        expect(projectedAmount('12345244999999999999999','12345.2')).toBe((12345.24).toLocaleString());
        expect(projectedAmount(null,'—')).toBe('—');
    });
});

describe('delivery and capture remain independent', () => {
    it('flags a delivery halt during fresh capture and keeps other faults on clear', () => {
        const now = 1_800_000_000_000;
        const row = { capture_reported_at_ms: now, witnessed_acts: 17, last_batch_at_ms: now - 1 };
        const halted = { ...row, meter_halted: true };
        expect(sourceStatus(halted, now)).toBe('overhaul.needsAttention');
        expect(workCount(halted)).toBe(workCount(row));
        expect(sourceStatus({ ...row, meter_halted: false, capture_broken: true }, now)).toBe('overhaul.needsAttention');
        expect(sourceStatus({ ...row, meter_halted: false }, now)).toBe('earn.status.connected');
        expect(sourceStatus({})).toBe('uiEnums.registered');
    });
});
