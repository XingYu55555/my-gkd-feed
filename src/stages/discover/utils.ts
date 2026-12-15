import {
  type DiscoverConfig,
  ErrorCode,
  IsolatedError,
  type RepoSlug,
  RepoSlugSchema,
  type SourceId,
  SourceIdSchema,
  StrictHttpsUrlSchema
} from "../../contracts/index.js";
import { sha256Hex } from "../../domain/index.js";

const REPO_SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const JSDELIVR_HOSTS = new Set([
  "cdn.jsdelivr.net",
  "fastly.jsdelivr.net",
  "gcore.jsdelivr.net",
  "testingcf.jsdelivr.net"
]);

const KNOWN_PROXY_HOSTS = new Set([
  "ghfast.top",
  "gh-proxy.com",
  "ghproxy.net",
  "mirror.ghproxy.com",
  "ghproxy.com"
]);

export function canonicalizeHttpsUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const parsedCheck = StrictHttpsUrlSchema.safeParse(trimmed);
  if (!parsedCheck.success) {
    return null;
  }
  try {
    return new URL(parsedCheck.data).toString();
  } catch {
    return null;
  }
}

export function makeRepoSourceId(repo: RepoSlug): SourceId {
  return SourceIdSchema.parse(`gh:${repo}`);
}

export function makeUrlSourceId(canonicalUrl: string): SourceId {
  const hash = sha256Hex(canonicalUrl).slice(0, 16);
  return SourceIdSchema.parse(`url:${hash}`);
}

export function inferRepoSlugFromUrl(rawUrl: string, depth = 0): RepoSlug | undefined {
  if (depth > 2) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);

  if ((host === "raw.githubusercontent.com" || host === "github.com") && segments.length >= 2) {
    const candidate = `${segments[0]}/${segments[1]}`.toLowerCase();
    if (REPO_SLUG_RE.test(candidate)) {
      return RepoSlugSchema.parse(candidate);
    }
  }

  if (JSDELIVR_HOSTS.has(host) && segments[0] === "gh" && segments.length >= 3) {
    const owner = segments[1] ?? "";
    const repoPart = segments[2] ?? "";
    const atIdx = repoPart.indexOf("@");
    const repo = atIdx === -1 ? repoPart : repoPart.slice(0, atIdx);
    const candidate = `${owner}/${repo}`.toLowerCase();
    if (REPO_SLUG_RE.test(candidate)) {
      return RepoSlugSchema.parse(candidate);
    }
  }

  const pathNoSlash = parsed.pathname.replace(/^\/+/, "");
  if (pathNoSlash.startsWith("https://") || pathNoSlash.startsWith("http://")) {
    return inferRepoSlugFromUrl(pathNoSlash, depth + 1);
  }

  return undefined;
}

export interface CanonicalRepoPathInfo {
  readonly key: string;
  readonly repo?: RepoSlug;
}

function normalizeGitRef(refTokens: string[]): { ref: string; pathTokens: string[] } | null {
  if (refTokens.length < 2) return null;
  if (
    refTokens[0] === "refs" &&
    (refTokens[1] === "heads" || refTokens[1] === "tags") &&
    refTokens.length >= 4
  ) {
    return {
      ref: (refTokens[2] ?? "").toLowerCase(),
      pathTokens: refTokens.slice(3)
    };
  }
  return {
    ref: (refTokens[0] ?? "").toLowerCase(),
    pathTokens: refTokens.slice(1)
  };
}

export function extractCanonicalRepoPath(rawUrl: string, depth = 0): CanonicalRepoPathInfo | null {
  if (depth > 2) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);

  if (host === "raw.githubusercontent.com" && segments.length >= 4) {
    const slugRaw = `${segments[0]}/${segments[1]}`.toLowerCase();
    if (!REPO_SLUG_RE.test(slugRaw)) return null;
    const refParsed = normalizeGitRef(segments.slice(2));
    if (!refParsed || refParsed.pathTokens.length === 0) return null;
    const pathPart = refParsed.pathTokens.join("/").toLowerCase();
    return {
      key: `${slugRaw}@${refParsed.ref}:${pathPart}`,
      repo: RepoSlugSchema.parse(slugRaw)
    };
  }

  if (
    host === "github.com" &&
    segments.length >= 5 &&
    (segments[2] === "raw" || segments[2] === "blob")
  ) {
    const slugRaw = `${segments[0]}/${segments[1]}`.toLowerCase();
    if (!REPO_SLUG_RE.test(slugRaw)) return null;
    const refParsed = normalizeGitRef(segments.slice(3));
    if (!refParsed || refParsed.pathTokens.length === 0) return null;
    const pathPart = refParsed.pathTokens.join("/").toLowerCase();
    return {
      key: `${slugRaw}@${refParsed.ref}:${pathPart}`,
      repo: RepoSlugSchema.parse(slugRaw)
    };
  }

  if (JSDELIVR_HOSTS.has(host) && segments[0] === "gh" && segments.length >= 4) {
    const owner = (segments[1] ?? "").toLowerCase();
    const repoWithRef = segments[2] ?? "";
    const atIdx = repoWithRef.indexOf("@");
    const repoName = (atIdx === -1 ? repoWithRef : repoWithRef.slice(0, atIdx)).toLowerCase();
    const ref = (atIdx === -1 ? "" : repoWithRef.slice(atIdx + 1)).toLowerCase();
    const slugRaw = `${owner}/${repoName}`;
    if (!REPO_SLUG_RE.test(slugRaw)) return null;
    const pathPart = segments.slice(3).join("/").toLowerCase();
    if (pathPart.length === 0) return null;
    return {
      key: `${slugRaw}@${ref}:${pathPart}`,
      repo: RepoSlugSchema.parse(slugRaw)
    };
  }

  const pathNoSlash = parsed.pathname.replace(/^\/+/, "");
  if (pathNoSlash.startsWith("https://") || pathNoSlash.startsWith("http://")) {
    return extractCanonicalRepoPath(pathNoSlash, depth + 1);
  }

  return null;
}

export function isKnownMirrorHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === "raw.githubusercontent.com" ||
    host === "github.com" ||
    host === "registry.npmmirror.com" ||
    JSDELIVR_HOSTS.has(host) ||
    KNOWN_PROXY_HOSTS.has(host)
  ) {
    return true;
  }
  if (
    host.endsWith(".github.io") ||
    host.endsWith(".pages.dev") ||
    host.endsWith(".jsdelivr.net") ||
    host.includes("ghproxy")
  ) {
    return true;
  }
  return false;
}

export function getUrlDomainPriorityRank(rawUrl: string): number {
  let host = "";
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return 99;
  }
  if (host === "raw.githubusercontent.com") return 0;
  if (host.endsWith(".pages.dev") || host.endsWith(".github.io")) return 1;
  if (JSDELIVR_HOSTS.has(host) || host.endsWith(".jsdelivr.net")) return 2;
  if (host === "registry.npmmirror.com") return 3;
  return 4;
}

export function isRepoBlacklisted(repo: RepoSlug, config: DiscoverConfig): boolean {
  return config.blacklist.repos.some((r) => r === repo);
}

export function isUrlBlacklisted(rawUrl: string, config: DiscoverConfig): boolean {
  const canonical = canonicalizeHttpsUrl(rawUrl) ?? rawUrl;
  const lower = canonical.toLowerCase();
  for (const prefix of config.blacklist.urlPrefixes) {
    const p = prefix.trim().toLowerCase();
    if (p.length > 0 && lower.startsWith(p)) {
      return true;
    }
  }
  const inferred = inferRepoSlugFromUrl(canonical);
  if (inferred && isRepoBlacklisted(inferred, config)) {
    return true;
  }
  return false;
}

export function isSelfTarget(
  candidate: { readonly repo?: string; readonly url?: string; readonly nodeId?: string },
  config: DiscoverConfig,
  selfIdentity: {
    readonly resolvedRepo: string;
    readonly isOfflineIdentity: boolean;
    readonly resolvedNodeId: string;
  }
): boolean {
  const selfRepo = config.self.repo.trim().toLowerCase();
  const effectiveSelfRepo =
    selfRepo.length > 0
      ? selfRepo
      : !selfIdentity.isOfflineIdentity
        ? selfIdentity.resolvedRepo
        : "";

  if (
    candidate.repo &&
    effectiveSelfRepo.length > 0 &&
    candidate.repo.toLowerCase() === effectiveSelfRepo
  ) {
    return true;
  }

  const selfFeedUrl = config.self.feedUrl ? canonicalizeHttpsUrl(config.self.feedUrl) : null;
  if (candidate.url && selfFeedUrl) {
    const candUrl = canonicalizeHttpsUrl(candidate.url);
    if (candUrl && candUrl.toLowerCase() === selfFeedUrl.toLowerCase()) {
      return true;
    }
  }

  const selfNodeId = config.self.nodeId?.trim() || selfIdentity.resolvedNodeId;
  if (candidate.nodeId && selfNodeId && candidate.nodeId.trim() === selfNodeId) {
    return true;
  }

  return false;
}

export function extractHttpStatusFromError(err: unknown): number | undefined {
  if (!(err instanceof IsolatedError)) return undefined;
  const match = /\bHTTP (\d{3})\b/.exec(err.message);
  if (match?.[1]) {
    const code = Number.parseInt(match[1], 10);
    return Number.isFinite(code) ? code : undefined;
  }
  return undefined;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item === undefined) return;
      try {
        const value = await worker(item, idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export function ensureValidSubscriptionFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower.startsWith(".")) return false;
  if (!(lower.endsWith(".json5") || lower.endsWith(".json"))) return false;
  if (/\.version\.json5?$/i.test(lower)) return false;
  if (
    lower === "package.json" ||
    lower === "package-lock.json" ||
    lower === "tsconfig.json" ||
    lower === "jsconfig.json" ||
    lower === "feed.meta.json"
  ) {
    return false;
  }
  return true;
}

export function scoreSubscriptionCandidatePath(fileName: string, inDistDir: boolean): number {
  const lower = fileName.toLowerCase();
  const isJson5 = lower.endsWith(".json5");
  const hasGkd = lower.includes("gkd");

  if (inDistDir) {
    if (lower === "gkd.json5") return 1;
    if (isJson5 && hasGkd) return 2;
    if (isJson5) return 3;
    if (hasGkd) return 7;
    return 8;
  }
  if (lower === "gkd.json5") return 4;
  if (isJson5 && hasGkd) return 5;
  if (isJson5) return 6;
  if (hasGkd) return 7;
  return 8;
}

export function assertNoErrorThrown(err: unknown): never {
  if (err instanceof Error) throw err;
  throw new IsolatedError(ErrorCode.ERR_LOCATE_FAILED, String(err));
}
