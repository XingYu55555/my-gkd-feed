import { z } from "zod";
import {
  AppIdSchema,
  IsoDateTimeSchema,
  RepoSlugSchema,
  RuleFingerprintSchema,
  SafeRelPathSchema,
  Sha256HexSchema,
  SourceIdSchema
} from "../primitives.js";
import { DiscoverModeSchema, StrictHttpsUrlSchema } from "./config.js";

export const SourceTierSchema = z.enum(["pinned", "seeds", "discover"]);
export type SourceTier = z.infer<typeof SourceTierSchema>;

export const SourceKindSchema = z.enum(["original", "aggregator"]);
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const LivenessStatusSchema = z.enum(["ALIVE", "DEGRADED_CACHED"]);
export type LivenessStatus = z.infer<typeof LivenessStatusSchema>;

export const ChangeSignalSchema = z.enum([
  "FIRST_SEEN",
  "CONTENT_CHANGED",
  "EMPTY_BUMP",
  "UNCHANGED"
]);
export type ChangeSignal = z.infer<typeof ChangeSignalSchema>;

export const LocateLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4)
]);
export type LocateLevel = z.infer<typeof LocateLevelSchema>;

// Forward-compatible remote feed.meta.json read contract
export const FeedMetaReadSchema = z
  .looseObject({
    schemaVersion: z.literal(1),
    nodeId: z.string().trim().min(1),
    kind: SourceKindSchema,
    hop: z.number().int(),
    artifactPath: SafeRelPathSchema.optional(),
    feedUrl: StrictHttpsUrlSchema.optional(),
    upstreams: z.array(z.string().trim().min(1)).optional()
  })
  .superRefine((meta, ctx) => {
    if (meta.kind === "original" && meta.hop !== 0) {
      ctx.addIssue({
        code: "custom",
        message: "ERR_INVALID_FEED_META: original feed must have hop === 0"
      });
    }
    if (meta.kind === "aggregator" && (!Number.isSafeInteger(meta.hop) || meta.hop < 1)) {
      ctx.addIssue({
        code: "custom",
        message: "ERR_INVALID_FEED_META: aggregator feed must have safe integer hop >= 1"
      });
    }
    if (meta.artifactPath !== undefined) {
      const lower = meta.artifactPath.toLowerCase();
      if (!(lower.endsWith(".json5") || lower.endsWith(".json"))) {
        ctx.addIssue({
          code: "custom",
          message: "ERR_INVALID_FEED_META: artifactPath must end with .json5 or .json"
        });
      }
      if (/\.version\.json5?$/i.test(lower)) {
        ctx.addIssue({
          code: "custom",
          message: "ERR_INVALID_FEED_META: artifactPath cannot point to a version file"
        });
      }
    }
  });
export type FeedMetaRead = z.infer<typeof FeedMetaReadSchema>;

export const SubscriptionMetaSummarySchema = z
  .object({
    id: z.number().int(),
    name: z.string().min(1),
    version: z.number().finite(),
    author: z.string().optional(),
    appCount: z.number().int().min(0),
    globalGroupCount: z.number().int().min(0),
    validRuleCount: z.number().int().min(1)
  })
  .strict();

export const VerifiedSourceSchema = z
  .object({
    sourceId: SourceIdSchema,
    tier: SourceTierSchema,
    kind: SourceKindSchema,
    repo: RepoSlugSchema.optional(),
    defaultBranch: z.string().trim().min(1).optional(),
    resolvedUrl: StrictHttpsUrlSchema,
    mirrorUrls: z.array(StrictHttpsUrlSchema),
    locateLevel: LocateLevelSchema,
    cachedBlobPath: SafeRelPathSchema,
    rawFileSha256: Sha256HexSchema,
    byteSize: z.number().int().min(1),
    subscriptionMeta: SubscriptionMetaSummarySchema,
    fingerprints: z
      .object({
        contentHash: Sha256HexSchema,
        metadataHash: Sha256HexSchema,
        totalRuleCount: z.number().int().min(1),
        novelRuleCount: z.number().int().min(0),
        novelAppCount: z.number().int().min(0),
        novelGlobalRuleCount: z.number().int().min(0),
        overlapRatio: z.number().min(0).max(1),
        fingerprintIndexPath: SafeRelPathSchema
      })
      .strict(),
    liveness: z
      .object({
        status: LivenessStatusSchema,
        changeSignal: ChangeSignalSchema,
        changedSinceLastDiscover: z.boolean(),
        lastSubstantiveChangeAt: IsoDateTimeSchema.nullable(),
        emptyBumpStreak: z.number().int().min(0),
        consecutiveFailures: z.number().int().min(0),
        lastVerifiedAt: IsoDateTimeSchema
      })
      .strict(),
    federation: z
      .object({
        hasFeedMeta: z.boolean(),
        nodeId: z.string().trim().min(1).optional(),
        hop: z.number().int().min(0),
        upstreams: z.array(z.string()),
        cycleWarning: z.boolean()
      })
      .strict()
  })
  .strict();
export type VerifiedSource = z.infer<typeof VerifiedSourceSchema>;

export const VerifiedSourcesOutputSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: IsoDateTimeSchema,
    discoverMode: DiscoverModeSchema,
    partialRun: z.boolean(),
    warnings: z.array(z.string()),
    stats: z
      .object({
        totalProbed: z.number().int().min(0),
        verifiedCount: z.number().int().min(0),
        changedSinceLastDiscoverCount: z.number().int().min(0),
        degradedCachedCount: z.number().int().min(0),
        redundantSkippedCount: z.number().int().min(0),
        deadCount: z.number().int().min(0),
        pendingApprovalCount: z.number().int().min(0)
      })
      .strict(),
    sources: z.array(VerifiedSourceSchema)
  })
  .strict();
export type VerifiedSourcesOutput = z.infer<typeof VerifiedSourcesOutputSchema>;

export const FingerprintIndexSchema = z
  .object({
    schemaVersion: z.literal(1),
    contentHash: Sha256HexSchema,
    appIds: z.array(AppIdSchema),
    ruleFingerprints: z.array(RuleFingerprintSchema),
    globalFingerprints: z.array(RuleFingerprintSchema)
  })
  .strict();
export type FingerprintIndex = z.infer<typeof FingerprintIndexSchema>;

export const CandidateDispositionSchema = z.enum([
  "INCLUDED",
  "PENDING_APPROVAL",
  "OVER_QUOTA",
  "REDUNDANT",
  "DEAD",
  "SKIPPED_SELF",
  "SKIPPED_MAX_HOP",
  "BLOCKED_BLACKLIST",
  "PROBE_ERROR"
]);
export type CandidateDisposition = z.infer<typeof CandidateDispositionSchema>;

export const CandidatesReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: IsoDateTimeSchema,
    items: z.array(
      z
        .object({
          sourceId: SourceIdSchema,
          tier: SourceTierSchema,
          kind: SourceKindSchema.optional(),
          repo: RepoSlugSchema.optional(),
          primaryUrl: StrictHttpsUrlSchema.optional(),
          disposition: CandidateDispositionSchema,
          reasonCode: z.string().min(1),
          reasonDetail: z.string(),
          supersededBy: z.array(SourceIdSchema).optional(),
          metrics: z
            .object({
              stars: z.number().int().min(0).optional(),
              validRuleCount: z.number().int().min(0).optional(),
              novelRuleCount: z.number().int().min(0).optional(),
              novelAppCount: z.number().int().min(0).optional(),
              overlapRatio: z.number().min(0).max(1).optional(),
              lastSubstantiveChangeAt: IsoDateTimeSchema.nullable().optional()
            })
            .strict()
            .optional()
        })
        .strict()
    )
  })
  .strict();
export type CandidatesReport = z.infer<typeof CandidatesReportSchema>;

export const LastVerifiedSummarySchema = z
  .object({
    tier: SourceTierSchema,
    kind: SourceKindSchema,
    repo: RepoSlugSchema.optional(),
    defaultBranch: z.string().trim().min(1).optional(),
    resolvedUrl: StrictHttpsUrlSchema,
    mirrorUrls: z.array(StrictHttpsUrlSchema),
    locateLevel: LocateLevelSchema,
    byteSize: z.number().int().min(1),
    subscriptionMeta: SubscriptionMetaSummarySchema,
    contentHash: Sha256HexSchema,
    metadataHash: Sha256HexSchema,
    totalRuleCount: z.number().int().min(1),
    federation: z
      .object({
        hasFeedMeta: z.boolean(),
        nodeId: z.string().trim().min(1).optional(),
        hop: z.number().int().min(0),
        upstreams: z.array(z.string()),
        cycleWarning: z.boolean()
      })
      .strict()
  })
  .strict();
export type LastVerifiedSummary = z.infer<typeof LastVerifiedSummarySchema>;

export const DiscoverStateSourceEntrySchema = z
  .object({
    sourceId: SourceIdSchema,
    tier: SourceTierSchema,
    repo: RepoSlugSchema.optional(),
    repoMetaEtag: z.string().optional(),
    lastRepoMeta: z
      .object({
        archived: z.boolean(),
        disabled: z.boolean(),
        defaultBranch: z.string().trim().min(1),
        stars: z.number().int().min(0),
        pushedAt: IsoDateTimeSchema.optional()
      })
      .strict()
      .optional(),
    lastResolvedUrl: StrictHttpsUrlSchema.optional(),
    locateLevel: LocateLevelSchema.optional(),
    etag: z.string().optional(),
    lastModified: z.string().optional(),
    lastRawVersion: z.number().finite().optional(),
    lastContentHash: Sha256HexSchema.optional(),
    lastMetadataHash: Sha256HexSchema.optional(),
    lastSubstantiveChangeAt: IsoDateTimeSchema.nullable(),
    emptyBumpStreak: z.number().int().min(0),
    consecutiveFailures: z.number().int().min(0),
    lastLivenessStatus: LivenessStatusSchema.optional(),
    lastCachedBlobPath: SafeRelPathSchema.optional(),
    lastRawFileSha256: Sha256HexSchema.optional(),
    lastFingerprintIndexPath: SafeRelPathSchema.optional(),
    lastVerifiedSummary: LastVerifiedSummarySchema.optional()
  })
  .strict();

export const DiscoverStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    lastSuccessfulRunAt: IsoDateTimeSchema.optional(),
    lastVerifiedSourceIds: z.array(SourceIdSchema),
    seedCache: z.record(
      z.string().min(1),
      z
        .object({
          fetchedAt: IsoDateTimeSchema,
          entries: z.array(
            z
              .object({
                primaryUrl: StrictHttpsUrlSchema,
                mirrorUrls: z.array(StrictHttpsUrlSchema),
                repo: RepoSlugSchema.optional()
              })
              .strict()
          )
        })
        .strict()
    ),
    sources: z.record(SourceIdSchema, DiscoverStateSourceEntrySchema)
  })
  .strict();
export type DiscoverState = z.infer<typeof DiscoverStateSchema>;
