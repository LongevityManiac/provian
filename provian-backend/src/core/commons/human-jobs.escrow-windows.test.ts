/**
 * The escrow windows an acceptance creates. A job accepted long after its posted deadline still
 * gets a positive auto-release window, measured from the escrow's own deadline.
 */
import { describe, it, expect } from '@jest/globals';
import { humanJobEscrowWindows } from './human-jobs';

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

describe('humanJobEscrowWindows', () => {
  it('RED: a job accepted more than 72 hours past its deadline gets a positive auto-release window', () => {
    for (const lateHours of [73, 100, 1_000]) {
      const w = humanJobEscrowWindows(NOW - lateHours * HOUR, NOW);
      expect(w.deadline_hours).toBe(24);
      expect(w.auto_release_hours).toBe(96);
      expect(w.auto_release_hours).toBeGreaterThan(w.deadline_hours);
    }
  });

  it('a job due within a day: the work is due in 24 hours and releases 72 hours after that', () => {
    expect(humanJobEscrowWindows(NOW + 10 * HOUR, NOW)).toEqual({ deadline_hours: 24, auto_release_hours: 96 });
  });

  it('a job with a later deadline keeps it, and auto-release is capped at 14 days', () => {
    expect(humanJobEscrowWindows(NOW + 48 * HOUR, NOW)).toEqual({ deadline_hours: 48, auto_release_hours: 120 });
    expect(humanJobEscrowWindows(NOW + 300 * HOUR, NOW)).toEqual({ deadline_hours: 300, auto_release_hours: 336 });
  });

  it('a job with no deadline gets the 14-day default', () => {
    expect(humanJobEscrowWindows(undefined, NOW)).toEqual({ deadline_hours: 336, auto_release_hours: 336 });
    expect(humanJobEscrowWindows(null, NOW)).toEqual({ deadline_hours: 336, auto_release_hours: 336 });
  });
});
