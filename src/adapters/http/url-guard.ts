import net from "node:net";
import { ErrorCode, IsolatedError, type SsrfHttpRequestOptions } from "../../contracts/index.js";
import { isBlockedIp } from "./ip-guard.js";

const SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const JSDELIVR_HOSTS = new Set([
  "cdn.jsdelivr.net",
  "fastly.jsdelivr.net",
  "gcore.jsdelivr.net",
  "testingcf.jsdelivr.net"
]);

export function inferRepoSlugFromUrl(rawUrl: string, depth = 0): string | undefined {
  if (depth > 2) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split("/").filter((s) => s.length > 0);

  if (host === "raw.githubusercontent.com" && segments.length >= 2) {
    const slug = `${segments[0]}/${segments[1]}`.toLowerCase();
    return SLUG_RE.test(slug) ? slug : undefined;
  }

  if (host === "github.com" && segments.length >= 2) {
    const slug = `${segments[0]}/${segments[1]}`.toLowerCase();
    return SLUG_RE.test(slug) ? slug : undefined;
  }

  if (JSDELIVR_HOSTS.has(host) && segments[0] === "gh" && segments.length >= 3) {
    const owner = segments[1] ?? "";
    const repoWithRef = segments[2] ?? "";
    const atIdx = repoWithRef.indexOf("@");
    const repo = atIdx === -1 ? repoWithRef : repoWithRef.slice(0, atIdx);
    const slug = `${owner}/${repo}`.toLowerCase();
    return SLUG_RE.test(slug) ? slug : undefined;
  }

  // Raw proxy pattern: https://proxy.example/https://raw.githubusercontent.com/owner/repo/...
  const pathNoSlash = parsed.pathname.replace(/^\/+/, "");
  if (pathNoSlash.startsWith("https://") || pathNoSlash.startsWith("http://")) {
    return inferRepoSlugFromUrl(pathNoSlash, depth + 1);
  }

  return undefined;
}

export function validateSsrfRequestUrl(rawUrl: string, options: SsrfHttpRequestOptions): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new IsolatedError(
      ErrorCode.ERR_SSRF_BLOCKED,
      `Invalid URL blocked by SSRF guard: ${rawUrl}`
    );
  }

  if (parsed.protocol !== "https:") {
    throw new IsolatedError(
      ErrorCode.ERR_SSRF_BLOCKED,
      `Blocked non-HTTPS protocol '${parsed.protocol}' for ${parsed.toString()}`
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new IsolatedError(
      ErrorCode.ERR_SSRF_BLOCKED,
      `Blocked URL containing userinfo credentials: ${parsed.origin}${parsed.pathname}`
    );
  }

  if (parsed.port !== "" && parsed.port !== "443") {
    throw new IsolatedError(
      ErrorCode.ERR_SSRF_BLOCKED,
      `Blocked non-443 port ':${parsed.port}' for ${parsed.toString()}`
    );
  }

  if (parsed.hostname.length === 0) {
    throw new IsolatedError(ErrorCode.ERR_SSRF_BLOCKED, `Blocked URL with empty hostname`);
  }

  const hostWithoutBrackets = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(hostWithoutBrackets) !== 0 && isBlockedIp(hostWithoutBrackets)) {
    throw new IsolatedError(
      ErrorCode.ERR_SSRF_BLOCKED,
      `Blocked private/reserved bare IP literal '${hostWithoutBrackets}'`
    );
  }

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const lowerHost = parsed.hostname.toLowerCase();
    const allowed = options.allowedHosts.some((h) => h.trim().toLowerCase() === lowerHost);
    if (!allowed) {
      throw new IsolatedError(
        ErrorCode.ERR_SSRF_BLOCKED,
        `Host '${parsed.hostname}' is not in allowedHosts`
      );
    }
  }

  const canonicalUrl = parsed.toString();
  const lowerCanonical = canonicalUrl.toLowerCase();
  if (options.blacklistUrlPrefixes) {
    for (const prefix of options.blacklistUrlPrefixes) {
      const normalizedPrefix = prefix.trim().toLowerCase();
      if (normalizedPrefix.length > 0 && lowerCanonical.startsWith(normalizedPrefix)) {
        throw new IsolatedError(
          ErrorCode.BLOCKED_BLACKLIST,
          `URL matched blacklist prefix '${prefix}': ${canonicalUrl}`
        );
      }
    }
  }

  if (options.blacklistRepos && options.blacklistRepos.length > 0) {
    const inferredRepo = inferRepoSlugFromUrl(canonicalUrl);
    if (inferredRepo && options.blacklistRepos.some((r) => r.toLowerCase() === inferredRepo)) {
      throw new IsolatedError(
        ErrorCode.BLOCKED_BLACKLIST,
        `URL belongs to blacklisted repository '${inferredRepo}': ${canonicalUrl}`
      );
    }
  }

  return parsed;
}
