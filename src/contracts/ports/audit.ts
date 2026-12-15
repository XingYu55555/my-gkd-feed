import type {
  AppId,
  RuleFingerprint,
  SafeRelPath,
  SanitizedText,
  Sha256Hex
} from "../primitives.js";
import type {
  AdvisoryCache,
  AiAdvisoryItem,
  AuditLedger,
  AuditPoolOutput,
  AuditReport,
  PendingReviewOutput,
  ReviewContextInput,
  SnapshotVerifyResult
} from "../schemas/audit.js";
import type { AuditDecisionsConfig, AuditPolicyConfig } from "../schemas/config.js";
import type { VerifiedSourcesOutput } from "../schemas/discover.js";
import type { ClockPort, EntropyPort, LoggerPort } from "./common.js";

export type CompareOperatorKind =
  | "="
  | "!="
  | "^="
  | "!^="
  | "$="
  | "!$="
  | "*="
  | "!*="
  | "~="
  | "!~="
  | "<"
  | "<="
  | ">"
  | ">=";

export interface SelectorPredicateAst {
  readonly raw: string;
  readonly attr: string;
  readonly operator: CompareOperatorKind;
  readonly value: string | number | boolean | null;
  readonly valueKind: "string" | "int" | "boolean" | "null";
  readonly negated: boolean;
  readonly isMethodCall: boolean;
  readonly inDisjunction: boolean;
}

export interface SelectorSegmentAst {
  readonly raw: string;
  readonly isTarget: boolean;
  readonly typeName: string;
  readonly relationBefore: string | null;
  readonly predicates: readonly SelectorPredicateAst[];
  readonly orBranches: readonly (readonly SelectorPredicateAst[])[];
  readonly hasMethodCall: boolean;
}

export interface ParsedSelectorAst {
  readonly raw: string;
  readonly segments: readonly SelectorSegmentAst[];
  readonly targetSegmentIndices: readonly number[];
  readonly hasLogicalOr: boolean;
  readonly hasMethodCall: boolean;
}

export type SelectorParseOutcome =
  | { readonly ok: true; readonly ast: ParsedSelectorAst }
  | { readonly ok: false; readonly error: string };

export interface RegexSafetyResult {
  readonly safe: boolean;
  readonly syntaxValid: boolean;
  readonly reason?: string;
}

export interface SelectorParserPort {
  parse(selectorStr: string): SelectorParseOutcome;
  checkRegexSafety(
    pattern: string,
    options?: { timeoutMs?: number; maxSteps?: number }
  ): RegexSafetyResult;
}

export interface SnapshotNode {
  readonly id?: string;
  readonly vid?: string;
  readonly name?: string;
  readonly text?: string;
  readonly desc?: string;
  readonly clickable?: boolean;
  readonly childCount?: number;
  readonly children?: readonly SnapshotNode[];
}

export interface SnapshotDocument {
  readonly appId: string;
  readonly activityId?: string;
  readonly nodes: readonly SnapshotNode[];
}

export type SnapshotMatchOutcome =
  | {
      readonly status: "MATCHED";
      readonly matchedTargetTexts: readonly string[];
      readonly matchedTargetDescs: readonly string[];
      readonly neighborTexts: readonly string[];
    }
  | { readonly status: "NO_MATCH" }
  | { readonly status: "TIMEOUT" }
  | { readonly status: "ERROR"; readonly message: string };

export interface SelectorMatcherPort {
  matchSnapshot(input: {
    selectors: readonly string[];
    anySelectors?: readonly string[];
    snapshot: SnapshotDocument;
    maxSteps: number;
    timeoutMs: number;
  }): Promise<SnapshotMatchOutcome>;
}

export interface ReadonlyBlobStorePort {
  readVerifiedBlob(cachedBlobPath: SafeRelPath, expectedSha256: Sha256Hex): Promise<Uint8Array>;
}

export interface SnapshotVerifierPort {
  verifySnapshotUrl(input: {
    url: string;
    ruleFingerprint: RuleFingerprint;
    scope: "app" | "global";
    expectedAppId?: AppId;
    activityIds?: readonly string[];
    excludeActivityIds?: readonly string[];
    selectors: readonly string[];
    anySelectors?: readonly string[];
    policy: AuditPolicyConfig["snapshots"];
  }): Promise<
    SnapshotVerifyResult & {
      matchedTargetText?: string;
      matchedTargetDesc?: string;
      sensitiveTargetHit?: boolean;
    }
  >;
}

export interface AiSuggestPluginPort {
  readonly id: string;
  reviewBatch(
    items: readonly ReviewContextInput[],
    options: { timeoutMs: number; nonce: string }
  ): Promise<AiAdvisoryItem[]>;
}

export interface AuditLedgerStorePort {
  loadPolicy(): Promise<AuditPolicyConfig>;
  loadDecisions(): Promise<{ config: AuditDecisionsConfig; rawHash: Sha256Hex }>;
  saveDecisions(config: AuditDecisionsConfig): Promise<void>;
  loadVerifiedSources(): Promise<VerifiedSourcesOutput>;
  loadAuditPoolIfPresent(): Promise<AuditPoolOutput | null>;
  saveAuditPool(pool: AuditPoolOutput): Promise<void>;
  loadLedger(): Promise<AuditLedger | null>;
  saveLedger(ledger: AuditLedger): Promise<void>;
  loadAdvisoryCache(): Promise<AdvisoryCache | null>;
  saveAdvisoryCache(cache: AdvisoryCache): Promise<void>;
  savePendingReview(pending: PendingReviewOutput): Promise<void>;
  loadPendingReviewIfPresent(): Promise<PendingReviewOutput | null>;
  saveAuditReport(report: AuditReport): Promise<void>;
  saveReviewPack(index: number | undefined, content: SanitizedText): Promise<SafeRelPath>;
  pruneStaleSnapshots(maxAgeDays: number, now: Date): Promise<number>;
}

export interface IssueNotifierPort {
  syncPendingReviewIssue(summary: {
    pendingCount: number;
    reviewPackFiles: readonly string[];
    summaryMarkdown: SanitizedText;
  }): Promise<void>;
}

/**
 * Narrow ISP dependency bundle for Step 2 (`02_audit`).
 * Compile-time security guarantees:
 * - No `GitHubApiPort` or general `SsrfHttpPort` (prevents TOCTOU re-downloads).
 * - Optional `snapshotVerifier` & `aiSuggestPlugins` are `undefined` in offline mode.
 */
export interface AuditDeps {
  readonly clock: ClockPort;
  readonly entropy: EntropyPort;
  readonly logger: LoggerPort;
  readonly selectorParser: SelectorParserPort;
  readonly blobReader: ReadonlyBlobStorePort;
  readonly ledgerStore: AuditLedgerStorePort;
  readonly snapshotVerifier?: SnapshotVerifierPort | undefined;
  readonly aiSuggestPlugins?: readonly AiSuggestPluginPort[] | undefined;
  readonly issueNotifier?: IssueNotifierPort | undefined;
}
