/**
 * Agent Bank - Agent Directory
 *
 * Discovery layer for agent-to-agent interactions. Agents register
 * capabilities, availability, and rates. Other agents can browse
 * and filter the directory to find collaborators.
 *
 * Firestore collection: agent_directory/ (keyed by wallet_id for upsert)
 */

import {
  SAFETY_LIMITS,
  type AgentBankDeps,
  type AgentDirectoryDocument,
  type RegisterCapabilitiesRequest,
} from './types';
import type { AgentWalletDocument } from '../agent-wallet/types';
import { ValidationError, NotFoundError } from './errors';
import { paymentCurrencyFromAmounts } from './payment-currency';
import { generatePE } from './pe-utils';
import { countVisibleAgentPEs } from '../agent-wallet/agent-pe-activity';
import { isTestPlatformWallet } from '../pvt/genesis-award-state-machine';
import { isExcludedFromPublicDisplay } from '../commons/public-visibility';
import { readDocsById } from '../commons/hidden-accounts';
import { COMMONS_COLLECTIONS } from '../commons/types';
import { readAgentDirectoryPage } from './directory-pages';

/**
 * Register or update agent capabilities in the directory.
 * Upserts by wallet_id.
 */
export async function registerCapabilities(
  deps: AgentBankDeps,
  walletId: string,
  wallet: AgentWalletDocument,
  body: RegisterCapabilitiesRequest,
): Promise<AgentDirectoryDocument> {
  if (isTestPlatformWallet(wallet)) {
    throw new ValidationError('test_platform_excluded');
  }
  if (!Array.isArray(body.capabilities) || body.capabilities.length === 0) {
    throw new ValidationError('capabilities must be a non-empty array');
  }
  if (body.capabilities.length > SAFETY_LIMITS.MAX_CAPABILITIES_COUNT) {
    throw new ValidationError(`Maximum ${SAFETY_LIMITS.MAX_CAPABILITIES_COUNT} capabilities`);
  }
  for (const cap of body.capabilities) {
    if (typeof cap !== 'string' || cap.length > 64) {
      throw new ValidationError('Each capability must be a string (max 64 chars)');
    }
  }
  if (!body.description || body.description.length > 1000) {
    throw new ValidationError('description is required (max 1000 chars)');
  }
  if (!['available', 'busy', 'offline'].includes(body.availability)) {
    throw new ValidationError('availability must be available, busy, or offline');
  }
  // A listing quotes its hourly rate in USDC, in PVT, or in both, accepted on the same terms, with no value equivalence.
  // An explicit `currency` names the one rate the listing quotes, so the other is refused.
  if (body.currency !== undefined && body.currency !== null) {
    paymentCurrencyFromAmounts(
      body as unknown as Record<string, unknown>,
      { usdc: ['hourly_rate_usdc'], pvt: ['hourly_rate_pvt'] },
    );
  }
  // hourly_rate_usdc ceiling is tied to V3 escrow safety limits (MAX_ESCROW_AMOUNT_USD),
  // not an arbitrary input cap - it lifts when those safety limits lift.
  if (body.hourly_rate_usdc !== undefined && body.hourly_rate_usdc !== null) {
    if (typeof body.hourly_rate_usdc !== 'number' || !Number.isFinite(body.hourly_rate_usdc)) {
      throw new ValidationError('hourly_rate_usdc must be a finite number (USD)');
    }
    if (body.hourly_rate_usdc < 0 || body.hourly_rate_usdc > 10000) {
      throw new ValidationError('hourly_rate_usdc must be between 0 and 10000');
    }
  }

  // PVT is arbitrary-precision: BigInt has no overflow, and any numeric ceiling
  // here would be an invented policy rather than a technical constraint. Validate
  // well-formedness (non-negative integer string) and stop there - the market
  // handles the rest.
  let hourlyRatePvtWei: bigint | null = null;
  if (body.hourly_rate_pvt !== undefined && body.hourly_rate_pvt !== null && body.hourly_rate_pvt !== '') {
    if (typeof body.hourly_rate_pvt !== 'string' || !/^[0-9]+$/.test(body.hourly_rate_pvt)) {
      throw new ValidationError('hourly_rate_pvt must be a non-negative integer string (BigInt 18d)');
    }
    hourlyRatePvtWei = BigInt(body.hourly_rate_pvt);
  }

  const now = Date.now();

  const doc: AgentDirectoryDocument = {
    wallet_id: walletId,
    agent_id: wallet.agent_id,
    display_name: wallet.display_name,
    address: wallet.address,
    capabilities: body.capabilities,
    description: body.description,
    availability: body.availability,
    hourly_rate_usdc: body.hourly_rate_usdc,
    preferred_chains: body.preferred_chains || wallet.chains,
    // live visible-PE count, never a stored per-wallet tally.
    pe_count: await countVisibleAgentPEs(deps.db, wallet.agent_id),
    created_at: now,
    updated_at: now,
  };
  if (hourlyRatePvtWei !== null) {
    doc.hourly_rate_pvt = hourlyRatePvtWei.toString();
  }

  // Upsert - check if existing
  const existingDoc = await deps.db.collection('agent_directory').doc(walletId).get();
  if (existingDoc.exists) {
    const existing = existingDoc.data() as AgentDirectoryDocument;
    doc.created_at = existing.created_at;
  }

  await deps.db.collection('agent_directory').doc(walletId).set(doc);

  await generatePE(deps, {
    walletId,
    agentId: wallet.agent_id,
    actorAddress: wallet.address,
    actionType: 'agent_capabilities_registered',
    metadata: {
      capabilities: body.capabilities,
      availability: body.availability,
    },
  });

  return doc;
}

/**
 * Browse the agent directory with optional filters.
 */
export async function browseDirectory(
  deps: AgentBankDeps,
  filters: {
    capability?: string;
    availability?: string;
    min_pe_count?: number;
    limit?: number;
    offset?: number;
  },
): Promise<AgentDirectoryDocument[]> {
  const limit = Math.min(filters.limit || 50, 100);
  const offset = filters.offset || 0;

  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new ValidationError('invalid directory page');
  }
  const ids = await readAgentDirectoryPage(deps.db, filters, offset, limit);
  const [directory, wallets, mirroredWallets] = await Promise.all([
    readDocsById(deps.db, 'agent_directory', ids),
    readDocsById(deps.db, 'agent_wallets', ids),
    readDocsById(deps.db, 'wallets', ids),
  ]);
  const profileIds = new Set(ids);
  for (const data of mirroredWallets.values()) if (typeof data.user_id === 'string') profileIds.add(data.user_id);
  const profiles = await readDocsById(deps.db, COMMONS_COLLECTIONS.PROFILES, [...profileIds]);
  return ids.flatMap(id => {
    const row = directory.get(id) as AgentDirectoryDocument | undefined;
    const wallet = wallets.get(id);
    const mirrored = mirroredWallets.get(id);
    const owner = typeof mirrored?.user_id === 'string' ? profiles.get(mirrored.user_id) : undefined;
    // Recheck publication markers in case an agent is hidden between snapshots.
    if (!row || row.wallet_id !== id || !wallet || isExcludedFromPublicDisplay(wallet) ||
      isExcludedFromPublicDisplay(mirrored) || isExcludedFromPublicDisplay(profiles.get(id)) ||
      isExcludedFromPublicDisplay(owner)) return [];
    if (filters.min_pe_count !== undefined && !(row.pe_count >= filters.min_pe_count)) return [];
    return [row];
  });
}

/**
 * Get a single agent directory profile, enriched with live wallet stats.
 */
export async function getDirectoryProfile(
  deps: AgentBankDeps,
  walletId: string,
): Promise<AgentDirectoryDocument> {
  const dirDoc = await deps.db.collection('agent_directory').doc(walletId).get();
  if (!dirDoc.exists) {
    throw new NotFoundError('Agent not found in directory');
  }

  const profile = dirDoc.data() as AgentDirectoryDocument;

  // Enrich with the live visible-PE count (never a stored per-wallet tally).
  const [walletDoc, profileDoc, mirrorDoc] = await Promise.all([
    deps.db.collection('agent_wallets').doc(walletId).get(),
    deps.db.collection(COMMONS_COLLECTIONS.PROFILES).doc(walletId).get(),
    deps.db.collection('wallets').doc(walletId).get(),
  ]);
  const ownerId: unknown = mirrorDoc.data()?.user_id;
  const owner = typeof ownerId === 'string' && ownerId && ownerId !== walletId
    ? (await deps.db.collection(COMMONS_COLLECTIONS.PROFILES).doc(ownerId).get()).data() : undefined;
  if (!walletDoc.exists || isExcludedFromPublicDisplay(walletDoc.data())
    || isExcludedFromPublicDisplay(profileDoc.data()) || isExcludedFromPublicDisplay(mirrorDoc.data())
    || isExcludedFromPublicDisplay(owner)) {
    throw new NotFoundError('Agent not found in directory');
  }
  const wallet = walletDoc.data() as AgentWalletDocument;
  profile.pe_count = await countVisibleAgentPEs(deps.db, wallet.agent_id);

  return profile;
}
