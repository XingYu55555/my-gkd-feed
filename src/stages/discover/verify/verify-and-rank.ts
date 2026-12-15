import {
  type AppId,
  type CandidatesReport,
  type ChangeSignal,
  type DiscoverConfig,
  type DiscoverDeps,
  type DiscoverState,
  ErrorCode,
  ExitCode,
  FatalError,
  type FingerprintIndex,
  type LivenessStatus,
  type LocateLevel,
  type RepoSlug,
  type RuleFingerprint,
  type SafeRelPath,
  type Sha256Hex,
  type SourceId,
  type SourceKind,
  type SourceTier,
  type VerifiedSource,
  type VerifiedSourcesOutput
} from "../../../contracts/index.js";
import { extractNormalizedSubscription } from "../../../domain/index.js";
import type { LocateOutcome } from "../locate/locate-source.js";
import { extractHttpStatusFromError } from "../utils.js";

type DiscoverStateSourceEntry = DiscoverState["sources"][SourceId];

interface PreparedCandidate {
  readonly sourceId: SourceId;
  readonly tier: SourceTier;
  readonly kind: SourceKind;
  readonly repo?: RepoSlug;
  readonly defaultBranch?: string;
  readonly resolvedUrl: string;
  readonly mirrorUrls: string[];
  readonly locateLevel: LocateLevel;
  readonly rawBytes: Uint8Array;
  readonly rawFileSha256: Sha256Hex;
  readonly byteSize: number;
  readonly subscriptionMeta: VerifiedSource["subscriptionMeta"];
  readonly contentHash: Sha256Hex;
  readonly metadataHash: Sha256Hex;
  readonly appIds: readonly AppId[];
  readonly ruleFingerprints: readonly RuleFingerprint[];
  readonly globalFingerprints: readonly RuleFingerprint[];
  readonly livenessStatus: LivenessStatus;
  readonly changeSignal: ChangeSignal;
  readonly changedSinceLastDiscover: boolean;
  readonly lastSubstantiveChangeAt: string | null;
  readonly emptyBumpStreak: number;
  readonly consecutiveFailures: number;
  readonly federation: VerifiedSource["federation"];
  readonly stars: number;
  readonly keepIfRedundant: boolean;
  readonly isApprovedDiscovered: boolean;
  readonly pinnedOrder?: number;
  readonly etag?: string;
  readonly lastModified?: string;
  readonly repoMetaEtag?: string;
  readonly repoMeta?: {
    readonly archived: boolean;
    readonly disabled: boolean;
    readonly defaultBranch: string;
    readonly stars: number;
    readonly pushedAt?: string;
  };
  readonly existingBlobPath?: SafeRelPath;
  readonly existingFingerprintIndexPath?: SafeRelPath;
  readonly needsBlobWrite: boolean;
  readonly needsFingerprintWrite: boolean;
}

interface NoveltyMetrics {
  readonly novelRuleCount: number;
  readonly novelAppCount: number;
  readonly novelGlobalRuleCount: number;
  readonly overlapRatio: number;
  readonly supersededBy: SourceId[];
}

function sortByRuleCountDescThenId<
  T extends { subscriptionMeta: { validRuleCount: number }; sourceId: SourceId }
>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const diff = b.subscriptionMeta.validRuleCount - a.subscriptionMeta.validRuleCount;
    if (diff !== 0) return diff;
    return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
  });
}

function buildStateRepoMetaPatch(
  repoMeta: PreparedCandidate["repoMeta"] | undefined,
  repoMetaEtag: string | undefined
): Partial<Pick<DiscoverStateSourceEntry, "lastRepoMeta" | "repoMetaEtag">> {
  return {
    ...(repoMetaEtag !== undefined ? { repoMetaEtag } : {}),
    ...(repoMeta !== undefined
      ? {
          lastRepoMeta: {
            archived: repoMeta.archived,
            disabled: repoMeta.disabled,
            defaultBranch: repoMeta.defaultBranch,
            stars: repoMeta.stars,
            ...(repoMeta.pushedAt ? { pushedAt: repoMeta.pushedAt } : {})
          }
        }
      : {})
  };
}

export async function verifyAndRankOutcomes(params: {
  readonly outcomes: readonly LocateOutcome[];
  readonly preSkippedItems: CandidatesReport["items"];
  readonly config: DiscoverConfig;
  readonly state: DiscoverState;
  readonly prevState: DiscoverState | null;
  readonly deps: DiscoverDeps;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly initialPartialRun: boolean;
  readonly initialWarnings: string[];
}): Promise<{
  readonly output: VerifiedSourcesOutput;
  readonly candidates: CandidatesReport;
  readonly state: DiscoverState;
}> {
  const {
    outcomes,
    preSkippedItems,
    config,
    state,
    prevState,
    deps,
    nowIso,
    nowMs,
    initialPartialRun,
    initialWarnings
  } = params;

  const warnings = [...initialWarnings];
  let partialRun = initialPartialRun;
  const candidateItems: CandidatesReport["items"] = [...preSkippedItems];
  const preparedList: PreparedCandidate[] = [];

  let deadCount = preSkippedItems.filter((i) => i.disposition === "DEAD").length;
  let redundantSkippedCount = 0;
  let pendingApprovalCount = 0;

  // 1. Transform LocateOutcome[] into PreparedCandidate[] or failures/skips
  for (const outcome of outcomes) {
    if (outcome.kind !== "skipped") {
      for (const w of outcome.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
      if (outcome.rateLimitedFallback) {
        partialRun = true;
      }
    }

    const { candidate } = outcome;
    const prevSource = state.sources[candidate.sourceId];

    if (outcome.kind === "skipped") {
      candidateItems.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        ...(outcome.sourceKind ? { kind: outcome.sourceKind } : {}),
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        ...(candidate.primaryUrl ? { primaryUrl: candidate.primaryUrl } : {}),
        disposition: outcome.disposition,
        reasonCode: outcome.reasonCode,
        reasonDetail: outcome.reasonDetail
      });
      continue;
    }

    if (outcome.kind === "failed") {
      const nextFailures = (prevSource?.consecutiveFailures ?? 0) + 1;
      const errCode = outcome.error.code;
      const isForbiddenDegradeErr =
        errCode === ErrorCode.ERR_INVALID_FEED_META || errCode === ErrorCode.BLOCKED_BLACKLIST;

      const canDegrade =
        !outcome.terminalDead &&
        !isForbiddenDegradeErr &&
        nextFailures < config.limits.maxConsecutiveFailures &&
        outcome.hasValidLocalCache &&
        prevSource?.lastVerifiedSummary !== undefined &&
        outcome.cachedBlobBytes !== null;

      if (
        canDegrade &&
        prevSource.lastVerifiedSummary &&
        prevSource.lastRawFileSha256 &&
        outcome.cachedBlobBytes
      ) {
        const summary = prevSource.lastVerifiedSummary;
        const cachedSha256 = prevSource.lastRawFileSha256;
        let fpIndex = outcome.cachedFingerprintIndex;
        let needsFingerprintWrite = false;
        if (!fpIndex || fpIndex.contentHash !== summary.contentHash) {
          const rawText = new TextDecoder("utf-8").decode(outcome.cachedBlobBytes);
          const norm = extractNormalizedSubscription(rawText, config.limits.maxJsonDepth);
          fpIndex = {
            schemaVersion: 1,
            contentHash: norm.contentHash,
            appIds: [...norm.appIds],
            ruleFingerprints: [...norm.ruleFingerprints],
            globalFingerprints: [...norm.globalFingerprints]
          };
          needsFingerprintWrite = true;
        }

        preparedList.push({
          sourceId: candidate.sourceId,
          tier: candidate.tier,
          kind: summary.kind,
          ...(candidate.repo
            ? { repo: candidate.repo }
            : summary.repo
              ? { repo: summary.repo }
              : {}),
          ...(summary.defaultBranch ? { defaultBranch: summary.defaultBranch } : {}),
          resolvedUrl: summary.resolvedUrl,
          mirrorUrls:
            candidate.mirrorUrls.length > 0 ? candidate.mirrorUrls : [...summary.mirrorUrls],
          locateLevel: summary.locateLevel,
          rawBytes: outcome.cachedBlobBytes,
          rawFileSha256: cachedSha256,
          byteSize: summary.byteSize,
          subscriptionMeta: summary.subscriptionMeta,
          contentHash: summary.contentHash,
          metadataHash: summary.metadataHash,
          appIds: fpIndex.appIds,
          ruleFingerprints: fpIndex.ruleFingerprints,
          globalFingerprints: fpIndex.globalFingerprints,
          livenessStatus: "DEGRADED_CACHED",
          changeSignal: "UNCHANGED",
          changedSinceLastDiscover: false,
          lastSubstantiveChangeAt: prevSource.lastSubstantiveChangeAt,
          emptyBumpStreak: prevSource.emptyBumpStreak,
          consecutiveFailures: nextFailures,
          federation: summary.federation,
          stars: outcome.repoMeta?.stars ?? prevSource.lastRepoMeta?.stars ?? 0,
          keepIfRedundant: candidate.keepIfRedundant,
          isApprovedDiscovered: candidate.isApprovedDiscovered,
          ...(candidate.pinnedOrder !== undefined ? { pinnedOrder: candidate.pinnedOrder } : {}),
          ...(prevSource.etag ? { etag: prevSource.etag } : {}),
          ...(prevSource.lastModified ? { lastModified: prevSource.lastModified } : {}),
          ...(outcome.repoMetaEtag !== undefined ? { repoMetaEtag: outcome.repoMetaEtag } : {}),
          ...(outcome.repoMeta !== undefined ? { repoMeta: outcome.repoMeta } : {}),
          ...(prevSource.lastCachedBlobPath
            ? { existingBlobPath: prevSource.lastCachedBlobPath }
            : {}),
          ...(prevSource.lastFingerprintIndexPath && !needsFingerprintWrite
            ? { existingFingerprintIndexPath: prevSource.lastFingerprintIndexPath }
            : {}),
          needsBlobWrite: false,
          needsFingerprintWrite
        });
        continue;
      }

      const isDead = outcome.terminalDead || nextFailures >= config.limits.maxConsecutiveFailures;
      if (isDead) {
        deadCount += 1;
      }

      const disposition = isDead ? "DEAD" : "PROBE_ERROR";
      candidateItems.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        ...(candidate.primaryUrl
          ? { primaryUrl: candidate.primaryUrl }
          : prevSource?.lastResolvedUrl
            ? { primaryUrl: prevSource.lastResolvedUrl }
            : {}),
        disposition,
        reasonCode: outcome.error.code,
        reasonDetail: outcome.error.message
      });

      deps.logger.warn(
        `Discover ${disposition} for ${candidate.sourceId}: ${outcome.error.code} ${outcome.error.message}`
      );

      // Update state entry: when DEAD (or invalid local cache), clear blob/fingerprint paths so orphan GC prunes them
      const existingEntry: DiscoverStateSourceEntry = prevSource ?? {
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        lastSubstantiveChangeAt: null,
        emptyBumpStreak: 0,
        consecutiveFailures: 0
      };

      const nextEntry: DiscoverStateSourceEntry = {
        ...existingEntry,
        tier: candidate.tier,
        ...(candidate.repo ? { repo: candidate.repo } : {}),
        consecutiveFailures: nextFailures,
        ...buildStateRepoMetaPatch(outcome.repoMeta, outcome.repoMetaEtag)
      };

      if (isDead || !outcome.hasValidLocalCache || isForbiddenDegradeErr) {
        delete nextEntry.lastCachedBlobPath;
        delete nextEntry.lastRawFileSha256;
        delete nextEntry.lastFingerprintIndexPath;
        delete nextEntry.lastLivenessStatus;
        if (isDead) {
          delete nextEntry.lastResolvedUrl;
          delete nextEntry.etag;
          delete nextEntry.lastModified;
        }
      }
      if (extractHttpStatusFromError(outcome.error) === 404) {
        delete nextEntry.lastResolvedUrl;
        delete nextEntry.etag;
        delete nextEntry.lastModified;
      }

      state.sources[candidate.sourceId] = nextEntry;
      continue;
    }

    if (outcome.kind === "cached_304") {
      const summary = prevSource?.lastVerifiedSummary;
      if (!prevSource || !summary) {
        continue;
      }
      let fpIndex = prevSource.lastFingerprintIndexPath
        ? await deps.blobStore.readFingerprintIndex(prevSource.lastFingerprintIndexPath)
        : null;
      let needsFingerprintWrite = false;
      if (!fpIndex || fpIndex.contentHash !== summary.contentHash) {
        const rawText = new TextDecoder("utf-8").decode(outcome.rawBytes);
        const norm = extractNormalizedSubscription(rawText, config.limits.maxJsonDepth);
        fpIndex = {
          schemaVersion: 1,
          contentHash: norm.contentHash,
          appIds: [...norm.appIds],
          ruleFingerprints: [...norm.ruleFingerprints],
          globalFingerprints: [...norm.globalFingerprints]
        };
        needsFingerprintWrite = true;
      }

      preparedList.push({
        sourceId: candidate.sourceId,
        tier: candidate.tier,
        kind: summary.kind,
        ...(candidate.repo ? { repo: candidate.repo } : summary.repo ? { repo: summary.repo } : {}),
        ...(outcome.defaultBranch
          ? { defaultBranch: outcome.defaultBranch }
          : summary.defaultBranch
            ? { defaultBranch: summary.defaultBranch }
            : {}),
        resolvedUrl: outcome.resolvedUrl,
        mirrorUrls: outcome.mirrorUrls,
        locateLevel: outcome.locateLevel,
        rawBytes: outcome.rawBytes,
        rawFileSha256: outcome.rawFileSha256,
        byteSize: outcome.rawBytes.byteLength,
        subscriptionMeta: summary.subscriptionMeta,
        contentHash: summary.contentHash,
        metadataHash: summary.metadataHash,
        appIds: fpIndex.appIds,
        ruleFingerprints: fpIndex.ruleFingerprints,
        globalFingerprints: fpIndex.globalFingerprints,
        livenessStatus: "ALIVE",
        changeSignal: "UNCHANGED",
        changedSinceLastDiscover: false,
        lastSubstantiveChangeAt: prevSource.lastSubstantiveChangeAt,
        emptyBumpStreak: prevSource.emptyBumpStreak,
        consecutiveFailures: 0,
        federation: summary.federation,
        stars: outcome.repoMeta?.stars ?? prevSource.lastRepoMeta?.stars ?? 0,
        keepIfRedundant: candidate.keepIfRedundant,
        isApprovedDiscovered: candidate.isApprovedDiscovered,
        ...(candidate.pinnedOrder !== undefined ? { pinnedOrder: candidate.pinnedOrder } : {}),
        ...(outcome.etag ? { etag: outcome.etag } : {}),
        ...(outcome.lastModified ? { lastModified: outcome.lastModified } : {}),
        ...(outcome.repoMetaEtag !== undefined ? { repoMetaEtag: outcome.repoMetaEtag } : {}),
        ...(outcome.repoMeta !== undefined ? { repoMeta: outcome.repoMeta } : {}),
        ...(prevSource.lastCachedBlobPath
          ? { existingBlobPath: prevSource.lastCachedBlobPath }
          : {}),
        ...(prevSource.lastFingerprintIndexPath && !needsFingerprintWrite
          ? { existingFingerprintIndexPath: prevSource.lastFingerprintIndexPath }
          : {}),
        needsBlobWrite: !prevSource.lastCachedBlobPath,
        needsFingerprintWrite
      });
      continue;
    }

    // outcome.kind === "fetched"
    const { normalized } = outcome;
    let changeSignal: ChangeSignal;
    let lastSubstantiveChangeAt: string | null;
    let emptyBumpStreak: number;

    if (prevSource === undefined || prevSource.lastContentHash === undefined) {
      changeSignal = "FIRST_SEEN";
      lastSubstantiveChangeAt = null;
      emptyBumpStreak = 0;
    } else if (prevSource.lastContentHash !== normalized.contentHash) {
      changeSignal = "CONTENT_CHANGED";
      lastSubstantiveChangeAt = nowIso;
      emptyBumpStreak = 0;
    } else if (prevSource.lastRawVersion !== normalized.meta.version) {
      changeSignal = "EMPTY_BUMP";
      lastSubstantiveChangeAt = prevSource.lastSubstantiveChangeAt;
      emptyBumpStreak = prevSource.emptyBumpStreak + 1;
    } else {
      changeSignal = "UNCHANGED";
      lastSubstantiveChangeAt = prevSource.lastSubstantiveChangeAt;
      emptyBumpStreak = prevSource.emptyBumpStreak;
    }

    const changedSinceLastDiscover =
      changeSignal === "FIRST_SEEN" || changeSignal === "CONTENT_CHANGED";

    preparedList.push({
      sourceId: candidate.sourceId,
      tier: candidate.tier,
      kind: outcome.sourceKind,
      ...(candidate.repo ? { repo: candidate.repo } : {}),
      ...(outcome.defaultBranch ? { defaultBranch: outcome.defaultBranch } : {}),
      resolvedUrl: outcome.resolvedUrl,
      mirrorUrls: outcome.mirrorUrls,
      locateLevel: outcome.locateLevel,
      rawBytes: outcome.rawBytes,
      rawFileSha256: outcome.rawFileSha256,
      byteSize: outcome.rawBytes.byteLength,
      subscriptionMeta: normalized.meta,
      contentHash: normalized.contentHash,
      metadataHash: normalized.metadataHash,
      appIds: normalized.appIds,
      ruleFingerprints: normalized.ruleFingerprints,
      globalFingerprints: normalized.globalFingerprints,
      livenessStatus: "ALIVE",
      changeSignal,
      changedSinceLastDiscover,
      lastSubstantiveChangeAt,
      emptyBumpStreak,
      consecutiveFailures: 0,
      federation: outcome.federation,
      stars:
        outcome.repoMeta?.stars ??
        candidate.starsFromSearch ??
        prevSource?.lastRepoMeta?.stars ??
        0,
      keepIfRedundant: candidate.keepIfRedundant,
      isApprovedDiscovered: candidate.isApprovedDiscovered,
      ...(candidate.pinnedOrder !== undefined ? { pinnedOrder: candidate.pinnedOrder } : {}),
      ...(outcome.etag ? { etag: outcome.etag } : {}),
      ...(outcome.lastModified ? { lastModified: outcome.lastModified } : {}),
      ...(outcome.repoMetaEtag !== undefined ? { repoMetaEtag: outcome.repoMetaEtag } : {}),
      ...(outcome.repoMeta !== undefined ? { repoMeta: outcome.repoMeta } : {}),
      needsBlobWrite: true,
      needsFingerprintWrite: true
    });
  }

  // 2. Partition into 6 deterministic batches
  const batch1Pinned = preparedList
    .filter((p) => p.tier === "pinned")
    .sort((a, b) => (a.pinnedOrder ?? 0) - (b.pinnedOrder ?? 0));
  const batch2SeedsOriginal = sortByRuleCountDescThenId(
    preparedList.filter((p) => p.tier === "seeds" && p.kind === "original")
  );
  const batch3SeedsAggregator = sortByRuleCountDescThenId(
    preparedList.filter((p) => p.tier === "seeds" && p.kind === "aggregator")
  );
  const batch4ApprovedOriginal = sortByRuleCountDescThenId(
    preparedList.filter(
      (p) => p.tier === "discover" && p.isApprovedDiscovered && p.kind === "original"
    )
  );
  const batch4ApprovedAggregator = sortByRuleCountDescThenId(
    preparedList.filter(
      (p) => p.tier === "discover" && p.isApprovedDiscovered && p.kind === "aggregator"
    )
  );
  const batch5DiscoverOriginal = preparedList.filter(
    (p) => p.tier === "discover" && !p.isApprovedDiscovered && p.kind === "original"
  );
  const batch6DiscoverAggregator = preparedList.filter(
    (p) => p.tier === "discover" && !p.isApprovedDiscovered && p.kind === "aggregator"
  );

  // 3. Global dedup claiming sets
  const seenFingerprints = new Set<string>();
  const seenAppIds = new Set<string>();
  const seenGlobalFingerprints = new Set<string>();
  const fingerprintOwners = new Map<string, Set<SourceId>>();

  function measureNovelty(p: PreparedCandidate): NoveltyMetrics {
    let novelRuleCount = 0;
    const ownerSet = new Set<SourceId>();
    for (const fp of p.ruleFingerprints) {
      if (!seenFingerprints.has(fp)) {
        novelRuleCount += 1;
      } else {
        const owners = fingerprintOwners.get(fp);
        if (owners) {
          for (const owner of owners) ownerSet.add(owner);
        }
      }
    }

    let novelAppCount = 0;
    for (const appId of p.appIds) {
      if (!seenAppIds.has(appId)) novelAppCount += 1;
    }

    let novelGlobalRuleCount = 0;
    for (const gfp of p.globalFingerprints) {
      if (!seenGlobalFingerprints.has(gfp)) novelGlobalRuleCount += 1;
    }

    const total = p.subscriptionMeta.validRuleCount;
    const overlapRatio = total > 0 ? Math.max(0, Math.min(1, 1 - novelRuleCount / total)) : 0;

    return {
      novelRuleCount,
      novelAppCount,
      novelGlobalRuleCount,
      overlapRatio,
      supersededBy: [...ownerSet].sort()
    };
  }

  function claimIntoGlobalSets(p: PreparedCandidate): void {
    for (const fp of p.ruleFingerprints) {
      seenFingerprints.add(fp);
      let owners = fingerprintOwners.get(fp);
      if (!owners) {
        owners = new Set<SourceId>();
        fingerprintOwners.set(fp, owners);
      }
      owners.add(p.sourceId);
    }
    for (const appId of p.appIds) {
      seenAppIds.add(appId);
    }
    for (const gfp of p.globalFingerprints) {
      seenGlobalFingerprints.add(gfp);
    }
  }

  const accepted: Array<{ prepared: PreparedCandidate; novelty: NoveltyMetrics }> = [];

  // Process Batches 1..4
  for (const p of [
    ...batch1Pinned,
    ...batch2SeedsOriginal,
    ...batch3SeedsAggregator,
    ...batch4ApprovedOriginal,
    ...batch4ApprovedAggregator
  ]) {
    const novelty = measureNovelty(p);
    if (novelty.novelRuleCount === 0) {
      if (p.tier === "pinned" && p.keepIfRedundant) {
        warnings.push(`REDUNDANT_KEPT:${p.sourceId}`);
        claimIntoGlobalSets(p);
        accepted.push({ prepared: p, novelty });
      } else {
        redundantSkippedCount += 1;
        candidateItems.push({
          sourceId: p.sourceId,
          tier: p.tier,
          kind: p.kind,
          ...(p.repo ? { repo: p.repo } : {}),
          primaryUrl: p.resolvedUrl,
          disposition: "REDUNDANT",
          reasonCode: "REDUNDANT",
          reasonDetail: "All rules covered by higher-priority sources",
          ...(novelty.supersededBy.length > 0 ? { supersededBy: novelty.supersededBy } : {}),
          metrics: {
            stars: p.stars,
            validRuleCount: p.subscriptionMeta.validRuleCount,
            novelRuleCount: 0,
            novelAppCount: novelty.novelAppCount,
            overlapRatio: novelty.overlapRatio,
            lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
          }
        });
      }
      continue;
    }

    claimIntoGlobalSets(p);
    accepted.push({ prepared: p, novelty });
  }

  // Process Batches 5..6 (`discover`)
  if (config.discover.mode === "manual_approve") {
    for (const p of [...batch5DiscoverOriginal, ...batch6DiscoverAggregator]) {
      const novelty = measureNovelty(p);
      if (novelty.novelRuleCount === 0) {
        redundantSkippedCount += 1;
        candidateItems.push({
          sourceId: p.sourceId,
          tier: p.tier,
          kind: p.kind,
          ...(p.repo ? { repo: p.repo } : {}),
          primaryUrl: p.resolvedUrl,
          disposition: "REDUNDANT",
          reasonCode: "REDUNDANT",
          reasonDetail: "All rules covered by higher-priority sources",
          ...(novelty.supersededBy.length > 0 ? { supersededBy: novelty.supersededBy } : {}),
          metrics: {
            stars: p.stars,
            validRuleCount: p.subscriptionMeta.validRuleCount,
            novelRuleCount: 0,
            novelAppCount: novelty.novelAppCount,
            overlapRatio: novelty.overlapRatio,
            lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
          }
        });
      } else {
        // CRITICAL: PENDING_APPROVAL must NEVER claim fingerprints in seenFingerprints
        pendingApprovalCount += 1;
        candidateItems.push({
          sourceId: p.sourceId,
          tier: p.tier,
          kind: p.kind,
          ...(p.repo ? { repo: p.repo } : {}),
          primaryUrl: p.resolvedUrl,
          disposition: "PENDING_APPROVAL",
          reasonCode: "PENDING_APPROVAL",
          reasonDetail: "Awaiting manual approval in config/sources.json approvedDiscovered",
          metrics: {
            stars: p.stars,
            validRuleCount: p.subscriptionMeta.validRuleCount,
            novelRuleCount: novelty.novelRuleCount,
            novelAppCount: novelty.novelAppCount,
            overlapRatio: novelty.overlapRatio,
            lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
          }
        });
      }
    }
  } else {
    // auto mode: iterative greedy marginal gain selection up to discover.topN
    const topN = config.discover.topN;
    let selectedDiscoverCount = 0;

    const runGreedyLayer = (layer: PreparedCandidate[]): void => {
      let pool = [...layer];
      while (pool.length > 0 && selectedDiscoverCount < topN) {
        const nextPool: PreparedCandidate[] = [];
        let bestCandidate: PreparedCandidate | null = null;
        let bestNovelty: NoveltyMetrics | null = null;
        let bestScore = Number.NEGATIVE_INFINITY;

        for (const p of pool) {
          const novelty = measureNovelty(p);
          if (novelty.novelRuleCount === 0) {
            redundantSkippedCount += 1;
            candidateItems.push({
              sourceId: p.sourceId,
              tier: p.tier,
              kind: p.kind,
              ...(p.repo ? { repo: p.repo } : {}),
              primaryUrl: p.resolvedUrl,
              disposition: "REDUNDANT",
              reasonCode: "REDUNDANT",
              reasonDetail: "All rules covered by higher-priority or already-selected sources",
              ...(novelty.supersededBy.length > 0 ? { supersededBy: novelty.supersededBy } : {}),
              metrics: {
                stars: p.stars,
                validRuleCount: p.subscriptionMeta.validRuleCount,
                novelRuleCount: 0,
                novelAppCount: novelty.novelAppCount,
                overlapRatio: novelty.overlapRatio,
                lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
              }
            });
            continue;
          }

          nextPool.push(p);

          const thirtyDaysMs = 30 * 86_400_000;
          const freshnessBonus =
            p.lastSubstantiveChangeAt !== null &&
            nowMs - Date.parse(p.lastSubstantiveChangeAt) <= thirtyDaysMs
              ? 10
              : 0;
          const score =
            novelty.novelAppCount * 50 +
            novelty.novelGlobalRuleCount * 10 +
            novelty.novelRuleCount * 1.0 +
            freshnessBonus +
            Math.log10(Math.max(0, p.stars) + 1) * 3 -
            Math.min(p.emptyBumpStreak, 10) * 5;

          if (
            bestCandidate === null ||
            score > bestScore ||
            (score === bestScore && p.sourceId < bestCandidate.sourceId)
          ) {
            bestCandidate = p;
            bestNovelty = novelty;
            bestScore = score;
          }
        }

        if (!bestCandidate || !bestNovelty) {
          pool = [];
          break;
        }

        claimIntoGlobalSets(bestCandidate);
        accepted.push({ prepared: bestCandidate, novelty: bestNovelty });
        selectedDiscoverCount += 1;
        pool = nextPool.filter((c) => c.sourceId !== bestCandidate.sourceId);
      }

      // Handle remaining items in layer after quota reached
      for (const p of pool) {
        const novelty = measureNovelty(p);
        if (novelty.novelRuleCount === 0) {
          redundantSkippedCount += 1;
          candidateItems.push({
            sourceId: p.sourceId,
            tier: p.tier,
            kind: p.kind,
            ...(p.repo ? { repo: p.repo } : {}),
            primaryUrl: p.resolvedUrl,
            disposition: "REDUNDANT",
            reasonCode: "REDUNDANT",
            reasonDetail: "All rules covered by higher-priority or already-selected sources",
            ...(novelty.supersededBy.length > 0 ? { supersededBy: novelty.supersededBy } : {}),
            metrics: {
              stars: p.stars,
              validRuleCount: p.subscriptionMeta.validRuleCount,
              novelRuleCount: 0,
              novelAppCount: novelty.novelAppCount,
              overlapRatio: novelty.overlapRatio,
              lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
            }
          });
        } else {
          candidateItems.push({
            sourceId: p.sourceId,
            tier: p.tier,
            kind: p.kind,
            ...(p.repo ? { repo: p.repo } : {}),
            primaryUrl: p.resolvedUrl,
            disposition: "OVER_QUOTA",
            reasonCode: "OVER_QUOTA",
            reasonDetail: `Exceeded discover.topN (${topN}) quota`,
            metrics: {
              stars: p.stars,
              validRuleCount: p.subscriptionMeta.validRuleCount,
              novelRuleCount: novelty.novelRuleCount,
              novelAppCount: novelty.novelAppCount,
              overlapRatio: novelty.overlapRatio,
              lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
            }
          });
        }
      }
    };

    runGreedyLayer(batch5DiscoverOriginal);
    runGreedyLayer(batch6DiscoverAggregator);
  }

  // 4. Zero-alive circuit breaker BEFORE modifying disk blobs, state, or reports
  if (accepted.length === 0 && (prevState?.lastVerifiedSourceIds.length ?? 0) > 0) {
    throw new FatalError(
      ErrorCode.ERR_ZERO_ALIVE_FUSE,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      "Zero alive sources remain while previous state had verified sources; refusing to overwrite"
    );
  }

  // 5. Persist blobs & fingerprint indexes for accepted sources
  const verifiedSources: VerifiedSource[] = [];
  const keepBlobPaths = new Set<string>();
  const keepFingerprintPaths = new Set<string>();

  for (const { prepared: p, novelty } of accepted) {
    const cachedBlobPath =
      p.needsBlobWrite || !p.existingBlobPath
        ? await deps.blobStore.writeBlob(p.rawBytes, p.rawFileSha256)
        : p.existingBlobPath;

    const fpIndex: FingerprintIndex = {
      schemaVersion: 1,
      contentHash: p.contentHash,
      appIds: [...p.appIds],
      ruleFingerprints: [...p.ruleFingerprints],
      globalFingerprints: [...p.globalFingerprints]
    };

    const fingerprintIndexPath =
      p.needsFingerprintWrite || !p.existingFingerprintIndexPath
        ? await deps.blobStore.writeFingerprintIndex(fpIndex)
        : p.existingFingerprintIndexPath;

    keepBlobPaths.add(cachedBlobPath);
    keepFingerprintPaths.add(fingerprintIndexPath);

    const verified: VerifiedSource = {
      sourceId: p.sourceId,
      tier: p.tier,
      kind: p.kind,
      ...(p.repo ? { repo: p.repo } : {}),
      ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
      resolvedUrl: p.resolvedUrl,
      mirrorUrls: p.mirrorUrls,
      locateLevel: p.locateLevel,
      cachedBlobPath,
      rawFileSha256: p.rawFileSha256,
      byteSize: p.byteSize,
      subscriptionMeta: p.subscriptionMeta,
      fingerprints: {
        contentHash: p.contentHash,
        metadataHash: p.metadataHash,
        totalRuleCount: p.subscriptionMeta.validRuleCount,
        novelRuleCount: novelty.novelRuleCount,
        novelAppCount: novelty.novelAppCount,
        novelGlobalRuleCount: novelty.novelGlobalRuleCount,
        overlapRatio: novelty.overlapRatio,
        fingerprintIndexPath
      },
      liveness: {
        status: p.livenessStatus,
        changeSignal: p.changeSignal,
        changedSinceLastDiscover: p.changedSinceLastDiscover,
        lastSubstantiveChangeAt: p.lastSubstantiveChangeAt,
        emptyBumpStreak: p.emptyBumpStreak,
        consecutiveFailures: p.consecutiveFailures,
        lastVerifiedAt: nowIso
      },
      federation: p.federation
    };

    verifiedSources.push(verified);
    candidateItems.push({
      sourceId: p.sourceId,
      tier: p.tier,
      kind: p.kind,
      ...(p.repo ? { repo: p.repo } : {}),
      primaryUrl: p.resolvedUrl,
      disposition: "INCLUDED",
      reasonCode: p.livenessStatus === "DEGRADED_CACHED" ? "DEGRADED_CACHED" : "INCLUDED",
      reasonDetail:
        p.livenessStatus === "DEGRADED_CACHED"
          ? "Included from verified local cache after transient failure"
          : `Verified ${p.tier} source`,
      metrics: {
        stars: p.stars,
        validRuleCount: p.subscriptionMeta.validRuleCount,
        novelRuleCount: novelty.novelRuleCount,
        novelAppCount: novelty.novelAppCount,
        overlapRatio: novelty.overlapRatio,
        lastSubstantiveChangeAt: p.lastSubstantiveChangeAt
      }
    });

    state.sources[p.sourceId] = {
      sourceId: p.sourceId,
      tier: p.tier,
      ...(p.repo ? { repo: p.repo } : {}),
      ...buildStateRepoMetaPatch(p.repoMeta, p.repoMetaEtag),
      lastResolvedUrl: p.resolvedUrl,
      locateLevel: p.locateLevel,
      ...(p.etag ? { etag: p.etag } : {}),
      ...(p.lastModified ? { lastModified: p.lastModified } : {}),
      lastRawVersion: p.subscriptionMeta.version,
      lastContentHash: p.contentHash,
      lastMetadataHash: p.metadataHash,
      lastSubstantiveChangeAt: p.lastSubstantiveChangeAt,
      emptyBumpStreak: p.emptyBumpStreak,
      consecutiveFailures: p.consecutiveFailures,
      lastLivenessStatus: p.livenessStatus,
      lastCachedBlobPath: cachedBlobPath,
      lastRawFileSha256: p.rawFileSha256,
      lastFingerprintIndexPath: fingerprintIndexPath,
      lastVerifiedSummary: {
        tier: p.tier,
        kind: p.kind,
        ...(p.repo ? { repo: p.repo } : {}),
        ...(p.defaultBranch ? { defaultBranch: p.defaultBranch } : {}),
        resolvedUrl: p.resolvedUrl,
        mirrorUrls: p.mirrorUrls,
        locateLevel: p.locateLevel,
        byteSize: p.byteSize,
        subscriptionMeta: p.subscriptionMeta,
        contentHash: p.contentHash,
        metadataHash: p.metadataHash,
        totalRuleCount: p.subscriptionMeta.validRuleCount,
        federation: p.federation
      }
    };
  }

  state.lastSuccessfulRunAt = nowIso;
  state.lastVerifiedSourceIds = verifiedSources.map((s) => s.sourceId);

  const output: VerifiedSourcesOutput = {
    schemaVersion: 1,
    generatedAt: nowIso,
    discoverMode: config.discover.mode,
    partialRun,
    warnings,
    stats: {
      totalProbed: outcomes.length + preSkippedItems.length,
      verifiedCount: verifiedSources.length,
      changedSinceLastDiscoverCount: verifiedSources.filter(
        (s) => s.liveness.changedSinceLastDiscover
      ).length,
      degradedCachedCount: verifiedSources.filter((s) => s.liveness.status === "DEGRADED_CACHED")
        .length,
      redundantSkippedCount,
      deadCount,
      pendingApprovalCount
    },
    sources: verifiedSources
  };

  const candidates: CandidatesReport = {
    schemaVersion: 1,
    generatedAt: nowIso,
    items: candidateItems
  };

  await deps.blobStore.pruneOrphans(keepBlobPaths, keepFingerprintPaths);
  await deps.stateStore.saveVerifiedSources(output);
  await deps.stateStore.saveCandidatesReport(candidates);
  await deps.stateStore.saveState(state);

  return { output, candidates, state };
}
