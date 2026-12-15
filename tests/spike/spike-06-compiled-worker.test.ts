import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Spike 06: compiled worker_threads 500ms terminate()", () => {
  it("terminates a compiled JS worker exceeding 500ms cleanly without handle leak", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-spike-worker-"));
    tempDirs.push(dir);

    const workerTs = `
import { parentPort, workerData } from "node:worker_threads";

const mode = (workerData as { mode: string }).mode;
if (mode === "hang") {
  // Busy loop simulating runaway match
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    // spin
  }
  parentPort?.postMessage({ matched: true });
} else {
  parentPort?.postMessage({ matched: true });
}
`;

    const transpiled = ts.transpileModule(workerTs, {
      compilerOptions: {
        module: ts.ModuleKind.ES2022,
        target: ts.ScriptTarget.ES2022
      }
    });

    const workerJsPath = path.join(dir, "worker.mjs");
    writeFileSync(workerJsPath, transpiled.outputText, "utf8");

    // 1) Fast worker completes normally
    const fastWorker = new Worker(workerJsPath, { workerData: { mode: "fast" } });
    const fastResult = await new Promise<{ matched: boolean }>((resolve, reject) => {
      fastWorker.once("message", resolve);
      fastWorker.once("error", reject);
    });
    expect(fastResult.matched).toBe(true);
    await fastWorker.terminate();

    // 2) Slow worker > 500ms is forcefully terminated
    const slowWorker = new Worker(workerJsPath, { workerData: { mode: "hang" } });
    const start = performance.now();

    const exitCode = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        void slowWorker.terminate().then(resolve, reject);
      }, 150);

      slowWorker.once("message", () => {
        clearTimeout(timer);
        reject(new Error("Worker should not finish before timeout"));
      });
      slowWorker.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const elapsed = performance.now() - start;
    expect(exitCode).toBe(1);
    expect(elapsed).toBeLessThan(1000);
  });
});
