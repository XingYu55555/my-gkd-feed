import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { Command } from "commander";
import { InquirerPromptAdapter } from "../../adapters/prompt/index.js";
import {
  DiskAuditLedgerStoreAdapter,
  DiskDistPublishStoreAdapter,
  readTextIfExists
} from "../../adapters/storage/index.js";
import { ConsoleLoggerAdapter, SystemClockAdapter } from "../../adapters/system/index.js";
import {
  AuditReportSchema,
  ErrorCode,
  ExitCode,
  FatalError,
  type InteractivePromptPort,
  IsolatedError,
  resolveWorkspacePaths
} from "../../contracts/index.js";
import { runAggregate } from "../../stages/aggregate/run-aggregate.js";
import {
  computeAuditPolicyVersion,
  importDecisions,
  pruneDecisions,
  reviewInteractive,
  runAudit
} from "../../stages/audit/index.js";
import { runDiscover } from "../../stages/discover/run-discover.js";
import {
  createAggregateDeps,
  createAuditDepsFromPolicy,
  createDiscoverDeps
} from "../container.js";
import { registerSubscribeCommands } from "./subscribe.js";

export function mapErrorToExitCode(err: unknown): ExitCode {
  if (err instanceof FatalError) {
    return err.exitCode;
  }
  if (err instanceof IsolatedError) {
    return ExitCode.INVALID_INPUT_OR_CONTRACT;
  }
  return ExitCode.ENVIRONMENT_FAILURE;
}

export interface BuildCliOptions {
  readonly prompt?: InteractivePromptPort;
}

export function buildCli(
  workspaceRoot: string = process.cwd(),
  options: BuildCliOptions = {}
): Command {
  const program = new Command();
  const prompt = options.prompt ?? new InquirerPromptAdapter();

  program
    .name("gkd-feed")
    .description("Decentralized GKD personal subscription pipeline")
    .version(createRequire(import.meta.url)("../../../package.json").version);

  program
    .command("discover")
    .description("Run Step 1: discover and verify public subscription sources")
    .option("--json", "Output JSON summary")
    .action(async (opts: { json?: boolean }) => {
      const result = await runDiscover(
        createDiscoverDeps(workspaceRoot, { silentLogger: Boolean(opts.json) })
      );
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result.output.stats)}\n`);
      }
    });

  const auditCmd = program
    .command("audit")
    .description("Run Step 2: deterministic static screening and audit ledger")
    .option("--json", "Output JSON summary")
    .action(async (opts: { json?: boolean }) => {
      const deps = await createAuditDepsFromPolicy(workspaceRoot, {
        silentLogger: Boolean(opts.json)
      });
      const result = await runAudit(deps);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(result.pool.stats)}\n`);
      }
    });

  auditCmd
    .command("review")
    .description("Interactive TTY review of pending items in .audit/pending-review.json")
    .option("--json", "Output JSON summary")
    .action(async (opts: { json?: boolean }) => {
      const isJson = Boolean(opts.json ?? auditCmd.opts().json);
      const ledgerStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
      const clock = new SystemClockAdapter();
      const logger = new ConsoleLoggerAdapter({ silent: isJson });
      const res = await reviewInteractive({
        ledgerStore,
        prompt,
        clock,
        logger
      });
      if (isJson) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } else {
        process.stdout.write(
          `Reviewed ${res.reviewedCount} item(s): approved=${res.approvedCount}, rejected=${res.rejectedCount}\n`
        );
      }
    });

  auditCmd
    .command("import-decisions")
    .description("Import human or Web-AI review decisions JSON into config/audit-decisions.json")
    .argument("<file>", "Path to JSON/JSON5 decisions file")
    .option("--json", "Output JSON summary")
    .action(async (file: string, opts: { json?: boolean }) => {
      const absFile = path.isAbsolute(file) ? file : path.resolve(workspaceRoot, file);
      let rawText: string;
      try {
        rawText = await readFile(absFile, "utf8");
      } catch (err) {
        throw new FatalError(
          ErrorCode.ERR_INVALID_AUDIT_DECISIONS,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          `Failed to read import decisions file '${file}': ${err instanceof Error ? err.message : String(err)}`,
          err
        );
      }

      const paths = resolveWorkspacePaths(workspaceRoot);
      const reportRaw = await readTextIfExists(paths.audit.report);
      const rejectedFingerprints = new Set<string>();
      if (reportRaw !== null) {
        try {
          const parsedReport = AuditReportSchema.safeParse(JSON.parse(reportRaw));
          if (parsedReport.success) {
            for (const rej of parsedReport.data.rejectedRules) {
              rejectedFingerprints.add(rej.ruleFingerprint);
            }
          }
        } catch {
          // Ignore unreadable audit-report.json
        }
      }

      const isJson = Boolean(opts.json ?? auditCmd.opts().json);
      const ledgerStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
      const clock = new SystemClockAdapter();
      const logger = new ConsoleLoggerAdapter({ silent: isJson });
      const res = await importDecisions({
        ledgerStore,
        clock,
        rawImportJsonText: rawText,
        rejectedFingerprints,
        logger
      });
      if (isJson) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } else {
        process.stdout.write(
          `Imported ${res.importedCount} decision(s), rejected=${res.rejectedCount}, strippedPrivileged=${res.strippedPrivilegedCount}\n`
        );
      }
    });

  auditCmd
    .command("prune-decisions")
    .description("Prune stale decisions from config/audit-decisions.json")
    .option("--older-than-days <days>", "Prune decisions older than N days")
    .option("--json", "Output JSON summary")
    .action(async (opts: { olderThanDays?: string; json?: boolean }) => {
      let olderThanDays: number | undefined;
      if (opts.olderThanDays !== undefined) {
        const parsed = Number(opts.olderThanDays);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new FatalError(
            ErrorCode.ERR_INVALID_CONFIG,
            ExitCode.INVALID_INPUT_OR_CONTRACT,
            `Invalid --older-than-days value '${opts.olderThanDays}': expected non-negative number`
          );
        }
        olderThanDays = parsed;
      }

      const ledgerStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
      const clock = new SystemClockAdapter();
      const ledger = await ledgerStore.loadLedger();
      const pool = await ledgerStore.loadAuditPoolIfPresent();
      const pending = await ledgerStore.loadPendingReviewIfPresent();

      const activeFingerprints = new Set<string>();
      if (ledger) {
        for (const fp of Object.keys(ledger.rules)) activeFingerprints.add(fp);
      }
      if (pool) {
        for (const src of pool.sources) {
          for (const rule of src.rules) activeFingerprints.add(rule.ruleFingerprint);
        }
      }
      if (pending) {
        for (const item of pending.items) activeFingerprints.add(item.ruleFingerprint);
      }

      // If no runtime state exists yet and --older-than-days is given, only prune by age
      if (!ledger && !pool && !pending && olderThanDays !== undefined) {
        const { config } = await ledgerStore.loadDecisions();
        for (const fp of Object.keys(config.decisions)) {
          activeFingerprints.add(fp);
        }
      }

      const res = await pruneDecisions({
        ledgerStore,
        activeFingerprints,
        ...(olderThanDays !== undefined ? { olderThanDays } : {}),
        now: clock.now()
      });

      const isJson = Boolean(opts.json ?? auditCmd.opts().json);
      if (isJson) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } else {
        process.stdout.write(
          `Pruned ${res.prunedCount} decision(s), remaining=${res.remainingCount}\n`
        );
      }
    });

  program
    .command("aggregate")
    .description("Run Step 3: offline per-App aggregation and distribution artifacts")
    .option("--force-bump", "Force subscription version increment")
    .option("--allow-empty-output", "Allow zero-rule output overwrite")
    .option("--strict-custom", "Print advisory checks on custom/ rules")
    .option("--json", "Output JSON summary")
    .action(
      async (opts: {
        forceBump?: boolean;
        allowEmptyOutput?: boolean;
        strictCustom?: boolean;
        json?: boolean;
      }) => {
        const result = await runAggregate(
          createAggregateDeps(workspaceRoot, { silentLogger: Boolean(opts.json) }),
          {
            ...(opts.forceBump ? { forceBump: true } : {}),
            ...(opts.allowEmptyOutput ? { allowEmptyOutput: true } : {}),
            ...(opts.strictCustom ? { strictCustom: true } : {})
          }
        );
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify({ changed: result.changed, version: result.version, totalRules: result.totalRules })}\n`
          );
        }
      }
    );

  registerSubscribeCommands(program, workspaceRoot, prompt);

  program
    .command("run")
    .description("Run full 3-stage pipeline: discover -> audit -> aggregate")
    .option("--force-bump", "Force subscription version increment")
    .option("--allow-empty-output", "Allow zero-rule output overwrite")
    .option("--json", "Output JSON summary")
    .action(async (opts: { forceBump?: boolean; allowEmptyOutput?: boolean; json?: boolean }) => {
      const silent = Boolean(opts.json);
      await runDiscover(createDiscoverDeps(workspaceRoot, { silentLogger: silent }));
      const auditDeps = await createAuditDepsFromPolicy(workspaceRoot, { silentLogger: silent });
      await runAudit(auditDeps);
      const aggResult = await runAggregate(
        createAggregateDeps(workspaceRoot, { silentLogger: silent }),
        {
          ...(opts.forceBump ? { forceBump: true } : {}),
          ...(opts.allowEmptyOutput ? { allowEmptyOutput: true } : {})
        }
      );
      if (opts.json) {
        const subConfig = await new DiskDistPublishStoreAdapter(
          workspaceRoot
        ).loadSubscribeConfig();
        process.stdout.write(
          `${JSON.stringify({
            changed: aggResult.changed,
            version: aggResult.version,
            totalRules: aggResult.totalRules,
            pagesEnabled: subConfig.distribution.pagesEnabled,
            kind: aggResult.kind ?? "original",
            hop: aggResult.hop ?? 0
          })}\n`
        );
      }
    });

  program
    .command("print-policy-hash")
    .description("Print deterministic auditPolicyVersion hash for CI cache key")
    .action(async () => {
      const store = new DiskAuditLedgerStoreAdapter(workspaceRoot);
      const policy = await store.loadPolicy();
      const hash = computeAuditPolicyVersion(policy);
      process.stdout.write(`${hash}\n`);
    });

  program
    .command("init")
    .description("Initialize active config/*.json from config/*.example.json if absent")
    .action(async () => {
      const paths = resolveWorkspacePaths(workspaceRoot);
      await mkdir(path.dirname(paths.config.sources), { recursive: true });
      const pairs: Array<[string, string]> = [
        ["config/sources.example.json", paths.config.sources],
        ["config/audit-policy.example.json", paths.config.auditPolicy],
        ["config/audit-decisions.example.json", paths.config.auditDecisions],
        ["config/subscribe.example.json", paths.config.subscribe]
      ];
      for (const [srcRel, dest] of pairs) {
        const src = path.join(workspaceRoot, srcRel);
        try {
          await copyFile(src, dest, 1); // COPYFILE_EXCL = 1
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
            throw new FatalError(
              ErrorCode.ERR_IO_FAILURE,
              ExitCode.ENVIRONMENT_FAILURE,
              `Failed to initialize ${dest}`,
              err
            );
          }
        }
      }
    });

  return program;
}

export async function runCli(argv: readonly string[] = process.argv): Promise<ExitCode> {
  const program = buildCli();
  try {
    await program.parseAsync([...argv]);
    return ExitCode.OK;
  } catch (err) {
    const code = mapErrorToExitCode(err);
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    return code;
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/composition/cli/index.js") ||
    process.argv[1].endsWith("\\composition\\cli\\index.js") ||
    process.argv[1].endsWith("/composition/cli/index.ts") ||
    process.argv[1].endsWith("\\composition\\cli\\index.ts"));

if (isDirectEntry) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
