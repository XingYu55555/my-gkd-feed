import {
  type DiscoverConfig,
  type DiscoverDeps,
  type DiscoverState,
  ErrorCode,
  type FingerprintIndex,
  IsolatedError,
  type LocateLevel,
  type Sha256Hex,
  type SourceId,
  type SourceKind,
  type SsrfHttpResponse,
  WarningCode
} from "../../../contracts/index.js";
import {
  extractNormalizedSubscription,
  type NormalizedSubscriptionSummary,
  sha256Hex
} from "../../../domain/index.js";
import type { CandidateSpec } from "../sources/collect-candidates.js";
import {
  canonicalizeHttpsUrl,
  ensureValidSubscriptionFileName,
  extractHttpStatusFromError,
  getUrlDomainPriorityRank,
  isUrlBlacklisted,
  scoreSubscriptionCandidatePath
} from "../utils.js";
import { probeFeedMeta } from "./feed-meta.js";

type DiscoverStateSourceEntry = DiscoverState["sources"][SourceId];

export type LocateOutcome =
  | {
      readonly kind: "fetched";
      readonly candidate: CandidateSpec;
      readonly resolvedUrl: string;
      readonly mirrorUrls: string[];
      readonly locateLevel: LocateLevel;
      readonly defaultBranch?: string;
      readonly rawBytes: Uint8Array;
      readonly rawFileSha256: Sha256Hex;
      readonly normalized: NormalizedSubscriptionSummary;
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
      readonly federation: {
        readonly hasFeedMeta: boolean;
        readonly nodeId?: string;
        readonly hop: number;
        readonly upstreams: string[];
        readonly cycleWarning: boolean;
      };
      readonly sourceKind: SourceKind;
      readonly hasValidLocalCache: boolean;
      readonly warnings: string[];
      readonly rateLimitedFallback: boolean;
    }
  | {
      readonly kind: "cached_304";
      readonly candidate: CandidateSpec;
      readonly resolvedUrl: string;
      readonly mirrorUrls: string[];
      readonly locateLevel: LocateLevel;
      readonly defaultBranch?: string;
      readonly rawBytes: Uint8Array;
      readonly rawFileSha256: Sha256Hex;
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
      readonly warnings: string[];
      readonly rateLimitedFallback: boolean;
    }
  | {
      readonly kind: "skipped";
      readonly candidate: CandidateSpec;
      readonly disposition: "SKIPPED_SELF" | "SKIPPED_MAX_HOP";
      readonly sourceKind?: SourceKind;
      readonly reasonCode: string;
      readonly reasonDetail: string;
    }
  | {
      readonly kind: "failed";
      readonly candidate: CandidateSpec;
      readonly error: IsolatedError;
      readonly terminalDead: boolean;
      readonly hasValidLocalCache: boolean;
      readonly cachedBlobBytes: Uint8Array | null;
      readonly cachedFingerprintIndex: FingerprintIndex | null;
      readonly repoMetaEtag?: string;
      readonly repoMeta?: {
        readonly archived: boolean;
        readonly disabled: boolean;
        readonly defaultBranch: string;
        readonly stars: number;
        readonly pushedAt?: string;
      };
      readonly warnings: string[];
      readonly rateLimitedFallback: boolean;
    };

const MD_OR_BARE_HTTPS_RE = /https:\/\/[^\s<>"'`)\]]+/gi;

function extractReadmeCandidateLinks(readmeText: string, config: DiscoverConfig): string[] {
  const seen = new Set<string>();
  const links: string[] = [];

  MD_OR_BARE_HTTPS_RE.lastIndex = 0;
  let m: RegExpExecArray | null = MD_OR_BARE_HTTPS_RE.exec(readmeText);
  while (m !== null) {
    const cleaned = m[0].replace(/[),.;\]}>'"]+$/, "");
    const canonical = canonicalizeHttpsUrl(cleaned);
    if (canonical) {
      try {
        const pathname = new URL(canonical).pathname.toLowerCase();
        if (
          (pathname.endsWith(".json5") || pathname.endsWith(".json")) &&
          !/\.version\.json5?$/.test(pathname) &&
          !isUrlBlacklisted(canonical, config) &&
          !seen.has(canonical)
        ) {
          seen.add(canonical);
          links.push(canonical);
        }
      } catch {
        // ignore invalid URL
      }
    }
    m = MD_OR_BARE_HTTPS_RE.exec(readmeText);
  }

  links.sort((a, b) => getUrlDomainPriorityRank(a) - getUrlDomainPriorityRank(b));
  return links.slice(0, 3);
}

function mergeUniqueMirrors(primaryUrl: string, lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>([primaryUrl]);
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const c = canonicalizeHttpsUrl(raw);
      if (c && !seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
  }
  return out;
}

export async function locateAndFetchSource(params: {
  readonly candidate: CandidateSpec;
  readonly prevSource: DiscoverStateSourceEntry | undefined;
  readonly config: DiscoverConfig;
  readonly deps: DiscoverDeps;
  readonly selfIdentity: {
    readonly resolvedRepo: string;
    readonly isOfflineIdentity: boolean;
    readonly resolvedNodeId: string;
  };
}): Promise<LocateOutcome> {
  const { candidate, prevSource, config, deps, selfIdentity } = params;
  const warnings: string[] = [];
  let rateLimitedFallback = false;

  // Check Local Blob Integrity Invariant before any conditional request or degraded fallback
  let cachedBlobBytes: Uint8Array | null = null;
  let cachedFingerprintIndex: FingerprintIndex | null = null;
  if (prevSource?.lastCachedBlobPath && prevSource?.lastRawFileSha256) {
    cachedBlobBytes = await deps.blobStore.readVerifiedBlob(
      prevSource.lastCachedBlobPath,
      prevSource.lastRawFileSha256
    );
    if (cachedBlobBytes !== null && prevSource.lastFingerprintIndexPath) {
      cachedFingerprintIndex = await deps.blobStore.readFingerprintIndex(
        prevSource.lastFingerprintIndexPath
      );
    }
  }
  const hasValidLocalCache =
    cachedBlobBytes !== null && prevSource?.lastVerifiedSummary !== undefined;

  async function ssrfFetch(
    url: string,
    maxBytes: number,
    conditional?: { etag?: string; lastModified?: string }
  ): Promise<SsrfHttpResponse> {
    return deps.ssrfHttp.fetch(url, {
      maxBytes,
      ttfbTimeoutMs: config.limits.ttfbTimeoutMs,
      idleTimeoutMs: config.limits.idleTimeoutMs,
      totalTimeoutMs: config.limits.totalTimeoutMs,
      maxRedirects: config.limits.maxRedirects,
      blacklistUrlPrefixes: config.blacklist.urlPrefixes,
      blacklistRepos: config.blacklist.repos,
      ...(conditional?.etag ? { etag: conditional.etag } : {}),
      ...(conditional?.lastModified ? { lastModified: conditional.lastModified } : {})
    });
  }

  async function fetchAndNormalizeSub(
    url: string,
    conditional?: { etag?: string; lastModified?: string }
  ): Promise<
    | {
        readonly status: 304;
        readonly finalUrl: string;
        readonly etag?: string;
        readonly lastModified?: string;
      }
    | {
        readonly status: 200;
        readonly finalUrl: string;
        readonly etag?: string;
        readonly lastModified?: string;
        readonly rawBytes: Uint8Array;
        readonly rawFileSha256: Sha256Hex;
        readonly normalized: NormalizedSubscriptionSummary;
      }
  > {
    const res = await ssrfFetch(url, config.limits.maxSubscriptionBytes, conditional);
    if (res.status === 304) {
      if (!conditional || !hasValidLocalCache) {
        throw new IsolatedError(
          ErrorCode.ERR_HTTP_STATUS,
          `Refused HTTP 304 for ${url} without valid local blob cache`,
          candidate.sourceId
        );
      }
      return {
        status: 304,
        finalUrl: res.finalUrl,
        ...(res.etag ? { etag: res.etag } : {}),
        ...(res.lastModified ? { lastModified: res.lastModified } : {})
      };
    }

    const rawText = new TextDecoder("utf-8").decode(res.body);
    const normalized = extractNormalizedSubscription(rawText, config.limits.maxJsonDepth);
    const rawFileSha256 = sha256Hex(res.body);
    return {
      status: 200,
      finalUrl: res.finalUrl,
      ...(res.etag ? { etag: res.etag } : {}),
      ...(res.lastModified ? { lastModified: res.lastModified } : {}),
      rawBytes: res.body,
      rawFileSha256,
      normalized
    };
  }

  let repoMeta = prevSource?.lastRepoMeta
    ? {
        archived: prevSource.lastRepoMeta.archived,
        disabled: prevSource.lastRepoMeta.disabled,
        defaultBranch: prevSource.lastRepoMeta.defaultBranch,
        stars: prevSource.lastRepoMeta.stars,
        ...(prevSource.lastRepoMeta.pushedAt ? { pushedAt: prevSource.lastRepoMeta.pushedAt } : {})
      }
    : undefined;
  let repoMetaEtag = prevSource?.repoMetaEtag;

  try {
    // 1. URL-mode (pinned type: "url" or seeds direct link) -> locateLevel = 0
    if (candidate.mode === "url") {
      const primaryUrl = candidate.primaryUrl;
      if (!primaryUrl) {
        throw new IsolatedError(
          ErrorCode.ERR_LOCATE_FAILED,
          `Missing primaryUrl for URL source ${candidate.sourceId}`,
          candidate.sourceId
        );
      }

      const conditional =
        hasValidLocalCache && prevSource?.lastResolvedUrl === primaryUrl
          ? {
              ...(prevSource.etag ? { etag: prevSource.etag } : {}),
              ...(prevSource.lastModified ? { lastModified: prevSource.lastModified } : {})
            }
          : undefined;

      const urlsToTry = [primaryUrl, ...candidate.mirrorUrls];
      let lastErr: IsolatedError | null = null;

      for (let i = 0; i < urlsToTry.length; i += 1) {
        const tryUrl = urlsToTry[i];
        if (!tryUrl) continue;
        try {
          const result = await fetchAndNormalizeSub(tryUrl, i === 0 ? conditional : undefined);
          if (result.status === 304 && cachedBlobBytes && prevSource?.lastRawFileSha256) {
            return {
              kind: "cached_304",
              candidate,
              resolvedUrl: result.finalUrl,
              mirrorUrls: mergeUniqueMirrors(result.finalUrl, [candidate.mirrorUrls]),
              locateLevel: 0,
              rawBytes: cachedBlobBytes,
              rawFileSha256: prevSource.lastRawFileSha256,
              ...(result.etag
                ? { etag: result.etag }
                : prevSource.etag
                  ? { etag: prevSource.etag }
                  : {}),
              ...(result.lastModified
                ? { lastModified: result.lastModified }
                : prevSource.lastModified
                  ? { lastModified: prevSource.lastModified }
                  : {}),
              warnings,
              rateLimitedFallback
            };
          }
          if (result.status === 200) {
            return {
              kind: "fetched",
              candidate,
              resolvedUrl: result.finalUrl,
              mirrorUrls: mergeUniqueMirrors(result.finalUrl, [urlsToTry]),
              locateLevel: 0,
              rawBytes: result.rawBytes,
              rawFileSha256: result.rawFileSha256,
              normalized: result.normalized,
              ...(result.etag ? { etag: result.etag } : {}),
              ...(result.lastModified ? { lastModified: result.lastModified } : {}),
              federation: {
                hasFeedMeta: false,
                hop: 0,
                upstreams: [],
                cycleWarning: false
              },
              sourceKind: "original",
              hasValidLocalCache,
              warnings,
              rateLimitedFallback
            };
          }
        } catch (err) {
          lastErr =
            err instanceof IsolatedError
              ? err
              : new IsolatedError(
                  ErrorCode.ERR_LOCATE_FAILED,
                  err instanceof Error ? err.message : String(err),
                  candidate.sourceId,
                  err
                );
        }
      }

      throw (
        lastErr ??
        new IsolatedError(ErrorCode.ERR_LOCATE_FAILED, `All URLs failed for ${candidate.sourceId}`)
      );
    }

    // 2. Repo-mode
    const repo = candidate.repo;
    if (!repo) {
      throw new IsolatedError(
        ErrorCode.ERR_LOCATE_FAILED,
        `Missing repo slug for ${candidate.sourceId}`,
        candidate.sourceId
      );
    }

    const isExplicitPinnedExact =
      candidate.tier === "pinned" &&
      candidate.explicitBranch !== undefined &&
      candidate.explicitArtifactPath !== undefined;

    if (!isExplicitPinnedExact) {
      const shouldSkipMetaForFreshSearch =
        candidate.defaultBranchFromSearch !== undefined &&
        !candidate.isCarryOver &&
        prevSource?.lastRepoMeta === undefined &&
        candidate.tier === "discover";

      if (shouldSkipMetaForFreshSearch) {
        repoMeta = {
          archived: false,
          disabled: false,
          defaultBranch: candidate.defaultBranchFromSearch ?? "main",
          stars: candidate.starsFromSearch ?? 0
        };
      } else {
        const rl = deps.githubApi.getRateLimit();
        if (!deps.githubApi.hasToken() && rl !== null && rl.remaining <= 5 && repoMeta) {
          warnings.push(WarningCode.REPO_ARCHIVE_CHECK_SKIPPED_NO_TOKEN);
        } else {
          try {
            const metaRes = await deps.githubApi.getRepoMeta(repo, repoMetaEtag);
            if (metaRes.notModified) {
              if (metaRes.etag) repoMetaEtag = metaRes.etag;
              if (!repoMeta) {
                throw new IsolatedError(
                  ErrorCode.ERR_HTTP_STATUS,
                  `GitHub getRepoMeta(${repo}) returned 304 without cached metadata`,
                  candidate.sourceId
                );
              }
            } else {
              repoMeta = {
                archived: metaRes.meta.archived,
                disabled: metaRes.meta.disabled,
                defaultBranch: metaRes.meta.defaultBranch,
                stars: metaRes.meta.stars,
                ...(metaRes.meta.pushedAt ? { pushedAt: metaRes.meta.pushedAt } : {})
              };
              if (metaRes.meta.etag) repoMetaEtag = metaRes.meta.etag;
            }
          } catch (err) {
            if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
              if (repoMeta) {
                rateLimitedFallback = true;
                warnings.push(`GITHUB_REPO_META_RATE_LIMITED:${repo}`);
              } else if (candidate.defaultBranchFromSearch) {
                rateLimitedFallback = true;
                warnings.push(`GITHUB_REPO_META_RATE_LIMITED:${repo}`);
                repoMeta = {
                  archived: false,
                  disabled: false,
                  defaultBranch: candidate.defaultBranchFromSearch,
                  stars: candidate.starsFromSearch ?? 0
                };
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          }
        }
      }

      if (repoMeta?.archived) {
        throw new IsolatedError(
          ErrorCode.ERR_REPO_ARCHIVED,
          `Repository ${repo} is archived`,
          candidate.sourceId
        );
      }
      if (repoMeta?.disabled) {
        throw new IsolatedError(
          ErrorCode.ERR_REPO_DISABLED,
          `Repository ${repo} is disabled`,
          candidate.sourceId
        );
      }
    }

    const defaultBranch =
      candidate.explicitBranch ??
      repoMeta?.defaultBranch ??
      candidate.defaultBranchFromSearch ??
      "main";

    // Explicit pinned artifactPath shortcut
    if (candidate.tier === "pinned" && candidate.explicitArtifactPath) {
      const explicitUrl = `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${candidate.explicitArtifactPath}`;
      const conditional =
        hasValidLocalCache && prevSource?.lastResolvedUrl === explicitUrl
          ? {
              ...(prevSource.etag ? { etag: prevSource.etag } : {}),
              ...(prevSource.lastModified ? { lastModified: prevSource.lastModified } : {})
            }
          : undefined;

      const urlsToTry = [explicitUrl, ...candidate.mirrorUrls];
      let lastErr: IsolatedError | null = null;
      for (let i = 0; i < urlsToTry.length; i += 1) {
        const tryUrl = urlsToTry[i];
        if (!tryUrl) continue;
        try {
          const res = await fetchAndNormalizeSub(tryUrl, i === 0 ? conditional : undefined);
          if (res.status === 304 && cachedBlobBytes && prevSource?.lastRawFileSha256) {
            return {
              kind: "cached_304",
              candidate,
              resolvedUrl: res.finalUrl,
              mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
              locateLevel: 1,
              defaultBranch,
              rawBytes: cachedBlobBytes,
              rawFileSha256: prevSource.lastRawFileSha256,
              ...(res.etag ? { etag: res.etag } : prevSource.etag ? { etag: prevSource.etag } : {}),
              ...(res.lastModified
                ? { lastModified: res.lastModified }
                : prevSource.lastModified
                  ? { lastModified: prevSource.lastModified }
                  : {}),
              ...(repoMetaEtag ? { repoMetaEtag } : {}),
              ...(repoMeta ? { repoMeta } : {}),
              warnings,
              rateLimitedFallback
            };
          }
          if (res.status === 200) {
            return {
              kind: "fetched",
              candidate,
              resolvedUrl: res.finalUrl,
              mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
              locateLevel: 1,
              defaultBranch,
              rawBytes: res.rawBytes,
              rawFileSha256: res.rawFileSha256,
              normalized: res.normalized,
              ...(res.etag ? { etag: res.etag } : {}),
              ...(res.lastModified ? { lastModified: res.lastModified } : {}),
              ...(repoMetaEtag ? { repoMetaEtag } : {}),
              ...(repoMeta ? { repoMeta } : {}),
              federation: {
                hasFeedMeta: false,
                hop: 0,
                upstreams: [],
                cycleWarning: false
              },
              sourceKind: "original",
              hasValidLocalCache,
              warnings,
              rateLimitedFallback
            };
          }
        } catch (err) {
          lastErr =
            err instanceof IsolatedError
              ? err
              : new IsolatedError(
                  ErrorCode.ERR_LOCATE_FAILED,
                  err instanceof Error ? err.message : String(err),
                  candidate.sourceId,
                  err
                );
        }
      }
      throw (
        lastErr ??
        new IsolatedError(ErrorCode.ERR_LOCATE_FAILED, `Pinned artifact failed for ${repo}`)
      );
    }

    // Level 0: Cached resolved URL reuse (with local blob integrity invariant + optional feed.meta.json re-check)
    let level0FallbackFederation: {
      hasFeedMeta: boolean;
      nodeId?: string;
      hop: number;
      upstreams: string[];
      cycleWarning: boolean;
    } = {
      hasFeedMeta: prevSource?.lastVerifiedSummary?.federation.hasFeedMeta ?? false,
      ...(prevSource?.lastVerifiedSummary?.federation.nodeId
        ? { nodeId: prevSource.lastVerifiedSummary.federation.nodeId }
        : {}),
      hop: prevSource?.lastVerifiedSummary?.federation.hop ?? 0,
      upstreams: prevSource?.lastVerifiedSummary?.federation.upstreams ?? [],
      cycleWarning: prevSource?.lastVerifiedSummary?.federation.cycleWarning ?? false
    };
    let level0SourceKind: SourceKind = prevSource?.lastVerifiedSummary?.kind ?? "original";

    if (prevSource?.lastResolvedUrl) {
      let cachedTargetUrl = prevSource.lastResolvedUrl;
      let invalidateCachedPath = false;

      if (prevSource.lastVerifiedSummary?.federation.hasFeedMeta) {
        const metaCheck = await probeFeedMeta({
          repo,
          branch: defaultBranch,
          config,
          fetchFn: async (u, maxB) => {
            const r = await ssrfFetch(u, maxB);
            if (r.status !== 200) {
              throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP ${r.status} for ${u}`);
            }
            return r.body;
          },
          selfIdentity
        });

        if (metaCheck.status === "skipped_self") {
          return {
            kind: "skipped",
            candidate,
            disposition: "SKIPPED_SELF",
            sourceKind: metaCheck.meta.kind,
            reasonCode: "SKIPPED_SELF",
            reasonDetail: "feed.meta.json matches self identity"
          };
        }
        if (metaCheck.status === "skipped_max_hop") {
          return {
            kind: "skipped",
            candidate,
            disposition: "SKIPPED_MAX_HOP",
            sourceKind: metaCheck.meta.kind,
            reasonCode: "SKIPPED_MAX_HOP",
            reasonDetail: `Aggregator hop ${metaCheck.meta.hop} exceeds maxAggregatorHop ${config.limits.maxAggregatorHop}`
          };
        }
        if (metaCheck.status === "ok") {
          cachedTargetUrl = metaCheck.targetUrl;
          level0SourceKind = metaCheck.meta.kind;
          level0FallbackFederation = {
            hasFeedMeta: true,
            nodeId: metaCheck.meta.nodeId,
            hop: metaCheck.meta.hop,
            upstreams: metaCheck.meta.upstreams ?? [],
            cycleWarning: metaCheck.cycleWarning
          };
        } else {
          // feed.meta.json disappeared -> re-locate via Level 1..4
          invalidateCachedPath = true;
        }
      }

      if (!invalidateCachedPath) {
        const canUseConditional =
          hasValidLocalCache && cachedTargetUrl === prevSource.lastResolvedUrl;
        const conditional = canUseConditional
          ? {
              ...(prevSource.etag ? { etag: prevSource.etag } : {}),
              ...(prevSource.lastModified ? { lastModified: prevSource.lastModified } : {})
            }
          : undefined;

        try {
          const res = await fetchAndNormalizeSub(cachedTargetUrl, conditional);
          if (res.status === 304 && cachedBlobBytes && prevSource.lastRawFileSha256) {
            return {
              kind: "cached_304",
              candidate,
              resolvedUrl: res.finalUrl,
              mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
              locateLevel: 0,
              defaultBranch,
              rawBytes: cachedBlobBytes,
              rawFileSha256: prevSource.lastRawFileSha256,
              ...(res.etag ? { etag: res.etag } : prevSource.etag ? { etag: prevSource.etag } : {}),
              ...(res.lastModified
                ? { lastModified: res.lastModified }
                : prevSource.lastModified
                  ? { lastModified: prevSource.lastModified }
                  : {}),
              ...(repoMetaEtag ? { repoMetaEtag } : {}),
              ...(repoMeta ? { repoMeta } : {}),
              warnings,
              rateLimitedFallback
            };
          }
          if (res.status === 200) {
            return {
              kind: "fetched",
              candidate,
              resolvedUrl: res.finalUrl,
              mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
              locateLevel: 0,
              defaultBranch,
              rawBytes: res.rawBytes,
              rawFileSha256: res.rawFileSha256,
              normalized: res.normalized,
              ...(res.etag ? { etag: res.etag } : {}),
              ...(res.lastModified ? { lastModified: res.lastModified } : {}),
              ...(repoMetaEtag ? { repoMetaEtag } : {}),
              ...(repoMeta ? { repoMeta } : {}),
              federation: level0FallbackFederation,
              sourceKind: level0SourceKind,
              hasValidLocalCache,
              warnings,
              rateLimitedFallback
            };
          }
        } catch (err) {
          const httpStatus = extractHttpStatusFromError(err);
          const isSchemaOrRuleErr =
            err instanceof IsolatedError &&
            (err.code === ErrorCode.ERR_INVALID_JSON5 ||
              err.code === ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA ||
              err.code === ErrorCode.ERR_MAX_DEPTH_EXCEEDED ||
              err.code === ErrorCode.ERR_ZERO_RULES);

          if (httpStatus === 404 || httpStatus === 410 || isSchemaOrRuleErr) {
            invalidateCachedPath = true;
          } else {
            // Transient error: try candidate mirrors before failing (so DEGRADED_CACHED can trigger)
            let mirrorSucceeded = false;
            for (const mirrorUrl of candidate.mirrorUrls) {
              try {
                const mRes = await fetchAndNormalizeSub(mirrorUrl);
                if (mRes.status === 200) {
                  mirrorSucceeded = true;
                  return {
                    kind: "fetched",
                    candidate,
                    resolvedUrl: mRes.finalUrl,
                    mirrorUrls: mergeUniqueMirrors(mRes.finalUrl, [
                      [cachedTargetUrl],
                      candidate.mirrorUrls
                    ]),
                    locateLevel: 0,
                    defaultBranch,
                    rawBytes: mRes.rawBytes,
                    rawFileSha256: mRes.rawFileSha256,
                    normalized: mRes.normalized,
                    ...(mRes.etag ? { etag: mRes.etag } : {}),
                    ...(mRes.lastModified ? { lastModified: mRes.lastModified } : {}),
                    ...(repoMetaEtag ? { repoMetaEtag } : {}),
                    ...(repoMeta ? { repoMeta } : {}),
                    federation: level0FallbackFederation,
                    sourceKind: level0SourceKind,
                    hasValidLocalCache,
                    warnings,
                    rateLimitedFallback
                  };
                }
              } catch {
                // continue mirrors
              }
            }
            if (!mirrorSucceeded) {
              throw err;
            }
          }
        }
      }
    }

    // Level 1: feed.meta.json & dist/gkd.json5 (0 GitHub API calls)
    const metaProbe = await probeFeedMeta({
      repo,
      branch: defaultBranch,
      config,
      fetchFn: async (u, maxB) => {
        const r = await ssrfFetch(u, maxB);
        if (r.status !== 200) {
          throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP ${r.status} for ${u}`);
        }
        return r.body;
      },
      selfIdentity
    });

    if (metaProbe.status === "skipped_self") {
      return {
        kind: "skipped",
        candidate,
        disposition: "SKIPPED_SELF",
        sourceKind: metaProbe.meta.kind,
        reasonCode: "SKIPPED_SELF",
        reasonDetail: "feed.meta.json matches self identity"
      };
    }
    if (metaProbe.status === "skipped_max_hop") {
      return {
        kind: "skipped",
        candidate,
        disposition: "SKIPPED_MAX_HOP",
        sourceKind: metaProbe.meta.kind,
        reasonCode: "SKIPPED_MAX_HOP",
        reasonDetail: `Aggregator hop ${metaProbe.meta.hop} exceeds maxAggregatorHop ${config.limits.maxAggregatorHop}`
      };
    }

    if (metaProbe.status === "ok") {
      // feed.meta.json found & valid -> fetch its targetUrl directly (no fallback if target fails)
      const res = await fetchAndNormalizeSub(metaProbe.targetUrl);
      if (res.status === 200) {
        return {
          kind: "fetched",
          candidate,
          resolvedUrl: res.finalUrl,
          mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
          locateLevel: 1,
          defaultBranch,
          rawBytes: res.rawBytes,
          rawFileSha256: res.rawFileSha256,
          normalized: res.normalized,
          ...(res.etag ? { etag: res.etag } : {}),
          ...(res.lastModified ? { lastModified: res.lastModified } : {}),
          ...(repoMetaEtag ? { repoMetaEtag } : {}),
          ...(repoMeta ? { repoMeta } : {}),
          federation: {
            hasFeedMeta: true,
            nodeId: metaProbe.meta.nodeId,
            hop: metaProbe.meta.hop,
            upstreams: metaProbe.meta.upstreams ?? [],
            cycleWarning: metaProbe.cycleWarning
          },
          sourceKind: metaProbe.meta.kind,
          hasValidLocalCache,
          warnings,
          rateLimitedFallback
        };
      }
    }

    // feed.meta.json was 404 -> probe standard template path dist/gkd.json5
    const stdTemplateUrl = `https://raw.githubusercontent.com/${repo}/${defaultBranch}/dist/gkd.json5`;
    try {
      const res = await fetchAndNormalizeSub(stdTemplateUrl);
      if (res.status === 200) {
        return {
          kind: "fetched",
          candidate,
          resolvedUrl: res.finalUrl,
          mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
          locateLevel: 1,
          defaultBranch,
          rawBytes: res.rawBytes,
          rawFileSha256: res.rawFileSha256,
          normalized: res.normalized,
          ...(res.etag ? { etag: res.etag } : {}),
          ...(res.lastModified ? { lastModified: res.lastModified } : {}),
          ...(repoMetaEtag ? { repoMetaEtag } : {}),
          ...(repoMeta ? { repoMeta } : {}),
          federation: {
            hasFeedMeta: false,
            hop: 0,
            upstreams: [],
            cycleWarning: false
          },
          sourceKind: "original",
          hasValidLocalCache,
          warnings,
          rateLimitedFallback
        };
      }
    } catch (err) {
      const status = extractHttpStatusFromError(err);
      if (status !== 404) {
        // Non-404 on dist/gkd.json5 (e.g. invalid json5 or max depth) -> do not treat as 404 if fatal schema error?
        // Wait: if dist/gkd.json5 exists and is 40-depth malformed JSON5, throw immediately!
        if (
          err instanceof IsolatedError &&
          (err.code === ErrorCode.ERR_MAX_DEPTH_EXCEEDED ||
            err.code === ErrorCode.ERR_INVALID_JSON5 ||
            err.code === ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA ||
            err.code === ErrorCode.ERR_ZERO_RULES ||
            err.code === ErrorCode.ERR_SIZE_LIMIT ||
            err.code === ErrorCode.ERR_SSRF_BLOCKED)
        ) {
          throw err;
        }
      }
    }

    // Level 2: Contents API (dist/ then root)
    const tryLevel2List = async (
      dirPath: string,
      inDistDir: boolean
    ): Promise<LocateOutcome | null> => {
      const list: Array<{ url: string; score: number; name: string }> = [];
      try {
        const items = await deps.githubApi.listContents(repo, dirPath);
        for (const item of items) {
          if (
            item.type === "file" &&
            item.size > 0 &&
            item.size <= config.limits.maxSubscriptionBytes &&
            ensureValidSubscriptionFileName(item.name)
          ) {
            const url =
              item.downloadUrl ??
              `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${item.path}`;
            list.push({
              url,
              score: scoreSubscriptionCandidatePath(item.name, inDistDir),
              name: item.name
            });
          }
        }
      } catch (err) {
        if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
          rateLimitedFallback = true;
          warnings.push(`GITHUB_CONTENTS_RATE_LIMITED:${repo}`);
        }
        return null;
      }

      list.sort((a, b) =>
        a.score !== b.score ? a.score - b.score : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );

      for (const cand of list.slice(0, 2)) {
        if (isUrlBlacklisted(cand.url, config)) continue;
        try {
          const res = await fetchAndNormalizeSub(cand.url);
          if (res.status === 200) {
            return {
              kind: "fetched",
              candidate,
              resolvedUrl: res.finalUrl,
              mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
              locateLevel: 2,
              defaultBranch,
              rawBytes: res.rawBytes,
              rawFileSha256: res.rawFileSha256,
              normalized: res.normalized,
              ...(res.etag ? { etag: res.etag } : {}),
              ...(res.lastModified ? { lastModified: res.lastModified } : {}),
              ...(repoMetaEtag ? { repoMetaEtag } : {}),
              ...(repoMeta ? { repoMeta } : {}),
              federation: {
                hasFeedMeta: false,
                hop: 0,
                upstreams: [],
                cycleWarning: false
              },
              sourceKind: "original",
              hasValidLocalCache,
              warnings,
              rateLimitedFallback
            };
          }
        } catch {
          // try next candidate
        }
      }
      return null;
    };

    const distOutcome = await tryLevel2List("dist", true);
    if (distOutcome) return distOutcome;

    const rootOutcome = await tryLevel2List("", false);
    if (rootOutcome) return rootOutcome;

    // Level 3: GitHub Releases latest assets + gh-pages / dist branches
    const releaseCandidates: Array<{ url: string; score: number; name: string }> = [];
    try {
      const assets = await deps.githubApi.getLatestReleaseAssets(repo);
      for (const asset of assets) {
        if (
          asset.size > 0 &&
          asset.size <= config.limits.maxSubscriptionBytes &&
          ensureValidSubscriptionFileName(asset.name) &&
          !isUrlBlacklisted(asset.browserDownloadUrl, config)
        ) {
          releaseCandidates.push({
            url: asset.browserDownloadUrl,
            score: scoreSubscriptionCandidatePath(asset.name, true),
            name: asset.name
          });
        }
      }
    } catch (err) {
      if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
        rateLimitedFallback = true;
        warnings.push(`GITHUB_RELEASES_RATE_LIMITED:${repo}`);
      }
    }

    releaseCandidates.sort((a, b) =>
      a.score !== b.score ? a.score - b.score : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );

    const level3Urls = [
      ...releaseCandidates.slice(0, 2).map((c) => c.url),
      `https://raw.githubusercontent.com/${repo}/gh-pages/gkd.json5`,
      `https://raw.githubusercontent.com/${repo}/gh-pages/dist/gkd.json5`,
      `https://raw.githubusercontent.com/${repo}/dist/gkd.json5`
    ];

    for (const url of level3Urls) {
      if (isUrlBlacklisted(url, config)) continue;
      try {
        const res = await fetchAndNormalizeSub(url);
        if (res.status === 200) {
          return {
            kind: "fetched",
            candidate,
            resolvedUrl: res.finalUrl,
            mirrorUrls: mergeUniqueMirrors(res.finalUrl, [candidate.mirrorUrls]),
            locateLevel: 3,
            defaultBranch,
            rawBytes: res.rawBytes,
            rawFileSha256: res.rawFileSha256,
            normalized: res.normalized,
            ...(res.etag ? { etag: res.etag } : {}),
            ...(res.lastModified ? { lastModified: res.lastModified } : {}),
            ...(repoMetaEtag ? { repoMetaEtag } : {}),
            ...(repoMeta ? { repoMeta } : {}),
            federation: {
              hasFeedMeta: false,
              hop: 0,
              upstreams: [],
              cycleWarning: false
            },
            sourceKind: "original",
            hasValidLocalCache,
            warnings,
            rateLimitedFallback
          };
        }
      } catch {
        // try next Level 3 candidate
      }
    }

    // Level 4: README.md / readme.md link extraction
    let readmeText: string | null = null;
    for (const readmeName of ["README.md", "readme.md"]) {
      const readmeUrl = `https://raw.githubusercontent.com/${repo}/${defaultBranch}/${readmeName}`;
      try {
        const res = await ssrfFetch(readmeUrl, config.limits.maxDocBytes);
        if (res.status === 200) {
          readmeText = new TextDecoder("utf-8").decode(res.body);
          break;
        }
      } catch {
        // try lowercase readme.md
      }
    }

    if (readmeText !== null) {
      const topLinks = extractReadmeCandidateLinks(readmeText, config);
      let winner: {
        readonly finalUrl: string;
        readonly rawBytes: Uint8Array;
        readonly rawFileSha256: Sha256Hex;
        readonly normalized: NormalizedSubscriptionSummary;
        readonly etag?: string;
        readonly lastModified?: string;
      } | null = null;
      const identicalMirrors: string[] = [];

      for (const link of topLinks) {
        try {
          const res = await fetchAndNormalizeSub(link);
          if (res.status === 200) {
            if (!winner) {
              winner = res;
            } else if (res.rawFileSha256 === winner.rawFileSha256) {
              identicalMirrors.push(res.finalUrl);
            }
          }
        } catch {
          // ignore failing link
        }
      }

      if (winner) {
        return {
          kind: "fetched",
          candidate,
          resolvedUrl: winner.finalUrl,
          mirrorUrls: mergeUniqueMirrors(winner.finalUrl, [identicalMirrors, candidate.mirrorUrls]),
          locateLevel: 4,
          defaultBranch,
          rawBytes: winner.rawBytes,
          rawFileSha256: winner.rawFileSha256,
          normalized: winner.normalized,
          ...(winner.etag ? { etag: winner.etag } : {}),
          ...(winner.lastModified ? { lastModified: winner.lastModified } : {}),
          ...(repoMetaEtag ? { repoMetaEtag } : {}),
          ...(repoMeta ? { repoMeta } : {}),
          federation: {
            hasFeedMeta: false,
            hop: 0,
            upstreams: [],
            cycleWarning: false
          },
          sourceKind: "original",
          hasValidLocalCache,
          warnings,
          rateLimitedFallback
        };
      }
    }

    throw new IsolatedError(
      ErrorCode.ERR_LOCATE_FAILED,
      `Exhausted Levels 1-4 without finding a valid GKD subscription in ${repo}`,
      candidate.sourceId
    );
  } catch (err) {
    const isolated =
      err instanceof IsolatedError
        ? err
        : new IsolatedError(
            ErrorCode.ERR_LOCATE_FAILED,
            err instanceof Error ? err.message : String(err),
            candidate.sourceId,
            err
          );

    const status = extractHttpStatusFromError(isolated);
    const terminalDead =
      isolated.code === ErrorCode.ERR_REPO_ARCHIVED ||
      isolated.code === ErrorCode.ERR_REPO_DISABLED ||
      status === 410;

    return {
      kind: "failed",
      candidate,
      error: isolated,
      terminalDead,
      hasValidLocalCache,
      cachedBlobBytes,
      cachedFingerprintIndex,
      ...(repoMetaEtag ? { repoMetaEtag } : {}),
      ...(repoMeta ? { repoMeta } : {}),
      warnings,
      rateLimitedFallback
    };
  }
}
