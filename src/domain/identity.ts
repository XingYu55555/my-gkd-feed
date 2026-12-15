import { createHash } from "node:crypto";
import type {
  DiscoverConfig,
  EnvPort,
  GitIdentityPort,
  SubscribeConfig
} from "../contracts/index.js";

const REPO_SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

export interface ResolvedNodeIdentity {
  readonly resolvedRepo: string;
  readonly isOfflineIdentity: boolean;
  readonly resolvedBranch: string;
  readonly resolvedNodeId: string;
  readonly subscriptionId: number;
}

export function isPlaceholderRepo(repo: string): boolean {
  const lower = repo.trim().toLowerCase();
  return (
    lower === "" ||
    lower.startsWith("example-owner/") ||
    lower.startsWith("example-user/") ||
    lower === "local/gkd-feed"
  );
}

export function parseGitHubSlugFromRemoteUrl(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const httpsMatch =
    /^https?:\/\/(?:[^@]+@)?github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed
    );
  if (httpsMatch?.[1]) {
    return httpsMatch[1].toLowerCase();
  }
  const sshMatch =
    /^(?:ssh:\/\/)?git@github\.com[:/]([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch?.[1]) {
    return sshMatch[1].toLowerCase();
  }
  return null;
}

export function deriveDeterministicSubscriptionId(seed: string): number {
  const digest = createHash("sha256").update(seed.toLowerCase(), "utf8").digest();
  const u32 = digest.readUInt32BE(0);
  return 100_000_000 + (u32 % 1_900_000_000);
}

export async function resolveNodeIdentity(params: {
  readonly sourcesConfig?: DiscoverConfig | null;
  readonly subscribeConfig?: SubscribeConfig | null;
  readonly env: EnvPort;
  readonly gitIdentity: GitIdentityPort;
  readonly workspaceKey?: string;
}): Promise<ResolvedNodeIdentity> {
  const selfRepoRaw = params.sourcesConfig?.self.repo ?? "";
  let resolvedRepo: string | null = null;
  let isOfflineIdentity = false;

  if (!isPlaceholderRepo(selfRepoRaw) && REPO_SLUG_RE.test(selfRepoRaw.trim().toLowerCase())) {
    resolvedRepo = selfRepoRaw.trim().toLowerCase();
  }

  if (resolvedRepo === null) {
    const envRepo = params.env.get("GITHUB_REPOSITORY")?.trim().toLowerCase() ?? "";
    if (!isPlaceholderRepo(envRepo) && REPO_SLUG_RE.test(envRepo)) {
      resolvedRepo = envRepo;
    }
  }

  if (resolvedRepo === null) {
    const remoteUrl = await params.gitIdentity.getOriginRemoteUrl();
    if (remoteUrl) {
      const slug = parseGitHubSlugFromRemoteUrl(remoteUrl);
      if (slug && !isPlaceholderRepo(slug)) {
        resolvedRepo = slug;
      }
    }
  }

  if (resolvedRepo === null) {
    resolvedRepo = "local/gkd-feed";
    isOfflineIdentity = true;
  }

  let resolvedBranch = params.subscribeConfig?.distribution.branch?.trim() ?? "";
  if (resolvedBranch.length === 0) {
    resolvedBranch = params.env.get("GITHUB_REF_NAME")?.trim() ?? "";
  }
  if (resolvedBranch.length === 0) {
    const gitBranch = (await params.gitIdentity.getCurrentBranch())?.trim() ?? "";
    if (gitBranch.length > 0 && gitBranch !== "HEAD") {
      resolvedBranch = gitBranch;
    }
  }
  if (resolvedBranch.length === 0) {
    resolvedBranch = "main";
  }

  const selfNodeId = params.sourcesConfig?.self.nodeId?.trim() ?? "";
  let resolvedNodeId: string;
  if (selfNodeId.length > 0) {
    resolvedNodeId = selfNodeId;
  } else if (!isOfflineIdentity) {
    resolvedNodeId = `gh:${resolvedRepo}`;
  } else {
    const keyHash = createHash("sha256")
      .update(params.workspaceKey ?? "local-workspace", "utf8")
      .digest("hex")
      .slice(0, 12);
    resolvedNodeId = `local:${keyHash}`;
  }

  const explicitSubId = params.subscribeConfig?.subscription.id;
  const seed = !isOfflineIdentity ? resolvedRepo : resolvedNodeId;
  const subscriptionId =
    explicitSubId !== undefined ? explicitSubId : deriveDeterministicSubscriptionId(seed);

  return {
    resolvedRepo,
    isOfflineIdentity,
    resolvedBranch,
    resolvedNodeId,
    subscriptionId
  };
}
