import { z } from "zod";
import { AppIdSchema, IsoDateTimeSchema, Sha256HexSchema, SourceIdSchema } from "../primitives.js";
import { AppFilterModeSchema, StrictHttpsUrlSchema } from "./config.js";
import { SourceKindSchema, SourceTierSchema } from "./discover.js";

export const FeedMetaV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    specVersion: z.literal("1.0"),
    nodeId: z.string().trim().min(1),
    kind: SourceKindSchema,
    hop: z.number().int(),
    artifactPath: z.literal("dist/gkd.json5"),
    feedUrl: StrictHttpsUrlSchema.optional(),
    versionUrl: StrictHttpsUrlSchema.optional(),
    upstreams: z.array(z.string().trim().min(1)),
    subscriptionId: z.number().int().min(100).max(2_147_483_647),
    version: z.number().int().min(1),
    contentHash: Sha256HexSchema,
    generatedAt: IsoDateTimeSchema,
    description: z.string().optional(),
    stats: z
      .object({
        appCount: z.number().int().min(0),
        globalGroupCount: z.number().int().min(0),
        ruleCount: z.number().int().min(0),
        customRuleCount: z.number().int().min(0),
        upstreamCount: z.number().int().min(0)
      })
      .strict()
  })
  .strict()
  .superRefine((meta, ctx) => {
    if (meta.kind === "original") {
      if (meta.hop !== 0) {
        ctx.addIssue({
          code: "custom",
          message: "ERR_INVALID_SELF_FEED_META: original feed must have hop === 0"
        });
      }
      if (meta.upstreams.length !== 0) {
        ctx.addIssue({
          code: "custom",
          message: "ERR_INVALID_SELF_FEED_META: original feed must have empty upstreams"
        });
      }
    }
    if (meta.kind === "aggregator" && (!Number.isSafeInteger(meta.hop) || meta.hop < 1)) {
      ctx.addIssue({
        code: "custom",
        message: "ERR_INVALID_SELF_FEED_META: aggregator feed must have safe integer hop >= 1"
      });
    }
  });
export type FeedMetaV1 = z.infer<typeof FeedMetaV1Schema>;

export const PoolCatalogAppEntrySchema = z
  .object({
    appId: AppIdSchema,
    appName: z.string().optional(),
    totalPassedRules: z.number().int().min(0),
    categoryKeys: z.array(z.number().int()),
    sources: z.array(
      z
        .object({
          sourceId: SourceIdSchema,
          tier: SourceTierSchema,
          kind: SourceKindSchema,
          ruleCount: z.number().int().min(0)
        })
        .strict()
    ),
    hasCustomRules: z.boolean(),
    isSubscribed: z.boolean()
  })
  .strict();
export type PoolCatalogAppEntry = z.infer<typeof PoolCatalogAppEntrySchema>;

export const PoolCatalogOutputSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: IsoDateTimeSchema,
    filterMode: AppFilterModeSchema,
    globalGroupCandidatesCount: z.number().int().min(0),
    totalAppsCount: z.number().int().min(0),
    apps: z.array(PoolCatalogAppEntrySchema)
  })
  .strict();
export type PoolCatalogOutput = z.infer<typeof PoolCatalogOutputSchema>;

export const GkdSubscriptionVersionSchema = z
  .object({
    id: z.number().int().min(1),
    version: z.number().int().min(1),
    name: z.string().min(1),
    author: z.string().optional()
  })
  .strict();
export type GkdSubscriptionVersion = z.infer<typeof GkdSubscriptionVersionSchema>;

export const GkdCategoryOutputSchema = z.object({
  key: z.number().int(),
  name: z.string().min(1),
  enable: z.boolean().optional()
});

export const GkdSubscriptionOutputSchema = z.looseObject({
  id: z.number().int().min(1),
  name: z.string().min(1),
  version: z.number().int().min(1),
  author: z.string().optional(),
  supportUri: z.string().optional(),
  updateUrl: z.string().optional(),
  checkUpdateUrl: z.string().optional(),
  categories: z.array(GkdCategoryOutputSchema).optional(),
  globalGroups: z
    .array(z.looseObject({ key: z.number().int(), name: z.string().min(1) }))
    .optional(),
  apps: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        groups: z.array(z.looseObject({ key: z.number().int(), name: z.string().min(1) }))
      })
    )
    .optional()
});
export type GkdSubscriptionOutput = z.infer<typeof GkdSubscriptionOutputSchema>;
