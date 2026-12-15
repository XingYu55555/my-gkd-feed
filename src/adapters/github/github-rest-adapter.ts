import { Agent, type Dispatcher, request } from "undici";
import {
  ErrorCode,
  type GitHubApiPort,
  type GitHubContentItem,
  type GitHubRateLimitInfo,
  type GitHubReleaseAsset,
  type GitHubRepoMetaResult,
  type GitHubSearchRepoItem,
  IsolatedError,
  type LoggerPort,
  type RepoSlug
} from "../../contracts/index.js";

export interface GitHubRestAdapterOptions {
  readonly token?: string;
  readonly apiBaseUrl?: string;
  readonly userAgent?: string;
  readonly timeoutMs?: number;
  readonly logger?: LoggerPort;
  readonly dispatcher?: Dispatcher;
}

const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

function getSingleHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const val = headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val) && typeof val[0] === "string") return val[0];
  return undefined;
}

export class GitHubRestAdapter implements GitHubApiPort {
  private readonly token: string | undefined;
  private readonly apiBaseUrl: string;
  private readonly apiBaseOrigin: string;
  private readonly apiBaseHost: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly logger: LoggerPort | undefined;
  private readonly dispatcher: Dispatcher;
  private readonly ownsDispatcher: boolean;
  private rateLimit: GitHubRateLimitInfo | null = null;

  constructor(options: GitHubRestAdapterOptions = {}) {
    const trimmedToken = options.token?.trim();
    this.token = trimmedToken && trimmedToken.length > 0 ? trimmedToken : undefined;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    const parsedBase = new URL(this.apiBaseUrl);
    this.apiBaseOrigin = parsedBase.origin;
    this.apiBaseHost = parsedBase.hostname.toLowerCase();
    this.userAgent = options.userAgent ?? "gkd-personal-feed-pipeline/0.1.0";
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.logger = options.logger;

    if (options.dispatcher) {
      this.dispatcher = options.dispatcher;
      this.ownsDispatcher = false;
    } else {
      this.dispatcher = new Agent();
      this.ownsDispatcher = true;
    }
  }

  async close(): Promise<void> {
    if (this.ownsDispatcher) {
      await this.dispatcher.close();
    }
  }

  hasToken(): boolean {
    return this.token !== undefined;
  }

  getRateLimit(): GitHubRateLimitInfo | null {
    return this.rateLimit;
  }

  private isAllowedTokenTarget(url: string): boolean {
    if (!this.token) return false;
    try {
      const parsed = new URL(url);
      if (parsed.origin !== this.apiBaseOrigin) return false;
      // In default production mode, strictly restrict token to api.github.com
      if (this.apiBaseUrl === "https://api.github.com") {
        return parsed.hostname.toLowerCase() === "api.github.com";
      }
      return parsed.hostname.toLowerCase() === this.apiBaseHost;
    } catch {
      return false;
    }
  }

  private updateRateLimit(headers: Record<string, string | string[] | undefined>): void {
    const remainingRaw = getSingleHeader(headers, "x-ratelimit-remaining");
    const resetRaw = getSingleHeader(headers, "x-ratelimit-reset");
    if (remainingRaw === undefined && resetRaw === undefined) return;

    const remaining =
      remainingRaw !== undefined
        ? Number.parseInt(remainingRaw, 10)
        : (this.rateLimit?.remaining ?? 0);
    const resetAtEpochSec =
      resetRaw !== undefined
        ? Number.parseInt(resetRaw, 10)
        : (this.rateLimit?.resetAtEpochSec ?? 0);

    if (Number.isFinite(remaining) && Number.isFinite(resetAtEpochSec)) {
      this.rateLimit = { remaining, resetAtEpochSec };
    }
  }

  private async requestApi(
    pathAndQuery: string,
    extraHeaders: Record<string, string> = {}
  ): Promise<{
    statusCode: number;
    headers: Record<string, string | string[] | undefined>;
    bodyText: string;
  }> {
    let currentUrl = `${this.apiBaseUrl}${pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`}`;

    for (let hop = 0; hop <= 2; hop += 1) {
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": this.userAgent,
        "accept-encoding": "identity",
        ...extraHeaders
      };

      if (this.token && this.isAllowedTokenTarget(currentUrl)) {
        headers.authorization = `Bearer ${this.token}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let res: Awaited<ReturnType<typeof request>>;
      try {
        res = await request(currentUrl, {
          method: "GET",
          dispatcher: this.dispatcher,
          headers,
          signal: controller.signal,
          headersTimeout: this.timeoutMs,
          bodyTimeout: this.timeoutMs
        });
      } catch (err) {
        clearTimeout(timer);
        if (controller.signal.aborted) {
          throw new IsolatedError(
            ErrorCode.ERR_TIMEOUT,
            `GitHub API request timed out after ${this.timeoutMs}ms`,
            undefined,
            err
          );
        }
        throw new IsolatedError(
          ErrorCode.ERR_HTTP_STATUS,
          `GitHub API request failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          err
        );
      }

      const respHeaders = res.headers as Record<string, string | string[] | undefined>;
      this.updateRateLimit(respHeaders);

      if (REDIRECT_STATUSES.has(res.statusCode)) {
        res.body.destroy();
        clearTimeout(timer);
        const location = getSingleHeader(respHeaders, "location");
        if (!location || hop >= 2) {
          throw new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `GitHub API redirect failed with status ${res.statusCode}`
          );
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }

      if (res.statusCode === 304) {
        res.body.destroy();
        clearTimeout(timer);
        return { statusCode: 304, headers: respHeaders, bodyText: "" };
      }

      let bodyText = "";
      try {
        bodyText = await res.body.text();
      } finally {
        clearTimeout(timer);
      }

      if (res.statusCode === 403 || res.statusCode === 429) {
        this.logger?.warn(`GitHub API rate limit/forbidden HTTP ${res.statusCode}`, {
          remaining: this.rateLimit?.remaining
        });
        throw new IsolatedError(
          ErrorCode.ERR_RATE_LIMITED,
          `GitHub API rate limited (HTTP ${res.statusCode})`
        );
      }

      return { statusCode: res.statusCode, headers: respHeaders, bodyText };
    }

    throw new IsolatedError(ErrorCode.ERR_TOO_MANY_REDIRECTS, "GitHub API exceeded redirect limit");
  }

  async searchRepositories(params: {
    query: string;
    sort: "updated" | "stars";
    perPage: number;
  }): Promise<GitHubSearchRepoItem[]> {
    const perPage = Math.max(1, Math.min(100, Math.floor(params.perPage)));
    const q = encodeURIComponent(params.query);
    const resp = await this.requestApi(
      `/search/repositories?q=${q}&sort=${params.sort}&order=desc&per_page=${perPage}`
    );

    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub searchRepositories failed with HTTP ${resp.statusCode}`
      );
    }

    const parsed = JSON.parse(resp.bodyText) as { items?: Array<Record<string, unknown>> };
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    return items
      .filter((item) => typeof item.full_name === "string")
      .map((item) => ({
        fullName: String(item.full_name),
        archived: Boolean(item.archived),
        disabled: Boolean(item.disabled),
        defaultBranch:
          typeof item.default_branch === "string" && item.default_branch.length > 0
            ? item.default_branch
            : "main",
        stars: typeof item.stargazers_count === "number" ? item.stargazers_count : 0,
        size: typeof item.size === "number" ? item.size : 0,
        ...(typeof item.pushed_at === "string" ? { pushedAt: item.pushed_at } : {})
      }));
  }

  async getRepoMeta(repo: RepoSlug, etag?: string): Promise<GitHubRepoMetaResult> {
    const extraHeaders: Record<string, string> = {};
    if (etag) {
      extraHeaders["if-none-match"] = etag;
    }

    const resp = await this.requestApi(`/repos/${repo}`, extraHeaders);
    const respEtag = getSingleHeader(resp.headers, "etag");

    if (resp.statusCode === 304) {
      return {
        notModified: true,
        ...(respEtag !== undefined ? { etag: respEtag } : etag !== undefined ? { etag } : {})
      };
    }

    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub getRepoMeta(${repo}) failed with HTTP ${resp.statusCode}`
      );
    }

    const data = JSON.parse(resp.bodyText) as Record<string, unknown>;
    return {
      notModified: false,
      meta: {
        fullName: typeof data.full_name === "string" ? data.full_name : repo,
        archived: Boolean(data.archived),
        disabled: Boolean(data.disabled),
        defaultBranch:
          typeof data.default_branch === "string" && data.default_branch.length > 0
            ? data.default_branch
            : "main",
        stars: typeof data.stargazers_count === "number" ? data.stargazers_count : 0,
        size: typeof data.size === "number" ? data.size : 0,
        ...(typeof data.pushed_at === "string" ? { pushedAt: data.pushed_at } : {}),
        ...(respEtag !== undefined ? { etag: respEtag } : {})
      }
    };
  }

  async listContents(repo: RepoSlug, dirPath: string): Promise<GitHubContentItem[]> {
    const cleaned = dirPath.replace(/^\/+|\/+$/g, "");
    const encodedPath = cleaned
      .split("/")
      .filter((s) => s.length > 0)
      .map((s) => encodeURIComponent(s))
      .join("/");
    const endpoint =
      encodedPath.length > 0 ? `/repos/${repo}/contents/${encodedPath}` : `/repos/${repo}/contents`;

    const resp = await this.requestApi(endpoint);
    if (resp.statusCode === 404) {
      return [];
    }
    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub listContents(${repo}, ${dirPath}) failed with HTTP ${resp.statusCode}`
      );
    }

    const parsed = JSON.parse(resp.bodyText) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    const results: GitHubContentItem[] = [];
    for (const rawItem of parsed) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const type = item.type;
      if (type !== "file" && type !== "dir" && type !== "symlink" && type !== "submodule") {
        continue;
      }
      if (typeof item.name !== "string" || typeof item.path !== "string") continue;
      results.push({
        name: item.name,
        path: item.path,
        type,
        size: typeof item.size === "number" ? item.size : 0,
        downloadUrl: typeof item.download_url === "string" ? item.download_url : null
      });
    }
    return results;
  }

  async getLatestReleaseAssets(repo: RepoSlug): Promise<GitHubReleaseAsset[]> {
    const resp = await this.requestApi(`/repos/${repo}/releases/latest`);
    if (resp.statusCode === 404) {
      return [];
    }
    if (resp.statusCode !== 200) {
      throw new IsolatedError(
        ErrorCode.ERR_HTTP_STATUS,
        `GitHub getLatestReleaseAssets(${repo}) failed with HTTP ${resp.statusCode}`
      );
    }

    const parsed = JSON.parse(resp.bodyText) as { assets?: Array<Record<string, unknown>> };
    const assets = Array.isArray(parsed.assets) ? parsed.assets : [];
    const results: GitHubReleaseAsset[] = [];
    for (const asset of assets) {
      if (typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") {
        continue;
      }
      results.push({
        name: asset.name,
        size: typeof asset.size === "number" ? asset.size : 0,
        browserDownloadUrl: asset.browser_download_url
      });
    }
    return results;
  }
}
