import { z } from "zod";
import {
  AppIdSchema,
  IsoDateTimeSchema,
  RepoSlugSchema,
  RuleFingerprintSchema,
  SafeRelPathSchema
} from "../primitives.js";

const MAX_SUBSCRIPTION_BYTES = 20 * 1024 * 1024;
const SOURCE_GROUP_KEY_RE =
  /^(gh:[a-z0-9_.-]+\/[a-z0-9_.-]+|url:[0-9a-f]{16,64})::(\*|[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+)::-?\d+$/;
const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function isValidHttpsUrl(raw: string, allowCustomPort: boolean): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (!allowCustomPort && parsed.port !== "" && parsed.port !== "443") return false;
    return parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function isValidAiProviderBaseUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.protocol === "https:") return parsed.hostname.length > 0;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}

export const StrictHttpsUrlSchema = z
  .string()
  .trim()
  .refine((s) => isValidHttpsUrl(s, false), {
    message: "Expected https:// URL on default port 443 without userinfo"
  });

export const CustomBaseUrlSchema = z
  .string()
  .trim()
  .refine((s) => isValidHttpsUrl(s, true), {
    message: "Expected https:// baseUrl without userinfo"
  })
  .transform((s) => s.replace(/\/+$/, ""));

// ============================================================================
// 1. config/sources.json (DiscoverConfig)
// ============================================================================

export const DiscoverModeSchema = z.enum(["auto", "manual_approve"]);
export type DiscoverMode = z.infer<typeof DiscoverModeSchema>;

export const DiscoverSearchQueryConfigSchema = z
  .object({
    query: z.string().trim().min(1),
    sort: z.enum(["updated", "stars"]),
    quotaRatio: z.number().min(0).max(1)
  })
  .strict();
export type DiscoverSearchQueryConfig = z.infer<typeof DiscoverSearchQueryConfigSchema>;

export const PinnedRepoSourceEntrySchema = z
  .object({
    type: z.literal("repo"),
    repo: RepoSlugSchema,
    branch: z.string().trim().min(1).optional(),
    artifactPath: SafeRelPathSchema.optional(),
    mirrors: z.array(StrictHttpsUrlSchema).optional(),
    keepIfRedundant: z.boolean().optional(),
    note: z.string().optional()
  })
  .strict();

export const PinnedUrlSourceEntrySchema = z
  .object({
    type: z.literal("url"),
    id: z.string().trim().min(1),
    url: StrictHttpsUrlSchema,
    mirrors: z.array(StrictHttpsUrlSchema).optional(),
    keepIfRedundant: z.boolean().optional(),
    note: z.string().optional()
  })
  .strict();

export const PinnedSourceEntrySchema = z.discriminatedUnion("type", [
  PinnedRepoSourceEntrySchema,
  PinnedUrlSourceEntrySchema
]);
export type PinnedSourceEntry = z.infer<typeof PinnedSourceEntrySchema>;

export const SeedSourceEntrySchema = z
  .object({
    id: z.string().trim().min(1),
    adapter: z.enum(["markdown_links", "json_seed"]),
    url: StrictHttpsUrlSchema,
    mirrors: z.array(StrictHttpsUrlSchema).optional(),
    repo: RepoSlugSchema.optional()
  })
  .strict();
export type SeedSourceEntry = z.infer<typeof SeedSourceEntrySchema>;

export const DiscoverConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    self: z
      .object({
        repo: z
          .string()
          .trim()
          .transform((s) => s.toLowerCase())
          .refine((s) => s === "" || /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(s), {
            message: "self.repo must be empty or owner/repo"
          }),
        feedUrl: StrictHttpsUrlSchema.optional(),
        nodeId: z.string().trim().min(1).optional()
      })
      .strict(),
    pinned: z.array(PinnedSourceEntrySchema),
    seeds: z.array(SeedSourceEntrySchema),
    discover: z
      .object({
        enabled: z.boolean(),
        mode: DiscoverModeSchema,
        topN: z.number().int().min(0),
        maxProbeCandidates: z.number().int().min(0),
        queries: z
          .object({
            federatedTopic: DiscoverSearchQueryConfigSchema,
            subscriptionTopic: DiscoverSearchQueryConfigSchema,
            keywordQuery: DiscoverSearchQueryConfigSchema
          })
          .strict()
          .superRefine((q, ctx) => {
            const sum =
              q.federatedTopic.quotaRatio +
              q.subscriptionTopic.quotaRatio +
              q.keywordQuery.quotaRatio;
            if (sum > 1 + 1e-9) {
              ctx.addIssue({
                code: "custom",
                message: `discover.queries quotaRatio sum (${sum}) must be <= 1`
              });
            }
          }),
        excludeRepos: z.array(RepoSlugSchema)
      })
      .strict(),
    approvedDiscovered: z.array(RepoSlugSchema),
    blacklist: z
      .object({
        repos: z.array(RepoSlugSchema),
        urlPrefixes: z.array(StrictHttpsUrlSchema)
      })
      .strict(),
    limits: z
      .object({
        maxSubscriptionBytes: z.number().int().min(1).max(MAX_SUBSCRIPTION_BYTES),
        maxMetaBytes: z
          .number()
          .int()
          .min(1)
          .max(1024 * 1024),
        maxDocBytes: z
          .number()
          .int()
          .min(1)
          .max(10 * 1024 * 1024),
        maxJsonDepth: z.number().int().min(1).max(64),
        ttfbTimeoutMs: z.number().int().min(100),
        idleTimeoutMs: z.number().int().min(100),
        totalTimeoutMs: z.number().int().min(500),
        maxConcurrency: z.number().int().min(1).max(32),
        maxRedirects: z.number().int().min(0).max(10),
        maxEntriesPerSeed: z.number().int().min(1).max(1000),
        maxAggregatorHop: z.number().int().min(0).max(5),
        maxConsecutiveFailures: z.number().int().min(1).max(20)
      })
      .strict()
  })
  .strict();
export type DiscoverConfig = z.infer<typeof DiscoverConfigSchema>;

// ============================================================================
// 2. config/audit-policy.json (AuditPolicyConfig)
// ============================================================================

export const AiProviderConfigSchema = z
  .object({
    id: z.string().trim().min(1),
    type: z.literal("openai_compatible"),
    baseUrl: z
      .string()
      .trim()
      .refine((s) => isValidAiProviderBaseUrl(s), {
        message: "AI provider baseUrl must be https:// or local loopback http:// without userinfo"
      }),
    model: z.string().trim().min(1),
    apiKeyEnv: z
      .string()
      .trim()
      .refine((s) => ENV_VAR_NAME_RE.test(s), {
        message:
          "apiKeyEnv must be an environment variable name (e.g. AUDIT_AI_API_KEY), not a raw secret"
      })
  })
  .strict();

export const AuditPolicyConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    keywordsVersion: z.number().int().min(1),
    sensitivePackages: z.array(z.string().trim().min(1)),
    extraSystemPackages: z.array(z.string().trim().min(1)),
    requireSnapshotForDiscover: z.boolean(),
    limits: z
      .object({
        maxSelectorLength: z.number().int().min(64),
        maxAstSegments: z.number().int().min(1),
        maxSelectorsPerRule: z.number().int().min(1),
        maxRegexLength: z.number().int().min(16),
        maxGlobalMatchTimeMs: z.number().int().min(1000),
        maxPackItems: z.number().int().min(1).max(100),
        maxPackBytes: z.number().int().min(1024)
      })
      .strict(),
    snapshots: z
      .object({
        verifySnapshots: z.boolean(),
        trustedDomains: z.array(z.string().trim().min(1)).min(1),
        maxSnapshotsPerRun: z.number().int().min(0),
        maxSnapshotsPerRule: z.number().int().min(1),
        maxDownloadBytes: z.number().int().min(1024),
        maxUnzippedBytes: z
          .number()
          .int()
          .min(1024)
          .max(50 * 1024 * 1024),
        maxCompressionRatio: z.number().min(1),
        matchTimeoutMs: z.number().int().min(50).max(10000)
      })
      .strict(),
    aiSuggest: z
      .object({
        enabled: z.boolean(),
        maxBatchSize: z.number().int().min(1).max(50),
        maxCallsPerRun: z.number().int().min(0),
        timeoutMs: z.number().int().min(1000),
        providers: z.array(AiProviderConfigSchema)
      })
      .strict()
  })
  .strict();
export type AuditPolicyConfig = z.infer<typeof AuditPolicyConfigSchema>;

// ============================================================================
// 3. config/audit-decisions.json (AuditDecisionsConfig)
// ============================================================================

export const HumanAuditDecisionSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    overrideHardReject: z.boolean().optional(),
    ackReason: z.string().optional(),
    allowOrphanPreKeyStep: z.boolean().optional(),
    note: z.string().optional(),
    decidedAt: IsoDateTimeSchema,
    sourceIdHint: z.string().trim().min(1).optional(),
    appIdHint: AppIdSchema.optional()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.overrideHardReject === true) {
      if (val.decision !== "APPROVE") {
        ctx.addIssue({
          code: "custom",
          message: "overrideHardReject requires decision === 'APPROVE'"
        });
      }
      if (typeof val.ackReason !== "string" || val.ackReason.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "overrideHardReject requires a non-empty ackReason"
        });
      }
    }
  });
export type HumanAuditDecision = z.infer<typeof HumanAuditDecisionSchema>;

export const AuditDecisionsConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    decisions: z.record(RuleFingerprintSchema, HumanAuditDecisionSchema)
  })
  .strict();
export type AuditDecisionsConfig = z.infer<typeof AuditDecisionsConfigSchema>;

// ============================================================================
// 4. config/subscribe.json (SubscribeConfig)
// ============================================================================

export const AppFilterModeSchema = z.enum(["allowlist", "all_except"]);
export type AppFilterMode = z.infer<typeof AppFilterModeSchema>;

export const DistributionChannelSchema = z.enum(["raw", "jsdelivr", "pages", "custom"]);
export type DistributionChannel = z.infer<typeof DistributionChannelSchema>;

export const CategoryMappingEntrySchema = z
  .object({
    key: z.number().int(),
    name: z.string().trim().min(1),
    keywords: z.array(z.string().trim().min(1))
  })
  .strict();
export type CategoryMappingEntry = z.infer<typeof CategoryMappingEntrySchema>;

export const PerAppOverrideConfigSchema = z
  .object({
    preferredSources: z.array(z.string().trim().min(1)).optional(),
    exclusiveSource: z.string().trim().min(1).optional(),
    replaceUpstream: z.boolean().optional(),
    disabledCategories: z.array(z.number().int()).optional()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.replaceUpstream === true && val.exclusiveSource !== undefined) {
      ctx.addIssue({
        code: "custom",
        message:
          "ERR_CONFLICTING_APP_OVERRIDE: replaceUpstream and exclusiveSource cannot both be set"
      });
    }
  });
export type PerAppOverrideConfig = z.infer<typeof PerAppOverrideConfigSchema>;

export const RuleOverrideActionSchema = z
  .object({
    action: z.enum(["disable", "drop"]),
    keepOrphanPrecursors: z.boolean().optional(),
    reason: z.string().optional()
  })
  .strict();
export type RuleOverrideAction = z.infer<typeof RuleOverrideActionSchema>;

const SourceGroupOverrideKeySchema = z
  .string()
  .trim()
  .refine((s) => SOURCE_GROUP_KEY_RE.test(s), {
    message: "Expected <sourceId>::<appId|*>::<originalGroupKey>"
  });

export const SubscribeConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    subscription: z
      .object({
        id: z.number().int().min(100).max(2_147_483_647).optional(),
        name: z.string().trim().min(1).optional(),
        author: z.string().trim().min(1).optional(),
        supportUri: StrictHttpsUrlSchema.optional()
      })
      .strict(),
    apps: z
      .object({
        mode: AppFilterModeSchema,
        allowlist: z.array(AppIdSchema),
        blocklist: z.array(AppIdSchema),
        perAppOverrides: z.record(AppIdSchema, PerAppOverrideConfigSchema)
      })
      .strict(),
    globalRules: z
      .object({
        enabled: z.boolean(),
        allowSources: z.array(z.string().trim().min(1)).optional(),
        blockSources: z.array(z.string().trim().min(1)),
        maxGroups: z.number().int().min(0),
        applySensitiveExclusionsToCustom: z.boolean().optional()
      })
      .strict(),
    filters: z
      .object({
        includeDisabledGroups: z.boolean(),
        categories: z
          .object({
            include: z.array(z.number().int()),
            exclude: z.array(z.number().int()),
            customMappings: z
              .array(CategoryMappingEntrySchema)
              .optional()
              .superRefine((mappings, ctx) => {
                if (!mappings) return;
                const keys = new Set<number>();
                const names: string[] = [];
                for (const item of mappings) {
                  if (keys.has(item.key)) {
                    ctx.addIssue({
                      code: "custom",
                      message: `ERR_INVALID_CATEGORY_MAPPING: duplicate category key ${item.key}`
                    });
                  }
                  keys.add(item.key);
                  if (names.includes(item.name)) {
                    ctx.addIssue({
                      code: "custom",
                      message: `ERR_INVALID_CATEGORY_MAPPING: duplicate category name '${item.name}'`
                    });
                  }
                  for (const existing of names) {
                    if (existing.startsWith(item.name) || item.name.startsWith(existing)) {
                      ctx.addIssue({
                        code: "custom",
                        message: `ERR_INVALID_CATEGORY_MAPPING: category names '${existing}' and '${item.name}' must not prefix-overlap`
                      });
                    }
                  }
                  names.push(item.name);
                }
              })
          })
          .strict()
      })
      .strict(),
    ruleOverrides: z
      .object({
        byFingerprint: z.record(RuleFingerprintSchema, RuleOverrideActionSchema),
        bySourceGroup: z.record(SourceGroupOverrideKeySchema, RuleOverrideActionSchema)
      })
      .strict(),
    distribution: z
      .object({
        primaryChannel: DistributionChannelSchema,
        branch: z.string().trim().min(1).optional(),
        customBaseUrl: CustomBaseUrlSchema.optional(),
        pagesEnabled: z.boolean(),
        bumpVersionOnMetadataChange: z.boolean(),
        maxOutputBytes: z.number().int().min(1).max(MAX_SUBSCRIPTION_BYTES).optional()
      })
      .strict()
      .superRefine((dist, ctx) => {
        if (dist.primaryChannel === "custom" && dist.customBaseUrl === undefined) {
          ctx.addIssue({
            code: "custom",
            message: "ERR_INVALID_CUSTOM_BASE_URL: primaryChannel 'custom' requires customBaseUrl"
          });
        }
      }),
    federation: z
      .object({
        enabled: z.boolean(),
        publishFeedMeta: z.boolean(),
        description: z.string().optional()
      })
      .strict()
  })
  .strict();
export type SubscribeConfig = z.infer<typeof SubscribeConfigSchema>;
