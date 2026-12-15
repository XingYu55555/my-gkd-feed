import {
  type AuditPoolOutput,
  ErrorCode,
  ExitCode,
  FatalError,
  type FeedMetaV1,
  FeedMetaV1Schema,
  type Sha256Hex,
  type SubscribeConfig,
  type VerifiedSourcesOutput,
  WarningCode
} from "../../../contracts/index.js";
import type { ResolvedNodeIdentity } from "../../../domain/index.js";
import type { CompiledArtifacts } from "../compile/compile-groups.js";
import type { DistributionUrls } from "./channels.js";

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface DerivedFederationInfo {
  readonly kind: FeedMetaV1["kind"];
  readonly hop: number;
  readonly upstreams: readonly string[];
  readonly warnings: readonly string[];
  readonly shouldPublish: boolean;
  readonly feedMeta?: FeedMetaV1;
}

export function deriveFederationMeta(params: {
  readonly identity: ResolvedNodeIdentity;
  readonly subscribe: SubscribeConfig;
  readonly pool: AuditPoolOutput;
  readonly verifiedSources: VerifiedSourcesOutput | null;
  readonly compiled: CompiledArtifacts;
  readonly channels: DistributionUrls;
  readonly version: number;
  readonly contentHash: Sha256Hex;
  readonly nowIso: string;
}): DerivedFederationInfo {
  const {
    identity,
    subscribe,
    pool,
    verifiedSources,
    compiled,
    channels,
    version,
    contentHash,
    nowIso
  } = params;

  const warnings: string[] = [];
  const verifiedById = new Map(
    (verifiedSources?.sources ?? []).map((vs) => [vs.sourceId as string, vs])
  );
  const poolById = new Map(pool.sources.map((ps) => [ps.sourceId as string, ps]));

  const contributingIds = [...compiled.contributingUpstreamSourceIds].sort(compareAscii);
  const upstreamLabels: string[] = [];
  const upstreamHops: number[] = [];
  let fallbackUsed = false;

  for (const sourceId of contributingIds) {
    const vs = verifiedById.get(sourceId);
    if (vs) {
      upstreamHops.push(vs.federation.hop);
      const label = vs.repo ?? (sourceId.startsWith("gh:") ? sourceId.slice(3) : vs.resolvedUrl);
      upstreamLabels.push(label);
    } else {
      fallbackUsed = true;
      const ps = poolById.get(sourceId);
      const fallbackHop = ps?.kind === "aggregator" ? 1 : 0;
      upstreamHops.push(fallbackHop);
      upstreamLabels.push(sourceId.startsWith("gh:") ? sourceId.slice(3) : sourceId);
    }
  }

  if (fallbackUsed) {
    warnings.push(
      `${WarningCode.WARN_VERIFIED_SOURCES_FALLBACK}: .cache/discover/verified-sources.json 缺失或未命中部分贡献源，已按保守 hop 兜底`
    );
  }

  const upstreams = [...new Set(upstreamLabels)].sort(compareAscii);
  const kind: FeedMetaV1["kind"] = upstreams.length === 0 ? "original" : "aggregator";
  const hop = kind === "original" ? 0 : Math.max(...upstreamHops) + 1;

  const shouldPublish =
    subscribe.federation.enabled &&
    subscribe.federation.publishFeedMeta &&
    compiled.totalRules > 0 &&
    (!identity.isOfflineIdentity || subscribe.distribution.primaryChannel === "custom");

  if (!shouldPublish) {
    return {
      kind,
      hop,
      upstreams,
      warnings,
      shouldPublish: false
    };
  }

  const candidate: FeedMetaV1 = {
    schemaVersion: 1,
    specVersion: "1.0",
    nodeId: identity.resolvedNodeId,
    kind,
    hop,
    artifactPath: "dist/gkd.json5",
    ...(channels.primaryFeedUrl ? { feedUrl: channels.primaryFeedUrl } : {}),
    ...(channels.primaryVersionUrl ? { versionUrl: channels.primaryVersionUrl } : {}),
    upstreams,
    subscriptionId: identity.subscriptionId,
    version,
    contentHash,
    generatedAt: nowIso,
    ...(subscribe.federation.description !== undefined
      ? { description: subscribe.federation.description }
      : {}),
    stats: {
      appCount: compiled.apps.length,
      globalGroupCount: compiled.globalGroups.length,
      ruleCount: compiled.totalRules,
      customRuleCount: compiled.customRulesCount,
      upstreamCount: upstreams.length
    }
  };

  const validated = FeedMetaV1Schema.safeParse(candidate);
  if (!validated.success) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_SELF_FEED_META,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `Self feed.meta.json failed validation: ${validated.error.message}`
    );
  }

  return {
    kind,
    hop,
    upstreams,
    warnings,
    shouldPublish: true,
    feedMeta: validated.data
  };
}
