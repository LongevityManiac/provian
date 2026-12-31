/**
 * The archive types `pe-export-wire.ts` names, and nothing else: the site never builds or opens an
 * archive, so it ships none of that code. The definitions are the SDK's.
 */
import type { ActInclusionProof, PeV2 } from './meter-wire';

export interface ArchiveBatchRef {
  readonly device_id: string;
  readonly actor_id: string;
  readonly seq: number;
  readonly batch_hash: string;
  readonly acts_root: string;
  readonly batch_leaf: string;
  readonly first_index: number;
  readonly count: number;
  readonly anchor: {
    readonly day: string;
    readonly anchor_batch_id: string;
    readonly segment?: number;
    readonly leaf_index: number;
    readonly proof: readonly string[];
    readonly merkle_root: string;
    readonly tx_hash: string | null;
  };
}

export interface ArchivePayload {
  readonly schema: string;
  readonly wallet: string;
  readonly day: string;
  readonly device_id: string;
  readonly part: number;
  readonly entries: readonly {
    readonly index: number;
    readonly pe: PeV2 & { readonly pe_hash: string };
    readonly inclusion: ActInclusionProof;
  }[];
}
