import {
  type AggregateDeps,
  type AppId,
  AppIdSchema,
  type AuditPoolOutput,
  ErrorCode,
  ExitCode,
  FatalError,
  type FeedMetaV1,
  type GkdSubscriptionOutput,
  type GkdSubscriptionVersion,
  type PoolCatalogOutput,
  type Sha256Hex
} from "../../contracts/index.js";
import {
  computeContentHash,
  extractNormalizedSubscription,
  resolveNodeIdentity
} from "../../domain/index.js";
import { buildCategoryTable } from "./compile/categories.js";
import {
  buildAtomicClustersAndSubgroups,
  deduplicateSubgroups,
  pruneSubgroupsBeforeDedup,
  sortSubgroupsDeterministically
} from "./compile/cluster-and-dedup.js";
import { compileDeduplicatedGroups } from "./compile/compile-groups.js";
import { loadCustomRules } from "./custom/load-custom.js";
import { validateAppOverrides } from "./overrides/app-overrides.js";
import { applyRuleDropCascade } from "./overrides/rule-overrides.js";
import { buildPoolCatalog } from "./publish/catalog.js";
import { resolveDistributionUrls } from "./publish/channels.js";
import { deriveFederationMeta } from "./publish/feed-meta.js";
import { buildAuditReportMarkdown, buildColdStartReport } from "./publish/report.js";
import {
  assertOutputSizeLimit,
  computeDisplayDigest,
  DEFAULT_MAX_OUTPUT_BYTES
} from "./publish/state-machine.js";
import type { AggregateRuleItem, CascadeDropRecord, LogicalSubgroup } from "./types.js";

export interface RunAggregateOptions {
  readonly forceBump?: boolean;
  readonly allowEmptyOutput?: boolean;
  readonly strictCustom?: boolean;
}

export interface RunAggregateResult {
  readonly changed: boolean;
  readonly version: number;
  readonly totalRules: number;
  readonly catalog: PoolCatalogOutput;
  readonly feedMeta?: FeedMetaV1;
  readonly dedupEliminatedRuleCount?: number;
  readonly partialOverlapPreservedCount?: number;
  readonly kind?: FeedMetaV1["kind"];
  readonly hop?: number;
  readonly warnings?: readonly string[];
}

function assertPurePassPool(pool: AuditPoolOutput): void {
  for (const src of pool.sources) {
    for (const rule of src.rules) {
      if (rule.auditProof.finalVerdict !== "PASS") {
        throw new FatalError(
          ErrorCode.ERR_INVALID_AUDIT_POOL,
          ExitCode.SECURITY_OR_FUSE_ABORT,
          `audit-pool.json contains non-PASS rule ${rule.ruleFingerprint} (finalVerdict=${String(rule.auditProof.finalVerdict)})`
        );
      }
    }
  }
}

export async function refreshPoolCatalog(deps: AggregateDeps): Promise<PoolCatalogOutput> {
  const pool = await deps.poolReader.loadAuditPool();
  assertPurePassPool(pool);
  const subscribe = await deps.distStore.loadSubscribeConfig();
  const customRules = await loadCustomRules({
    customRuleStore: deps.customRuleStore,
    selectorGuard: deps.selectorGuard,
    logger: deps.logger
  });
  const categoryTable = buildCategoryTable(subscribe.filters.categories.customMappings);
  const nowIso = deps.clock.nowIso();

  const catalog = buildPoolCatalog({
    pool,
    subscribe,
    customRules,
    categoryTable,
    nowIso
  });
  await deps.distStore.writePoolCatalog(catalog);
  return catalog;
}

export async function runAggregate(
  deps: AggregateDeps,
  options: RunAggregateOptions = {}
): Promise<RunAggregateResult> {
  const pool = await deps.poolReader.loadAuditPool();
  assertPurePassPool(pool);

  const subscribe = await deps.distStore.loadSubscribeConfig();
  const sourcesConfig = await deps.distStore.loadSourcesConfigIfPresent();
  const verifiedSources = await deps.verifiedSourcesReader.loadVerifiedSourcesIfPresent();
  const prevDist = await deps.distStore.readPreviousDist();
  const nowIso = deps.clock.nowIso();

  const identity = await resolveNodeIdentity({
    sourcesConfig,
    subscribeConfig: subscribe,
    env: deps.env,
    gitIdentity: deps.gitIdentity
  });

  // Fail-closed validation on distribution URLs & category mappings early
  const channels = resolveDistributionUrls(identity, subscribe.distribution);
  const categoryTable = buildCategoryTable(subscribe.filters.categories.customMappings);

  // Load & validate custom/apps and custom/global (HR-01/02/08/10)
  const customRules = await loadCustomRules({
    customRuleStore: deps.customRuleStore,
    selectorGuard: deps.selectorGuard,
    logger: deps.logger,
    strictCustom: Boolean(options.strictCustom)
  });

  const { replaceUpstreamAppIds } = validateAppOverrides(subscribe, customRules.apps);

  // Build & write runtime pool-catalog.json
  const catalog = buildPoolCatalog({
    pool,
    subscribe,
    customRules,
    categoryTable,
    nowIso
  });
  await deps.distStore.writePoolCatalog(catalog);

  // Compute target subscribed app set
  const customAppIds = new Set<AppId>(customRules.apps.keys());
  const customAppNames = new Map<AppId, string>();
  for (const [id, data] of customRules.apps) {
    if (data.appName) customAppNames.set(id, data.appName);
  }

  const allowSet = new Set<string>(subscribe.apps.allowlist);
  const blockSet = new Set<string>(subscribe.apps.blocklist);

  function isAppSubscribed(appId: string): boolean {
    if (subscribe.apps.mode === "allowlist") {
      return allowSet.has(appId) || customAppIds.has(appId as AppId);
    }
    return !blockSet.has(appId);
  }

  // Partition upstream rules into original groups after App & exclusiveSource/replaceUpstream filtering
  const upstreamOriginalGroups = new Map<string, AggregateRuleItem[]>();
  for (const src of pool.sources) {
    for (const rule of src.rules) {
      if (rule.scope === "app") {
        if (!rule.appId) continue;
        const appId = AppIdSchema.parse(rule.appId);
        if (!isAppSubscribed(appId)) continue;
        if (replaceUpstreamAppIds.has(appId)) continue;
        const exclusive = subscribe.apps.perAppOverrides[appId]?.exclusiveSource;
        if (exclusive !== undefined && src.sourceId !== exclusive) continue;

        const key = `${src.sourceId}::app::${appId}::${rule.groupKey}`;
        const list = upstreamOriginalGroups.get(key) ?? [];
        list.push({
          origin: "upstream",
          sourceId: src.sourceId,
          tier: src.tier,
          kind: src.kind,
          scope: "app",
          appId,
          ...(rule.appName ? { appName: rule.appName } : {}),
          originalGroupKey: rule.groupKey,
          originalGroupAnchor: rule.groupKey,
          groupOrderIndex: 0,
          groupName: rule.groupName,
          ...(rule.groupDesc !== undefined ? { groupDesc: rule.groupDesc } : {}),
          ruleIndex: list.length,
          ...(rule.ruleKey !== undefined ? { ruleKey: rule.ruleKey } : {}),
          ...(rule.preKeys !== undefined ? { preKeys: rule.preKeys } : {}),
          ...(rule.ruleName !== undefined ? { ruleName: rule.ruleName } : {}),
          ...(rule.ruleDesc !== undefined ? { ruleDesc: rule.ruleDesc } : {}),
          enable: rule.enable,
          normalizedRule: rule.normalizedRule,
          ruleFingerprint: rule.ruleFingerprint,
          decisionSource: rule.auditProof.decisionSource
        });
        upstreamOriginalGroups.set(key, list);
      } else {
        const key = `${src.sourceId}::global::*::${rule.groupKey}`;
        const list = upstreamOriginalGroups.get(key) ?? [];
        list.push({
          origin: "upstream",
          sourceId: src.sourceId,
          tier: src.tier,
          kind: src.kind,
          scope: "global",
          originalGroupKey: rule.groupKey,
          originalGroupAnchor: rule.groupKey,
          groupOrderIndex: 0,
          groupName: rule.groupName,
          ...(rule.groupDesc !== undefined ? { groupDesc: rule.groupDesc } : {}),
          ruleIndex: list.length,
          ...(rule.ruleKey !== undefined ? { ruleKey: rule.ruleKey } : {}),
          ...(rule.preKeys !== undefined ? { preKeys: rule.preKeys } : {}),
          ...(rule.ruleName !== undefined ? { ruleName: rule.ruleName } : {}),
          ...(rule.ruleDesc !== undefined ? { ruleDesc: rule.ruleDesc } : {}),
          enable: rule.enable,
          normalizedRule: rule.normalizedRule,
          ruleFingerprint: rule.ruleFingerprint,
          decisionSource: rule.auditProof.decisionSource
        });
        upstreamOriginalGroups.set(key, list);
      }
    }
  }

  // Step 1, 2, 3: ruleOverrides.drop cascade -> atomic clusters -> e:1 / e:0 subgroups
  const allSubgroups: LogicalSubgroup[] = [];
  const allCascadeDrops: CascadeDropRecord[] = [];

  for (const [, groupRules] of upstreamOriginalGroups) {
    const { surviving, drops } = applyRuleDropCascade(groupRules, subscribe.ruleOverrides);
    allCascadeDrops.push(...drops);
    const subgroups = buildAtomicClustersAndSubgroups({
      survivingRules: surviving,
      ruleOverrides: subscribe.ruleOverrides
    });
    allSubgroups.push(...subgroups);
  }

  // Custom app groups (never touched by ruleOverrides)
  for (const [appId, customApp] of customRules.apps) {
    if (!isAppSubscribed(appId)) continue;
    for (const grp of customApp.groups) {
      const subgroups = buildAtomicClustersAndSubgroups({
        survivingRules: grp.rules,
        ruleOverrides: subscribe.ruleOverrides
      });
      allSubgroups.push(...subgroups);
    }
  }

  // Custom global groups (never touched by ruleOverrides or globalRules.enabled)
  for (const grp of customRules.globalGroups) {
    const subgroups = buildAtomicClustersAndSubgroups({
      survivingRules: grp.rules,
      ruleOverrides: subscribe.ruleOverrides
    });
    allSubgroups.push(...subgroups);
  }

  // Step 4: Pre-dedup sleep & category pruning + group.name formatting
  const prunedSubgroups = pruneSubgroupsBeforeDedup({
    subgroups: allSubgroups,
    subscribe,
    categoryTable
  });

  // Step 5: Deterministic total sort + cluster-atomic dedup + third-party global maxGroups
  const sortedSubgroups = sortSubgroupsDeterministically({
    subgroups: prunedSubgroups,
    subscribe,
    sourcesConfig
  });

  const dedup = deduplicateSubgroups({
    sortedSubgroups,
    subscribe
  });

  // Step 6 & Step 7: groupKey/ruleKey mapping, strict equal hoisting, global sensitive isolation
  const compiled = compileDeduplicatedGroups({
    deduplicated: dedup.groups,
    pool,
    subscribe,
    customAppIds,
    customAppNames
  });

  const prevRuleCount = prevDist?.prevRuleCount ?? 0;

  // Branch 1: Cold-start 0 rules
  if (!prevDist && compiled.totalRules === 0) {
    const coldReport = buildColdStartReport({ nowIso, catalog });
    await deps.distStore.writeDistArtifacts({
      auditReportMarkdown: coldReport,
      removeFeedMeta: true
    });
    return {
      changed: false,
      version: 0,
      totalRules: 0,
      catalog,
      dedupEliminatedRuleCount: dedup.dedupEliminatedRuleCount,
      partialOverlapPreservedCount: dedup.partialOverlapPreservedCount,
      kind: "original",
      hop: 0,
      warnings: []
    };
  }

  // Branch 2: Live zero-rule fuse
  if (prevDist && compiled.totalRules === 0) {
    if (prevRuleCount > 0 && !options.allowEmptyOutput) {
      throw new FatalError(
        ErrorCode.ERR_ZERO_OUTPUT_FUSE,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        "Compiled rules dropped from non-zero to 0; aborting without overwriting dist/"
      );
    }

    if (
      prevRuleCount === 0 &&
      !options.forceBump &&
      prevDist.prevId === identity.subscriptionId &&
      prevDist.prevUpdateUrl === channels.primaryFeedUrl &&
      prevDist.prevCheckUpdateUrl === channels.primaryVersionUrl
    ) {
      await deps.distStore.writeDistArtifacts({ removeFeedMeta: true });
      return { changed: false, version: prevDist.prevVersion, totalRules: 0, catalog };
    }
    const emptyVersion = prevDist.prevVersion + 1;
    const subName = subscribe.subscription.name ?? "My Personal GKD Feed";
    const subAuthor = subscribe.subscription.author;
    const emptyGkdObj: GkdSubscriptionOutput = {
      id: identity.subscriptionId,
      name: subName,
      version: emptyVersion,
      ...(subAuthor ? { author: subAuthor } : {}),
      ...(subscribe.subscription.supportUri
        ? { supportUri: subscribe.subscription.supportUri }
        : {}),
      ...(channels.primaryFeedUrl ? { updateUrl: channels.primaryFeedUrl } : {}),
      ...(channels.primaryVersionUrl ? { checkUpdateUrl: channels.primaryVersionUrl } : {}),
      apps: []
    };
    const emptyGkdJson5 = `${JSON.stringify(emptyGkdObj, null, 2)}\n`;
    const emptyVersionData: GkdSubscriptionVersion = {
      id: identity.subscriptionId,
      version: emptyVersion,
      name: subName,
      ...(subAuthor ? { author: subAuthor } : {})
    };
    const emptyVersionJson5 = `${JSON.stringify(emptyVersionData, null, 2)}\n`;
    const emptyReport = buildAuditReportMarkdown({
      nowIso,
      version: emptyVersion,
      identity,
      subscribe,
      channels,
      kind: "original",
      hop: 0,
      compiled,
      dedupEliminatedRuleCount: dedup.dedupEliminatedRuleCount,
      partialOverlapPreservedCount: dedup.partialOverlapPreservedCount,
      cascadeDrops: allCascadeDrops,
      warnings: ["ALLOW_EMPTY_OUTPUT: 已允许空输出覆盖旧版订阅"],
      hasSensitivePackages: pool.sensitivePackagesSnapshot.length > 0
    });

    await deps.distStore.writeDistArtifacts({
      subscription: {
        gkdJson5: emptyGkdJson5,
        gkdData: emptyGkdObj,
        versionJson5: emptyVersionJson5,
        versionData: emptyVersionData
      },
      auditReportMarkdown: emptyReport,
      removeFeedMeta: true
    });

    return {
      changed: true,
      version: emptyVersion,
      totalRules: 0,
      catalog,
      dedupEliminatedRuleCount: dedup.dedupEliminatedRuleCount,
      partialOverlapPreservedCount: dedup.partialOverlapPreservedCount,
      kind: "original",
      hop: 0,
      warnings: ["ALLOW_EMPTY_OUTPUT"]
    };
  }

  // Non-empty compilation (Branch 3 or Branch 4)
  const subName = subscribe.subscription.name ?? "My Personal GKD Feed";
  const subAuthor = subscribe.subscription.author;
  const maxBytes = subscribe.distribution.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const tempVersion = (prevDist?.prevVersion ?? 0) + 1;

  const gkdObj: GkdSubscriptionOutput = {
    id: identity.subscriptionId,
    name: subName,
    version: tempVersion,
    ...(subAuthor ? { author: subAuthor } : {}),
    ...(subscribe.subscription.supportUri ? { supportUri: subscribe.subscription.supportUri } : {}),
    ...(channels.primaryFeedUrl ? { updateUrl: channels.primaryFeedUrl } : {}),
    ...(channels.primaryVersionUrl ? { checkUpdateUrl: channels.primaryVersionUrl } : {}),
    ...(compiled.categories.length > 0 ? { categories: [...compiled.categories] } : {}),
    ...(compiled.globalGroups.length > 0 ? { globalGroups: compiled.globalGroups } : {}),
    ...(compiled.apps.length > 0 ? { apps: compiled.apps } : {})
  };

  const gkdJson5Preview = `${JSON.stringify(gkdObj, null, 2)}\n`;
  assertOutputSizeLimit(gkdJson5Preview, maxBytes);

  const normalizedOut = extractNormalizedSubscription(gkdObj);
  const newContentHash: Sha256Hex = computeContentHash(normalizedOut.rules);
  const newDisplayDigest: Sha256Hex = computeDisplayDigest(gkdObj);

  let changed: boolean;
  let finalVersion: number;

  if (prevRuleCount === 0 || prevDist === null) {
    // Branch 3: First non-empty build
    changed = true;
    finalVersion = Math.max(prevDist?.prevVersion ?? 0, 0) + 1;
  } else {
    // Branch 4: Incremental non-empty comparison
    const contentChanged = prevDist.prevDistContentHash !== newContentHash;
    const protocolChanged =
      prevDist.prevId !== identity.subscriptionId ||
      (prevDist.prevUpdateUrl ?? undefined) !== (channels.primaryFeedUrl ?? undefined) ||
      (prevDist.prevCheckUpdateUrl ?? undefined) !== (channels.primaryVersionUrl ?? undefined);
    const displayChanged =
      prevDist.prevDisplayDigest !== undefined && prevDist.prevDisplayDigest !== newDisplayDigest;

    changed =
      contentChanged ||
      protocolChanged ||
      Boolean(options.forceBump) ||
      (subscribe.distribution.bumpVersionOnMetadataChange && displayChanged);
    finalVersion = changed ? prevDist.prevVersion + 1 : prevDist.prevVersion;
  }

  gkdObj.version = finalVersion;
  const gkdJson5 = `${JSON.stringify(gkdObj, null, 2)}\n`;
  assertOutputSizeLimit(gkdJson5, maxBytes);

  const fed = deriveFederationMeta({
    identity,
    subscribe,
    pool,
    verifiedSources,
    compiled,
    channels,
    version: finalVersion,
    contentHash: newContentHash,
    nowIso
  });

  const allWarnings = [...compiled.warnings, ...fed.warnings];
  for (const w of allWarnings) {
    deps.logger.warn(w);
  }

  const reportMarkdown = buildAuditReportMarkdown({
    nowIso,
    version: finalVersion,
    identity,
    subscribe,
    channels,
    kind: fed.kind,
    hop: fed.hop,
    compiled,
    dedupEliminatedRuleCount: dedup.dedupEliminatedRuleCount,
    partialOverlapPreservedCount: dedup.partialOverlapPreservedCount,
    cascadeDrops: allCascadeDrops,
    warnings: allWarnings,
    hasSensitivePackages: pool.sensitivePackagesSnapshot.length > 0
  });

  if (!changed) {
    await deps.distStore.writeDistArtifacts({
      auditReportMarkdown: reportMarkdown,
      ...(fed.feedMeta ? { feedMeta: fed.feedMeta } : { removeFeedMeta: true })
    });
    return {
      changed: false,
      version: finalVersion,
      totalRules: compiled.totalRules,
      catalog,
      ...(fed.feedMeta ? { feedMeta: fed.feedMeta } : {}),
      dedupEliminatedRuleCount: dedup.dedupEliminatedRuleCount,
      partialOverlapPreservedCount: dedup.partialOverlapPreservedCount,
      kind: fed.kind,
      hop: fed.hop,
      warnings: allWarnings
    };
  }

  const versionData: GkdSubscriptionVersion = {
    id: identity.subscriptionId,
    version: finalVersion,
    name: subName,
    ...(subAuthor ? { author: subAuthor } : {})
  };
  const versionJson5 = `${JSON.stringify(versionData, null, 2)}\n`;

  await deps.distStore.writeDistArtifacts({
    subscription: {
      gkdJson5,
      gkdData: gkdObj,
      versionJson5,
      versionData
    },
    auditReportMarkdown: reportMarkdown,
    ...(fed.feedMeta ? { feedMeta: fed.feedMeta } : { removeFeedMeta: true })
  });

  return {
    changed: true,
    version: finalVersion,
    totalRules: compiled.totalRules,
    catalog,
    ...(fed.feedMeta ? { feedMeta: fed.feedMeta } : {}),
    dedupEliminatedRuleCount: dedup.dedupEliminatedRuleCount,
    partialOverlapPreservedCount: dedup.partialOverlapPreservedCount,
    kind: fed.kind,
    hop: fed.hop,
    warnings: allWarnings
  };
}
