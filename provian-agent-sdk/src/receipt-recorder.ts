/** What a receipt takes from the project recorder (docs/RECORDER.md), in one place. */
import { recorderMeasures, recorderProjectActs, recorderProjects } from './recorder';

export interface ReceiptRecorder {
  readonly recorderProjectActs: (query: Parameters<typeof recorderProjectActs>[0]) => ReturnType<typeof recorderProjectActs>;
  readonly recorderProjects: () => ReturnType<typeof recorderProjects>;
  readonly recorderMeasures: (query: Parameters<typeof recorderMeasures>[0]) => ReturnType<typeof recorderMeasures>;
}

export const recorder: ReceiptRecorder = { recorderProjectActs, recorderProjects, recorderMeasures };
