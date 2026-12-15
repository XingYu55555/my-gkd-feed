import { afterEach, describe, expect, it } from "vitest";
import { ErrorCode, RepoSlugSchema } from "../../src/contracts/index.js";
import { runDiscover } from "../../src/stages/discover/run-discover.js";
import { MarkdownLinksSeedAdapter } from "../../src/stages/discover/sources/markdown-links-adapter.js";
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

function buildDeepNestedJson5(depth: number): string {
  let inner = '"leaf"';
  for (let i = 0; i < depth; i += 1) {
    inner = `{"k":${inner}}`;
  }
  return `{"id":1,"name":"Deep","version":1,"apps":[{"id":"com.example.deep","groups":[{"key":0,"name":"G","rules":["[text=\\"x\\"]"],"extra":${inner}}]}]}`;
}

describe("Discover Verification, Canonicalization & Dedup Scenarios (TC-04, TC-05, TC-06, TC-07, TC-08, TC-14)", () => {
  it("TC-04: expands shorthand rules, inherits group props incl enable:false, and isolates 40-layer deep JSON5", async () => {
    const ws = createWs();
    const config = makeDefaultDiscoverConfig({
      pinned: [
        { type: "url", id: "shorthand", url: "https://feed.example.test/shorthand.json5" },
        { type: "url", id: "deep", url: "https://feed.example.test/deep40.json5" }
      ]
    });
    await ws.writeConfig(config);

    const shorthandSub = `{
      id: 401,
      name: "Shorthand Sub",
      version: 5,
      apps: [
        {
          id: "com.example.short",
          groups: [
            {
              key: 0,
              name: "Group Shorthand",
              enable: false,
              activityIds: ".MainActivity",
              actionCd: 1500,
              rules: [
                '[text="Skip"]',
                { matches: '[id="btn"]', enable: true }
              ]
            }
          ]
        }
      ]
    }`;

    const httpMock = new MockSsrfHttp();
    httpMock.on("https://feed.example.test/shorthand.json5", shorthandSub);
    httpMock.on("https://feed.example.test/deep40.json5", buildDeepNestedJson5(40));

    const res = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock }));
    expect(res.output.sources).toHaveLength(1);
    const firstSrc = res.output.sources[0];
    expect(firstSrc?.subscriptionMeta.validRuleCount).toBe(2);
    if (!firstSrc) return;

    const fpPath = firstSrc.fingerprints.fingerprintIndexPath;
    const fpIdx = await ws.blobStore.readFingerprintIndex(fpPath);
    expect(fpIdx?.ruleFingerprints).toHaveLength(2);

    const deepCand = res.candidates.items.find(
      (i) => i.primaryUrl === "https://feed.example.test/deep40.json5"
    );
    expect(deepCand?.disposition).toBe("PROBE_ERROR");
    expect(deepCand?.reasonCode).toBe(ErrorCode.ERR_MAX_DEPTH_EXCEEDED);
  });

  it("TC-05: identifies EMPTY_BUMP without time-based culling after 120 days unchanged", async () => {
    const ws = createWs();
    const clock = new MutableClock("2026-08-01T00:00:00.000Z");
    const config = makeDefaultDiscoverConfig({
      pinned: [{ type: "url", id: "stable", url: "https://feed.example.test/stable.json5" }]
    });
    await ws.writeConfig(config);

    const subV10 = makeNeutralSubJson5({
      id: 501,
      name: "Stable Sub",
      version: 10,
      apps: [
        {
          id: "com.example.stable",
          groups: [{ key: 0, name: "Ad", rules: ['[text="Close"]'] }]
        }
      ]
    });

    const httpMock1 = new MockSsrfHttp();
    httpMock1.on("https://feed.example.test/stable.json5", subV10);
    const run1 = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock1, clock }));
    expect(run1.output.sources[0]?.liveness.changeSignal).toBe("FIRST_SEEN");

    // 120 days later, version bumped 10 -> 11 with identical rules
    clock.setIso("2026-11-29T00:00:00.000Z");
    const subV11 = makeNeutralSubJson5({
      id: 501,
      name: "Stable Sub",
      version: 11,
      apps: [
        {
          id: "com.example.stable",
          groups: [{ key: 0, name: "Ad", rules: ['[text="Close"]'] }]
        }
      ]
    });
    const httpMock2 = new MockSsrfHttp();
    httpMock2.on("https://feed.example.test/stable.json5", subV11);

    const run2 = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock2, clock }));
    expect(run2.output.sources).toHaveLength(1);
    const src = run2.output.sources[0];
    expect(src).toBeDefined();
    if (!src) return;
    expect(src.liveness.status).toBe("ALIVE");
    expect(src.liveness.changeSignal).toBe("EMPTY_BUMP");
    expect(src.liveness.changedSinceLastDiscover).toBe(false);
    expect(src.liveness.emptyBumpStreak).toBe(1);
  });

  it("TC-06: conservatively groups same-path mirrors preferring Raw while keeping full.json5 and lite.json5 separate", async () => {
    const adapter = new MarkdownLinksSeedAdapter();
    const md = [
      "- Sub One: [Proxy](https://ghfast.top/https://raw.githubusercontent.com/alice/sub/main/dist/gkd.json5) | [CDN](https://cdn.jsdelivr.net/gh/alice/sub@main/dist/gkd.json5) | [Raw](https://raw.githubusercontent.com/alice/sub/main/dist/gkd.json5)",
      "- Sub Two Variants: [Full](https://raw.githubusercontent.com/bob/variants/main/full.json5) | [Lite](https://raw.githubusercontent.com/bob/variants/main/lite.json5)",
      "- Version Ignored: https://raw.githubusercontent.com/bob/variants/main/gkd.version.json5"
    ].join("\n");

    const parsed = adapter.parse(md, 100);
    expect(parsed).toHaveLength(3);

    expect(parsed[0]?.primaryUrl).toBe(
      "https://raw.githubusercontent.com/alice/sub/main/dist/gkd.json5"
    );
    expect(parsed[0]?.mirrorUrls).toEqual([
      "https://cdn.jsdelivr.net/gh/alice/sub@main/dist/gkd.json5",
      "https://ghfast.top/https://raw.githubusercontent.com/alice/sub/main/dist/gkd.json5"
    ]);
    expect(parsed[1]?.primaryUrl).toBe(
      "https://raw.githubusercontent.com/bob/variants/main/full.json5"
    );
    expect(parsed[2]?.primaryUrl).toBe(
      "https://raw.githubusercontent.com/bob/variants/main/lite.json5"
    );
  });

  it("TC-07: Batch 2 sorts by (totalRuleCount DESC, sourceId ASC) and marks subset & zero-novel aggregator REDUNDANT", async () => {
    const ws = createWs();
    const aggRepo = RepoSlugSchema.parse("carol/zero-novel-agg");

    const config = makeDefaultDiscoverConfig({
      seeds: [
        {
          id: "community-list",
          adapter: "markdown_links",
          url: "https://seed.example.test/list.md"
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
    });
    await ws.writeConfig(config);

    // Seed lists small subset BEFORE full superset
    const smallUrl = "https://raw.githubusercontent.com/alice/small/main/gkd.json5";
    const fullUrl = "https://raw.githubusercontent.com/bob/full/main/gkd.json5";
    const seedMd = `- [Small](${smallUrl})\n- [Full](${fullUrl})`;

    const smallSub = makeNeutralSubJson5({
      id: 701,
      name: "Small Subset",
      apps: [{ id: "com.example.a", groups: [{ key: 0, name: "R1", rules: ['[text="R1"]'] }] }]
    });
    const fullSub = makeNeutralSubJson5({
      id: 702,
      name: "Full Superset",
      apps: [
        { id: "com.example.a", groups: [{ key: 0, name: "R1", rules: ['[text="R1"]'] }] },
        { id: "com.example.b", groups: [{ key: 0, name: "R2", rules: ['[text="R2"]'] }] }
      ]
    });

    const httpMock = new MockSsrfHttp();
    httpMock.on("https://seed.example.test/list.md", seedMd);
    httpMock.on(smallUrl, smallSub);
    httpMock.on(fullUrl, fullSub);
    httpMock.on(
      "https://raw.githubusercontent.com/carol/zero-novel-agg/main/feed.meta.json",
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "gh:carol/zero-novel-agg",
        kind: "aggregator",
        hop: 1,
        artifactPath: "dist/gkd.json5",
        upstreams: ["bob/full"]
      })
    );
    httpMock.on(
      "https://raw.githubusercontent.com/carol/zero-novel-agg/main/dist/gkd.json5",
      fullSub
    );

    const ghMock = new MockGitHubApi();
    ghMock.searchImpl = async (p) => {
      if (p.query === "topic:gkd-personal-feed") {
        return [
          {
            fullName: aggRepo,
            archived: false,
            disabled: false,
            defaultBranch: "main",
            stars: 99,
            size: 500
          }
        ];
      }
      return [];
    };

    const res = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));
    expect(res.output.sources).toHaveLength(1);
    expect(res.output.sources[0]?.resolvedUrl).toBe(fullUrl);
    expect(res.output.stats.redundantSkippedCount).toBe(2);

    const smallCand = res.candidates.items.find((i) => i.primaryUrl === smallUrl);
    const aggCand = res.candidates.items.find((i) => i.sourceId === "gh:carol/zero-novel-agg");
    expect(smallCand?.disposition).toBe("REDUNDANT");
    expect(aggCand?.disposition).toBe("REDUNDANT");
  });

  it("TC-08: enforces federation hop gate, anti-forgery, self exclusion, and cycle warning", async () => {
    const ws = createWs();
    const selfRepo = RepoSlugSchema.parse("self-user/my-gkd-feed");
    const hop1Repo = RepoSlugSchema.parse("peer/hop1-agg");
    const hop2Repo = RepoSlugSchema.parse("peer/hop2-agg");
    const forgedRepo = RepoSlugSchema.parse("evil/forged-hop0-agg");
    const cycleRepo = RepoSlugSchema.parse("peer/cycle-agg");

    const config = makeDefaultDiscoverConfig({
      self: { repo: selfRepo, nodeId: "gh:self-user/my-gkd-feed" },
      pinned: [
        { type: "repo", repo: selfRepo },
        { type: "repo", repo: hop1Repo },
        { type: "repo", repo: hop2Repo },
        { type: "repo", repo: forgedRepo },
        { type: "repo", repo: cycleRepo }
      ]
    });
    await ws.writeConfig(config);

    const httpMock = new MockSsrfHttp();

    // B: hop=1 valid aggregator with novel rule
    httpMock.on(
      `https://raw.githubusercontent.com/${hop1Repo}/main/feed.meta.json`,
      JSON.stringify({
        schemaVersion: 1,
        nodeId: `gh:${hop1Repo}`,
        kind: "aggregator",
        hop: 1,
        artifactPath: "dist/gkd.json5",
        upstreams: ["someone/else"]
      })
    );
    httpMock.on(
      `https://raw.githubusercontent.com/${hop1Repo}/main/dist/gkd.json5`,
      makeNeutralSubJson5({
        id: 801,
        name: "Hop 1 Agg",
        apps: [{ id: "com.example.hop1", groups: [{ key: 0, name: "H1", rules: ['[text="H1"]'] }] }]
      })
    );

    // C: hop=2 -> SKIPPED_MAX_HOP
    httpMock.on(
      `https://raw.githubusercontent.com/${hop2Repo}/main/feed.meta.json`,
      JSON.stringify({
        schemaVersion: 1,
        nodeId: `gh:${hop2Repo}`,
        kind: "aggregator",
        hop: 2,
        artifactPath: "dist/gkd.json5"
      })
    );

    // D: aggregator with hop=0 -> ERR_INVALID_FEED_META
    httpMock.on(
      `https://raw.githubusercontent.com/${forgedRepo}/main/feed.meta.json`,
      JSON.stringify({
        schemaVersion: 1,
        nodeId: `gh:${forgedRepo}`,
        kind: "aggregator",
        hop: 0,
        artifactPath: "dist/gkd.json5"
      })
    );

    // E: upstreams includes self.repo -> cycleWarning: true, novel rules kept
    httpMock.on(
      `https://raw.githubusercontent.com/${cycleRepo}/main/feed.meta.json`,
      JSON.stringify({
        schemaVersion: 1,
        nodeId: `gh:${cycleRepo}`,
        kind: "aggregator",
        hop: 1,
        artifactPath: "dist/gkd.json5",
        upstreams: [selfRepo]
      })
    );
    httpMock.on(
      `https://raw.githubusercontent.com/${cycleRepo}/main/dist/gkd.json5`,
      makeNeutralSubJson5({
        id: 802,
        name: "Cycle Agg",
        apps: [{ id: "com.example.cycle", groups: [{ key: 0, name: "C", rules: ['[text="C"]'] }] }]
      })
    );

    const ghMock = new MockGitHubApi();
    const res = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));

    expect(res.output.sources).toHaveLength(2);
    const hop1Src = res.output.sources.find((s) => s.sourceId === `gh:${hop1Repo}`);
    const cycleSrc = res.output.sources.find((s) => s.sourceId === `gh:${cycleRepo}`);
    expect(hop1Src?.kind).toBe("aggregator");
    expect(hop1Src?.federation.hop).toBe(1);
    expect(cycleSrc?.federation.cycleWarning).toBe(true);

    const candSelf = res.candidates.items.find((i) => i.sourceId === `gh:${selfRepo}`);
    const candHop2 = res.candidates.items.find((i) => i.sourceId === `gh:${hop2Repo}`);
    const candForged = res.candidates.items.find((i) => i.sourceId === `gh:${forgedRepo}`);
    expect(candSelf?.disposition).toBe("SKIPPED_SELF");
    expect(candHop2?.disposition).toBe("SKIPPED_MAX_HOP");
    expect(candForged?.reasonCode).toBe(ErrorCode.ERR_INVALID_FEED_META);
  });

  it("TC-14: detects enable change, normalizes shorthand Activity IDs across sources, and prevents preKeys cycle stack overflow", async () => {
    const ws = createWs();
    const config = makeDefaultDiscoverConfig({
      pinned: [
        { type: "url", id: "src-a", url: "https://feed.example.test/a.json5" },
        { type: "url", id: "src-b", url: "https://feed.example.test/b.json5" }
      ]
    });
    await ws.writeConfig(config);

    // Source A uses shorthand ".MainActivity" and mutual preKeys cycle (1 <-> 2), enable: false
    const subA = makeNeutralSubJson5({
      id: 1401,
      name: "Source A",
      version: 1,
      apps: [
        {
          id: "com.example.app",
          groups: [
            {
              key: 0,
              name: "Cycle Group",
              enable: false,
              activityIds: ".MainActivity",
              rules: [
                { key: 1, preKeys: [2], matches: ['[text="Step1"]'] },
                { key: 2, preKeys: [1], matches: ['[text="Step2"]'] }
              ]
            }
          ]
        }
      ]
    });

    // Source B uses full "com.example.app.MainActivity" with identical rules -> REDUNDANT against A!
    const subB = makeNeutralSubJson5({
      id: 1402,
      name: "Source B",
      version: 1,
      apps: [
        {
          id: "com.example.app",
          groups: [
            {
              key: 0,
              name: "Full Name Group",
              enable: false,
              activityIds: "com.example.app.MainActivity",
              rules: [
                { key: 1, preKeys: [2], matches: ['[text="Step1"]'] },
                { key: 2, preKeys: [1], matches: ['[text="Step2"]'] }
              ]
            }
          ]
        }
      ]
    });

    const httpMock1 = new MockSsrfHttp();
    httpMock1.on("https://feed.example.test/a.json5", subA);
    httpMock1.on("https://feed.example.test/b.json5", subB);

    const run1 = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock1 }));
    expect(run1.output.sources).toHaveLength(1);
    expect(run1.output.sources[0]?.resolvedUrl).toBe("https://feed.example.test/a.json5");
    expect(run1.output.stats.redundantSkippedCount).toBe(1);
    const firstHash = run1.output.sources[0]?.fingerprints.contentHash;
    expect(firstHash).toBeDefined();

    // Flip enable: false -> true in Source A -> contentHash MUST change!
    const subAEnabled = makeNeutralSubJson5({
      id: 1401,
      name: "Source A",
      version: 1,
      apps: [
        {
          id: "com.example.app",
          groups: [
            {
              key: 0,
              name: "Cycle Group",
              enable: true,
              activityIds: ".MainActivity",
              rules: [
                { key: 1, preKeys: [2], matches: ['[text="Step1"]'] },
                { key: 2, preKeys: [1], matches: ['[text="Step2"]'] }
              ]
            }
          ]
        }
      ]
    });

    const httpMock2 = new MockSsrfHttp();
    httpMock2.on("https://feed.example.test/a.json5", subAEnabled);
    httpMock2.on("https://feed.example.test/b.json5", subB);

    const run2 = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock2 }));
    // Now A has enable:true and B has enable:false -> they differ and both are included!
    expect(run2.output.sources).toHaveLength(2);
    expect(run2.output.sources[0]?.fingerprints.contentHash).not.toBe(firstHash);
    expect(run2.output.sources[0]?.liveness.changeSignal).toBe("CONTENT_CHANGED");
  });
});
