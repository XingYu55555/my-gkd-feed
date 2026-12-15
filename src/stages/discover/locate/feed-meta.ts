import {
  type DiscoverConfig,
  ErrorCode,
  type FeedMetaRead,
  FeedMetaReadSchema,
  IsolatedError,
  type RepoSlug
} from "../../../contracts/index.js";
import { parseSafeJson5 } from "../../../domain/index.js";
import {
  canonicalizeHttpsUrl,
  extractHttpStatusFromError,
  isSelfTarget,
  isUrlBlacklisted
} from "../utils.js";

export type FeedMetaProbeResult =
  | { readonly status: "not_found" }
  | { readonly status: "skipped_self"; readonly meta: FeedMetaRead }
  | { readonly status: "skipped_max_hop"; readonly meta: FeedMetaRead }
  | {
      readonly status: "ok";
      readonly meta: FeedMetaRead;
      readonly targetUrl: string;
      readonly cycleWarning: boolean;
    };

export async function probeFeedMeta(params: {
  readonly repo: RepoSlug;
  readonly branch: string;
  readonly config: DiscoverConfig;
  readonly fetchFn: (url: string, maxBytes: number) => Promise<Uint8Array>;
  readonly selfIdentity: {
    readonly resolvedRepo: string;
    readonly isOfflineIdentity: boolean;
    readonly resolvedNodeId: string;
  };
}): Promise<FeedMetaProbeResult> {
  const { repo, branch, config, fetchFn, selfIdentity } = params;
  const metaUrl = `https://raw.githubusercontent.com/${repo}/${branch}/feed.meta.json`;

  let bodyBytes: Uint8Array;
  try {
    bodyBytes = await fetchFn(metaUrl, config.limits.maxMetaBytes);
  } catch (err) {
    const status = extractHttpStatusFromError(err);
    if (status === 404) {
      return { status: "not_found" };
    }
    throw err;
  }

  const rawText = new TextDecoder("utf-8").decode(bodyBytes);
  let parsedObj: unknown;
  try {
    parsedObj = parseSafeJson5<unknown>(rawText, config.limits.maxJsonDepth);
  } catch (err) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_FEED_META,
      `Invalid JSON5 in feed.meta.json for ${repo}: ${err instanceof Error ? err.message : String(err)}`,
      undefined,
      err
    );
  }

  const validated = FeedMetaReadSchema.safeParse(parsedObj);
  if (!validated.success) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_FEED_META,
      `Invalid feed.meta.json schema for ${repo}: ${validated.error.issues.map((i) => i.message).join("; ")}`
    );
  }

  const meta = validated.data;

  if (
    isSelfTarget(
      {
        nodeId: meta.nodeId,
        ...(meta.feedUrl ? { url: meta.feedUrl } : {})
      },
      config,
      selfIdentity
    )
  ) {
    return { status: "skipped_self", meta };
  }

  if (meta.kind === "aggregator" && meta.hop > config.limits.maxAggregatorHop) {
    return { status: "skipped_max_hop", meta };
  }

  const upstreams = meta.upstreams ?? [];
  const cycleWarning = upstreams.some((u) =>
    isSelfTarget({ repo: u, url: u, nodeId: u }, config, selfIdentity)
  );

  let targetUrl: string;
  if (meta.artifactPath !== undefined) {
    // Strict same-repo artifactPath takes absolute priority over external feedUrl
    targetUrl = `https://raw.githubusercontent.com/${repo}/${branch}/${meta.artifactPath}`;
  } else if (meta.feedUrl !== undefined) {
    const canonical = canonicalizeHttpsUrl(meta.feedUrl);
    if (!canonical) {
      throw new IsolatedError(
        ErrorCode.ERR_INVALID_FEED_META,
        `Invalid feedUrl in feed.meta.json for ${repo}`
      );
    }
    if (isUrlBlacklisted(canonical, config)) {
      throw new IsolatedError(
        ErrorCode.BLOCKED_BLACKLIST,
        `feedUrl in feed.meta.json is blacklisted: ${canonical}`
      );
    }
    targetUrl = canonical;
  } else {
    targetUrl = `https://raw.githubusercontent.com/${repo}/${branch}/dist/gkd.json5`;
  }

  return {
    status: "ok",
    meta,
    targetUrl,
    cycleWarning
  };
}
