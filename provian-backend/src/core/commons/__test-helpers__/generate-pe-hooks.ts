/**
 * A `generatePE` stand-in for unit tests that runs the caller's atomic hooks the way the real one does:
 * the precondition first (reads through a transaction whose `get` reads the ref), then the entity
 * write (writes through `update` / `set` on the ref), and only then answers the PE id. A precondition
 * that throws writes nothing and rejects with its error, as the real transaction does.
 */
import type { GeneratePEParams } from '../../agent-bank/pe-utils';

interface RefLike {
  get: () => Promise<unknown>;
  update?: (patch: Record<string, unknown>) => Promise<unknown>;
  set?: (doc: Record<string, unknown>, opts?: unknown) => Promise<unknown>;
}

export function runAtomicHooks(peId: string) {
  return async (_deps: unknown, params: GeneratePEParams): Promise<{ peId: string; peHash: string; prevHash: string }> => {
    const writes: (() => Promise<unknown>)[] = [];
    const txn = {
      get: (ref: RefLike) => ref.get(),
      update: (ref: RefLike, patch: Record<string, unknown>) => { writes.push(async () => ref.update?.(patch)); },
      set: (ref: RefLike, doc: Record<string, unknown>, opts?: unknown) => { writes.push(async () => ref.set?.(doc, opts)); },
    };
    if (params.atomicEntityPrecondition) await params.atomicEntityPrecondition(txn as never, { prevHash: 'p' });
    params.atomicEntityWrite?.(txn as never, peId, { prevHash: 'p', newHash: 'h', timestamp: Date.now() });
    for (const w of writes) await w();
    return { peId, peHash: 'h', prevHash: 'p' };
  };
}
