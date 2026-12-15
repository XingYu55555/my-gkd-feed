import {
  type AuditDecisionsConfig,
  type AuditLedgerStorePort,
  type ClockPort,
  ErrorCode,
  ExitCode,
  FatalError,
  type HumanAuditDecision,
  type InteractivePromptPort,
  type LoggerPort,
  RuleFingerprintSchema
} from "../../../contracts/index.js";
import { parseSafeJson5, sanitizeUntrustedField } from "../../../domain/index.js";

export interface ImportDecisionsResult {
  readonly importedCount: number;
  readonly rejectedCount: number;
  readonly strippedPrivilegedCount: number;
  readonly warnings: readonly string[];
}

interface RawImportItem {
  readonly ruleFingerprint: string;
  readonly decision: unknown;
  readonly note?: unknown;
  readonly sourceIdHint?: unknown;
  readonly appIdHint?: unknown;
  readonly overrideHardReject?: unknown;
  readonly allowOrphanPreKeyStep?: unknown;
  readonly ackReason?: unknown;
}

function normalizeImportEntries(parsed: unknown): RawImportItem[] {
  if (Array.isArray(parsed)) {
    return parsed.filter(
      (x): x is RawImportItem =>
        Boolean(x) &&
        typeof x === "object" &&
        typeof (x as RawImportItem).ruleFingerprint === "string"
    );
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.items)) {
      return normalizeImportEntries(obj.items);
    }
    if (obj.decisions && typeof obj.decisions === "object" && !Array.isArray(obj.decisions)) {
      const out: RawImportItem[] = [];
      for (const [fp, val] of Object.entries(obj.decisions as Record<string, unknown>)) {
        if (val && typeof val === "object") {
          out.push({ ...(val as Record<string, unknown>), ruleFingerprint: fp } as RawImportItem);
        }
      }
      return out;
    }
  }
  throw new FatalError(
    ErrorCode.ERR_INVALID_AUDIT_DECISIONS,
    ExitCode.INVALID_INPUT_OR_CONTRACT,
    "Import JSON must be an array of decisions or an object with decisions/items"
  );
}

export async function importDecisions(input: {
  ledgerStore: AuditLedgerStorePort;
  clock: ClockPort;
  rawImportJsonText: string;
  rejectedFingerprints?: ReadonlySet<string>;
  logger?: LoggerPort;
}): Promise<ImportDecisionsResult> {
  const pending = await input.ledgerStore.loadPendingReviewIfPresent();
  const pendingFps = new Set((pending?.items ?? []).map((i) => i.ruleFingerprint));

  let parsedRaw: unknown;
  try {
    parsedRaw = parseSafeJson5<unknown>(input.rawImportJsonText);
  } catch (err) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_AUDIT_DECISIONS,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Invalid import decisions JSON: ${err instanceof Error ? err.message : String(err)}`,
      err
    );
  }

  const rawEntries = normalizeImportEntries(parsedRaw);
  const { config: currentConfig } = await input.ledgerStore.loadDecisions();
  const nextDecisions: Record<string, HumanAuditDecision> = { ...currentConfig.decisions };
  const nowIso = input.clock.nowIso();

  let importedCount = 0;
  let rejectedCount = 0;
  let strippedPrivilegedCount = 0;
  const warnings: string[] = [];

  for (const entry of rawEntries) {
    const fpParsed = RuleFingerprintSchema.safeParse(entry.ruleFingerprint);
    if (!fpParsed.success) {
      rejectedCount += 1;
      warnings.push(`Rejected invalid ruleFingerprint: ${String(entry.ruleFingerprint)}`);
      continue;
    }
    const fp = fpParsed.data;

    if (input.rejectedFingerprints?.has(fp)) {
      rejectedCount += 1;
      warnings.push(`Rejected decision for hard-rejected fingerprint ${fp}`);
      continue;
    }

    if (!pendingFps.has(fp)) {
      rejectedCount += 1;
      warnings.push(`Rejected unknown/non-pending ruleFingerprint ${fp}`);
      continue;
    }

    if (entry.decision !== "APPROVE" && entry.decision !== "REJECT") {
      rejectedCount += 1;
      warnings.push(`Rejected invalid decision '${String(entry.decision)}' for ${fp}`);
      continue;
    }

    // Security invariant: NEVER auto-import overrideHardReject, ackReason, or allowOrphanPreKeyStep
    if (
      entry.overrideHardReject !== undefined ||
      entry.allowOrphanPreKeyStep !== undefined ||
      entry.ackReason !== undefined
    ) {
      strippedPrivilegedCount += 1;
      const msg = `${ErrorCode.ERR_PRIVILEGED_IMPORT_REJECTED}: stripped privileged fields (overrideHardReject/allowOrphanPreKeyStep/ackReason) on import for ${fp}`;
      warnings.push(msg);
      input.logger?.warn(msg);
    }

    nextDecisions[fp] = {
      decision: entry.decision,
      decidedAt: nowIso,
      ...(typeof entry.note === "string" && entry.note.trim().length > 0
        ? { note: sanitizeUntrustedField(entry.note, 200) }
        : {})
    };
    importedCount += 1;
  }

  const updated: AuditDecisionsConfig = {
    schemaVersion: 1,
    decisions: nextDecisions
  };
  await input.ledgerStore.saveDecisions(updated);

  return {
    importedCount,
    rejectedCount,
    strippedPrivilegedCount,
    warnings
  };
}

export async function reviewInteractive(input: {
  ledgerStore: AuditLedgerStorePort;
  prompt: InteractivePromptPort;
  clock: ClockPort;
  logger?: LoggerPort;
}): Promise<{ reviewedCount: number; approvedCount: number; rejectedCount: number }> {
  if (!input.prompt.isInteractive()) {
    throw new FatalError(
      ErrorCode.ERR_NON_INTERACTIVE_TTY,
      ExitCode.ENVIRONMENT_FAILURE,
      "Interactive audit review requires a TTY terminal"
    );
  }

  const pending = await input.ledgerStore.loadPendingReviewIfPresent();
  if (!pending || pending.items.length === 0) {
    input.logger?.info("No pending review items.");
    return { reviewedCount: 0, approvedCount: 0, rejectedCount: 0 };
  }

  const { config: currentConfig } = await input.ledgerStore.loadDecisions();
  const nextDecisions: Record<string, HumanAuditDecision> = { ...currentConfig.decisions };
  const nowIso = input.clock.nowIso();

  let reviewedCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;

  for (const item of pending.items) {
    const safeBehavior = sanitizeUntrustedField(item.behaviorSummary, 160);
    const choice = await input.prompt.select<"APPROVE" | "REJECT" | "SKIP">({
      message: `[${item.ruleFingerprint.slice(0, 12)}] (${item.triggeredSemanticMrCodes.join(",") || "MR-08"}) ${safeBehavior}`,
      choices: [
        { name: "Skip (leave REVIEW)", value: "SKIP" },
        { name: "Approve (enter pool)", value: "APPROVE" },
        { name: "Reject (block rule)", value: "REJECT" }
      ]
    });

    if (choice === "SKIP") continue;

    const note = await input.prompt.input({ message: "Optional note:", default: "" });
    nextDecisions[item.ruleFingerprint] = {
      decision: choice,
      decidedAt: nowIso,
      ...(note.trim().length > 0 ? { note: note.trim() } : {})
    };
    reviewedCount += 1;
    if (choice === "APPROVE") approvedCount += 1;
    else rejectedCount += 1;
  }

  if (reviewedCount > 0) {
    await input.ledgerStore.saveDecisions({
      schemaVersion: 1,
      decisions: nextDecisions
    });
  }

  return { reviewedCount, approvedCount, rejectedCount };
}

export async function pruneDecisions(input: {
  ledgerStore: AuditLedgerStorePort;
  activeFingerprints: ReadonlySet<string>;
  olderThanDays?: number;
  now?: Date;
}): Promise<{ prunedCount: number; remainingCount: number }> {
  const { config } = await input.ledgerStore.loadDecisions();
  const cutoffMs =
    input.olderThanDays !== undefined
      ? (input.now ?? new Date()).getTime() - input.olderThanDays * 86_400_000
      : undefined;
  const next: Record<string, HumanAuditDecision> = {};
  let prunedCount = 0;
  let remainingCount = 0;

  for (const [fp, dec] of Object.entries(config.decisions)) {
    const isActive = input.activeFingerprints.has(fp);
    const decidedMs = Date.parse(dec.decidedAt);
    const isTooOld = cutoffMs !== undefined && Number.isFinite(decidedMs) && decidedMs < cutoffMs;
    if (isActive && !isTooOld) {
      next[fp] = dec;
      remainingCount += 1;
    } else {
      prunedCount += 1;
    }
  }

  if (prunedCount > 0) {
    await input.ledgerStore.saveDecisions({
      schemaVersion: 1,
      decisions: next
    });
  }

  return { prunedCount, remainingCount };
}
