import { Selector, SelectorParseResult } from "@gkd-kit/selector";
import { isSafePattern } from "redos-detector";
import type {
  AggregateDeps,
  AuditPoolOutput,
  CustomRuleFile,
  CustomRuleStorePort,
  CustomSelectorGuardPort,
  DiscoverConfig,
  DistPublishStorePort,
  EnvPort,
  FeedMetaV1,
  GitIdentityPort,
  IsoDateTime,
  LoggerPort,
  PreviousDistSnapshot,
  SafeRelPath,
  SanitizedText,
  SubscribeConfig,
  VerifiedSourcesOutput
} from "../../src/contracts/index.js";
import {
  AuditPoolOutputSchema,
  SafeRelPathSchema,
  Sha256HexSchema,
  SourceIdSchema,
  SubscribeConfigSchema
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription, sha256Hex } from "../../src/domain/index.js";
import { computeDisplayDigest } from "../../src/stages/aggregate/index.js";

export function makeSilentLogger(): LoggerPort & { warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];
  return {
    warnings,
    errors,
    debug: () => {},
    info: () => {},
    warn: (msg) => {
      warnings.push(msg);
    },
    error: (msg) => {
      errors.push(msg);
    }
  };
}

export function makeSelectorGuard(): CustomSelectorGuardPort {
  return {
    parseSelector(selectorStr: string) {
      const parsed = Selector.parse(selectorStr);
      if (parsed instanceof SelectorParseResult.Failure) {
        return { ok: false, error: parsed.error.message };
      }

      const tokens = parsed.tokens;
      const predicates: Array<{
        raw: string;
        attr: string;
        operator: "=" | "~=" | "!~=";
        value: string | number | boolean | null;
        valueKind: "string" | "int" | "boolean" | "null";
        negated: boolean;
        isMethodCall: boolean;
        inDisjunction: boolean;
      }> = [];

      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (!tok) continue;
        const opSlice = selectorStr.slice(tok.start, tok.end).trim();
        if (opSlice === "~=" || opSlice === "!~=") {
          const prevTok = tokens[i - 1];
          const nextTok = tokens[i + 1];
          const attr = prevTok ? selectorStr.slice(prevTok.start, prevTok.end).trim() : "text";
          let rawVal = nextTok ? selectorStr.slice(nextTok.start, nextTok.end) : '""';
          if (
            (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
            (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ) {
            try {
              rawVal = rawVal.startsWith('"')
                ? (JSON.parse(rawVal) as string)
                : rawVal.slice(1, -1);
            } catch {
              rawVal = rawVal.slice(1, -1);
            }
          }
          predicates.push({
            raw: `${attr}${opSlice}${rawVal}`,
            attr,
            operator: opSlice,
            value: rawVal,
            valueKind: "string",
            negated: opSlice === "!~=",
            isMethodCall: false,
            inDisjunction: selectorStr.includes("||")
          });
        }
      }

      const segmentCount = Math.max(
        1,
        parsed.positions.filter((p) => p.kind.name === "PropertySegment").length
      );

      return {
        ok: true,
        ast: {
          raw: selectorStr,
          segments: Array.from({ length: segmentCount }, (_, idx) => ({
            raw: selectorStr,
            isTarget: idx === segmentCount - 1,
            typeName: "*",
            relationBefore: null,
            predicates: idx === 0 ? predicates : [],
            orBranches: [],
            hasMethodCall: parsed.positions.some((p) => p.kind.name === "Call")
          })),
          targetSegmentIndices: [segmentCount - 1],
          hasLogicalOr: selectorStr.includes("||"),
          hasMethodCall: parsed.positions.some((p) => p.kind.name === "Call")
        }
      };
    },
    checkRegexSafety(pattern: string) {
      const normalized = pattern.replace(/^\(\?[imsuxU-]+\)/, "");
      try {
        new RegExp(normalized);
      } catch (err) {
        return {
          safe: false,
          syntaxValid: false,
          reason: err instanceof Error ? err.message : "Invalid regex"
        };
      }
      const res = isSafePattern(`^(?:${normalized})$`, { timeout: 200, maxSteps: 20000 });
      return {
        safe: res.safe,
        syntaxValid: true,
        ...(res.safe ? {} : { reason: "ReDoS pattern detected" })
      };
    }
  };
}

export function makeDefaultSubscribeConfig(
  overrides: Partial<{
    subscription: Partial<SubscribeConfig["subscription"]>;
    apps: Partial<SubscribeConfig["apps"]>;
    globalRules: Partial<SubscribeConfig["globalRules"]>;
    filters: Partial<SubscribeConfig["filters"]>;
    ruleOverrides: Partial<SubscribeConfig["ruleOverrides"]>;
    distribution: Partial<SubscribeConfig["distribution"]>;
    federation: Partial<SubscribeConfig["federation"]>;
  }> = {}
): SubscribeConfig {
  return SubscribeConfigSchema.parse({
    schemaVersion: 1,
    subscription: {
      name: "Test Personal Feed",
      author: "test-user",
      ...overrides.subscription
    },
    apps: {
      mode: "allowlist",
      allowlist: [],
      blocklist: [],
      perAppOverrides: {},
      ...overrides.apps
    },
    globalRules: {
      enabled: true,
      blockSources: [],
      maxGroups: 20,
      applySensitiveExclusionsToCustom: false,
      ...overrides.globalRules
    },
    filters: {
      includeDisabledGroups: false,
      categories: {
        include: [],
        exclude: [],
        ...(overrides.filters?.categories ?? {})
      },
      ...(overrides.filters?.includeDisabledGroups !== undefined
        ? { includeDisabledGroups: overrides.filters.includeDisabledGroups }
        : {})
    },
    ruleOverrides: {
      byFingerprint: {},
      bySourceGroup: {},
      ...overrides.ruleOverrides
    },
    distribution: {
      primaryChannel: "raw",
      pagesEnabled: false,
      bumpVersionOnMetadataChange: false,
      ...overrides.distribution
    },
    federation: {
      enabled: true,
      publishFeedMeta: true,
      ...overrides.federation
    }
  });
}

export function makePoolFromRawSubscriptions(params: {
  readonly sources: ReadonlyArray<{
    readonly sourceId: string;
    readonly tier: "pinned" | "seeds" | "discover";
    readonly kind: "original" | "aggregator";
    readonly subscriptionObj: Record<string, unknown>;
    readonly decisionSource?: "STATIC_AUTO" | "HUMAN_APPROVED" | "HUMAN_OVERRIDDEN_HARD_REJECT";
  }>;
  readonly sensitivePackagesSnapshot?: readonly string[];
}): AuditPoolOutput {
  const zeroHash = Sha256HexSchema.parse("0".repeat(64));
  const poolSources = params.sources.map((src) => {
    const rawText = JSON.stringify(src.subscriptionObj);
    const norm = extractNormalizedSubscription(rawText);
    const rawSha = sha256Hex(rawText);
    const entries = norm.rules.map((r) => ({
      ruleFingerprint: r.ruleFingerprint,
      scope: r.scope,
      sourceId: src.sourceId,
      tier: src.tier,
      kind: src.kind,
      ...(r.appId ? { appId: r.appId } : {}),
      ...(r.appName ? { appName: r.appName } : {}),
      groupKey: r.groupKey,
      groupName: r.groupName,
      ...(r.groupDesc !== undefined ? { groupDesc: r.groupDesc } : {}),
      ...(r.ruleKey !== undefined ? { ruleKey: r.ruleKey } : {}),
      ...(r.preKeys !== undefined ? { preKeys: [...r.preKeys] } : {}),
      ...(r.ruleName !== undefined ? { ruleName: r.ruleName } : {}),
      ...(r.ruleDesc !== undefined ? { ruleDesc: r.ruleDesc } : {}),
      enable: r.enable,
      normalizedRule: r.normalizedRule,
      auditProof: {
        staticVerdict: "PASS" as const,
        finalVerdict: "PASS" as const,
        decisionSource: src.decisionSource ?? ("STATIC_AUTO" as const),
        overriddenByHuman: src.decisionSource === "HUMAN_OVERRIDDEN_HARD_REJECT",
        snapshotVerified: false,
        cachedFromLedger: false
      }
    }));

    return {
      sourceId: SourceIdSchema.parse(src.sourceId),
      tier: src.tier,
      kind: src.kind,
      contentHash: norm.contentHash,
      rawFileSha256: rawSha,
      subscriptionMeta: {
        id: norm.meta.id,
        name: norm.meta.name,
        version: norm.meta.version
      },
      passedRuleCount: entries.length,
      rules: entries
    };
  });

  const totalPassed = poolSources.reduce((acc, s) => acc + s.passedRuleCount, 0);
  return AuditPoolOutputSchema.parse({
    schemaVersion: 1,
    generatedAt: "2026-12-12T00:00:00.000Z",
    auditPolicyVersion: "v1:0123456789abcdef",
    decisionsHash: zeroHash,
    sensitivePackagesSnapshot: [...(params.sensitivePackagesSnapshot ?? [])],
    partialRun: false,
    warnings: [],
    stats: {
      inputSourcesCount: poolSources.length,
      totalRulesEvaluated: totalPassed,
      passedRulesCount: totalPassed,
      reviewRulesCount: 0,
      rejectedRulesCount: 0,
      humanOverriddenCount: 0,
      cachedReusedRulesCount: 0
    },
    sourceRiskSummaries: [],
    sources: poolSources
  });
}

export class MemoryDistPublishStore implements DistPublishStorePort {
  subscribeConfig: SubscribeConfig;
  sourcesConfig: DiscoverConfig | null;
  prevSnapshot: PreviousDistSnapshot | null = null;
  lastCatalog: unknown = null;
  gkdJson5: string | null = null;
  versionJson5: string | null = null;
  reportMarkdown: string | null = null;
  feedMeta: FeedMetaV1 | null = null;
  writeDistCalls = 0;
  writeReportCalls = 0;
  writeFeedMetaCalls = 0;
  removeFeedMetaCalls = 0;

  constructor(subscribeConfig: SubscribeConfig, sourcesConfig: DiscoverConfig | null = null) {
    this.subscribeConfig = subscribeConfig;
    this.sourcesConfig = sourcesConfig;
  }

  async loadSubscribeConfig(): Promise<SubscribeConfig> {
    return this.subscribeConfig;
  }
  async saveSubscribeConfig(config: SubscribeConfig): Promise<void> {
    this.subscribeConfig = config;
  }
  async loadSourcesConfigIfPresent(): Promise<DiscoverConfig | null> {
    return this.sourcesConfig;
  }
  async readPreviousDist(): Promise<PreviousDistSnapshot | null> {
    return this.prevSnapshot;
  }
  async writePoolCatalog(catalog: unknown): Promise<void> {
    this.lastCatalog = catalog;
  }
  async writeDistArtifacts(input: {
    subscription?: {
      gkdJson5: string;
      gkdData: Parameters<typeof computeDisplayDigest>[0];
      versionJson5: string;
      versionData: unknown;
    };
    auditReportMarkdown?: SanitizedText;
    feedMeta?: FeedMetaV1;
    removeFeedMeta?: boolean;
  }) {
    let wroteDist = false;
    let wroteReport = false;
    let wroteFeedMeta = false;
    let removedFeedMeta = false;

    if (input.subscription) {
      this.gkdJson5 = input.subscription.gkdJson5;
      this.versionJson5 = input.subscription.versionJson5;
      const norm = extractNormalizedSubscription(input.subscription.gkdData);
      const displayDigest = computeDisplayDigest(input.subscription.gkdData);
      this.prevSnapshot = {
        prevVersion: norm.meta.version,
        prevRuleCount: norm.meta.validRuleCount,
        prevDistContentHash: norm.contentHash,
        prevId: norm.meta.id,
        ...(input.subscription.gkdData.updateUrl
          ? { prevUpdateUrl: input.subscription.gkdData.updateUrl }
          : {}),
        ...(input.subscription.gkdData.checkUpdateUrl
          ? { prevCheckUpdateUrl: input.subscription.gkdData.checkUpdateUrl }
          : {}),
        prevDisplayDigest: displayDigest
      };
      wroteDist = true;
      this.writeDistCalls += 1;
    }

    if (input.auditReportMarkdown !== undefined) {
      const stripTs = (md: string) =>
        md
          .split(/\r?\n/)
          .filter((l) => !/^-\s*构建时间:/.test(l.trim()))
          .join("\n")
          .trim();
      if (
        this.reportMarkdown === null ||
        stripTs(this.reportMarkdown) !== stripTs(input.auditReportMarkdown)
      ) {
        this.reportMarkdown = input.auditReportMarkdown;
        wroteReport = true;
        this.writeReportCalls += 1;
      }
    }

    if (input.removeFeedMeta) {
      if (this.feedMeta !== null) {
        this.feedMeta = null;
        removedFeedMeta = true;
        this.removeFeedMetaCalls += 1;
      }
    } else if (input.feedMeta) {
      const prev = this.feedMeta ? { ...this.feedMeta, generatedAt: "" } : null;
      const next = { ...input.feedMeta, generatedAt: "" };
      if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
        this.feedMeta = input.feedMeta;
        wroteFeedMeta = true;
        this.writeFeedMetaCalls += 1;
      }
    }

    return { wroteDist, wroteReport, wroteFeedMeta, removedFeedMeta };
  }
}

export function makeFakeAggregateDeps(params: {
  readonly pool: AuditPoolOutput;
  readonly distStore: DistPublishStorePort;
  readonly verifiedSources?: VerifiedSourcesOutput | null;
  readonly customApps?: readonly CustomRuleFile[];
  readonly customGlobals?: readonly CustomRuleFile[];
  readonly envMap?: Record<string, string | undefined>;
  readonly gitOrigin?: string | null;
  readonly gitBranch?: string | null;
  readonly nowIso?: IsoDateTime;
}): { deps: AggregateDeps; logger: ReturnType<typeof makeSilentLogger> } {
  const logger = makeSilentLogger();
  const customRuleStore: CustomRuleStorePort = {
    listCustomAppFiles: async () => [...(params.customApps ?? [])],
    listCustomGlobalFiles: async () => [...(params.customGlobals ?? [])]
  };
  const env: EnvPort = {
    get: (name) => params.envMap?.[name]
  };
  const gitIdentity: GitIdentityPort = {
    getOriginRemoteUrl: async () => params.gitOrigin ?? null,
    getCurrentBranch: async () => params.gitBranch ?? null
  };

  return {
    logger,
    deps: {
      clock: {
        now: () => new Date(params.nowIso ?? "2026-12-12T10:00:00.000Z"),
        nowIso: () => params.nowIso ?? ("2026-12-12T10:00:00.000Z" as IsoDateTime)
      },
      logger,
      env,
      gitIdentity,
      poolReader: {
        loadAuditPool: async () => params.pool
      },
      verifiedSourcesReader: {
        loadVerifiedSourcesIfPresent: async () => params.verifiedSources ?? null
      },
      customRuleStore,
      selectorGuard: makeSelectorGuard(),
      distStore: params.distStore
    }
  };
}

export function makeCustomFile(
  relPath: string,
  baseName: string,
  rawText: string,
  ext: ".json5" | ".json" = ".json5"
): CustomRuleFile {
  return {
    relPath: SafeRelPathSchema.parse(relPath) as SafeRelPath,
    baseName,
    ext,
    rawText
  };
}
