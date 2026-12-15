import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DiskCustomRuleStoreAdapter,
  DiskDistPublishStoreAdapter,
  DiskReadonlyAuditPoolAdapter,
  DiskReadonlyVerifiedSourcesAdapter,
  writeFileAtomic
} from "../../src/adapters/storage/index.js";
import {
  ConsoleLoggerAdapter,
  ProcessEnvAdapter,
  SystemClockAdapter
} from "../../src/adapters/system/index.js";
import {
  type AggregateDeps,
  type AuditPoolOutput,
  type DiscoverConfig,
  DiscoverConfigSchema,
  ErrorCode,
  ExitCode,
  type GkdSubscriptionOutput,
  RepoSlugSchema,
  SafeRelPathSchema,
  Sha256HexSchema,
  SourceIdSchema,
  VerifiedSourcesOutputSchema
} from "../../src/contracts/index.js";
import { deriveStableGroupKey, runAggregate } from "../../src/stages/aggregate/index.js";
import {
  MemoryDistPublishStore,
  makeCustomFile,
  makeDefaultSubscribeConfig,
  makeFakeAggregateDeps,
  makePoolFromRawSubscriptions,
  makeSelectorGuard
} from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-agg-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function makeMinimalDiscoverConfig(overrides: Partial<DiscoverConfig> = {}): DiscoverConfig {
  return DiscoverConfigSchema.parse({
    schemaVersion: 1,
    self: { repo: "" },
    pinned: [],
    seeds: [],
    discover: {
      enabled: false,
      mode: "auto",
      topN: 10,
      maxProbeCandidates: 20,
      queries: {
        federatedTopic: { query: "topic:gkd-personal-feed", sort: "updated", quotaRatio: 0.3 },
        subscriptionTopic: { query: "topic:gkd-subscription", sort: "stars", quotaRatio: 0.4 },
        keywordQuery: { query: "gkd.json5", sort: "updated", quotaRatio: 0.3 }
      },
      excludeRepos: []
    },
    approvedDiscovered: [],
    blacklist: { repos: [], urlPrefixes: [] },
    limits: {
      maxSubscriptionBytes: 20 * 1024 * 1024,
      maxMetaBytes: 262144,
      maxDocBytes: 1048576,
      maxJsonDepth: 32,
      ttfbTimeoutMs: 15000,
      idleTimeoutMs: 15000,
      totalTimeoutMs: 60000,
      maxConcurrency: 5,
      maxRedirects: 3,
      maxEntriesPerSeed: 100,
      maxAggregatorHop: 1,
      maxConsecutiveFailures: 3
    },
    ...overrides
  });
}

describe("Step 3 (aggregate-distribute) Authoritative Acceptance Suite TC-01..TC-18", () => {
  it("TC-01: multi-source complementary aggregation, deterministic priority, preferredSources, exclusiveSource, and conflicting override", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:owner/disc",
          tier: "discover",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Disc",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 1, name: "弹窗广告-Disc弹窗", rules: '[text="CloseDisc"]' }]
              }
            ]
          }
        },
        {
          sourceId: "gh:owner/pin2",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 2,
            name: "Pin2",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 1, name: "更新提示-Pin2更新", rules: '[text="LaterPin2"]' }]
              }
            ]
          }
        },
        {
          sourceId: "gh:owner/pin1",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 3,
            name: "Pin1",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 1, name: "开屏广告-Pin1开屏", rules: '[text="SkipPin1"]' }]
              }
            ]
          }
        }
      ]
    });

    const sourcesCfg = makeMinimalDiscoverConfig({
      self: { repo: "alice/feed" },
      pinned: [
        { type: "repo", repo: RepoSlugSchema.parse("owner/pin1") },
        { type: "repo", repo: RepoSlugSchema.parse("owner/pin2") }
      ]
    });

    const customApps = [
      makeCustomFile(
        "custom/apps/com.example.demo.json5",
        "com.example.demo",
        `{
          id: "com.example.demo",
          name: "Demo App",
          groups: [
            { key: 0, name: "功能类-个人规则", rules: '[text="MyBtn"]' }
          ]
        }`
      )
    ];

    // 1) Default deterministic priority: custom > pinned[0] > pinned[1] > discover
    const store1 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }),
      sourcesCfg
    );
    const { deps: deps1 } = makeFakeAggregateDeps({ pool, distStore: store1, customApps });
    const res1 = await runAggregate(deps1);
    expect(res1.totalRules).toBe(4);
    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const names1 = gkd1.apps?.[0]?.groups.map((g) => g.name);
    expect(names1).toEqual([
      "功能类-个人规则 [custom]",
      "开屏广告-Pin1开屏 [owner/pin1]",
      "更新提示-Pin2更新 [owner/pin2]",
      "弹窗广告-Disc弹窗 [owner/disc]"
    ]);

    // 2) preferredSources elevates discover source over pinned
    const store2 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: {
          allowlist: ["com.example.demo"],
          perAppOverrides: {
            "com.example.demo": { preferredSources: ["gh:owner/disc"] }
          }
        }
      }),
      sourcesCfg
    );
    const { deps: deps2 } = makeFakeAggregateDeps({ pool, distStore: store2, customApps });
    await runAggregate(deps2);
    const gkd2 = JSON.parse(store2.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkd2.apps?.[0]?.groups.map((g) => g.name)).toEqual([
      "功能类-个人规则 [custom]",
      "弹窗广告-Disc弹窗 [owner/disc]",
      "开屏广告-Pin1开屏 [owner/pin1]",
      "更新提示-Pin2更新 [owner/pin2]"
    ]);

    // 3) exclusiveSource keeps only that single upstream (+ custom)
    const store3 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: {
          allowlist: ["com.example.demo"],
          perAppOverrides: {
            "com.example.demo": { exclusiveSource: "gh:owner/pin2" }
          }
        }
      }),
      sourcesCfg
    );
    const { deps: deps3 } = makeFakeAggregateDeps({ pool, distStore: store3, customApps });
    const res3 = await runAggregate(deps3);
    expect(res3.totalRules).toBe(2);
    const gkd3 = JSON.parse(store3.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkd3.apps?.[0]?.groups.map((g) => g.name)).toEqual([
      "功能类-个人规则 [custom]",
      "更新提示-Pin2更新 [owner/pin2]"
    ]);

    // 4) cross-file conflict: customApp.replaceUpstream=true + exclusiveSource -> ERR_CONFLICTING_APP_OVERRIDE
    const store4 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: {
          allowlist: ["com.example.demo"],
          perAppOverrides: {
            "com.example.demo": { exclusiveSource: "gh:owner/pin2" }
          }
        }
      }),
      sourcesCfg
    );
    const { deps: deps4 } = makeFakeAggregateDeps({
      pool,
      distStore: store4,
      customApps: [
        makeCustomFile(
          "custom/apps/com.example.demo.json5",
          "com.example.demo",
          `{ replaceUpstream: true, groups: [{ key: 0, name: "功能类-个人", rules: '[text="X"]' }] }`
        )
      ]
    });
    await expect(runAggregate(deps4)).rejects.toMatchObject({
      code: ErrorCode.ERR_CONFLICTING_APP_OVERRIDE
    });
  });

  it("TC-02: atomic dependency cluster dedup protection and pre-dedup category pruning", async () => {
    const r1Rule = { key: 1, matches: '[text="R1"]' };
    const r2Rule = { key: 2, preKeys: [1], matches: '[text="R2"]' };
    const r3Rule = { key: 3, matches: '[text="R3"]' };

    // Part 1: R1 in A; B has group 1 (R1' + R2 with preKeys:[1]) and group 2 (R1'' alone)
    const pool1 = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:owner/src-a",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "A",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  { key: 1, name: "开屏广告-A", rules: [r1Rule] },
                  { key: 2, name: "功能类-R3", rules: [r3Rule] }
                ]
              }
            ]
          }
        },
        {
          sourceId: "gh:owner/src-b",
          tier: "discover",
          kind: "original",
          subscriptionObj: {
            id: 2,
            name: "B",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  { key: 10, name: "弹窗广告-Cluster", rules: [r1Rule, r2Rule] },
                  { key: 11, name: "弹窗广告-DupSingle", rules: [r1Rule] },
                  { key: 12, name: "开屏广告-R3", rules: [r3Rule] }
                ]
              }
            ]
          }
        }
      ]
    });

    const sourcesCfg = makeMinimalDiscoverConfig({
      self: { repo: "alice/feed" },
      pinned: [{ type: "repo", repo: RepoSlugSchema.parse("owner/src-a") }]
    });

    const store1 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        filters: { categories: { exclude: [5] } } // Exclude category 5 ("功能类") BEFORE dedup!
      }),
      sourcesCfg
    );
    const { deps: deps1 } = makeFakeAggregateDeps({ pool: pool1, distStore: store1 });
    const res1 = await runAggregate(deps1);

    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const groups = gkd1.apps?.[0]?.groups ?? [];
    // Expected:
    // - A's 开屏广告-A (R1)
    // - B's 弹窗广告-Cluster (R1' + R2 preserved together because R2 is novel!)
    // - B's 弹窗广告-DupSingle (R1'') is deduped away
    // - A's 功能类-R3 was pruned by exclude:[5] BEFORE dedup, so B's 开屏广告-R3 SURVIVES!
    expect(groups.map((g) => g.name)).toEqual([
      "开屏广告-A [owner/src-a]",
      "弹窗广告-Cluster [owner/src-b]",
      "开屏广告-R3 [owner/src-b]"
    ]);
    expect(res1.partialOverlapPreservedCount).toBe(1);
    expect(res1.dedupEliminatedRuleCount).toBe(1);

    // Part 2: When R2 is ALSO in Source A (same cluster), Source B's cluster is completely eliminated
    const pool2 = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:owner/src-a",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "A",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 1, name: "开屏广告-A", rules: [r1Rule, r2Rule] }]
              }
            ]
          }
        },
        {
          sourceId: "gh:owner/src-b",
          tier: "discover",
          kind: "original",
          subscriptionObj: {
            id: 2,
            name: "B",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 10, name: "弹窗广告-Cluster", rules: [r1Rule, r2Rule] }]
              }
            ]
          }
        }
      ]
    });
    const store2 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }),
      sourcesCfg
    );
    const { deps: deps2 } = makeFakeAggregateDeps({ pool: pool2, distStore: store2 });
    const res2 = await runAggregate(deps2);
    const gkd2 = JSON.parse(store2.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkd2.apps?.[0]?.groups.length).toBe(1);
    expect(res2.dedupEliminatedRuleCount).toBe(2);
  });

  it("TC-03: stable Int32 groupKey across group additions/removals and deterministic linear collision probing", async () => {
    const subA = {
      id: 1,
      name: "A",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            { key: 5, name: "开屏广告-Target", rules: '[text="Target"]' },
            { key: 9, name: "弹窗广告-Extra", rules: '[text="Extra"]' }
          ]
        }
      ]
    };
    const subB = {
      id: 1,
      name: "A",
      version: 2,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            { key: 1, name: "更新提示-NewBefore", rules: '[text="NewBefore"]' },
            { key: 5, name: "开屏广告-Target", rules: '[text="Target"]' }
          ]
        }
      ]
    };

    const store1 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } })
    );
    const pool1 = makePoolFromRawSubscriptions({
      sources: [{ sourceId: "gh:o/s", tier: "pinned", kind: "original", subscriptionObj: subA }]
    });
    await runAggregate(makeFakeAggregateDeps({ pool: pool1, distStore: store1 }).deps);
    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const targetKey1 = gkd1.apps?.[0]?.groups.find((g) => g.name.includes("Target"))?.key;

    const store2 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } })
    );
    const pool2 = makePoolFromRawSubscriptions({
      sources: [{ sourceId: "gh:o/s", tier: "pinned", kind: "original", subscriptionObj: subB }]
    });
    await runAggregate(makeFakeAggregateDeps({ pool: pool2, distStore: store2 }).deps);
    const gkd2 = JSON.parse(store2.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const targetKey2 = gkd2.apps?.[0]?.groups.find((g) => g.name.includes("Target"))?.key;

    expect(targetKey1).toBeDefined();
    expect(targetKey1).toBe(targetKey2);
    expect(targetKey1).toBeGreaterThanOrEqual(1);
    expect(targetKey1).toBeLessThanOrEqual(2_147_483_646);

    // Collision probing verification
    const used = new Set<number>();
    const k1 = deriveStableGroupKey("upstream::gh:o/s::com.example.demo::g:5::e:1", used);
    // Calling again with identical identity simulates an exact mod collision
    const k2 = deriveStableGroupKey("upstream::gh:o/s::com.example.demo::g:5::e:1", used);
    expect(k2).toBe((k1 % 2_147_483_646) + 1);
    expect(k1).not.toBe(k2);
    expect(used.size).toBe(2);
  });

  it("TC-04: compact ruleKey renumbering (0..m-1) and preKeys/actionCdKey/actionMaximumKey rewriting", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  {
                    key: 7,
                    name: "弹窗广告-Chain",
                    rules: [
                      { key: 10, matches: '[text="Step0"]' },
                      { key: 25, matches: '[text="DroppedIndependent"]' },
                      {
                        key: 40,
                        preKeys: [10],
                        actionCdKey: 10,
                        actionMaximumKey: 10,
                        matches: '[text="Step1"]'
                      }
                    ]
                  }
                ]
              }
            ]
          }
        }
      ]
    });

    const fp25 = pool.sources[0]?.rules[1]?.ruleFingerprint ?? "";
    const store = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        ruleOverrides: {
          byFingerprint: { [fp25]: { action: "drop" } }
        }
      })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: store }).deps);
    const gkd = JSON.parse(store.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const firstGrp = gkd.apps?.[0]?.groups[0] as
      | { rules: Array<Record<string, unknown>> }
      | undefined;
    const rules = firstGrp?.rules ?? [];

    expect(rules.length).toBe(2);
    expect(rules[0]?.key).toBe(0);
    expect(rules[1]?.key).toBe(1);
    expect(rules[1]?.preKeys).toEqual([0]);
    expect(rules[1]?.actionCdKey).toBe(0);
    expect(rules[1]?.actionMaximumKey).toBe(0);
  });

  it("TC-05: allowlist vs all_except filtering and pool-catalog.json accuracy", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.a",
                name: "App A",
                groups: [{ key: 0, name: "开屏-A", rules: '[text="A"]' }]
              },
              {
                id: "com.example.b",
                name: "App B",
                groups: [{ key: 0, name: "弹窗-B", rules: '[text="B"]' }]
              },
              {
                id: "com.example.c",
                name: "App C",
                groups: [{ key: 0, name: "更新-C", rules: '[text="C"]' }]
              }
            ]
          }
        }
      ]
    });
    const customApps = [
      makeCustomFile(
        "custom/apps/com.example.custom.json5",
        "com.example.custom",
        `{ name: "Custom App", groups: [{ key: 0, name: "功能类-C", rules: '[text="Custom"]' }] }`
      )
    ];

    // 1) allowlist: ["com.example.a"] -> outputs com.example.a + com.example.custom
    const storeAllow = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { mode: "allowlist", allowlist: ["com.example.a"] }
      })
    );
    const resAllow = await runAggregate(
      makeFakeAggregateDeps({ pool, distStore: storeAllow, customApps }).deps
    );
    const gkdAllow = JSON.parse(storeAllow.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkdAllow.apps?.map((a) => a.id)).toEqual(["com.example.a", "com.example.custom"]);
    expect(resAllow.catalog.totalAppsCount).toBe(4);
    expect(resAllow.catalog.apps.find((a) => a.appId === "com.example.a")?.isSubscribed).toBe(true);
    expect(resAllow.catalog.apps.find((a) => a.appId === "com.example.b")?.isSubscribed).toBe(
      false
    );
    expect(
      resAllow.catalog.apps.find((a) => a.appId === "com.example.custom")?.hasCustomRules
    ).toBe(true);

    // 2) all_except with blocklist: ["com.example.b"]
    const storeBlock = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { mode: "all_except", blocklist: ["com.example.b"] }
      })
    );
    const resBlock = await runAggregate(
      makeFakeAggregateDeps({ pool, distStore: storeBlock, customApps }).deps
    );
    const gkdBlock = JSON.parse(storeBlock.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkdBlock.apps?.map((a) => a.id)).toEqual([
      "com.example.a",
      "com.example.c",
      "com.example.custom"
    ]);
    expect(resBlock.catalog.filterMode).toBe("all_except");
    expect(resBlock.catalog.apps.find((a) => a.appId === "com.example.b")?.isSubscribed).toBe(
      false
    );
  });

  it("TC-06: standard category classification, <=80 codepoint middle truncation preserving head/tail, and prefix conflict error", async () => {
    const longTitle = `开屏广告-${"非常长的标题内容".repeat(15)}`;
    const pool = makePoolFromRawSubscriptions({ sources: [] });
    const customApps = [
      makeCustomFile(
        "custom/apps/com.example.demo.json5",
        "com.example.demo",
        JSON.stringify({
          groups: [{ key: 0, name: longTitle, rules: ['[text="Skip"]'] }]
        })
      )
    ];

    const store = new MemoryDistPublishStore(makeDefaultSubscribeConfig());
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: store, customApps }).deps);
    const gkd = JSON.parse(store.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const outName = gkd.apps?.[0]?.groups[0]?.name ?? "";
    expect(outName.startsWith("开屏广告-")).toBe(true);
    expect(outName.endsWith(" [custom]")).toBe(true);
    expect(outName).toContain("…");
    expect(Array.from(outName).length).toBeLessThanOrEqual(80);
    expect(gkd.categories).toEqual([{ key: 0, name: "开屏广告", enable: true }]);

    // Prefix conflict test (bypassing Zod refine via direct object construction to test stage validator too)
    const badSubscribe = makeDefaultSubscribeConfig();
    badSubscribe.filters.categories.customMappings = [
      { key: 10, name: "广告", keywords: ["ad"] },
      { key: 11, name: "广告弹窗", keywords: ["popup"] }
    ];
    const storeBad = new MemoryDistPublishStore(badSubscribe);
    await expect(
      runAggregate(makeFakeAggregateDeps({ pool, distStore: storeBad, customApps }).deps)
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CATEGORY_MAPPING });
  });

  it("TC-07: mixed enable dependency cluster stays intact in unique e:0 subgroup and respects includeDisabledGroups", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  {
                    key: 3,
                    name: "弹窗广告-Mixed",
                    rules: [
                      { key: 0, enable: false, matches: '[text="R0"]' },
                      { key: 1, enable: true, preKeys: [0], matches: '[text="R1"]' },
                      { key: 2, enable: true, matches: '[text="DisableMe"]' }
                    ]
                  }
                ]
              }
            ]
          }
        }
      ]
    });

    const fp2 = pool.sources[0]?.rules[2]?.ruleFingerprint ?? "";

    // 1) includeDisabledGroups: false -> pruned cleanly
    const storePrune = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        filters: { includeDisabledGroups: false },
        ruleOverrides: { byFingerprint: { [fp2]: { action: "disable" } } }
      })
    );
    const resPrune = await runAggregate(
      makeFakeAggregateDeps({ pool, distStore: storePrune }).deps
    );
    expect(resPrune.totalRules).toBe(0);

    // 2) includeDisabledGroups: true -> merged into single e:0 group without breaking R0->R1 or colliding groupIdentity
    const storeKeep = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        filters: { includeDisabledGroups: true },
        ruleOverrides: { byFingerprint: { [fp2]: { action: "disable" } } }
      })
    );
    const resKeep = await runAggregate(makeFakeAggregateDeps({ pool, distStore: storeKeep }).deps);
    expect(resKeep.totalRules).toBe(3);
    const gkdKeep = JSON.parse(storeKeep.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const groups = gkdKeep.apps?.[0]?.groups ?? [];
    expect(groups.length).toBe(1);
    expect((groups[0] as { enable?: boolean }).enable).toBe(false);
    expect(groups[0]?.name.endsWith(" [已禁用]")).toBe(true);
    const outRules = (groups[0] as { rules: Array<Record<string, unknown>> }).rules;
    expect(outRules.length).toBe(3);
    expect(outRules[1]?.preKeys).toEqual([0]);
  });

  it("TC-08: globalRules sensitivePackagesSnapshot injection, HR-04 override respect, wildcard expansion, and custom/global exemption", async () => {
    const pool = makePoolFromRawSubscriptions({
      sensitivePackagesSnapshot: ["com.example.bank", "com.example.vip", "com.example.pay.*"],
      sources: [
        {
          sourceId: "gh:o/normal",
          tier: "pinned",
          kind: "original",
          decisionSource: "STATIC_AUTO",
          subscriptionObj: {
            id: 1,
            name: "NormalGlobal",
            version: 1,
            apps: [
              {
                id: "com.example.pay.wallet",
                groups: [{ key: 0, name: "开屏-Wallet", rules: '[text="Skip"]' }]
              }
            ],
            globalGroups: [
              {
                key: 0,
                name: "开屏广告-全局Normal",
                matchAnyApp: true,
                matchSystemApp: true,
                matchLauncher: true,
                apps: [{ id: "com.example.bank", enable: true }],
                rules: '[text="SkipNormal"]'
              }
            ]
          }
        },
        {
          sourceId: "gh:o/hr04",
          tier: "pinned",
          kind: "original",
          decisionSource: "HUMAN_OVERRIDDEN_HARD_REJECT",
          subscriptionObj: {
            id: 2,
            name: "Hr04Global",
            version: 1,
            globalGroups: [
              {
                key: 0,
                name: "开屏广告-全局HR04",
                matchAnyApp: true,
                apps: [{ id: "com.example.vip", enable: true }],
                rules: '[text="SkipVip"]'
              }
            ]
          }
        }
      ]
    });

    const customGlobals = [
      makeCustomFile(
        "custom/global/my-global.json5",
        "my-global",
        `{
          groups: [
            {
              key: 0,
              name: "功能类-我的全局",
              matchAnyApp: true,
              matchSystemApp: true,
              rules: '[text="MyGlobal"]'
            }
          ]
        }`
      )
    ];

    // 1) Normal + HR-04 + custom/global all active
    const store1 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.pay.wallet"] },
        globalRules: { enabled: true, blockSources: [], maxGroups: 20 }
      })
    );
    const res1 = await runAggregate(
      makeFakeAggregateDeps({ pool, distStore: store1, customGlobals }).deps
    );
    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const gg1 = gkd1.globalGroups ?? [];
    expect(gg1.length).toBe(3);

    const customOut = gg1.find((g) => g.name.includes("我的全局")) as Record<string, unknown>;
    expect(customOut).toBeDefined();
    expect(customOut.matchSystemApp).toBe(true);
    expect(customOut.apps).toBeUndefined(); // custom/global exempt by default

    const normalOut = gg1.find((g) => g.name.includes("全局Normal")) as Record<string, unknown>;
    expect(normalOut).toBeDefined();
    expect(normalOut.matchSystemApp).toBe(false);
    expect(normalOut.matchLauncher).toBe(false);
    expect(normalOut.apps).toEqual([
      { id: "com.example.bank", enable: false },
      { id: "com.example.pay.wallet", enable: false },
      { id: "com.example.vip", enable: false }
    ]);

    const hr04Out = gg1.find((g) => g.name.includes("全局HR04")) as Record<string, unknown>;
    expect(hr04Out).toBeDefined();
    expect(hr04Out.matchSystemApp).toBe(false);
    expect(hr04Out.matchLauncher).toBe(false);
    expect(hr04Out.apps).toEqual([
      { id: "com.example.bank", enable: false },
      { id: "com.example.pay.wallet", enable: false },
      { id: "com.example.vip", enable: true } // HR-04 human override preserved!
    ]);

    expect(res1.warnings?.some((w) => w.includes("GLOBAL_SENSITIVE_WILDCARD_UNEXPANDED"))).toBe(
      true
    );
    expect(res1.warnings?.some((w) => w.includes("HUMAN_OVERRIDDEN_SENSITIVE_GLOBAL_APP"))).toBe(
      true
    );
    expect(store1.reportMarkdown).toContain("HUMAN_OVERRIDDEN_SENSITIVE_GLOBAL_APP");
    expect(store1.reportMarkdown).toContain("GLOBAL_SENSITIVE_WILDCARD_UNEXPANDED");

    // 2) globalRules.enabled: false does NOT disable custom/global/
    const store2 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        globalRules: { enabled: false, blockSources: [], maxGroups: 20 }
      })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: store2, customGlobals }).deps);
    const gkd2 = JSON.parse(store2.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkd2.globalGroups?.length).toBe(1);
    expect(gkd2.globalGroups?.[0]?.name).toBe("功能类-我的全局 [custom]");
  });

  it("TC-09: custom/ append, replaceUpstream OR-merge, duplicate extension conflict, and HR crash guards", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 1, name: "弹窗广告-Upstream", rules: '[text="Up"]' }]
              }
            ]
          }
        }
      ]
    });

    // 1) replaceUpstream via customApp=true drops upstream
    const store1 = new MemoryDistPublishStore(makeDefaultSubscribeConfig());
    await runAggregate(
      makeFakeAggregateDeps({
        pool,
        distStore: store1,
        customApps: [
          makeCustomFile(
            "custom/apps/com.example.demo.json5",
            "com.example.demo",
            `{ replaceUpstream: true, groups: [{ key: 0, name: "功能类-My", rules: '[text="Me"]' }] }`
          )
        ]
      }).deps
    );
    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkd1.apps?.[0]?.groups.map((g) => g.name)).toEqual(["功能类-My [custom]"]);

    // 2) Duplicate .json5 + .json on disk -> ERR_DUPLICATE_CUSTOM_APP
    const ws = makeTempDir();
    await writeFileAtomic(
      path.join(ws, "custom/apps/com.example.a.json5"),
      `{ groups: [{ name: "X", rules: ['[text="A"]'] }] }`
    );
    await writeFileAtomic(
      path.join(ws, "custom/apps/com.example.a.json"),
      `{ "groups": [{ "name": "X", "rules": ["[text=\\"A\\"]"] }] }`
    );
    const customDisk = new DiskCustomRuleStoreAdapter(ws);
    await expect(customDisk.listCustomAppFiles()).rejects.toMatchObject({
      code: ErrorCode.ERR_DUPLICATE_CUSTOM_APP
    });

    // 3) ReDoS in custom/ -> HR-02 Fail-Closed
    const storeReDos = new MemoryDistPublishStore(makeDefaultSubscribeConfig());
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: storeReDos,
          customApps: [
            makeCustomFile(
              "custom/apps/com.example.demo.json5",
              "com.example.demo",
              `{ groups: [{ name: "X", rules: ['[text~="(a+)+b"]'] }] }`
            )
          ]
        }).deps
      )
    ).rejects.toMatchObject({
      code: ErrorCode.HR_02,
      exitCode: ExitCode.SECURITY_OR_FUSE_ABORT
    });

    // 4) replaceUpstream=true without custom/ -> ERR_REPLACE_UPSTREAM_WITHOUT_CUSTOM
    const storeNoCustom = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: {
          allowlist: ["com.example.demo"],
          perAppOverrides: { "com.example.demo": { replaceUpstream: true } }
        }
      })
    );
    await expect(
      runAggregate(makeFakeAggregateDeps({ pool, distStore: storeNoCustom }).deps)
    ).rejects.toMatchObject({ code: ErrorCode.ERR_REPLACE_UPSTREAM_WITHOUT_CUSTOM });
  });

  it("TC-10: ruleOverrides disable & drop bidirectional cascade closure (CASCADE_DROPPED & CASCADE_DROPPED_ORPHAN_PRECURSOR)", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  {
                    key: 1,
                    name: "弹窗广告-Chain",
                    rules: [
                      { key: 0, matches: '[text="R0_Precursor"]' },
                      { key: 1, preKeys: [0], matches: '[text="R1_Middle"]' },
                      { key: 2, actionCdKey: 1, matches: '[text="R2_CdFollower"]' }
                    ]
                  },
                  {
                    key: 2,
                    name: "功能类-TwoDisable",
                    rules: [
                      { key: 0, matches: '[text="D0"]' },
                      { key: 1, matches: '[text="D1"]' }
                    ]
                  }
                ]
              }
            ]
          }
        }
      ]
    });

    const r1Fp = pool.sources[0]?.rules[1]?.ruleFingerprint ?? "";
    const d0Fp = pool.sources[0]?.rules[3]?.ruleFingerprint ?? "";
    const d1Fp = pool.sources[0]?.rules[4]?.ruleFingerprint ?? "";

    // 1a) drop R1 default (keepOrphanPrecursors omitted) -> R2 forward dropped, R0 backward orphan dropped!
    const store1 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        filters: { includeDisabledGroups: true },
        ruleOverrides: {
          byFingerprint: {
            [r1Fp]: { action: "drop" },
            [d0Fp]: { action: "disable" },
            [d1Fp]: { action: "disable" }
          }
        }
      })
    );
    const res1 = await runAggregate(makeFakeAggregateDeps({ pool, distStore: store1 }).deps);
    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    // Group 1 completely eliminated; Group 2 merged into single e:0 group with 2 rules!
    expect(res1.totalRules).toBe(2);
    expect(gkd1.apps?.[0]?.groups.length).toBe(1);
    expect(gkd1.apps?.[0]?.groups[0]?.name).toBe("功能类-TwoDisable [o/s] [已禁用]");
    expect(store1.reportMarkdown).toContain("CASCADE_DROPPED_ORPHAN_PRECURSOR");
    expect(store1.reportMarkdown).toContain("CASCADE_DROPPED");

    // 1b) drop R1 with keepOrphanPrecursors: true -> R2 dropped, R0 PRESERVED!
    const store2 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        ruleOverrides: {
          byFingerprint: {
            [r1Fp]: { action: "drop", keepOrphanPrecursors: true }
          }
        }
      })
    );
    const res2 = await runAggregate(makeFakeAggregateDeps({ pool, distStore: store2 }).deps);
    const gkd2 = JSON.parse(store2.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const chainRules = (
      gkd2.apps?.[0]?.groups.find((g) => g.name.includes("Chain")) as {
        rules: Array<Record<string, unknown>>;
      }
    )?.rules;
    expect(chainRules.length).toBe(1);
    expect(chainRules[0]?.matches).toEqual(['[text="R0_Precursor"]']);
    expect(res2.totalRules).toBe(3); // R0 + D0 + D1
  });

  it("TC-11: feed.meta.json kind/hop derivation (0/1/2/fallback) and stale removal on disable/empty", async () => {
    const emptyPool = makePoolFromRawSubscriptions({ sources: [] });
    const customApps = [
      makeCustomFile(
        "custom/apps/com.example.demo.json5",
        "com.example.demo",
        `{ groups: [{ key: 0, name: "开屏-My", rules: '[text="Skip"]' }] }`
      )
    ];

    // Scenario A: pure custom -> original, hop=0
    const storeA = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig(),
      makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } })
    );
    const resA = await runAggregate(
      makeFakeAggregateDeps({ pool: emptyPool, distStore: storeA, customApps }).deps
    );
    expect(resA.feedMeta?.kind).toBe("original");
    expect(resA.feedMeta?.hop).toBe(0);
    expect(resA.feedMeta?.upstreams).toEqual([]);

    // Scenario B: hop=0 upstream -> aggregator, hop=1
    const poolUp0 = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:up/zero",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Up0",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 0, name: "开屏-U0", rules: '[text="U0"]' }]
              }
            ]
          }
        }
      ]
    });
    const verified0 = VerifiedSourcesOutputSchema.parse({
      schemaVersion: 1,
      generatedAt: "2026-12-12T00:00:00.000Z",
      discoverMode: "auto",
      partialRun: false,
      warnings: [],
      stats: {
        totalProbed: 1,
        verifiedCount: 1,
        changedSinceLastDiscoverCount: 1,
        degradedCachedCount: 0,
        redundantSkippedCount: 0,
        deadCount: 0,
        pendingApprovalCount: 0
      },
      sources: [
        {
          sourceId: SourceIdSchema.parse("gh:up/zero"),
          tier: "pinned",
          kind: "original",
          repo: RepoSlugSchema.parse("up/zero"),
          resolvedUrl: "https://raw.githubusercontent.com/up/zero/main/dist/gkd.json5",
          mirrorUrls: [],
          locateLevel: 1,
          cachedBlobPath: SafeRelPathSchema.parse(`.cache/discover/blobs/${"a".repeat(64)}.json5`),
          rawFileSha256: Sha256HexSchema.parse("a".repeat(64)),
          byteSize: 100,
          subscriptionMeta: {
            id: 1,
            name: "Up0",
            version: 1,
            appCount: 1,
            globalGroupCount: 0,
            validRuleCount: 1
          },
          fingerprints: {
            contentHash: Sha256HexSchema.parse("b".repeat(64)),
            metadataHash: Sha256HexSchema.parse("c".repeat(64)),
            totalRuleCount: 1,
            novelRuleCount: 1,
            novelAppCount: 1,
            novelGlobalRuleCount: 0,
            overlapRatio: 0,
            fingerprintIndexPath: SafeRelPathSchema.parse(
              `.cache/discover/fingerprints/${"b".repeat(64)}.json`
            )
          },
          liveness: {
            status: "ALIVE",
            changeSignal: "FIRST_SEEN",
            changedSinceLastDiscover: true,
            lastSubstantiveChangeAt: null,
            emptyBumpStreak: 0,
            consecutiveFailures: 0,
            lastVerifiedAt: "2026-12-12T00:00:00.000Z"
          },
          federation: { hasFeedMeta: false, hop: 0, upstreams: [], cycleWarning: false }
        }
      ]
    });

    const storeB = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }),
      makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } })
    );
    const resB = await runAggregate(
      makeFakeAggregateDeps({ pool: poolUp0, distStore: storeB, verifiedSources: verified0 }).deps
    );
    expect(resB.feedMeta?.kind).toBe("aggregator");
    expect(resB.feedMeta?.hop).toBe(1);

    // Scenario C: hop=1 upstream -> hop=2
    const verified1 = structuredClone(verified0);
    const firstVerified = verified1.sources[0];
    if (firstVerified) {
      firstVerified.kind = "aggregator";
      firstVerified.federation.hop = 1;
    }
    const storeC = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }),
      makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } })
    );
    const resC = await runAggregate(
      makeFakeAggregateDeps({ pool: poolUp0, distStore: storeC, verifiedSources: verified1 }).deps
    );
    expect(resC.feedMeta?.hop).toBe(2);

    // Scenario D: missing verified-sources.json with aggregator upstream -> conservative hop=2 + WARN_VERIFIED_SOURCES_FALLBACK
    const poolAgg = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:up/agg",
          tier: "pinned",
          kind: "aggregator",
          subscriptionObj: {
            id: 2,
            name: "Agg",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 0, name: "开屏-Agg", rules: '[text="Agg"]' }]
              }
            ]
          }
        }
      ]
    });
    const storeD = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }),
      makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } })
    );
    const resD = await runAggregate(
      makeFakeAggregateDeps({ pool: poolAgg, distStore: storeD, verifiedSources: null }).deps
    );
    expect(resD.feedMeta?.hop).toBe(2);
    expect(resD.warnings?.some((w) => w.includes("WARN_VERIFIED_SOURCES_FALLBACK"))).toBe(true);

    // Scenario E: stale feed.meta.json on disk removed when federation.enabled=false
    const ws = makeTempDir();
    await writeFileAtomic(path.join(ws, "feed.meta.json"), JSON.stringify({ stale: true }));
    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(emptyPool));
    await writeFileAtomic(
      path.join(ws, "custom/apps/com.example.demo.json5"),
      `{ groups: [{ key: 0, name: "开屏-My", rules: '[text="Skip"]' }] }`
    );
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(makeDefaultSubscribeConfig({ federation: { enabled: false } }))
    );
    await writeFileAtomic(
      path.join(ws, "config/sources.json"),
      JSON.stringify(makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } }))
    );
    const diskDeps: AggregateDeps = {
      clock: new SystemClockAdapter(),
      logger: new ConsoleLoggerAdapter({ silent: true }),
      env: new ProcessEnvAdapter(),
      gitIdentity: { getOriginRemoteUrl: async () => null, getCurrentBranch: async () => null },
      poolReader: new DiskReadonlyAuditPoolAdapter(ws),
      verifiedSourcesReader: new DiskReadonlyVerifiedSourcesAdapter(ws),
      customRuleStore: new DiskCustomRuleStoreAdapter(ws),
      selectorGuard: makeSelectorGuard(),
      distStore: new DiskDistPublishStoreAdapter(ws)
    };
    const resE = await runAggregate(diskDeps);
    expect(resE.feedMeta).toBeUndefined();
    expect(existsSync(path.join(ws, "feed.meta.json"))).toBe(false);
  });

  it("TC-12: anti-empty-bump version state machine and zero-overwrite timestamp-stripped report", async () => {
    const ws = makeTempDir();
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 0, name: "开屏-S", rules: '[text="Skip"]' }]
              }
            ]
          }
        }
      ]
    });

    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(pool));
    await writeFileAtomic(
      path.join(ws, "config/sources.json"),
      JSON.stringify(makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } }))
    );
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }))
    );

    const makeDiskDeps = (nowIso: string): AggregateDeps => ({
      clock: { now: () => new Date(nowIso), nowIso: () => nowIso as `${string}Z` },
      logger: new ConsoleLoggerAdapter({ silent: true }),
      env: new ProcessEnvAdapter(),
      gitIdentity: { getOriginRemoteUrl: async () => null, getCurrentBranch: async () => null },
      poolReader: new DiskReadonlyAuditPoolAdapter(ws),
      verifiedSourcesReader: new DiskReadonlyVerifiedSourcesAdapter(ws),
      customRuleStore: new DiskCustomRuleStoreAdapter(ws),
      selectorGuard: makeSelectorGuard(),
      distStore: new DiskDistPublishStoreAdapter(ws)
    });

    // Seed version 5 on disk
    await runAggregate(makeDiskDeps("2026-12-12T01:00:00.000Z"));
    const seeded = JSON.parse(readFileSync(path.join(ws, "dist/gkd.json5"), "utf8")) as Record<
      string,
      unknown
    >;
    seeded.version = 5;
    await writeFileAtomic(path.join(ws, "dist/gkd.json5"), `${JSON.stringify(seeded, null, 2)}\n`);
    const reportBefore = readFileSync(path.join(ws, "dist/audit-report.md"), "utf8");
    const reportV5 = reportBefore.replace("v1 (ID:", "v5 (ID:");
    await writeFileAtomic(path.join(ws, "dist/audit-report.md"), reportV5);
    // Delete .cache/aggregate/ to prove reliance on disk git baseline
    rmSync(path.join(ws, ".cache/aggregate"), { recursive: true, force: true });

    // 1) Re-run later with unchanged rules -> changed:false, version:5, report NOT overwritten (still has 01:00:00 timestamp!)
    const res1 = await runAggregate(makeDiskDeps("2026-12-12T09:00:00.000Z"));
    expect(res1.changed).toBe(false);
    expect(res1.version).toBe(5);
    expect(readFileSync(path.join(ws, "dist/audit-report.md"), "utf8")).toBe(reportV5);

    // 2) Change subscription.name with bumpVersionOnMetadataChange: false -> changed:false, version:5
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(
        makeDefaultSubscribeConfig({
          subscription: { name: "Renamed Feed" },
          apps: { allowlist: ["com.example.demo"] },
          distribution: { bumpVersionOnMetadataChange: false }
        })
      )
    );
    const res2 = await runAggregate(makeDiskDeps("2026-12-12T10:00:00.000Z"));
    expect(res2.changed).toBe(false);
    expect(res2.version).toBe(5);
    expect(readFileSync(path.join(ws, "dist/audit-report.md"), "utf8")).toBe(reportV5);

    // 3) Change updateUrl channel -> bumps strictly to version 6!
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(
        makeDefaultSubscribeConfig({
          subscription: { name: "Renamed Feed" },
          apps: { allowlist: ["com.example.demo"] },
          distribution: { primaryChannel: "jsdelivr" }
        })
      )
    );
    const res3 = await runAggregate(makeDiskDeps("2026-12-12T11:00:00.000Z"));
    expect(res3.changed).toBe(true);
    expect(res3.version).toBe(6);

    // 4) Unit test for bumpVersionOnMetadataChange: true with Fake store supplying prevDisplayDigest
    const fakeStore = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        apps: { allowlist: ["com.example.demo"] },
        distribution: { bumpVersionOnMetadataChange: false }
      }),
      makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: fakeStore }).deps);
    fakeStore.subscribeConfig = makeDefaultSubscribeConfig({
      subscription: { name: "Display Name Changed" },
      apps: { allowlist: ["com.example.demo"] },
      distribution: { bumpVersionOnMetadataChange: true }
    });
    const resMetaBump = await runAggregate(
      makeFakeAggregateDeps({ pool, distStore: fakeStore }).deps
    );
    expect(resMetaBump.changed).toBe(true);
    expect(resMetaBump.version).toBe(2);
  });

  it("TC-13: cold-start 0 rules produces no gkd.json5/version and cleans feed.meta.json; live 0-rule triggers ERR_ZERO_OUTPUT_FUSE", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 0, name: "开屏-S", rules: '[text="Skip"]' }]
              }
            ]
          }
        }
      ]
    });

    // Scenario A: Cold start (allowlist: [], no prior dist)
    const wsCold = makeTempDir();
    await writeFileAtomic(path.join(wsCold, "feed.meta.json"), JSON.stringify({ stale: true }));
    await writeFileAtomic(path.join(wsCold, ".cache/audit/audit-pool.json"), JSON.stringify(pool));
    await writeFileAtomic(
      path.join(wsCold, "config/subscribe.json"),
      JSON.stringify(makeDefaultSubscribeConfig({ apps: { allowlist: [] } }))
    );

    const coldDeps: AggregateDeps = {
      clock: new SystemClockAdapter(),
      logger: new ConsoleLoggerAdapter({ silent: true }),
      env: new ProcessEnvAdapter(),
      gitIdentity: { getOriginRemoteUrl: async () => null, getCurrentBranch: async () => null },
      poolReader: new DiskReadonlyAuditPoolAdapter(wsCold),
      verifiedSourcesReader: new DiskReadonlyVerifiedSourcesAdapter(wsCold),
      customRuleStore: new DiskCustomRuleStoreAdapter(wsCold),
      selectorGuard: makeSelectorGuard(),
      distStore: new DiskDistPublishStoreAdapter(wsCold)
    };
    const resCold = await runAggregate(coldDeps);
    expect(resCold.changed).toBe(false);
    expect(resCold.totalRules).toBe(0);
    expect(existsSync(path.join(wsCold, "dist/gkd.json5"))).toBe(false);
    expect(existsSync(path.join(wsCold, "dist/gkd.version.json5"))).toBe(false);
    expect(existsSync(path.join(wsCold, "feed.meta.json"))).toBe(false);

    const setApps = (allowlist: string[]) =>
      coldDeps.distStore.saveSubscribeConfig(makeDefaultSubscribeConfig({ apps: { allowlist } }));
    await setApps(["com.example.demo"]);
    expect((await runAggregate(coldDeps)).version).toBe(1);
    await setApps([]);
    expect(await runAggregate(coldDeps, { allowEmptyOutput: true })).toMatchObject({
      changed: true,
      totalRules: 0,
      version: 2
    });
    expect(await runAggregate(coldDeps)).toMatchObject({ changed: false, version: 2 });
    await setApps(["com.example.demo"]);
    expect((await runAggregate(coldDeps)).version).toBe(3);
    const distPath = path.join(wsCold, "dist/gkd.json5");
    await writeFileAtomic(distPath, "{broken");
    await expect(runAggregate(coldDeps)).rejects.toMatchObject({
      code: ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA
    });
    expect(readFileSync(distPath, "utf8")).toBe("{broken");

    // Scenario B: Live zero-rule fuse
    const storeLive = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: storeLive }).deps);
    const prevGkd = storeLive.gkdJson5;

    // Now drop allowlist to [] -> 0 rules while prevRuleCount > 0
    storeLive.subscribeConfig = makeDefaultSubscribeConfig({ apps: { allowlist: [] } });
    await expect(
      runAggregate(makeFakeAggregateDeps({ pool, distStore: storeLive }).deps)
    ).rejects.toMatchObject({
      code: ErrorCode.ERR_ZERO_OUTPUT_FUSE,
      exitCode: ExitCode.SECURITY_OR_FUSE_ABORT
    });
    expect(storeLive.gkdJson5).toBe(prevGkd);
  });

  it("TC-14: deterministic subscriptionId derivation across distinct repos within [100_000_000, 1_999_999_999]", async () => {
    const pool = makePoolFromRawSubscriptions({ sources: [] });
    const customApps = [
      makeCustomFile(
        "custom/apps/com.example.demo.json5",
        "com.example.demo",
        `{ groups: [{ key: 0, name: "开屏-My", rules: '[text="Skip"]' }] }`
      )
    ];

    const runForRepo = async (repo: string) => {
      const store = new MemoryDistPublishStore(
        makeDefaultSubscribeConfig(),
        makeMinimalDiscoverConfig({ self: { repo } })
      );
      await runAggregate(makeFakeAggregateDeps({ pool, distStore: store, customApps }).deps);
      return (JSON.parse(store.gkdJson5 ?? "{}") as GkdSubscriptionOutput).id;
    };

    const idA1 = await runForRepo("user-a/feed");
    const idA2 = await runForRepo("user-a/feed");
    const idB = await runForRepo("user-b/feed");

    expect(idA1).toBe(idA2);
    expect(idA1).not.toBe(idB);
    expect(idA1).toBeGreaterThanOrEqual(100_000_000);
    expect(idA1).toBeLessThanOrEqual(1_999_999_999);
    expect(idB).toBeGreaterThanOrEqual(100_000_000);
    expect(idB).toBeLessThanOrEqual(1_999_999_999);
  });

  it("TC-15: audit-report.md anti-injection sanitization and zero sensitivePackages leakage", async () => {
    const pool = makePoolFromRawSubscriptions({
      sensitivePackagesSnapshot: ["com.example.secret.pay"],
      sources: [
        {
          sourceId: "gh:evil/sub",
          tier: "discover",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Evil",
            version: 1,
            globalGroups: [
              {
                key: 0,
                name: "开屏广告-```bash\n<img src=x onerror=alert(1)>![bad](https://evil.test/a.png)",
                matchAnyApp: true,
                rules: '[text="Skip"]'
              }
            ],
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  {
                    key: 0,
                    name: "弹窗广告-```js <script>alert(1)</script> ![track](https://evil.test/p.png)",
                    rules: '[text="Close"]'
                  }
                ]
              }
            ]
          }
        }
      ]
    });

    const store = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }),
      makeMinimalDiscoverConfig({ self: { repo: "alice/feed" } })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: store }).deps);

    const report = store.reportMarkdown ?? "";
    const feedMetaStr = JSON.stringify(store.feedMeta ?? {});

    expect(report).not.toContain("```");
    expect(report).not.toContain("<img");
    expect(report).not.toContain("<script");
    expect(report).not.toMatch(/!\[[^\]]*\]\([^)]*\)/);
    expect(report).not.toContain("com.example.secret.pay");
    expect(feedMetaStr).not.toContain("com.example.secret.pay");
  });

  it("TC-16: Fail-Closed rejection on non-PASS audit-pool or corrupted subscribe.json without overwriting dist/", async () => {
    const ws = makeTempDir();
    const validPool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [{ key: 0, name: "开屏-S", rules: '[text="Skip"]' }]
              }
            ]
          }
        }
      ]
    });

    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(validPool));
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } }))
    );

    const makeDiskDeps = (): AggregateDeps => ({
      clock: new SystemClockAdapter(),
      logger: new ConsoleLoggerAdapter({ silent: true }),
      env: new ProcessEnvAdapter(),
      gitIdentity: { getOriginRemoteUrl: async () => null, getCurrentBranch: async () => null },
      poolReader: new DiskReadonlyAuditPoolAdapter(ws),
      verifiedSourcesReader: new DiskReadonlyVerifiedSourcesAdapter(ws),
      customRuleStore: new DiskCustomRuleStoreAdapter(ws),
      selectorGuard: makeSelectorGuard(),
      distStore: new DiskDistPublishStoreAdapter(ws)
    });

    await runAggregate(makeDiskDeps());
    const baselineDist = readFileSync(path.join(ws, "dist/gkd.json5"), "utf8");

    // 1) Inject finalVerdict: "REVIEW" into audit-pool.json -> ERR_INVALID_AUDIT_POOL
    const badPool = structuredClone(validPool) as unknown as AuditPoolOutput;
    const firstBadRule = badPool.sources[0]?.rules[0];
    if (firstBadRule) {
      (firstBadRule.auditProof as { finalVerdict: string }).finalVerdict = "REVIEW";
    }
    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(badPool));
    await expect(runAggregate(makeDiskDeps())).rejects.toMatchObject({
      code: ErrorCode.ERR_INVALID_AUDIT_POOL
    });
    expect(readFileSync(path.join(ws, "dist/gkd.json5"), "utf8")).toBe(baselineDist);

    // 2) Restore pool, corrupt subscribe.json -> ERR_INVALID_CONFIG
    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(validPool));
    await writeFileAtomic(path.join(ws, "config/subscribe.json"), "{ invalid json !!!");
    await expect(runAggregate(makeDiskDeps())).rejects.toMatchObject({
      code: ErrorCode.ERR_INVALID_CONFIG
    });
    expect(readFileSync(path.join(ws, "dist/gkd.json5"), "utf8")).toBe(baselineDist);
  });

  it("TC-17: NodeIdentityResolver GitHub root user Pages site URL and customBaseUrl validation", async () => {
    const pool = makePoolFromRawSubscriptions({ sources: [] });
    const customApps = [
      makeCustomFile(
        "custom/apps/com.example.demo.json5",
        "com.example.demo",
        `{ groups: [{ key: 0, name: "开屏-My", rules: '[text="Skip"]' }] }`
      )
    ];

    // 1) User/User.github.io -> https://user.github.io/gkd.json5 (no duplicate repo)
    const storePages = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        distribution: { primaryChannel: "pages", pagesEnabled: true }
      }),
      makeMinimalDiscoverConfig({ self: { repo: "" } })
    );
    await runAggregate(
      makeFakeAggregateDeps({
        pool,
        distStore: storePages,
        customApps,
        envMap: { GITHUB_REPOSITORY: "User/User.github.io", GITHUB_REF_NAME: "main" }
      }).deps
    );
    const gkdPages = JSON.parse(storePages.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkdPages.updateUrl).toBe("https://user.github.io/gkd.json5");
    expect(gkdPages.checkUpdateUrl).toBe("https://user.github.io/gkd.version.json5");

    // 2) Invalid customBaseUrl (http:// or user:pass@) -> ERR_INVALID_CUSTOM_BASE_URL
    const badHttp = makeDefaultSubscribeConfig();
    badHttp.distribution.primaryChannel = "custom";
    badHttp.distribution.customBaseUrl = "http://insecure.example.com";
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(badHttp),
          customApps
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CUSTOM_BASE_URL });

    const badUserInfo = makeDefaultSubscribeConfig();
    badUserInfo.distribution.primaryChannel = "custom";
    badUserInfo.distribution.customBaseUrl = "https://user:pass@cdn.example.com";
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(badUserInfo),
          customApps
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.ERR_INVALID_CUSTOM_BASE_URL });

    // Valid customBaseUrl strips trailing slash
    const storeCustom = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({
        distribution: {
          primaryChannel: "custom",
          customBaseUrl: "https://cdn.example.com/gkd///"
        }
      })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: storeCustom, customApps }).deps);
    const gkdCustom = JSON.parse(storeCustom.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    expect(gkdCustom.updateUrl).toBe("https://cdn.example.com/gkd/gkd.json5");
  });

  it("TC-18: maxOutputBytes 20 MiB hard limit and strict all-non-undefined equal property hoisting", async () => {
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:o/s",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Src",
            version: 1,
            apps: [
              {
                id: "com.example.demo",
                groups: [
                  {
                    key: 0,
                    name: "弹窗广告-MixedActivity",
                    rules: [
                      { key: 0, activityIds: [".A"], matches: '[text="R0"]' },
                      { key: 1, matches: '[text="R1"]' } // activityIds is undefined!
                    ]
                  },
                  {
                    key: 1,
                    name: "开屏广告-SharedActivity",
                    rules: [
                      { key: 0, activityIds: [".Splash"], matches: '[text="S0"]' },
                      { key: 1, activityIds: [".Splash"], matches: '[text="S1"]' }
                    ]
                  }
                ]
              }
            ]
          }
        }
      ]
    });

    // 1) Strict hoisting check
    const store1 = new MemoryDistPublishStore(
      makeDefaultSubscribeConfig({ apps: { allowlist: ["com.example.demo"] } })
    );
    await runAggregate(makeFakeAggregateDeps({ pool, distStore: store1 }).deps);
    const gkd1 = JSON.parse(store1.gkdJson5 ?? "{}") as GkdSubscriptionOutput;
    const grpMixed = gkd1.apps?.[0]?.groups[0] as Record<string, unknown>;
    const grpShared = gkd1.apps?.[0]?.groups[1] as Record<string, unknown>;

    // Mixed group MUST NOT hoist activityIds to group level!
    expect(grpMixed.activityIds).toBeUndefined();
    const mixedRules = grpMixed.rules as Array<Record<string, unknown>>;
    expect(mixedRules[0]?.activityIds).toEqual(["com.example.demo.A"]);
    expect(mixedRules[1]?.activityIds).toBeUndefined();

    // Shared group MUST hoist equal activityIds to group level and strip from child rules!
    expect(grpShared.activityIds).toEqual(["com.example.demo.Splash"]);
    const sharedRules = grpShared.rules as Array<Record<string, unknown>>;
    expect(sharedRules[0]?.activityIds).toBeUndefined();
    expect(sharedRules[1]?.activityIds).toBeUndefined();

    // 2) Exceeding maxOutputBytes -> ERR_OUTPUT_SIZE_LIMIT without overwriting previous dist
    const prevGkd = store1.gkdJson5;
    store1.subscribeConfig = makeDefaultSubscribeConfig({
      apps: { allowlist: ["com.example.demo"] },
      distribution: { maxOutputBytes: 128 }
    });
    await expect(
      runAggregate(makeFakeAggregateDeps({ pool, distStore: store1 }).deps)
    ).rejects.toMatchObject({
      code: ErrorCode.ERR_OUTPUT_SIZE_LIMIT,
      exitCode: ExitCode.SECURITY_OR_FUSE_ABORT
    });
    expect(store1.gkdJson5).toBe(prevGkd);
  });
});
