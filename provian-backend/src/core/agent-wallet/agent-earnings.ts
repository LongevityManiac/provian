import type { Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { ECONOMIC_AGGREGATE_COLLECTION, isLiveTailClosed, parseAggregateDocument } from '../pvt/policy/economic-aggregate';
import { applyGlobalMintRate, type CurrentSettlementProjectionContext } from '../pvt/policy/economic-projection';
import { AGENT_EARNINGS, OTHER_AGENTS, readPaidSplit } from './agent-earnings-paid';
import { projectLinkedAgentIdentity } from './linked-agent-identity';
import { isActiveHumanWallet } from '../wallet/active-human-wallet';
import { humanReceived } from '../pvt/policy/received-share';

function display(value: bigint | null) {
  if (value === null) return null;
  const cent = 10n ** 16n;
  const rounded = (value + cent / 2n) / cent;
  const formatted = value > 0n && value < cent ? '< 0.01'
    : (String(rounded / 100n) + '.' + String(rounded % 100n).padStart(2, '0')).replace(/\.?0+$/, '');
  return { atomic: String(value), formatted };
}

function amounts(paid: bigint, pending: bigint | null) {
  return { earned: display(pending === null ? null : paid + pending), paid: display(paid)!, pending: display(pending) };
}

/** No caller-supplied wallet, agent, or ownership link selects a balance. */
export async function readAgentEarnings(db: Firestore, user: string, context: CurrentSettlementProjectionContext | null) {
  if (!user) return null;
  const owned = await db.collection('wallets').where('user_id', '==', user).where('type', '==', 'human').get();
  const addresses = new Set<string>();
  for (const doc of owned.docs) {
    const w = doc.data();
    if (w.user_id !== user || !isActiveHumanWallet(w)) continue;
    if (typeof w.address !== 'string') throw Error('invalid_registered_wallet');
    addresses.add(w.address.toLowerCase());
  }
  if (!addresses.size) return null;
  const col = db.collection(AGENT_EARNINGS);
  const [ready, cursor, wallets, aggregate, linked] = await Promise.all([
    col.doc('ready').get(), col.doc('cursor').get(),
    db.getAll(...[...addresses].map(a => col.doc(a))),
    db.collection(ECONOMIC_AGGREGATE_COLLECTION).doc(user).get(),
    db.collection('agent_wallets').where('linked_human_user_id', '==', user).where('status', '==', 'active').get(),
  ]);
  if (!ready.data()?.complete) throw Error('agent_earnings_not_initialized');
  const status = cursor.data();
  if (status?.incomplete || [...addresses].some(a => status?.incomplete_wallets?.includes(a))) {
    throw Error('agent_earnings_incomplete');
  }
  const role = parseAggregateDocument(user, aggregate.data())?.roles.beneficiary;
  if (aggregate.exists && (!role || !isLiveTailClosed(role) || role.integrity_failures || role.frozen_projection_failures)) {
    throw Error('invalid_agent_earnings_aggregate');
  }
  const paid = new Map<string, bigint>();
  for (const doc of wallets) {
    for (const [actor, n] of Object.entries(readPaidSplit(doc.data()))) paid.set(actor, (paid.get(actor) ?? 0n) + BigInt(n));
  }
  const rated = role?.beneficiary_input_rated_by_actor_atomic ?? {};
  const fixed = role?.beneficiary_input_fixed_by_actor_atomic ?? {};
  const sum = (values: Record<string, string>) => Object.values(values).reduce((n, v) => n + BigInt(v), 0n);
  if (role && (sum(rated) !== BigInt(role.frozen_projection_rated_atomic) + BigInt(role.batch_pending_rated_atomic ?? '0')
    || sum(fixed) !== BigInt(role.frozen_projection_fixed_atomic) + BigInt(role.batch_pending_fixed_atomic ?? '0'))) {
    throw Error('incomplete_agent_pending');
  }
  const names = new Map<string, string>(), active = new Set<string>();
  for (const doc of linked.docs) {
    const { agent_id, display_name } = projectLinkedAgentIdentity(doc.id, doc.data());
    if (agent_id) { names.set(agent_id, display_name); active.add(agent_id); }
  }
  const actors = new Set([...active, ...paid.keys(), ...Object.keys(rated), ...Object.keys(fixed)]);
  const past = [...actors].filter(a => a && !active.has(a));
  for (let i = 0; i < past.length; i += 30) {
    const docs = await db.collection('agent_wallets').where('agent_id', 'in', past.slice(i, i + 30)).get();
    for (const doc of docs.docs) {
      const { agent_id, display_name } = projectLinkedAgentIdentity(doc.id, doc.data());
      names.set(agent_id, display_name);
    }
  }
  let totalPaid = 0n, totalPending = 0n;
  const agents = [...actors].map(actor => {
    const settled = paid.get(actor) ?? 0n;
    const input = { rated: BigInt(rated[actor] ?? '0'), fixed: BigInt(fixed[actor] ?? '0') };
    if (input.rated < 0n || input.fixed < 0n) throw Error('negative_agent_earnings');
    const pending = context ? humanReceived(applyGlobalMintRate(input, context.globalMintRate)) : null;
    totalPaid += settled;
    if (pending !== null) totalPending += pending;
    return { agent_id: actor === OTHER_AGENTS ? null : actor, display_name: names.get(actor) ?? (actor || null),
      linked: active.has(actor), ...amounts(settled, pending) };
  });
  return { ...amounts(totalPaid, context ? totalPending : null), agents };
}

export function agentEarningsHandler(db: Firestore, projection: () => Promise<CurrentSettlementProjectionContext | null>) {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'private, no-store');
    if (Object.keys(req.query).length) return res.status(403).json({ error: 'wallet_selector_forbidden' });
    try {
      const result = await readAgentEarnings(db, req.user!.id, await projection());
      if (!result) return res.status(403).json({ error: 'registered_wallet_required' });
      return res.json(result);
    } catch {
      return res.status(503).json({ error: 'agent_earnings_unavailable' });
    }
  };
}
