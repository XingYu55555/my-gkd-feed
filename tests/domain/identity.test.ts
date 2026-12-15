import { describe, expect, it } from "vitest";
import {
  DiscoverConfigSchema,
  type EnvPort,
  type GitIdentityPort,
  SubscribeConfigSchema
} from "../../src/contracts/index.js";
import {
  deriveDeterministicSubscriptionId,
  parseGitHubSlugFromRemoteUrl,
  resolveNodeIdentity
} from "../../src/domain/index.js";

function makeEnv(vars: Record<string, string | undefined>): EnvPort {
  return { get: (k) => vars[k] };
}

function makeGit(remote: string | null, branch: string | null): GitIdentityPort {
  return {
    getOriginRemoteUrl: async () => remote,
    getCurrentBranch: async () => branch
  };
}

describe("Domain: NodeIdentityResolver", () => {
  it("parses HTTPS and SSH GitHub remote URLs", () => {
    expect(parseGitHubSlugFromRemoteUrl("https://github.com/User/My-Feed.git")).toBe(
      "user/my-feed"
    );
    expect(parseGitHubSlugFromRemoteUrl("git@github.com:User/My-Feed.git")).toBe("user/my-feed");
    expect(parseGitHubSlugFromRemoteUrl("https://gitlab.com/user/repo.git")).toBeNull();
  });

  it("follows precedence: self.repo -> GITHUB_REPOSITORY -> git remote -> local/gkd-feed", async () => {
    // 1. Placeholder self.repo falls through to GITHUB_REPOSITORY
    const id1 = await resolveNodeIdentity({
      sourcesConfig: DiscoverConfigSchema.parse({
        schemaVersion: 1,
        self: { repo: "example-owner/template" },
        pinned: [],
        seeds: [],
        discover: {
          enabled: true,
          mode: "auto",
          topN: 20,
          maxProbeCandidates: 40,
          queries: {
            federatedTopic: { query: "q1", sort: "updated", quotaRatio: 0.3 },
            subscriptionTopic: { query: "q2", sort: "stars", quotaRatio: 0.4 },
            keywordQuery: { query: "q3", sort: "updated", quotaRatio: 0.3 }
          },
          excludeRepos: []
        },
        approvedDiscovered: [],
        blacklist: { repos: [], urlPrefixes: [] },
        limits: {
          maxSubscriptionBytes: 1024,
          maxMetaBytes: 1024,
          maxDocBytes: 1024,
          maxJsonDepth: 32,
          ttfbTimeoutMs: 1000,
          idleTimeoutMs: 1000,
          totalTimeoutMs: 2000,
          maxConcurrency: 1,
          maxRedirects: 1,
          maxEntriesPerSeed: 10,
          maxAggregatorHop: 1,
          maxConsecutiveFailures: 3
        }
      }),
      env: makeEnv({ GITHUB_REPOSITORY: "Alice/Alice.github.io", GITHUB_REF_NAME: "release" }),
      gitIdentity: makeGit("git@github.com:other/repo.git", "dev")
    });
    expect(id1.resolvedRepo).toBe("alice/alice.github.io");
    expect(id1.isOfflineIdentity).toBe(false);
    expect(id1.resolvedBranch).toBe("release");
    expect(id1.resolvedNodeId).toBe("gh:alice/alice.github.io");

    // 2. Empty env falls back to git remote
    const id2 = await resolveNodeIdentity({
      env: makeEnv({}),
      gitIdentity: makeGit("git@github.com:Bob/Feed.git", "feat/x")
    });
    expect(id2.resolvedRepo).toBe("bob/feed");
    expect(id2.resolvedBranch).toBe("feat/x");

    // 3. Fully offline fallback
    const id3 = await resolveNodeIdentity({
      env: makeEnv({}),
      gitIdentity: makeGit(null, null),
      workspaceKey: "/tmp/offline"
    });
    expect(id3.resolvedRepo).toBe("local/gkd-feed");
    expect(id3.isOfflineIdentity).toBe(true);
    expect(id3.resolvedBranch).toBe("main");
    expect(id3.resolvedNodeId).toMatch(/^local:[0-9a-f]{12}$/);
  });

  it("derives deterministic collision-resistant subscriptionIds in [100_000_000, 1_999_999_999]", async () => {
    const idA = deriveDeterministicSubscriptionId("user-a/feed");
    const idB = deriveDeterministicSubscriptionId("user-b/feed");
    expect(idA).toBeGreaterThanOrEqual(100_000_000);
    expect(idA).toBeLessThanOrEqual(1_999_999_999);
    expect(idA).not.toBe(idB);
    expect(deriveDeterministicSubscriptionId("USER-A/FEED")).toBe(idA);

    const explicitSub = SubscribeConfigSchema.parse({
      schemaVersion: 1,
      subscription: { id: 123456 },
      apps: { mode: "allowlist", allowlist: [], blocklist: [], perAppOverrides: {} },
      globalRules: { enabled: true, blockSources: [], maxGroups: 10 },
      filters: { includeDisabledGroups: false, categories: { include: [], exclude: [] } },
      ruleOverrides: { byFingerprint: {}, bySourceGroup: {} },
      distribution: {
        primaryChannel: "raw",
        pagesEnabled: false,
        bumpVersionOnMetadataChange: false
      },
      federation: { enabled: true, publishFeedMeta: true }
    });
    const resolved = await resolveNodeIdentity({
      subscribeConfig: explicitSub,
      env: makeEnv({ GITHUB_REPOSITORY: "user-a/feed" }),
      gitIdentity: makeGit(null, null)
    });
    expect(resolved.subscriptionId).toBe(123456);
  });
});
