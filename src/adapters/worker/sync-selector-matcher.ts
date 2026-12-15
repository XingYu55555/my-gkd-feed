import type {
  SelectorMatcherPort,
  SnapshotDocument,
  SnapshotMatchOutcome
} from "../../contracts/index.js";
import { matchSnapshotWithSelector } from "../gkd-selector/index.js";

export class SyncSelectorMatcherAdapter implements SelectorMatcherPort {
  async matchSnapshot(input: {
    selectors: readonly string[];
    anySelectors?: readonly string[];
    snapshot: SnapshotDocument;
    maxSteps: number;
    timeoutMs: number;
  }): Promise<SnapshotMatchOutcome> {
    return matchSnapshotWithSelector({
      selectors: input.selectors,
      ...(input.anySelectors !== undefined ? { anySelectors: input.anySelectors } : {}),
      snapshot: input.snapshot,
      maxSteps: input.maxSteps
    });
  }
}
