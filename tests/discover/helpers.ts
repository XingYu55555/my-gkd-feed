import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DiskBlobStoreAdapter,
  DiskDiscoverStateStoreAdapter,
  writeFileAtomic
} from "../../src/adapters/storage/index.js";
import type {
  ClockPort,
  DiscoverConfig,
  DiscoverDeps,
  EnvPort,
  GitHubApiPort,
  GitHubContentItem,
  GitHubRateLimitInfo,
  GitHubReleaseAsset,
  GitHubRepoMetaResult,
  GitHubSearchRepoItem,
  GitIdentityPort,
  LoggerPort,
  RepoSlug,
  SsrfHttpPort,
  SsrfHttpRequestOptions,
  SsrfHttpResponse
} from "../../src/contracts/index.js";
import { ErrorCode, IsoDateTimeSchema, IsolatedError } from "../../src/contracts/index.js";

export function makeDefaultDiscoverConfig(overrides: Partial<DiscoverConfig> = {}): DiscoverConfig {
  const base: DiscoverConfig = {
    schemaVersion: 1,
    self: { repo: "self-user/my-gkd-feed" },
    pinned: [],
    seeds: [],
    discover: {
      enabled: false,
      mode: "auto",
      topN: 20,
      maxProbeCandidates: 40,
      queries: {
        federatedTopic: {
          query: "topic:gkd-personal-feed archived:false",
          sort: "updated",
          quotaRatio: 0.3
        },
        subscriptionTopic: {
          query: "topic:gkd-subscription archived:false",
          sort: "stars",
          quotaRatio: 0.4
        },
        keywordQuery: { query: "gkd.json5 archived:false", sort: "updated", quotaRatio: 0.3 }
      },
      excludeRepos: []
    },
    approvedDiscovered: [],
    blacklist: { repos: [], urlPrefixes: [] },
    limits: {
      maxSubscriptionBytes: 20 * 1024 * 1024,
      maxMetaBytes: 256 * 1024,
      maxDocBytes: 1024 * 1024,
      maxJsonDepth: 32,
      ttfbTimeoutMs: 5000,
      idleTimeoutMs: 5000,
      totalTimeoutMs: 15_000,
      maxConcurrency: 5,
      maxRedirects: 3,
      maxEntriesPerSeed: 100,
      maxAggregatorHop: 1,
      maxConsecutiveFailures: 3
    }
  };
  return {
    ...base,
    ...overrides,
    self: { ...base.self, ...(overrides.self ?? {}) },
    discover: { ...base.discover, ...(overrides.discover ?? {}) },
    blacklist: { ...base.blacklist, ...(overrides.blacklist ?? {}) },
    limits: { ...base.limits, ...(overrides.limits ?? {}) }
  };
}

export function makeNeutralSubJson5(params: {
  id?: number;
  name?: string;
  version?: number;
  author?: string;
  apps?: Array<{
    id: string;
    name?: string;
    groups: Array<Record<string, unknown>>;
  }>;
  globalGroups?: Array<Record<string, unknown>>;
}): string {
  return JSON.stringify({
    id: params.id ?? 1001,
    name: params.name ?? "Example Sub",
    version: params.version ?? 1,
    ...(params.author ? { author: params.author } : {}),
    ...(params.apps ? { apps: params.apps } : {}),
    ...(params.globalGroups ? { globalGroups: params.globalGroups } : {})
  });
}

export class MutableClock implements ClockPort {
  private current: Date;
  constructor(iso = "2026-12-12T10:00:00.000Z") {
    this.current = new Date(iso);
  }
  setIso(iso: string): void {
    this.current = new Date(iso);
  }
  now(): Date {
    return new Date(this.current.getTime());
  }
  nowIso() {
    return IsoDateTimeSchema.parse(this.current.toISOString());
  }
}

export const silentLogger: LoggerPort = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

export const emptyEnv: EnvPort = {
  get() {
    return undefined;
  }
};

export const dummyGitIdentity: GitIdentityPort = {
  async getOriginRemoteUrl() {
    return null;
  },
  async getCurrentBranch() {
    return "main";
  }
};

export type RouteHandler = (
  url: string,
  options: SsrfHttpRequestOptions
) => SsrfHttpResponse | Promise<SsrfHttpResponse>;

export class MockSsrfHttp implements SsrfHttpPort {
  readonly requests: Array<{ url: string; options: SsrfHttpRequestOptions }> = [];
  private readonly handlers = new Map<string, RouteHandler>();

  on(url: string, handler: RouteHandler | string): this {
    if (typeof handler === "string") {
      this.handlers.set(url, (u) => ({
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        body: new TextEncoder().encode(handler)
      }));
    } else {
      this.handlers.set(url, handler);
    }
    return this;
  }

  clear(url?: string): void {
    if (url) this.handlers.delete(url);
    else this.handlers.clear();
  }

  async fetch(url: string, options: SsrfHttpRequestOptions): Promise<SsrfHttpResponse> {
    this.requests.push({ url, options });
    const handler = this.handlers.get(url);
    if (!handler) {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${url}`);
    }
    return handler(url, options);
  }
}

export class MockGitHubApi implements GitHubApiPort {
  tokenPresent = true;
  rateLimit: GitHubRateLimitInfo | null = { remaining: 1000, resetAtEpochSec: 1_900_000_000 };
  searchCalls: Array<{ query: string; sort: "updated" | "stars"; perPage: number }> = [];
  repoMetaCalls: Array<{ repo: RepoSlug; etag?: string }> = [];
  contentsCalls: Array<{ repo: RepoSlug; dirPath: string }> = [];
  releaseCalls: RepoSlug[] = [];

  searchImpl: (params: {
    query: string;
    sort: "updated" | "stars";
    perPage: number;
  }) => Promise<GitHubSearchRepoItem[]> = async () => [];

  repoMetaImpl: (repo: RepoSlug, etag?: string) => Promise<GitHubRepoMetaResult> = async (
    repo
  ) => ({
    notModified: false,
    meta: {
      fullName: repo,
      archived: false,
      disabled: false,
      defaultBranch: "main",
      stars: 10,
      size: 100
    }
  });

  contentsImpl: (repo: RepoSlug, dirPath: string) => Promise<GitHubContentItem[]> = async () => [];
  releasesImpl: (repo: RepoSlug) => Promise<GitHubReleaseAsset[]> = async () => [];

  hasToken(): boolean {
    return this.tokenPresent;
  }

  getRateLimit(): GitHubRateLimitInfo | null {
    return this.rateLimit;
  }

  async searchRepositories(params: {
    query: string;
    sort: "updated" | "stars";
    perPage: number;
  }): Promise<GitHubSearchRepoItem[]> {
    this.searchCalls.push(params);
    return this.searchImpl(params);
  }

  async getRepoMeta(repo: RepoSlug, etag?: string): Promise<GitHubRepoMetaResult> {
    this.repoMetaCalls.push({ repo, ...(etag !== undefined ? { etag } : {}) });
    return this.repoMetaImpl(repo, etag);
  }

  async listContents(repo: RepoSlug, dirPath: string): Promise<GitHubContentItem[]> {
    this.contentsCalls.push({ repo, dirPath });
    return this.contentsImpl(repo, dirPath);
  }

  async getLatestReleaseAssets(repo: RepoSlug): Promise<GitHubReleaseAsset[]> {
    this.releaseCalls.push(repo);
    return this.releasesImpl(repo);
  }
}

export class TempWorkspace {
  readonly root: string;
  readonly stateStore: DiskDiscoverStateStoreAdapter;
  readonly blobStore: DiskBlobStoreAdapter;

  constructor(prefix = "gkd-discover-test-") {
    this.root = mkdtempSync(path.join(os.tmpdir(), prefix));
    this.stateStore = new DiskDiscoverStateStoreAdapter(this.root);
    this.blobStore = new DiskBlobStoreAdapter(this.root);
  }

  async writeConfig(config: DiscoverConfig): Promise<void> {
    await writeFileAtomic(
      path.join(this.root, "config", "sources.json"),
      JSON.stringify(config, null, 2)
    );
  }

  makeDeps(overrides: Partial<DiscoverDeps> = {}): DiscoverDeps {
    return {
      clock: new MutableClock(),
      logger: silentLogger,
      env: emptyEnv,
      gitIdentity: dummyGitIdentity,
      ssrfHttp: new MockSsrfHttp(),
      githubApi: new MockGitHubApi(),
      stateStore: this.stateStore,
      blobStore: this.blobStore,
      ...overrides
    };
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}
