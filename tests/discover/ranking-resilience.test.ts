import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorCode, FatalError, IsolatedError, RepoSlugSchema } from "../../src/contracts/index.js";
import { runDiscover } from "../../src/stages/discover/run-discover.js";
import {
  MockGitHubApi,
  MockSsrfHttp,
  MutableClock,
  makeDefaultDiscoverConfig,
  makeNeutralSubJson5,
  TempWorkspace
} from "./helpers.js";

const workspaces: TempWorkspace[] = [];
function createWs(): TempWorkspace {
  const ws = new TempWorkspace();
  workspaces.push(ws);
  return ws;
}

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

describe("Discover Ranking, Resilience, Rate-Limit & Archive Scenarios (TC-09, TC-10, TC-11, TC-15)", () => {
  it("TC-09: selects complementary Top N by marginal gain in auto mode, and isolates PENDING_APPROVAL in manual_approve mode", async () => {
    const ws = createWs();
    const repoOverlapHighStars = RepoSlugSchema.parse("org/overlap-high-stars");
    const repoComplementary = RepoSlugSchema.parse("org/complementary-app");
    const repoGlobal = RepoSlugSchema.parse("org/exclusive-global");

    // Seeded pinned source covers com.example.shared1
    const pinnedSub = makeNeutralSubJson5({
      id: 900,
      name: "Pinned Base",
      apps: [
        {
          id: "com.example.shared1",
          groups: [{ key: 0, name: "S1", rules: ['[text="Shared1"]'] }]
        }
      ]
    });

    // Candidate 1 (FIRST_SEEN, high stars=5000): 1 shared rule + 1 novel rule in already-seen app (novelAppCount=0)
    const subOverlap = makeNeutralSubJson5({
      id: 901,
      name: "Overlap High Stars",
      apps: [
        {
          id: "com.example.shared1",
          groups: [
            { key: 0, name: "S1", rules: ['[text="Shared1"]'] },
            { key: 1, name: "S2", rules: ['[text="ExtraOnSeenApp"]'] }
          ]
        }
      ]
    });

    // Candidate 2 (FIRST_SEEN, low stars=5): 1 novel app (novelAppCount=1 -> +50 score!)
    const subComp = makeNeutralSubJson5({
      id: 902,
      name: "Complementary App",
      apps: [
        {
          id: "com.example.newapp",
          groups: [{ key: 0, name: "New", rules: ['[text="NewAppAd"]'] }]
        }
      ]
    });

    // Candidate 3 (FIRST_SEEN, stars=10): 2 exclusive global rules (novelGlobalRuleCount=2 -> +20 + 2 = +22 score!)
    const subGlobal = makeNeutralSubJson5({
      id: 903,
      name: "Exclusive Global",
      globalGroups: [
        {
          key: 0,
          name: "Global Skip",
          rules: ['[text="G1"]', '[text="G2"]']
        }
      ]
    });

    const autoConfig = makeDefaultDiscoverConfig({
      pinned: [{ type: "url", id: "base", url: "https://feed.example.test/base.json5" }],
      discover: {
        enabled: true,
        mode: "auto",
        topN: 2,
        maxProbeCandidates: 10,
        queries: {
          federatedTopic: { query: "topic:gkd-personal-feed", sort: "updated", quotaRatio: 1 },
          subscriptionTopic: { query: "topic:gkd-subscription", sort: "stars", quotaRatio: 0 },
          keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0 }
        },
        excludeRepos: []
      }
    });
    await ws.writeConfig(autoConfig);

    const httpMock = new MockSsrfHttp();
    httpMock.on("https://feed.example.test/base.json5", pinnedSub);
    httpMock.on(
      `https://raw.githubusercontent.com/${repoOverlapHighStars}/main/dist/gkd.json5`,
      subOverlap
    );
    httpMock.on(
      `https://raw.githubusercontent.com/${repoComplementary}/main/dist/gkd.json5`,
      subComp
    );
    httpMock.on(`https://raw.githubusercontent.com/${repoGlobal}/main/dist/gkd.json5`, subGlobal);

    const ghMock = new MockGitHubApi();
    ghMock.searchImpl = async (p) => {
      if (p.query === "topic:gkd-personal-feed") {
        return [
          {
            fullName: repoOverlapHighStars,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 5000,
            size: 100
          },
          {
            fullName: repoComplementary,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 5,
            size: 100
          },
          {
            fullName: repoGlobal,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 10,
            size: 100
          }
        ];
      }
      return [];
    };

    const autoRes = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));
    const autoIds = autoRes.output.sources.map((s) => s.sourceId);
    expect(autoIds).toContain(`gh:${repoComplementary}`);
    expect(autoIds).toContain(`gh:${repoGlobal}`);
    expect(autoIds).not.toContain(`gh:${repoOverlapHighStars}`);
    // FIRST_SEEN sources must NOT get freshness bonus -> lastSubstantiveChangeAt === null
    const compSrc = autoRes.output.sources.find((s) => s.sourceId === `gh:${repoComplementary}`);
    expect(compSrc?.liveness.lastSubstantiveChangeAt).toBeNull();

    const overQuota = autoRes.candidates.items.find(
      (i) => i.sourceId === `gh:${repoOverlapHighStars}`
    );
    expect(overQuota?.disposition).toBe("OVER_QUOTA");

    // Now test manual_approve mode in a fresh workspace:
    // Approved source (topN=0, proving approvedDiscovered is exempt from topN!) AND two unapproved
    // discover sources sharing the SAME novel rule:
    // First unapproved PENDING_APPROVAL must NOT claim fingerprints, so the second unapproved
    // still sees novelRuleCount === 1 and also gets PENDING_APPROVAL (not REDUNDANT)!
    const wsManual = createWs();
    const pendingRepoA = RepoSlugSchema.parse("org/unapproved-pending-a");
    const pendingRepoB = RepoSlugSchema.parse("org/unapproved-pending-b");
    const approvedRepo = RepoSlugSchema.parse("org/approved-exempt");

    const approvedSub = makeNeutralSubJson5({
      id: 904,
      name: "Approved Sub",
      apps: [
        {
          id: "com.example.approvedapp",
          groups: [{ key: 0, name: "Approved", rules: ['[text="ApprovedOnly"]'] }]
        }
      ]
    });
    const sharedPendingSub = makeNeutralSubJson5({
      id: 905,
      name: "Shared Pending Rule Sub",
      apps: [
        {
          id: "com.example.pendingapp",
          groups: [{ key: 0, name: "Pending", rules: ['[text="SharedPendingUnique"]'] }]
        }
      ]
    });

    await wsManual.writeConfig(
      makeDefaultDiscoverConfig({
        discover: {
          enabled: true,
          mode: "manual_approve",
          topN: 0,
          maxProbeCandidates: 10,
          queries: {
            federatedTopic: { query: "topic:gkd-personal-feed", sort: "updated", quotaRatio: 1 },
            subscriptionTopic: { query: "topic:gkd-subscription", sort: "stars", quotaRatio: 0 },
            keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0 }
          },
          excludeRepos: []
        },
        approvedDiscovered: [approvedRepo]
      })
    );

    const httpManual = new MockSsrfHttp();
    httpManual.on(
      `https://raw.githubusercontent.com/${pendingRepoA}/main/dist/gkd.json5`,
      sharedPendingSub
    );
    httpManual.on(
      `https://raw.githubusercontent.com/${pendingRepoB}/main/dist/gkd.json5`,
      sharedPendingSub
    );
    httpManual.on(
      `https://raw.githubusercontent.com/${approvedRepo}/main/dist/gkd.json5`,
      approvedSub
    );

    const ghManual = new MockGitHubApi();
    ghManual.searchImpl = async (p) => {
      if (p.query === "topic:gkd-personal-feed") {
        return [
          {
            fullName: pendingRepoA,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 100,
            size: 100
          },
          {
            fullName: pendingRepoB,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 90,
            size: 100
          }
        ];
      }
      return [];
    };

    const manualRes = await runDiscover(
      wsManual.makeDeps({ ssrfHttp: httpManual, githubApi: ghManual })
    );
    expect(manualRes.output.sources).toHaveLength(1);
    expect(manualRes.output.sources[0]?.sourceId).toBe(`gh:${approvedRepo}`);
    expect(manualRes.output.stats.pendingApprovalCount).toBe(2);

    const pendingCandA = manualRes.candidates.items.find(
      (i) => i.sourceId === `gh:${pendingRepoA}`
    );
    const pendingCandB = manualRes.candidates.items.find(
      (i) => i.sourceId === `gh:${pendingRepoB}`
    );
    expect(pendingCandA?.disposition).toBe("PENDING_APPROVAL");
    expect(pendingCandB?.disposition).toBe("PENDING_APPROVAL");
    expect(pendingCandB?.metrics?.novelRuleCount).toBe(1);
  });

  it("TC-10: degrades cached source on 1st and 2nd 503 failure, then marks DEAD on 3rd consecutive failure", async () => {
    const ws = createWs();
    const healthyUrl = "https://feed.example.test/healthy.json5";
    const flakyUrl = "https://feed.example.test/flaky.json5";

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "url", id: "healthy", url: healthyUrl },
          { type: "url", id: "flaky", url: flakyUrl }
        ]
      })
    );

    const healthySub = makeNeutralSubJson5({
      id: 1001,
      name: "Healthy",
      apps: [{ id: "com.example.h", groups: [{ key: 0, name: "H", rules: ['[text="H"]'] }] }]
    });
    const flakySub = makeNeutralSubJson5({
      id: 1002,
      name: "Flaky",
      apps: [{ id: "com.example.f", groups: [{ key: 0, name: "F", rules: ['[text="F"]'] }] }]
    });

    // Run 1: both 200 ALIVE
    const http1 = new MockSsrfHttp();
    http1.on(healthyUrl, healthySub);
    http1.on(flakyUrl, flakySub);
    const run1 = await runDiscover(ws.makeDeps({ ssrfHttp: http1 }));
    expect(run1.output.sources).toHaveLength(2);

    // Run 2 & 3: flaky returns 503 -> DEGRADED_CACHED (failures = 1, 2)
    const httpFail = new MockSsrfHttp();
    httpFail.on(healthyUrl, healthySub);
    httpFail.on(flakyUrl, () => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "HTTP 503 Service Unavailable");
    });

    const run2 = await runDiscover(ws.makeDeps({ ssrfHttp: httpFail }));
    expect(run2.output.sources).toHaveLength(2);
    const flakyRun2 = run2.output.sources.find((s) => s.resolvedUrl === flakyUrl);
    expect(flakyRun2?.liveness.status).toBe("DEGRADED_CACHED");
    expect(flakyRun2?.liveness.consecutiveFailures).toBe(1);

    const run3 = await runDiscover(ws.makeDeps({ ssrfHttp: httpFail }));
    expect(run3.output.sources).toHaveLength(2);
    const flakyRun3 = run3.output.sources.find((s) => s.resolvedUrl === flakyUrl);
    expect(flakyRun3?.liveness.status).toBe("DEGRADED_CACHED");
    expect(flakyRun3?.liveness.consecutiveFailures).toBe(2);

    // Run 4: 3rd consecutive failure -> DEAD, removed from verified-sources.json
    const run4 = await runDiscover(ws.makeDeps({ ssrfHttp: httpFail }));
    expect(run4.output.sources).toHaveLength(1);
    expect(run4.output.sources[0]?.resolvedUrl).toBe(healthyUrl);
    expect(run4.output.stats.deadCount).toBe(1);
    const flakyDeadCand = run4.candidates.items.find((i) => i.primaryUrl === flakyUrl);
    expect(flakyDeadCand?.disposition).toBe("DEAD");
  });

  it("TC-11: sets partialRun:true on Search 403 rate limit and triggers ERR_ZERO_ALIVE_FUSE without overwriting or pruning", async () => {
    const ws = createWs();
    const clock = new MutableClock("2026-12-12T10:00:00.000Z");
    const repoCarry = RepoSlugSchema.parse("alice/carry-repo");

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        discover: {
          enabled: true,
          mode: "auto",
          topN: 10,
          maxProbeCandidates: 10,
          queries: {
            federatedTopic: { query: "topic:gkd-personal-feed", sort: "updated", quotaRatio: 1 },
            subscriptionTopic: { query: "topic:gkd-subscription", sort: "stars", quotaRatio: 0 },
            keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0 }
          },
          excludeRepos: []
        }
      })
    );

    const carrySub = makeNeutralSubJson5({
      id: 1101,
      name: "Carry Repo",
      apps: [{ id: "com.example.carry", groups: [{ key: 0, name: "C", rules: ['[text="C"]'] }] }]
    });

    const http1 = new MockSsrfHttp();
    http1.on(`https://raw.githubusercontent.com/${repoCarry}/main/dist/gkd.json5`, carrySub);

    const gh1 = new MockGitHubApi();
    gh1.searchImpl = async () => [
      {
        fullName: repoCarry,
        archived: false,
        disabled: false,
        defaultBranch: "main",
        stars: 10,
        size: 100
      }
    ];
    const run1 = await runDiscover(ws.makeDeps({ ssrfHttp: http1, githubApi: gh1, clock }));
    expect(run1.output.sources).toHaveLength(1);

    // Run 2: Search returns 403 X-RateLimit-Remaining: 0 (reset > 60s away so no retry sleep),
    // carry-over continues via Level 0 and succeeds with partialRun: true!
    const ghRateLimited = new MockGitHubApi();
    ghRateLimited.rateLimit = {
      remaining: 0,
      resetAtEpochSec: Math.floor(clock.now().getTime() / 1000) + 600
    };
    ghRateLimited.searchImpl = async () => {
      throw new IsolatedError(ErrorCode.ERR_RATE_LIMITED, "HTTP 403 rate limit exceeded");
    };
    const run2 = await runDiscover(
      ws.makeDeps({ ssrfHttp: http1, githubApi: ghRateLimited, clock })
    );
    expect(run2.output.partialRun).toBe(true);
    expect(run2.output.sources).toHaveLength(1);

    // Snapshot previous verified-sources.json & discover-state.json before zero-alive fuse
    const verifiedPath = path.join(ws.root, ".cache/discover/verified-sources.json");
    const statePath = path.join(ws.root, ".cache/discover/discover-state.json");
    const prevVerifiedRaw = readFileSync(verifiedPath, "utf8");
    const prevStateRaw = readFileSync(statePath, "utf8");

    // Run 3: Outage causes maxConsecutiveFailures (3) or archived -> 0 alive sources
    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [{ type: "repo", repo: repoCarry }],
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
          maxConsecutiveFailures: 1
        }
      })
    );

    const httpOutage = new MockSsrfHttp();
    httpOutage.on(`https://raw.githubusercontent.com/${repoCarry}/main/dist/gkd.json5`, () => {
      throw new IsolatedError(ErrorCode.ERR_TIMEOUT, "Network outage");
    });

    const pruneSpy = vi.spyOn(ws.blobStore, "pruneOrphans");

    try {
      await runDiscover(
        ws.makeDeps({ ssrfHttp: httpOutage, githubApi: new MockGitHubApi(), clock })
      );
      expect.unreachable("Expected ERR_ZERO_ALIVE_FUSE");
    } catch (err) {
      expect(err).toBeInstanceOf(FatalError);
      expect((err as FatalError).code).toBe(ErrorCode.ERR_ZERO_ALIVE_FUSE);
    }

    // Must NOT overwrite old files or call pruneOrphans!
    expect(pruneSpy).not.toHaveBeenCalled();
    expect(readFileSync(verifiedPath, "utf8")).toBe(prevVerifiedRaw);
    expect(readFileSync(statePath, "utf8")).toBe(prevStateRaw);
  });

  it("TC-15: handles 304 archive awareness, carry-over retention outside Search top-40, and DEGRADED_CACHED fingerprint claiming", async () => {
    const ws = createWs();
    const pinnedRepo = RepoSlugSchema.parse("alice/pinned-source");
    const mirrorUrl = "https://feed.example.test/mirror-of-pinned.json5";
    const carryRepo = RepoSlugSchema.parse("bob/carry-discover-source");
    const archivedRepo = RepoSlugSchema.parse("carol/newly-archived-source");

    const pinnedSub = makeNeutralSubJson5({
      id: 1501,
      name: "Pinned Sub",
      apps: [{ id: "com.example.pin", groups: [{ key: 0, name: "P", rules: ['[text="Pin"]'] }] }]
    });
    const carrySub = makeNeutralSubJson5({
      id: 1502,
      name: "Carry Sub",
      apps: [
        { id: "com.example.carry", groups: [{ key: 0, name: "C", rules: ['[text="Carry"]'] }] }
      ]
    });
    const archivedSub = makeNeutralSubJson5({
      id: 1503,
      name: "Archived Sub",
      apps: [{ id: "com.example.arch", groups: [{ key: 0, name: "A", rules: ['[text="Arch"]'] }] }]
    });

    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: pinnedRepo },
          { type: "repo", repo: archivedRepo }
        ],
        discover: {
          enabled: true,
          mode: "auto",
          topN: 10,
          maxProbeCandidates: 10,
          queries: {
            federatedTopic: { query: "topic:gkd-personal-feed", sort: "updated", quotaRatio: 1 },
            subscriptionTopic: { query: "topic:gkd-subscription", sort: "stars", quotaRatio: 0 },
            keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0 }
          },
          excludeRepos: []
        }
      })
    );

    const http1 = new MockSsrfHttp();
    http1.on(`https://raw.githubusercontent.com/${pinnedRepo}/main/dist/gkd.json5`, pinnedSub);
    http1.on(`https://raw.githubusercontent.com/${carryRepo}/main/dist/gkd.json5`, carrySub);
    http1.on(`https://raw.githubusercontent.com/${archivedRepo}/main/dist/gkd.json5`, archivedSub);

    const gh1 = new MockGitHubApi();
    gh1.repoMetaImpl = async (repo) => ({
      notModified: false,
      meta: {
        fullName: repo,
        archived: false,
        disabled: false,
        defaultBranch: "main",
        stars: 20,
        size: 100,
        etag: `"etag-${repo}"`
      }
    });
    gh1.searchImpl = async (p) => {
      if (p.query === "topic:gkd-personal-feed") {
        return [
          {
            fullName: carryRepo,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 20,
            size: 100
          }
        ];
      }
      return [];
    };

    const run1 = await runDiscover(ws.makeDeps({ ssrfHttp: http1, githubApi: gh1 }));
    expect(run1.output.sources).toHaveLength(3);

    // Run 2:
    // 1) carryRepo is ABSENT from Search results, GET /repos returns 304 -> survives via carry-over pool!
    // 2) archivedRepo has archived:true in GET /repos even though Raw still returns 200 -> ERR_REPO_ARCHIVED DEAD!
    // 3) pinnedRepo returns 503 -> DEGRADED_CACHED, AND a newly added seed mirror with identical rules -> REDUNDANT!
    await ws.writeConfig(
      makeDefaultDiscoverConfig({
        pinned: [
          { type: "repo", repo: pinnedRepo },
          { type: "repo", repo: archivedRepo }
        ],
        seeds: [
          {
            id: "mirror-seed",
            adapter: "json_seed",
            url: "https://seed.example.test/mirrors.json"
          }
        ],
        discover: {
          enabled: true,
          mode: "auto",
          topN: 10,
          maxProbeCandidates: 10,
          queries: {
            federatedTopic: { query: "topic:gkd-personal-feed", sort: "updated", quotaRatio: 1 },
            subscriptionTopic: { query: "topic:gkd-subscription", sort: "stars", quotaRatio: 0 },
            keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0 }
          },
          excludeRepos: []
        }
      })
    );

    const http2 = new MockSsrfHttp();
    http2.on(`https://raw.githubusercontent.com/${pinnedRepo}/main/dist/gkd.json5`, () => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "HTTP 503 Service Unavailable");
    });
    http2.on(`https://raw.githubusercontent.com/${carryRepo}/main/dist/gkd.json5`, carrySub);
    http2.on(`https://raw.githubusercontent.com/${archivedRepo}/main/dist/gkd.json5`, archivedSub);
    http2.on("https://seed.example.test/mirrors.json", JSON.stringify([mirrorUrl]));
    http2.on(mirrorUrl, pinnedSub);

    const gh2 = new MockGitHubApi();
    gh2.searchImpl = async () => []; // carryRepo dropped out of Search top-40!
    gh2.repoMetaImpl = async (repo, etag) => {
      if (repo === archivedRepo) {
        return {
          notModified: false,
          meta: {
            fullName: repo,
            archived: true,
            disabled: false,
            defaultBranch: "main",
            stars: 20,
            size: 100
          }
        };
      }
      if (etag === `"etag-${repo}"`) {
        return { notModified: true, etag };
      }
      return {
        notModified: false,
        meta: {
          fullName: repo,
          archived: false,
          disabled: false,
          defaultBranch: "main",
          stars: 20,
          size: 100
        }
      };
    };

    const run2 = await runDiscover(ws.makeDeps({ ssrfHttp: http2, githubApi: gh2 }));

    const verifiedIds = run2.output.sources.map((s) => s.sourceId);
    expect(verifiedIds).toContain(`gh:${pinnedRepo}`);
    expect(verifiedIds).toContain(`gh:${carryRepo}`);
    expect(verifiedIds).not.toContain(`gh:${archivedRepo}`);
    expect(run2.output.sources).toHaveLength(2);

    const pinnedRes = run2.output.sources.find((s) => s.sourceId === `gh:${pinnedRepo}`);
    expect(pinnedRes?.liveness.status).toBe("DEGRADED_CACHED");

    const archCand = run2.candidates.items.find((i) => i.sourceId === `gh:${archivedRepo}`);
    expect(archCand?.disposition).toBe("DEAD");
    expect(archCand?.reasonCode).toBe(ErrorCode.ERR_REPO_ARCHIVED);

    const mirrorCand = run2.candidates.items.find((i) => i.primaryUrl === mirrorUrl);
    expect(mirrorCand?.disposition).toBe("REDUNDANT");
    expect(mirrorCand?.supersededBy).toContain(`gh:${pinnedRepo}`);
  });
});
