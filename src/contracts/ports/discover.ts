import type { RepoSlug, SafeRelPath, Sha256Hex } from "../primitives.js";
import type { DiscoverConfig } from "../schemas/config.js";
import type {
  CandidatesReport,
  DiscoverState,
  FingerprintIndex,
  VerifiedSourcesOutput
} from "../schemas/discover.js";
import type { ClockPort, EnvPort, GitIdentityPort, LoggerPort } from "./common.js";

export interface SsrfHttpRequestOptions {
  maxBytes: number;
  ttfbTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  maxRedirects: number;
  etag?: string;
  lastModified?: string;
  headers?: Record<string, string>;
  allowedHosts?: readonly string[];
  blacklistUrlPrefixes?: readonly string[];
  blacklistRepos?: readonly RepoSlug[];
}

export type SsrfHttpResponse =
  | {
      status: 304;
      finalUrl: string;
      etag?: string;
      lastModified?: string;
    }
  | {
      status: 200;
      finalUrl: string;
      contentType: string;
      etag?: string;
      lastModified?: string;
      body: Uint8Array;
    };

export interface SsrfHttpPort {
  fetch(url: string, options: SsrfHttpRequestOptions): Promise<SsrfHttpResponse>;
}

export interface GitHubRepoMeta {
  fullName: string;
  archived: boolean;
  disabled: boolean;
  defaultBranch: string;
  stars: number;
  size: number;
  pushedAt?: string;
  etag?: string;
}

export type GitHubRepoMetaResult =
  | { notModified: true; etag?: string }
  | { notModified: false; meta: GitHubRepoMeta };

export interface GitHubContentItem {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "submodule";
  size: number;
  downloadUrl: string | null;
}

export interface GitHubReleaseAsset {
  name: string;
  size: number;
  browserDownloadUrl: string;
}

export interface GitHubSearchRepoItem {
  fullName: string;
  archived: boolean;
  disabled: boolean;
  defaultBranch: string;
  stars: number;
  size: number;
  pushedAt?: string;
}

export interface GitHubRateLimitInfo {
  remaining: number;
  resetAtEpochSec: number;
}

export interface GitHubApiPort {
  hasToken(): boolean;
  getRateLimit(): GitHubRateLimitInfo | null;
  searchRepositories(params: {
    query: string;
    sort: "updated" | "stars";
    perPage: number;
  }): Promise<GitHubSearchRepoItem[]>;
  getRepoMeta(repo: RepoSlug, etag?: string): Promise<GitHubRepoMetaResult>;
  listContents(repo: RepoSlug, dirPath: string): Promise<GitHubContentItem[]>;
  getLatestReleaseAssets(repo: RepoSlug): Promise<GitHubReleaseAsset[]>;
}

export interface DiscoverStateStorePort {
  loadConfig(): Promise<DiscoverConfig>;
  loadState(): Promise<DiscoverState | null>;
  saveState(state: DiscoverState): Promise<void>;
  loadVerifiedSourcesIfPresent(): Promise<VerifiedSourcesOutput | null>;
  saveVerifiedSources(output: VerifiedSourcesOutput): Promise<void>;
  saveCandidatesReport(report: CandidatesReport): Promise<void>;
}

export interface BlobStorePort {
  writeBlob(rawBytes: Uint8Array, rawSha256: Sha256Hex): Promise<SafeRelPath>;
  readVerifiedBlob(relPath: SafeRelPath, expectedSha256: Sha256Hex): Promise<Uint8Array | null>;
  writeFingerprintIndex(index: FingerprintIndex): Promise<SafeRelPath>;
  readFingerprintIndex(relPath: SafeRelPath): Promise<FingerprintIndex | null>;
  pruneOrphans(
    keepBlobPaths: ReadonlySet<string>,
    keepFingerprintPaths: ReadonlySet<string>
  ): Promise<number>;
}

export interface ParsedSeedCandidate {
  primaryUrl: string;
  mirrorUrls: string[];
  repo?: RepoSlug;
}

export interface SeedSourceAdapter {
  readonly kind: "markdown_links" | "json_seed";
  parse(rawText: string, maxEntries: number): ParsedSeedCandidate[];
}

export interface DiscoverDeps {
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly env: EnvPort;
  readonly gitIdentity: GitIdentityPort;
  readonly ssrfHttp: SsrfHttpPort;
  readonly githubApi: GitHubApiPort;
  readonly stateStore: DiscoverStateStorePort;
  readonly blobStore: BlobStorePort;
  readonly seedAdapters?: readonly SeedSourceAdapter[];
}
