import { z } from "zod";
import {
  AppIdSchema,
  IsoDateTimeSchema,
  RuleFingerprintSchema,
  Sha256HexSchema,
  SlotKeySchema,
  SourceIdSchema
} from "../primitives.js";
import { SourceKindSchema, SourceTierSchema } from "./discover.js";

const HEX64_RE = /^[0-9a-f]{64}$/;

export const VerdictSchema = z.enum(["PASS", "REVIEW", "REJECT"]);
export type Verdict = z.infer<typeof VerdictSchema>;

export const AiSuggestionSchema = z.enum(["SUGGEST_APPROVE", "SUGGEST_REJECT", "UNSURE"]);
export type AiSuggestion = z.infer<typeof AiSuggestionSchema>;

export const AiAdvisoryItemSchema = z
  .object({
    providerId: z.string().trim().min(1),
    ruleFingerprint: RuleFingerprintSchema,
    suggestion: AiSuggestionSchema,
    confidence: z.enum(["LOW", "MEDIUM", "HIGH"]),
    riskAnalysis: z.string().min(1),
    humanChecklist: z.array(z.string()),
    trustWarning: z.string().optional()
  })
  .strict();
export type AiAdvisoryItem = z.infer<typeof AiAdvisoryItemSchema>;

export const ReviewContextInputSchema = z
  .object({
    ruleFingerprint: RuleFingerprintSchema,
    sourceId: SourceIdSchema,
    tier: SourceTierSchema,
    scope: z.enum(["app", "global"]),
    appId: AppIdSchema.optional(),
    activityIdsSummary: z.array(z.string()),
    effectiveAction: z.string(),
    triggeredMrCodes: z.array(z.string()),
    escalatedRiskReasons: z.array(z.string()),
    behaviorSummary: z.string(),
    targetPredicates: z.array(z.string()),
    contextPredicates: z.array(z.string()),
    snapshotVerifySummaries: z
      .array(
        z
          .object({
            urlSha256: Sha256HexSchema,
            status: z.string(),
            matchedTargetText: z.string().optional(),
            matchedTargetDesc: z.string().optional()
          })
          .strict()
      )
      .optional(),
    untrustedDisplayMeta: z
      .object({
        groupName: z.string().optional(),
        ruleName: z.string().optional()
      })
      .strict()
  })
  .strict();
export type ReviewContextInput = z.infer<typeof ReviewContextInputSchema>;

export interface NormalizedRuleBody {
  matches?: string[];
  anyMatches?: string[];
  excludeMatches?: string[];
  action?: string;
  position?: {
    left?: number | string;
    top?: number | string;
    right?: number | string;
    bottom?: number | string;
    x?: number | string;
    y?: number | string;
  };
  swipeArg?: {
    start?: {
      left?: number | string;
      top?: number | string;
      right?: number | string;
      bottom?: number | string;
      x?: number | string;
      y?: number | string;
    };
    end?: {
      left?: number | string;
      top?: number | string;
      right?: number | string;
      bottom?: number | string;
      x?: number | string;
      y?: number | string;
    };
    duration?: number;
  };
  fastQuery?: boolean;
  matchRoot?: boolean;
  activityIds?: string[];
  excludeActivityIds?: string[];
  versionCodes?: number[];
  excludeVersionCodes?: number[];
  versionNames?: string[];
  excludeVersionNames?: string[];
  versionCode?: number | Record<string, unknown>;
  versionName?: string | Record<string, unknown>;
  actionCd?: number;
  actionCdKey?: number;
  actionDelay?: number;
  actionMaximum?: number;
  actionMaximumKey?: number;
  matchTime?: number;
  matchDelay?: number;
  resetMatch?: string;
  forcedTime?: number;
  order?: number;
  priorityTime?: number;
  priorityActionMaximum?: number;
  matchAnyApp?: boolean;
  matchLauncher?: boolean;
  matchSystemApp?: boolean;
  globalApps?: Array<Record<string, unknown>>;
}

export interface AuditedRuleEntry {
  ruleFingerprint: string;
  scope: "app" | "global";
  sourceId: string;
  tier: "pinned" | "seeds" | "discover";
  kind: "original" | "aggregator";
  appId?: string;
  appName?: string;
  groupKey: number;
  groupName: string;
  groupDesc?: string;
  ruleKey?: number;
  preKeys?: number[];
  ruleName?: string;
  ruleDesc?: string;
  enable: boolean;
  normalizedRule: NormalizedRuleBody;
  auditProof: {
    staticVerdict: "PASS" | "REVIEW" | "REJECT";
    finalVerdict: "PASS";
    decisionSource: "STATIC_AUTO" | "HUMAN_APPROVED" | "HUMAN_OVERRIDDEN_HARD_REJECT";
    overriddenByHuman: boolean;
    snapshotVerified: boolean;
    cachedFromLedger: boolean;
  };
}

function isValidAuditedRuleEntryFast(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return "rule entry must be an object";
  const r = entry as Record<string, unknown>;
  if (typeof r.ruleFingerprint !== "string" || !HEX64_RE.test(r.ruleFingerprint)) {
    return "invalid ruleFingerprint";
  }
  if (r.scope !== "app" && r.scope !== "global") return "invalid scope";
  if (r.scope === "app" && (typeof r.appId !== "string" || r.appId.length === 0)) {
    return "app-scoped rule missing appId";
  }
  if (typeof r.sourceId !== "string" || r.sourceId.length === 0) return "missing sourceId";
  if (r.tier !== "pinned" && r.tier !== "seeds" && r.tier !== "discover") return "invalid tier";
  if (r.kind !== "original" && r.kind !== "aggregator") return "invalid kind";
  if (typeof r.groupKey !== "number" || !Number.isSafeInteger(r.groupKey))
    return "invalid groupKey";
  if (typeof r.groupName !== "string") return "missing groupName";
  if (typeof r.enable !== "boolean") return "invalid enable flag";
  if (!r.normalizedRule || typeof r.normalizedRule !== "object") return "missing normalizedRule";
  const nr = r.normalizedRule as Record<string, unknown>;
  const hasMatches = Array.isArray(nr.matches) && nr.matches.length > 0;
  const hasAnyMatches = Array.isArray(nr.anyMatches) && nr.anyMatches.length > 0;
  if (!hasMatches && !hasAnyMatches) return "rule must have non-empty matches or anyMatches";
  if (!r.auditProof || typeof r.auditProof !== "object") return "missing auditProof";
  const proof = r.auditProof as Record<string, unknown>;
  if (proof.finalVerdict !== "PASS") {
    return `ERR_INVALID_AUDIT_POOL: rule ${r.ruleFingerprint} has finalVerdict=${String(proof.finalVerdict)}, expected PASS`;
  }
  if (
    proof.decisionSource !== "STATIC_AUTO" &&
    proof.decisionSource !== "HUMAN_APPROVED" &&
    proof.decisionSource !== "HUMAN_OVERRIDDEN_HARD_REJECT"
  ) {
    return "invalid decisionSource";
  }
  return null;
}

export const SourceRiskSummarySchema = z
  .object({
    sourceId: SourceIdSchema,
    tier: SourceTierSchema,
    totalRules: z.number().int().min(0),
    passedCount: z.number().int().min(0),
    reviewCount: z.number().int().min(0),
    rejectedCount: z.number().int().min(0),
    hardRejectCodes: z.record(z.string(), z.number().int().min(0)),
    blacklistRecommendation: z.enum(["NONE", "SUGGEST_REVIEW_SOURCE"]),
    recommendationReason: z.string().optional()
  })
  .strict();
export type SourceRiskSummary = z.infer<typeof SourceRiskSummarySchema>;

// Single-pass lightweight validation on rules[] to avoid double heap cloning on 20 MiB pools
const AuditedRuleListSchema = z
  .custom<AuditedRuleEntry[]>((val) => Array.isArray(val), {
    message: "rules must be an array"
  })
  .superRefine((rules, ctx) => {
    for (let i = 0; i < rules.length; i += 1) {
      const err = isValidAuditedRuleEntryFast(rules[i]);
      if (err !== null) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: err
        });
        return;
      }
    }
  });

export const AuditedSourcePoolSchema = z
  .object({
    sourceId: SourceIdSchema,
    tier: SourceTierSchema,
    kind: SourceKindSchema,
    contentHash: Sha256HexSchema,
    rawFileSha256: Sha256HexSchema,
    subscriptionMeta: z
      .object({
        id: z.number().int(),
        name: z.string().min(1),
        version: z.number().finite(),
        author: z.string().optional()
      })
      .strict(),
    passedRuleCount: z.number().int().min(0),
    rules: AuditedRuleListSchema
  })
  .strict();
export type AuditedSourcePool = z.infer<typeof AuditedSourcePoolSchema>;

export const AuditPoolOutputSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: IsoDateTimeSchema,
    auditPolicyVersion: z.string().min(1),
    decisionsHash: z.string().min(1),
    sensitivePackagesSnapshot: z.array(z.string()),
    partialRun: z.boolean(),
    warnings: z.array(z.string()),
    stats: z
      .object({
        inputSourcesCount: z.number().int().min(0),
        totalRulesEvaluated: z.number().int().min(0),
        passedRulesCount: z.number().int().min(0),
        reviewRulesCount: z.number().int().min(0),
        rejectedRulesCount: z.number().int().min(0),
        humanOverriddenCount: z.number().int().min(0),
        cachedReusedRulesCount: z.number().int().min(0)
      })
      .strict(),
    sourceRiskSummaries: z.array(SourceRiskSummarySchema),
    sources: z.array(AuditedSourcePoolSchema)
  })
  .strict();
export type AuditPoolOutput = z.infer<typeof AuditPoolOutputSchema>;

export const SnapshotVerifyResultSchema = z
  .object({
    urlSha256: Sha256HexSchema,
    status: z.enum([
      "SKIPPED_OFFLINE",
      "SKIPPED_NO_TRUSTED_URL",
      "SKIPPED_QUOTA",
      "VERIFIED_MATCH",
      "MISMATCH",
      "MATCH_TIMEOUT",
      "FETCH_ERROR"
    ]),
    details: z.string()
  })
  .strict();
export type SnapshotVerifyResult = z.infer<typeof SnapshotVerifyResultSchema>;

export const PendingReviewOccurrenceSchema = z
  .object({
    sourceId: SourceIdSchema,
    tier: SourceTierSchema,
    appId: AppIdSchema.optional(),
    groupKey: z.number().int(),
    ruleKey: z.number().int().optional(),
    diffTag: z.enum(["ADDED", "MODIFIED", "UNCHANGED"]),
    escalatedRiskReasons: z.array(z.string()),
    triggeredMr08Codes: z.array(z.string()),
    dependencyWarnings: z.array(z.string()),
    sanitizedSnapshotUrls: z.array(z.string()),
    snapshotVerifyResults: z.array(SnapshotVerifyResultSchema).optional(),
    untrustedDisplayMeta: z
      .object({
        groupName: z.string().optional(),
        ruleName: z.string().optional()
      })
      .strict()
  })
  .strict();

export const PendingReviewItemSchema = z
  .object({
    ruleFingerprint: RuleFingerprintSchema,
    scope: z.enum(["app", "global"]),
    reviewScope: z.enum(["RULE_SEMANTIC", "SOURCE_METADATA_ONLY"]),
    triggeredSemanticMrCodes: z.array(z.string()),
    behaviorSummary: z.string(),
    targetPredicates: z.array(z.string()),
    contextPredicates: z.array(z.string()),
    occurrences: z.array(PendingReviewOccurrenceSchema).min(1),
    advisory: z
      .object({
        consensus: z.enum(["SINGLE", "ALL_SUGGEST_SAFE", "ANY_SUGGEST_REJECT", "CONFLICTING"]),
        items: z.array(AiAdvisoryItemSchema)
      })
      .strict()
      .optional()
  })
  .strict();
export type PendingReviewItem = z.infer<typeof PendingReviewItemSchema>;

export const PendingReviewOutputSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: IsoDateTimeSchema,
    auditPolicyVersion: z.string().min(1),
    reviewPackFiles: z.array(z.string()),
    pendingCount: z.number().int().min(0),
    items: z.array(PendingReviewItemSchema)
  })
  .strict();
export type PendingReviewOutput = z.infer<typeof PendingReviewOutputSchema>;

export const AuditReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: IsoDateTimeSchema,
    auditPolicyVersion: z.string().min(1),
    staleDecisionCount: z.number().int().min(0),
    warnings: z.array(z.string()),
    stats: AuditPoolOutputSchema.shape.stats,
    sourceRiskSummaries: z.array(SourceRiskSummarySchema),
    rejectedRules: z.array(
      z
        .object({
          ruleFingerprint: RuleFingerprintSchema,
          sourceId: SourceIdSchema,
          appId: AppIdSchema.optional(),
          hrCodes: z.array(z.string()),
          overridePolicy: z.enum(["NON_OVERRIDABLE", "HUMAN_ACK_ONLY"]),
          behaviorSummary: z.string()
        })
        .strict()
    ),
    escalatedChanges: z.array(
      z
        .object({
          ruleFingerprint: RuleFingerprintSchema,
          sourceId: SourceIdSchema,
          reasons: z.array(z.string())
        })
        .strict()
    )
  })
  .strict();
export type AuditReport = z.infer<typeof AuditReportSchema>;

export const AuditLedgerSchema = z
  .object({
    schemaVersion: z.literal(1),
    lastRunAt: IsoDateTimeSchema,
    lastAuditPolicyVersion: z.string().min(1),
    sources: z.record(
      SourceIdSchema,
      z
        .object({
          sourceId: SourceIdSchema,
          lastAuditedContentHash: Sha256HexSchema,
          lastMetadataHash: Sha256HexSchema,
          lastRawFileSha256: Sha256HexSchema,
          lastAuditPolicyVersion: z.string().min(1),
          lastAuditedAt: IsoDateTimeSchema,
          slotMap: z.record(SlotKeySchema, RuleFingerprintSchema)
        })
        .strict()
    ),
    rules: z.record(
      RuleFingerprintSchema,
      z
        .object({
          ruleFingerprint: RuleFingerprintSchema,
          semanticVerdict: VerdictSchema,
          triggeredHrCodes: z.array(z.string()),
          triggeredSemanticMrCodes: z.array(z.string()),
          overridable: z.boolean(),
          auditPolicyVersion: z.string().min(1),
          behaviorSummary: z.string().optional(),
          firstSeenAt: IsoDateTimeSchema,
          lastSeenAt: IsoDateTimeSchema
        })
        .strict()
    )
  })
  .strict();
export type AuditLedger = z.infer<typeof AuditLedgerSchema>;

export const AdvisoryCacheSchema = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.record(
      Sha256HexSchema,
      z
        .object({
          advisory: AiAdvisoryItemSchema,
          cachedAt: IsoDateTimeSchema
        })
        .strict()
    )
  })
  .strict();
export type AdvisoryCache = z.infer<typeof AdvisoryCacheSchema>;
