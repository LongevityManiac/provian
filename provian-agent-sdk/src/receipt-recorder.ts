/**
 * What a receipt takes from the project recorder, in one place.
 *
 * The recorder ships separately as `./recorder`. Where it is present, this file is one line:
 * `import * as installed from './recorder'; export const recorder: ReceiptRecorder | null = installed;`
 */
import type { ReceiptMeasures } from './receipt-wire';

export interface ReceiptRecorder {
  /** The `pe_id`s recorded in a project's folders. */
  recorderProjectActs(query: { readonly projectRef: string; readonly fromMs?: number; readonly toMs?: number }): string[];
  recorderProjects(): readonly { readonly project_ref: string; readonly name: string; readonly paths: readonly string[] }[];
  recorderMeasures(query: { readonly projectRef?: string; readonly fromMs: number; readonly toMs: number }): {
    readonly measures: ReceiptMeasures; readonly tools: readonly string[]; readonly models: readonly string[]; readonly from_ms: number; readonly to_ms: number;
  };
}

export const recorder: ReceiptRecorder | null = null;
