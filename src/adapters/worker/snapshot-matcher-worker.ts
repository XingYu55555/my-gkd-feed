import { parentPort, workerData } from "node:worker_threads";
import type { SnapshotDocument, SnapshotMatchOutcome } from "../../contracts/index.js";
import { matchSnapshotWithSelector } from "../gkd-selector/index.js";

interface WorkerMatchInput {
  readonly selectors: readonly string[];
  readonly anySelectors?: readonly string[];
  readonly snapshot: SnapshotDocument;
  readonly maxSteps: number;
}

const input = workerData as WorkerMatchInput;

// Defer execution to the next event-loop turn so ESM module evaluation completes
// cleanly before any potential worker.terminate() interruption (avoids V8 DisposeIsolate crash).
setImmediate(() => {
  let outcome: SnapshotMatchOutcome;
  try {
    outcome = matchSnapshotWithSelector({
      selectors: input.selectors,
      ...(input.anySelectors !== undefined ? { anySelectors: input.anySelectors } : {}),
      snapshot: input.snapshot,
      maxSteps: input.maxSteps
    });
  } catch (err) {
    outcome = {
      status: "ERROR",
      message: err instanceof Error ? err.message : String(err)
    };
  }

  parentPort?.postMessage(outcome);
});
