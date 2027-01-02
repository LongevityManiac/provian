/** Intervals are half open. The ledger can receive an AI session long after the saves it explains. */
type Span = [number, number];

function union(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** One project. Keep only the stretches needed for this day's figures. */
export class HandsOnTime {
  private saves: Span[] = [];
  private ai: Span[] = [];

  constructor(private readonly from: number, private readonly until: number) {}

  add(a: number, b: number, ai: boolean): void {
    const start = Math.max(this.from, a), end = Math.min(this.until, b);
    if (end <= start) return;
    if (ai) {
      this.ai.push([start, end]);
      if (this.ai.length >= 10_000) this.ai = union(this.ai);
    } else this.saves.push([start, end]);
  }

  /** Undefined for no stretch at all. A zero can replace a previous report after a late session. */
  total(): number | undefined {
    return this.saves.length ? HandsOnTime.combined([this]) : undefined;
  }

  static combined(projects: Iterable<HandsOnTime>): number {
    const spans: Span[] = [];
    for (const project of projects) project.remaining(spans);
    return Math.round(union(spans).reduce((sum, [a, b]) => sum + b - a, 0));
  }

  private remaining(out: Span[]): void {
    const busy = union(this.ai);
    let i = 0;
    for (let [start, end] of union(this.saves)) {
      while (i < busy.length && busy[i][1] <= start) i++;
      for (let j = i; j < busy.length && busy[j][0] < end; j++) {
        if (busy[j][0] > start) out.push([start, busy[j][0]]);
        start = Math.max(start, busy[j][1]);
      }
      if (end > start) out.push([start, end]);
    }
  }
}
