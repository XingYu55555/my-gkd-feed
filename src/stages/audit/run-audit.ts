import {
  type AdvisoryCache,
  type AiAdvisoryItem,
  AiAdvisoryItemSchema,
  type AuditDeps,
  type AuditedRuleEntry,
  type AuditedSourcePool,
  type AuditLedger,
  type AuditPolicyConfig,
  type AuditPoolOutput,
  type AuditReport,
  ErrorCode,
  ExitCode,
  FatalError,
  IsolatedError,
  type PendingReviewItem,
  type PendingReviewOutput,
  type ReviewContextInput,
  type Sha256Hex,
  type SnapshotVerifyResult,
  type SourceRiskSummary,
  type Verdict
} from "../../contracts/index.js";

type PendingReviewOccurrence = PendingReviewItem["occurrences"][number];

import {
  canonicalJsonStringify,
  extractNormalizedSubscription,
  type NormalizedRuleInstance,
  sanitizeMarkdownBlock,
  sanitizeUntrustedField,
  sha256Hex
} from "../../domain/index.js";
import {
  analyzeGroupPreKeyChains,
  type GroupRuleEvaluationInput,
  propagateGroupDependencies
} from "./dep-graph/index.js";
import { computeSourceSlotDiff, pruneAdvisoryCache, pruneAuditLedger } from "./ledger/index.js";
import {
  buildPendingReviewItems,
  computeAdvisoryConsensus,
  generateAndSaveReviewPacks,
  type PendingOccurrenceDraft
} from "./review/index.js";
import {
  buildBehaviorSummary,
  evaluateRulePureSemantic,
  evaluateSourceContextMr08,
  isOverridableHrSet
} from "./static/index.js";

const PROMPT_VERSION = 1;

export function computeAuditPolicyVersion(policy: AuditPolicyConfig): string {
  const canonical = canonicalJsonStringify({
    engineAuditVersion: 1,
    sensitivePackages: [...policy.sensitivePackages].sort(),
    extraSystemPackages: [...policy.extraSystemPackages].sort(),
    sensitiveKeywordsVersion: policy.keywordsVersion,
    requireSnapshotForDiscover: policy.requireSnapshotForDiscover,
    staticLimits: {
      maxSelectorLength: policy.limits.maxSelectorLength,
      maxAstSegments: policy.limits.maxAstSegments,
      maxSelectorsPerRule: policy.limits.maxSelectorsPerRule,
      maxRegexLength: policy.limits.maxRegexLength,
      maxGlobalMatchTimeMs: policy.limits.maxGlobalMatchTimeMs
    },
    verifySnapshots: policy.snapshots.verifySnapshots,
    trustedSnapshotDomains: [...policy.snapshots.trustedDomains].sort()
  });
  return `v1:${sha256Hex(canonical).slice(0, 16)}`;
}

export interface RunAuditOptions {
  readonly allowEmptyPool?: boolean;
}

export interface RunAuditResult {
  readonly pool: AuditPoolOutput;
  readonly pending: PendingReviewOutput;
  readonly report: AuditReport;
  readonly ledger: AuditLedger;
}

function enforceStageAdvisoryEvidence(
  item: AiAdvisoryItem,
  contextItem: ReviewContextInput
): AiAdvisoryItem {
  if (item.suggestion !== "SUGGEST_APPROVE") {
    return item;
  }
  const analysisLower = item.riskAnalysis.toLowerCase();
  for (const mrCode of contextItem.triggeredMrCodes) {
    const codeNorm = mrCode.toLowerCase();
    const compactNorm = codeNorm.replace("-", "");
    if (!analysisLower.includes(codeNorm) && !analysisLower.includes(compactNorm)) {
      return {
        ...item,
        suggestion: "UNSURE",
        trustWarning: ErrorCode.ADVISORY_LOW_TRUST_MISSING_EVIDENCE
      };
    }
  }
  const hasSnapshotNoMatch = (contextItem.snapshotVerifySummaries ?? []).some(
    (s) => s.status === "MISMATCH" || s.status === "SNAPSHOT_SELECTOR_NO_MATCH"
  );
  if (hasSnapshotNoMatch) {
    const explainsMismatch =
      analysisLower.includes("snapshot_selector_no_match") ||
      analysisLower.includes("mismatch") ||
      analysisLower.includes("no_match") ||
      analysisLower.includes("未匹配") ||
      analysisLower.includes("不匹配");
    if (!explainsMismatch) {
      return {
        ...item,
        suggestion: "UNSURE",
        trustWarning: ErrorCode.ADVISORY_LOW_TRUST_MISSING_EVIDENCE
      };
    }
  }
  return item;
}

function buildReviewContextInput(item: PendingReviewItem): ReviewContextInput {
  const firstOcc = item.occurrences[0];
  const mrSet = new Set<string>(item.triggeredSemanticMrCodes);
  const escalatedSet = new Set<string>();
  const svSummaries: NonNullable<ReviewContextInput["snapshotVerifySummaries"]> = [];

  for (const occ of item.occurrences) {
    for (const c of occ.triggeredMr08Codes) mrSet.add(c);
    for (const c of occ.dependencyWarnings) mrSet.add(c);
    for (const r of occ.escalatedRiskReasons) escalatedSet.add(r);
    for (const sv of occ.snapshotVerifyResults ?? []) {
      svSummaries.push({
        urlSha256: sv.urlSha256 as ReviewContextInput["snapshotVerifySummaries"] extends
          | Array<infer T>
          | undefined
          ? T extends { urlSha256: infer U }
            ? U
            : never
          : never,
        status: sv.details.includes(ErrorCode.SNAPSHOT_SELECTOR_NO_MATCH)
          ? ErrorCode.SNAPSHOT_SELECTOR_NO_MATCH
          : sv.status
      });
    }
  }

  return {
    ruleFingerprint: item.ruleFingerprint as ReviewContextInput["ruleFingerprint"],
    sourceId: (firstOcc?.sourceId ?? "gh:unknown/unknown") as ReviewContextInput["sourceId"],
    tier: firstOcc?.tier ?? "discover",
    scope: item.scope,
    ...(firstOcc?.appId ? { appId: firstOcc.appId as ReviewContextInput["appId"] } : {}),
    activityIdsSummary: [],
    effectiveAction: "click",
    triggeredMrCodes: [...mrSet].sort(),
    escalatedRiskReasons: [...escalatedSet].sort(),
    behaviorSummary: sanitizeUntrustedField(item.behaviorSummary, 240),
    targetPredicates: item.targetPredicates.map((p) => sanitizeUntrustedField(p, 160)),
    contextPredicates: item.contextPredicates.map((p) => sanitizeUntrustedField(p, 160)),
    ...(svSummaries.length > 0 ? { snapshotVerifySummaries: svSummaries } : {}),
    untrustedDisplayMeta: {
      ...(firstOcc?.untrustedDisplayMeta.groupName !== undefined
        ? {
            groupName: sanitizeUntrustedField(firstOcc.untrustedDisplayMeta.groupName, 80)
          }
        : {}),
      ...(firstOcc?.untrustedDisplayMeta.ruleName !== undefined
        ? {
            ruleName: sanitizeUntrustedField(firstOcc.untrustedDisplayMeta.ruleName, 80)
          }
        : {})
    }
  };
}

export async function runAudit(
  deps: AuditDeps,
  options?: RunAuditOptions
): Promise<RunAuditResult> {
  const policy = await deps.ledgerStore.loadPolicy();
  const { config: decisionsConfig, rawHash: decisionsHash } =
    await deps.ledgerStore.loadDecisions();
  const verifiedSources = await deps.ledgerStore.loadVerifiedSources();
  const prevPool = await deps.ledgerStore.loadAuditPoolIfPresent();
  const prevLedger = await deps.ledgerStore.loadLedger();
  const now = deps.clock.now();
  const nowIso = deps.clock.nowIso();
  const auditPolicyVersion = computeAuditPolicyVersion(policy);

  const ledger: AuditLedger = prevLedger
    ? structuredClone(prevLedger)
    : {
        schemaVersion: 1,
        lastRunAt: nowIso,
        lastAuditPolicyVersion: auditPolicyVersion,
        sources: {},
        rules: {}
      };

  const prevPoolRulesByFp = new Map<string, AuditedRuleEntry>();
  for (const src of prevPool?.sources ?? []) {
    for (const r of src.rules) {
      prevPoolRulesByFp.set(r.ruleFingerprint, r);
    }
  }

  const auditedSources: AuditedSourcePool[] = [];
  const sourceRiskSummaries: SourceRiskSummary[] = [];
  const rejectedRules: AuditReport["rejectedRules"] = [];
  const escalatedChanges: AuditReport["escalatedChanges"] = [];
  const pendingDrafts: PendingOccurrenceDraft[] = [];
  const warnings: string[] = [];
  const seenFingerprints = new Set<string>();

  let totalRulesEvaluated = 0;
  let passedRulesCount = 0;
  let reviewRulesCount = 0;
  let rejectedRulesCount = 0;
  let humanOverriddenCount = 0;
  let cachedReusedRulesCount = 0;
  let blobIntegrityErrorCount = 0;
  let snapshotsBudgetRemaining = policy.snapshots.maxSnapshotsPerRun;

  for (const source of verifiedSources.sources) {
    let rawBytes: Uint8Array;
    try {
      rawBytes = await deps.blobReader.readVerifiedBlob(
        source.cachedBlobPath,
        source.rawFileSha256
      );
    } catch (err) {
      if (err instanceof IsolatedError && err.code === ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH) {
        blobIntegrityErrorCount += 1;
        warnings.push(`${source.sourceId}: ${err.code} ${err.message}`);
        continue;
      }
      throw err;
    }

    let normalized: ReturnType<typeof extractNormalizedSubscription>;
    try {
      const rawText = new TextDecoder("utf-8").decode(rawBytes);
      normalized = extractNormalizedSubscription(rawText);
    } catch (err) {
      if (err instanceof IsolatedError) {
        blobIntegrityErrorCount += 1;
        warnings.push(`${source.sourceId}: ${err.code} ${err.message}`);
        continue;
      }
      throw err;
    }

    const diffBySlot = computeSourceSlotDiff({
      rules: normalized.rules,
      newContentHash: normalized.contentHash,
      newMetadataHash: normalized.metadataHash,
      prevSourceLedger: ledger.sources[source.sourceId],
      prevPoolRulesByFp,
      selectorParser: deps.selectorParser
    });

    // Group rules by (scope, appId, groupKey)
    const groups = new Map<string, NormalizedRuleInstance[]>();
    for (const r of normalized.rules) {
      const gk = `${r.scope}::${r.appId ?? "*"}::${r.groupKey}`;
      const arr = groups.get(gk) ?? [];
      arr.push(r);
      groups.set(gk, arr);
    }

    const passedEntries: AuditedRuleEntry[] = [];
    const hardRejectCodes: Record<string, number> = {};
    let sourcePassed = 0;
    let sourceReview = 0;
    let sourceRejected = 0;

    for (const [, grpRules] of groups) {
      const preKeyChainMap = analyzeGroupPreKeyChains(grpRules, deps.selectorParser);

      interface PerRuleStageData {
        readonly rule: NormalizedRuleInstance;
        readonly diffInfo: NonNullable<ReturnType<typeof diffBySlot.get>>;
        readonly hitSemCache: boolean;
        readonly semanticMrCodes: readonly string[];
        readonly mr08Codes: readonly string[];
        readonly hrCodes: readonly string[];
        readonly overridable: boolean;
        readonly behaviorSummary: string;
        readonly targetPredicates: readonly string[];
        readonly contextPredicates: readonly string[];
        readonly snapshotVerifyResults: SnapshotVerifyResult[];
        readonly snapshotVerified: boolean;
      }

      const stageDataByIdx = new Map<number, PerRuleStageData>();
      const groupEvalInputs: GroupRuleEvaluationInput[] = [];

      for (const r of grpRules) {
        totalRulesEvaluated += 1;
        seenFingerprints.add(r.ruleFingerprint);

        const diffInfo = diffBySlot.get(r.slotKey) ?? {
          diffTag: "ADDED" as const,
          escalatedRiskReasons: []
        };
        if (diffInfo.escalatedRiskReasons.length > 0) {
          escalatedChanges.push({
            ruleFingerprint: r.ruleFingerprint,
            sourceId: source.sourceId,
            reasons: [...diffInfo.escalatedRiskReasons]
          });
        }

        const chainInfo = preKeyChainMap.get(r.ruleIndex) ?? {
          depth: 1,
          rootHasSkipIntent: true
        };

        // Layer 1 cache: (ruleFingerprint, auditPolicyVersion) pure semantic cache
        const cachedSem = ledger.rules[r.ruleFingerprint];
        const hitSemCache =
          cachedSem !== undefined && cachedSem.auditPolicyVersion === auditPolicyVersion;

        let semVerdict: Verdict;
        let baseHrCodes: string[];
        let semanticMrCodes: string[];
        let overridable: boolean;
        let behaviorSummary: string;
        let targetPredicates: string[];
        let contextPredicates: string[];

        if (hitSemCache && cachedSem) {
          cachedReusedRulesCount += 1;
          semVerdict = cachedSem.semanticVerdict;
          baseHrCodes = [...cachedSem.triggeredHrCodes];
          semanticMrCodes = [...cachedSem.triggeredSemanticMrCodes];
          overridable = cachedSem.overridable;
          behaviorSummary = cachedSem.behaviorSummary ?? buildBehaviorSummary(r, [], []);
          targetPredicates = [];
          contextPredicates = [];
          ledger.rules[r.ruleFingerprint] = {
            ...cachedSem,
            lastSeenAt: nowIso
          };
        } else {
          const pure = evaluateRulePureSemantic({
            rule: r,
            policy,
            selectorParser: deps.selectorParser,
            preKeyChainDepth: chainInfo.depth,
            preKeyRootHasSkipIntent: chainInfo.rootHasSkipIntent
          });
          semVerdict = pure.semanticVerdict;
          baseHrCodes = [...pure.triggeredHrCodes];
          semanticMrCodes = [...pure.triggeredSemanticMrCodes];
          overridable = pure.overridable;
          behaviorSummary = pure.behaviorSummary;
          targetPredicates = [...pure.targetPredicates];
          contextPredicates = [...pure.contextPredicates];

          ledger.rules[r.ruleFingerprint] = {
            ruleFingerprint: r.ruleFingerprint,
            semanticVerdict: semVerdict,
            triggeredHrCodes: baseHrCodes,
            triggeredSemanticMrCodes: semanticMrCodes,
            overridable,
            auditPolicyVersion,
            ...(semVerdict !== "PASS" ? { behaviorSummary } : {}),
            firstSeenAt: cachedSem?.firstSeenAt ?? nowIso,
            lastSeenAt: nowIso
          };
        }

        // Layer 2: MR-08 ALWAYS recomputed per (sourceId, ruleInstance)
        const mr08Codes = evaluateSourceContextMr08({
          rule: r,
          sourceTier: source.tier,
          subscriptionMeta: normalized.meta,
          policy,
          hasSemanticMr: semanticMrCodes.length > 0
        });

        // Optional Snapshot Verification (ADR-04)
        const instanceHrCodes = [...baseHrCodes];
        const snapshotVerifyResults: SnapshotVerifyResult[] = [];
        let snapshotVerified = false;

        const prelimStaticVerdict: Verdict =
          instanceHrCodes.length > 0
            ? "REJECT"
            : semanticMrCodes.length > 0 || mr08Codes.length > 0
              ? "REVIEW"
              : "PASS";
        const humanDec = decisionsConfig.decisions[r.ruleFingerprint];
        const shouldVerifySnapshots =
          prelimStaticVerdict === "REVIEW" &&
          r.snapshotUrls.length > 0 &&
          (humanDec === undefined ||
            diffInfo.escalatedRiskReasons.includes("METADATA_ONLY_SNAPSHOT_CHANGE"));

        if (shouldVerifySnapshots) {
          if (policy.snapshots.verifySnapshots && deps.snapshotVerifier) {
            const urlsToCheck = r.snapshotUrls.slice(0, policy.snapshots.maxSnapshotsPerRule);
            for (const url of urlsToCheck) {
              const urlSha = sha256Hex(url);
              if (snapshotsBudgetRemaining <= 0) {
                snapshotVerifyResults.push({
                  urlSha256: urlSha,
                  status: "SKIPPED_QUOTA",
                  details: "maxSnapshotsPerRun quota exhausted"
                });
                continue;
              }
              const sv = await deps.snapshotVerifier.verifySnapshotUrl({
                url,
                ruleFingerprint: r.ruleFingerprint,
                scope: r.scope,
                ...(r.appId ? { expectedAppId: r.appId } : {}),
                ...(r.normalizedRule.activityIds
                  ? { activityIds: r.normalizedRule.activityIds }
                  : {}),
                ...(r.normalizedRule.excludeActivityIds
                  ? { excludeActivityIds: r.normalizedRule.excludeActivityIds }
                  : {}),
                selectors: r.normalizedRule.matches ?? [],
                ...(r.normalizedRule.anyMatches
                  ? { anySelectors: r.normalizedRule.anyMatches }
                  : {}),
                policy: policy.snapshots
              });

              if (sv.status !== "SKIPPED_NO_TRUSTED_URL" && sv.status !== "SKIPPED_OFFLINE") {
                snapshotsBudgetRemaining -= 1;
              }
              snapshotVerifyResults.push({
                urlSha256: sv.urlSha256,
                status: sv.status,
                details: sv.details
              });
              if (sv.sensitiveTargetHit) {
                if (!instanceHrCodes.includes(ErrorCode.SNAPSHOT_TARGET_SENSITIVE)) {
                  instanceHrCodes.push(ErrorCode.SNAPSHOT_TARGET_SENSITIVE);
                }
                overridable = isOverridableHrSet(instanceHrCodes);
              } else if (sv.status === "VERIFIED_MATCH") {
                snapshotVerified = true;
              }
            }
          } else {
            for (const url of r.snapshotUrls.slice(0, policy.snapshots.maxSnapshotsPerRule)) {
              snapshotVerifyResults.push({
                urlSha256: sha256Hex(url),
                status: "SKIPPED_OFFLINE",
                details: "verifySnapshots is disabled (offline default)"
              });
            }
          }
        }

        const instanceStaticVerdict: Verdict =
          instanceHrCodes.length > 0
            ? "REJECT"
            : semanticMrCodes.length > 0 || mr08Codes.length > 0
              ? "REVIEW"
              : "PASS";

        stageDataByIdx.set(r.ruleIndex, {
          rule: r,
          diffInfo,
          hitSemCache,
          semanticMrCodes,
          mr08Codes,
          hrCodes: instanceHrCodes,
          overridable,
          behaviorSummary,
          targetPredicates,
          contextPredicates,
          snapshotVerifyResults,
          snapshotVerified
        });

        groupEvalInputs.push({
          rule: r,
          staticVerdict: instanceStaticVerdict,
          hrCodes: instanceHrCodes,
          semanticMrCodes,
          mr08Codes,
          overridable,
          snapshotVerified
        });
      }

      // Layer 3: Group dependency propagation (HR-10 + HumanDec + Rule A + Rule B)
      const propagated = propagateGroupDependencies(groupEvalInputs, decisionsConfig);

      for (const outcome of propagated) {
        const data = stageDataByIdx.get(outcome.rule.ruleIndex);
        if (!data) continue;
        const r = outcome.rule;

        if (outcome.nonOverridableAttemptWarning) {
          warnings.push(outcome.nonOverridableAttemptWarning);
        }

        if (outcome.finalVerdict === "REJECT") {
          sourceRejected += 1;
          rejectedRulesCount += 1;
          const reportCodes =
            outcome.hrCodes.length > 0
              ? outcome.hrCodes
              : outcome.dependencyWarnings.length > 0
                ? outcome.dependencyWarnings
                : ["HUMAN_REJECTED"];
          for (const c of reportCodes) {
            hardRejectCodes[c] = (hardRejectCodes[c] ?? 0) + 1;
          }
          rejectedRules.push({
            ruleFingerprint: r.ruleFingerprint,
            sourceId: source.sourceId,
            ...(r.appId ? { appId: r.appId } : {}),
            hrCodes: [...reportCodes],
            overridePolicy:
              outcome.hrCodes.length > 0 && isOverridableHrSet(outcome.hrCodes)
                ? "HUMAN_ACK_ONLY"
                : "NON_OVERRIDABLE",
            behaviorSummary: data.behaviorSummary
          });
          continue;
        }

        if (outcome.finalVerdict === "REVIEW") {
          sourceReview += 1;
          reviewRulesCount += 1;
          const occurrence: PendingReviewOccurrence = {
            sourceId: source.sourceId,
            tier: source.tier,
            ...(r.appId ? { appId: r.appId } : {}),
            groupKey: r.groupKey,
            ...(r.ruleKey !== undefined ? { ruleKey: r.ruleKey } : {}),
            diffTag: data.diffInfo.diffTag,
            escalatedRiskReasons: [...data.diffInfo.escalatedRiskReasons],
            triggeredMr08Codes: [...data.mr08Codes],
            dependencyWarnings: [...outcome.dependencyWarnings],
            sanitizedSnapshotUrls: r.snapshotUrls.map((u) => sanitizeUntrustedField(u, 200)),
            ...(data.snapshotVerifyResults.length > 0
              ? { snapshotVerifyResults: data.snapshotVerifyResults }
              : {}),
            untrustedDisplayMeta: {
              groupName: sanitizeUntrustedField(r.groupName, 80),
              ...(r.ruleName !== undefined
                ? { ruleName: sanitizeUntrustedField(r.ruleName, 80) }
                : {})
            }
          };

          pendingDrafts.push({
            rule: r,
            occurrence,
            triggeredSemanticMrCodes: data.semanticMrCodes,
            behaviorSummary: data.behaviorSummary,
            targetPredicates: data.targetPredicates,
            contextPredicates: data.contextPredicates,
            hitSemCache: data.hitSemCache
          });
          continue;
        }

        // finalVerdict === "PASS"
        sourcePassed += 1;
        passedRulesCount += 1;
        if (outcome.overriddenByHuman) {
          humanOverriddenCount += 1;
        }
        passedEntries.push({
          ruleFingerprint: r.ruleFingerprint,
          scope: r.scope,
          sourceId: source.sourceId,
          tier: source.tier,
          kind: source.kind,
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
            staticVerdict: outcome.staticVerdict,
            finalVerdict: "PASS",
            decisionSource: outcome.decisionSource,
            overriddenByHuman: outcome.overriddenByHuman,
            snapshotVerified: data.snapshotVerified,
            cachedFromLedger: data.hitSemCache
          }
        });
      }
    }

    sourceRiskSummaries.push({
      sourceId: source.sourceId,
      tier: source.tier,
      totalRules: normalized.rules.length,
      passedCount: sourcePassed,
      reviewCount: sourceReview,
      rejectedCount: sourceRejected,
      hardRejectCodes,
      blacklistRecommendation: sourceRejected > 0 ? "SUGGEST_REVIEW_SOURCE" : "NONE",
      ...(sourceRejected > 0
        ? { recommendationReason: `${sourceRejected} rule(s) triggered REJECT` }
        : {})
    });

    if (passedEntries.length > 0) {
      auditedSources.push({
        sourceId: source.sourceId,
        tier: source.tier,
        kind: source.kind,
        contentHash: source.fingerprints.contentHash,
        rawFileSha256: source.rawFileSha256,
        subscriptionMeta: {
          id: source.subscriptionMeta.id,
          name: source.subscriptionMeta.name,
          version: source.subscriptionMeta.version,
          ...(source.subscriptionMeta.author !== undefined
            ? { author: source.subscriptionMeta.author }
            : {})
        },
        passedRuleCount: passedEntries.length,
        rules: passedEntries
      });
    }

    const slotMap: Record<string, NormalizedRuleInstance["ruleFingerprint"]> = {};
    for (const r of normalized.rules) {
      slotMap[r.slotKey] = r.ruleFingerprint;
    }

    ledger.sources[source.sourceId] = {
      sourceId: source.sourceId,
      lastAuditedContentHash: source.fingerprints.contentHash,
      lastMetadataHash: source.fingerprints.metadataHash,
      lastRawFileSha256: source.rawFileSha256,
      lastAuditPolicyVersion: auditPolicyVersion,
      lastAuditedAt: nowIso,
      slotMap
    };
  }

  // Zero-PASS fuse check BEFORE saving any outputs (fail-closed)
  if (
    !options?.allowEmptyPool &&
    (prevPool?.stats.passedRulesCount ?? 0) > 0 &&
    passedRulesCount === 0 &&
    (blobIntegrityErrorCount > 0 ||
      verifiedSources.partialRun ||
      verifiedSources.sources.length === 0)
  ) {
    throw new FatalError(
      ErrorCode.ERR_ZERO_PASS_FUSE,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      "Zero PASS rules produced while upstream input had failures/partialRun"
    );
  }

  // Cross-source merge of REVIEW items + on-demand AST backfill
  let pendingItems = buildPendingReviewItems({
    drafts: pendingDrafts,
    selectorParser: deps.selectorParser
  });

  // Optional read-only AI advisory (ADR-05: NEVER receives REJECT, NEVER promotes REVIEW -> PASS)
  let advisoryCache: AdvisoryCache | null = null;
  if (
    policy.aiSuggest.enabled &&
    deps.aiSuggestPlugins &&
    deps.aiSuggestPlugins.length > 0 &&
    pendingItems.length > 0
  ) {
    advisoryCache = (await deps.ledgerStore.loadAdvisoryCache()) ?? {
      schemaVersion: 1,
      entries: {}
    };

    const advisoriesByFp = new Map<string, AiAdvisoryItem[]>();
    let callsRemaining = policy.aiSuggest.maxCallsPerRun;
    const providerModelById = new Map(policy.aiSuggest.providers.map((p) => [p.id, p.model]));

    for (const plugin of deps.aiSuggestPlugins) {
      const model = providerModelById.get(plugin.id) ?? "default";
      const uncachedContexts: ReviewContextInput[] = [];
      const cacheKeyByFp = new Map<string, Sha256Hex>();

      for (const item of pendingItems) {
        const snapshotVerifyHash = sha256Hex(
          canonicalJsonStringify(item.occurrences.flatMap((o) => o.snapshotVerifyResults ?? []))
        );
        const cacheKey = sha256Hex(
          canonicalJsonStringify({
            ruleFingerprint: item.ruleFingerprint,
            providerId: plugin.id,
            model,
            promptVersion: PROMPT_VERSION,
            snapshotVerifyHash
          })
        );
        cacheKeyByFp.set(item.ruleFingerprint, cacheKey);

        const cached = advisoryCache.entries[cacheKey];
        if (cached) {
          const existing = advisoriesByFp.get(item.ruleFingerprint) ?? [];
          existing.push(cached.advisory);
          advisoriesByFp.set(item.ruleFingerprint, existing);
        } else {
          uncachedContexts.push(buildReviewContextInput(item));
        }
      }

      const batchSize = Math.max(1, policy.aiSuggest.maxBatchSize);
      for (let i = 0; i < uncachedContexts.length; i += batchSize) {
        if (callsRemaining <= 0) break;
        callsRemaining -= 1;
        const batch = uncachedContexts.slice(i, i + batchSize);
        const batchByFp = new Map(batch.map((c) => [c.ruleFingerprint, c]));
        const nonce = deps.entropy.randomHex(8);

        try {
          const returned = await plugin.reviewBatch(batch, {
            timeoutMs: policy.aiSuggest.timeoutMs,
            nonce
          });

          for (const rawAdv of returned) {
            const parsed = AiAdvisoryItemSchema.safeParse(rawAdv);
            if (!parsed.success) continue;
            const ctx = batchByFp.get(parsed.data.ruleFingerprint);
            if (!ctx) continue;

            const checked = enforceStageAdvisoryEvidence(parsed.data, ctx);
            const existing = advisoriesByFp.get(checked.ruleFingerprint) ?? [];
            existing.push(checked);
            advisoriesByFp.set(checked.ruleFingerprint, existing);

            const cKey = cacheKeyByFp.get(checked.ruleFingerprint);
            if (cKey) {
              advisoryCache.entries[cKey] = {
                advisory: checked,
                cachedAt: nowIso
              };
            }
          }
        } catch (err) {
          warnings.push(
            `AI plugin ${plugin.id} failed closed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    pendingItems = pendingItems.map((item) => {
      const advs = advisoriesByFp.get(item.ruleFingerprint);
      if (!advs || advs.length === 0) return item;
      return {
        ...item,
        advisory: {
          consensus: computeAdvisoryConsensus(advs),
          items: advs
        }
      };
    });
  }

  // Generate & save sharded review packs
  const reviewPackFiles = await generateAndSaveReviewPacks({
    items: pendingItems,
    maxPackItems: policy.limits.maxPackItems,
    maxPackBytes: policy.limits.maxPackBytes,
    ledgerStore: deps.ledgerStore
  });

  // GC: 90-day ledger rules, 30-day advisory cache, 30-day snapshots
  pruneAuditLedger(ledger, now, 90);
  if (advisoryCache) {
    pruneAdvisoryCache(advisoryCache, now, 30);
    await deps.ledgerStore.saveAdvisoryCache(advisoryCache);
  }
  await deps.ledgerStore.pruneStaleSnapshots(30, now);

  let staleDecisionCount = 0;
  for (const fp of Object.keys(decisionsConfig.decisions)) {
    if (!seenFingerprints.has(fp)) {
      staleDecisionCount += 1;
    }
  }

  ledger.lastRunAt = nowIso;
  ledger.lastAuditPolicyVersion = auditPolicyVersion;

  const stats: AuditPoolOutput["stats"] = {
    inputSourcesCount: verifiedSources.sources.length,
    totalRulesEvaluated,
    passedRulesCount,
    reviewRulesCount,
    rejectedRulesCount,
    humanOverriddenCount,
    cachedReusedRulesCount
  };

  const pool: AuditPoolOutput = {
    schemaVersion: 1,
    generatedAt: nowIso,
    auditPolicyVersion,
    decisionsHash,
    sensitivePackagesSnapshot: [...policy.sensitivePackages],
    partialRun: blobIntegrityErrorCount > 0 || verifiedSources.partialRun,
    warnings,
    stats,
    sourceRiskSummaries,
    sources: auditedSources
  };

  const pending: PendingReviewOutput = {
    schemaVersion: 1,
    generatedAt: nowIso,
    auditPolicyVersion,
    reviewPackFiles,
    pendingCount: pendingItems.length,
    items: pendingItems
  };

  const report: AuditReport = {
    schemaVersion: 1,
    generatedAt: nowIso,
    auditPolicyVersion,
    staleDecisionCount,
    warnings,
    stats,
    sourceRiskSummaries,
    rejectedRules,
    escalatedChanges
  };

  await deps.ledgerStore.saveAuditPool(pool);
  await deps.ledgerStore.savePendingReview(pending);
  await deps.ledgerStore.saveAuditReport(report);
  await deps.ledgerStore.saveLedger(ledger);

  if (deps.issueNotifier) {
    const summaryText = sanitizeMarkdownBlock(
      [
        `Audit Policy: \`${auditPolicyVersion}\``,
        `Passed: ${passedRulesCount} | Pending Review: ${pendingItems.length} | Rejected: ${rejectedRulesCount}`
      ].join("\n")
    );
    await deps.issueNotifier.syncPendingReviewIssue({
      pendingCount: pendingItems.length,
      reviewPackFiles,
      summaryMarkdown: summaryText
    });
  }

  return { pool, pending, report, ledger };
}
