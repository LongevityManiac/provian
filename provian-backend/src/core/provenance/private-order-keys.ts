/** Ordered fields carry an operational timestamp and opaque ties. The equality partition holds
 * only a keyed digest of its values. Record content and logical identifiers stay encrypted. */
interface OrderView {
  readonly fields: readonly string[];
  readonly order: string;
  readonly value?: (data: FirebaseFirestore.DocumentData) => number | undefined;
  readonly include?: (data: FirebaseFirestore.DocumentData) => boolean;
}

function isUnread(data: FirebaseFirestore.DocumentData, field: 'party_a' | 'party_b'): boolean {
  return typeof data[field] === 'string' && data.last_message_at > (data.read_cursors?.[data[field]] ?? 0);
}

export const PRIVATE_ORDER_VIEWS: Readonly<Record<string, Readonly<Record<string, OrderView>>>> = {
  commons_threads: {
    party_a_activity: { fields: ['party_a'], order: 'last_message_at' },
    party_b_activity: { fields: ['party_b'], order: 'last_message_at' },
    party_a_unread: { fields: ['party_a'], order: 'last_message_at', include: data => isUnread(data, 'party_a') },
    party_b_unread: { fields: ['party_b'], order: 'last_message_at', include: data => isUnread(data, 'party_b') },
  },
  commons_thread_messages: {
    thread_messages: { fields: ['thread_id'], order: 'created_at' },
    thread_author_messages: { fields: ['thread_id', 'author_id'], order: 'created_at' },
  },
  commons_human_jobs: {
    poster_activity: { fields: ['poster_wallet_id'], order: 'posted_at' },
    assigned_activity: { fields: ['accepted_applicant_wallet_id'], order: 'posted_at' },
  },
  escrows: {
    depositor_created: { fields: ['depositor_wallet_id'], order: 'created_at' },
    recipient_created: { fields: ['recipient_wallet_id'], order: 'created_at' },
  },
  promises: {
    borrower_created: { fields: ['borrower_wallet_id'], order: 'created_at' },
    lender_created: { fields: ['lender_wallet_id'], order: 'created_at' },
  },
  general_disputes: {
    complainant_filed: { fields: ['filed_by'], order: 'filed_at' },
    respondent_filed: { fields: ['respondent'], order: 'filed_at' },
  },
  archive_days_v1: {
    wallet_day: { fields: ['wallet'], order: 'day', value: data => typeof data.day === 'string' ? archiveDayOrder(data.day) : undefined },
  },
  meter_batches_v1: {
    device_sequence: { fields: ['device_id'], order: 'seq' },
  },
  devices: {
    owner_created: { fields: ['owner_user_id', 'owner_type'], order: 'created_at' },
  },
  agent_author_mappings: {
    mapping_source: { fields: ['source_owner_wallet_id'], order: 'created_at', value: () => 0 },
    mapping_agent: { fields: ['agent_wallet_id'], order: 'created_at', value: () => 0 },
  },
  service_installs: {
    install_owner: { fields: ['user_id'], order: 'installed_at', value: () => 0 },
    install_owner_provider: { fields: ['user_id', 'provider'], order: 'installed_at', value: () => 0 },
    install_owner_provider_active: { fields: ['user_id', 'provider'], order: 'installed_at', value: () => 0,
      include: data => data.revoked_at === null || data.revoked_at === undefined },
  },
  human_approval_requests_v1: {
    human_pending_expiry: { fields: ['human_user_id', 'status'], order: 'expires_at_ms' },
    agent_created: { fields: ['agent_wallet_id'], order: 'created_at_ms' },
    agent_subject_created: { fields: ['agent_wallet_id', 'subject_pe_id'], order: 'created_at_ms' },
    agent_status_created: { fields: ['agent_wallet_id', 'status'], order: 'created_at_ms' },
    agent_delivery_due: {
      fields: ['agent_wallet_id'], order: 'expires_at_ms',
      value: data => data.relay_delivery === undefined || data.relay_delivery === null ? undefined
        : data.status === 'satisfied' ? 0 : data.expires_at_ms,
    },
  },
  presentation_requests_v1: {
    human_status_expiry: { fields: ['human_user_id', 'status'], order: 'expires_at_ms' },
    agent_created: { fields: ['agent_wallet_id'], order: 'created_at_ms' },
    agent_status_created: { fields: ['agent_wallet_id', 'status'], order: 'created_at_ms' },
    requester_created: { fields: ['requester_id'], order: 'created_at_ms' },
    presenter_created: { fields: ['presenter_id'], order: 'created_at_ms' },
    requester_thread_created: { fields: ['requester_id', 'thread_id'], order: 'created_at_ms' },
    presenter_thread_created: { fields: ['presenter_id', 'thread_id'], order: 'created_at_ms' },
    presenter_thread_pending: { fields: ['presenter_id', 'status'], order: 'expires_at_ms',
      include: data => typeof data.thread_id === 'string' && data.thread_id.length > 0 },
  },
};

export const PRIVATE_ORDER_FIELD = '_provian_order';
export const PRIVATE_ORDER_STATE_FIELD = 'ordered_read_versions';
export const PRIVATE_ORDER_VERSION = 1;
export const PRIVATE_ORDER_VERSIONS: Readonly<Record<string, number>> = {
  commons_thread_messages: 2,
  human_approval_requests_v1: 2,
};

/** Keep the original certificate readable by releases serving the first ordered views. */
export function orderCertificateKey(collection: string, version: number): string {
  return version === PRIVATE_ORDER_VERSION ? collection : `${collection}_v${version}`;
}
type Digest = (domain: string, value: string) => string;

export function orderPartition(collection: string, name: string, values: readonly string[], digest: Digest): string {
  return `${digest(`${collection}/${name}`, JSON.stringify(values))}.`;
}

/** Fixed-width so the natural Firestore string order matches the millisecond order. */
export function orderTimestamp(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid private order timestamp');
  return String(value).padStart(16, '0');
}

export function archiveDayOrder(day: string): number | undefined {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? Number(day.replace(/-/g, '')) : undefined;
}

export function orderKeys(collection: string, id: string, data: FirebaseFirestore.DocumentData, digest: Digest): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, view] of Object.entries(PRIVATE_ORDER_VIEWS[collection] ?? {})) {
    const parts: unknown[] = view.fields.map(field => data[field]);
    const time: unknown = view.value ? view.value(data) : data[view.order];
    if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0
        || !parts.every((value): value is string => typeof value === 'string') || (view.include && !view.include(data))) continue;
    result[name] = `${orderPartition(collection, name, parts, digest)}${orderTimestamp(time)}.${digest(collection, id)}`;
  }
  return result;
}
