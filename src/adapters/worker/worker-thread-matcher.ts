import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  ErrorCode,
  ExitCode,
  FatalError,
  type SelectorMatcherPort,
  type SnapshotDocument,
  type SnapshotMatchOutcome
} from "../../contracts/index.js";

function resolveCompiledWorkerPath(): string {
  // When running from compiled build/adapters/worker/
  const siblingUrl = new URL("./snapshot-matcher-worker.js", import.meta.url);
  const siblingPath = fileURLToPath(siblingUrl);
  if (existsSync(siblingPath)) {
    return siblingPath;
  }

  // When running from src/adapters/worker/ under test runner after `pnpm build`
  const builtUrl = new URL(
    "../../../build/adapters/worker/snapshot-matcher-worker.js",
    import.meta.url
  );
  const builtPath = fileURLToPath(builtUrl);
  if (existsSync(builtPath)) {
    return builtPath;
  }

  throw new FatalError(
    ErrorCode.ERR_RUNTIME_ARTIFACT_MISSING,
    ExitCode.ENVIRONMENT_FAILURE,
    `Compiled snapshot-matcher-worker.js not found at ${builtPath}. Run pnpm build first.`
  );
}

export class WorkerThreadMatcherAdapter implements SelectorMatcherPort {
  private readonly workerScriptPath: string;

  constructor(workerScriptPath?: string) {
    this.workerScriptPath = workerScriptPath ?? resolveCompiledWorkerPath();
  }

  async matchSnapshot(input: {
    selectors: readonly string[];
    anySelectors?: readonly string[];
    snapshot: SnapshotDocument;
    maxSteps: number;
    timeoutMs: number;
  }): Promise<SnapshotMatchOutcome> {
    if (!existsSync(this.workerScriptPath)) {
      throw new FatalError(
        ErrorCode.ERR_RUNTIME_ARTIFACT_MISSING,
        ExitCode.ENVIRONMENT_FAILURE,
        `Compiled snapshot-matcher-worker.js missing at ${this.workerScriptPath}`
      );
    }

    return new Promise<SnapshotMatchOutcome>((resolve) => {
      let settled = false;
      const worker = new Worker(this.workerScriptPath, {
        execArgv: [],
        workerData: {
          selectors: input.selectors,
          ...(input.anySelectors !== undefined ? { anySelectors: input.anySelectors } : {}),
          snapshot: input.snapshot,
          maxSteps: input.maxSteps
        }
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void worker.terminate().finally(() => {
          resolve({ status: "TIMEOUT" });
        });
      }, input.timeoutMs);

      worker.once("message", (outcome: SnapshotMatchOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.unref();
        resolve(outcome);
      });

      worker.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.unref();
        resolve({
          status: "ERROR",
          message: err instanceof Error ? err.message : String(err)
        });
      });

      worker.once("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          resolve({
            status: "ERROR",
            message: `Snapshot matcher worker exited with code ${code}`
          });
        } else {
          resolve({ status: "NO_MATCH" });
        }
      });
    });
  }
}
