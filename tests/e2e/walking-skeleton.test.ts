import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli } from "../../src/composition/cli/index.js";
import {
  createAggregateDeps,
  createAuditDeps,
  createDiscoverDeps
} from "../../src/composition/container.js";
import {
  AuditPoolOutputSchema,
  FeedMetaReadSchema,
  FeedMetaV1Schema,
  GkdSubscriptionOutputSchema,
  GkdSubscriptionVersionSchema,
  PoolCatalogOutputSchema,
  type SsrfHttpPort,
  VerifiedSourcesOutputSchema
} from "../../src/contracts/index.js";
import { runAggregate } from "../../src/stages/aggregate/run-aggregate.js";
import { runAudit } from "../../src/stages/audit/run-audit.js";
import { runDiscover } from "../../src/stages/discover/run-discover.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-skeleton-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("E2E: Walking Skeleton (discover -> audit -> aggregate)", () => {
  it("runs all 3 stages offline on neutral com.example.demo fixture and produces schema-valid artifacts", async () => {
    const ws = makeTempDir();

    const sourcesConfig = {
      schemaVersion: 1,
      self: { repo: "alice-test/my-gkd-feed" },
      pinned: [
        {
          type: "repo",
          repo: "example-owner/example-gkd-sub",
          branch: "main",
          artifactPath: "dist/gkd.json5"
        }
      ],
      seeds: [],
      discover: {
        enabled: false,
        mode: "auto",
        topN: 20,
        maxProbeCandidates: 40,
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
        maxSubscriptionBytes: 20971520,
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
      }
    };

    const subscribeConfig = {
      schemaVersion: 1,
      subscription: { name: "Skeleton Personal Feed", author: "alice-test" },
      apps: {
        mode: "allowlist",
        allowlist: ["com.example.demo"],
        blocklist: [],
        perAppOverrides: {}
      },
      globalRules: { enabled: true, blockSources: [], maxGroups: 20 },
      filters: { includeDisabledGroups: false, categories: { include: [], exclude: [] } },
      ruleOverrides: { byFingerprint: {}, bySourceGroup: {} },
      distribution: {
        primaryChannel: "raw",
        pagesEnabled: false,
        bumpVersionOnMetadataChange: false
      },
      federation: { enabled: true, publishFeedMeta: true, description: "Offline skeleton feed" }
    };

    await writeFileAtomic(
      path.join(ws, "config", "sources.json"),
      JSON.stringify(sourcesConfig, null, 2)
    );
    await writeFileAtomic(
      path.join(ws, "config", "subscribe.json"),
      JSON.stringify(subscribeConfig, null, 2)
    );

    const fixtureSub = `{
      id: 2001,
      name: "Example Upstream Sub",
      version: 12,
      author: "example-owner",
      apps: [
        {
          id: "com.example.demo",
          name: "Example Demo App",
          groups: [
            {
              key: 0,
              name: "Splash Skip",
              activityIds: ".MainActivity",
              rules: ['[text="Skip"][clickable=true]']
            }
          ]
        }
      ]
    }`;

    const mockHttp: SsrfHttpPort = {
      async fetch(url: string) {
        return {
          status: 200,
          finalUrl: url,
          contentType: "application/json",
          body: new TextEncoder().encode(fixtureSub)
        };
      }
    };

    // Step 1: discover
    const discoverRes = await runDiscover(
      createDiscoverDeps(ws, { silentLogger: true, ssrfHttp: mockHttp })
    );
    expect(discoverRes.output.stats.verifiedCount).toBe(1);
    const verifiedDisk = VerifiedSourcesOutputSchema.parse(
      JSON.parse(readFileSync(path.join(ws, ".cache/discover/verified-sources.json"), "utf8"))
    );
    expect(verifiedDisk.sources.length).toBe(1);

    // Step 2: audit (offline default, zero network ports)
    const auditRes = await runAudit(createAuditDeps(ws, { silentLogger: true }));
    expect(auditRes.pool.stats.passedRulesCount).toBe(1);
    const poolDisk = AuditPoolOutputSchema.parse(
      JSON.parse(readFileSync(path.join(ws, ".cache/audit/audit-pool.json"), "utf8"))
    );
    expect(poolDisk.sources[0]?.rules[0]?.auditProof.finalVerdict).toBe("PASS");

    // Step 3: aggregate (zero network ports)
    const aggRes = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
    expect(aggRes.changed).toBe(true);
    expect(aggRes.version).toBe(1);
    expect(aggRes.totalRules).toBe(1);

    const gkdOut = GkdSubscriptionOutputSchema.parse(
      JSON.parse(readFileSync(path.join(ws, "dist/gkd.json5"), "utf8"))
    );
    expect(gkdOut.apps?.[0]?.id).toBe("com.example.demo");

    const verOut = GkdSubscriptionVersionSchema.parse(
      JSON.parse(readFileSync(path.join(ws, "dist/gkd.version.json5"), "utf8"))
    );
    expect(verOut.version).toBe(1);

    const catalogOut = PoolCatalogOutputSchema.parse(
      JSON.parse(readFileSync(path.join(ws, ".cache/aggregate/pool-catalog.json"), "utf8"))
    );
    expect(catalogOut.apps[0]?.isSubscribed).toBe(true);

    const feedMetaOut = FeedMetaV1Schema.parse(
      JSON.parse(readFileSync(path.join(ws, "feed.meta.json"), "utf8"))
    );
    expect(FeedMetaReadSchema.parse(feedMetaOut).hop).toBe(1);
    expect(existsSync(path.join(ws, "dist/audit-report.md"))).toBe(true);

    // Re-running Step 3 with zero changes should not bump version or overwrite dist/gkd.json5
    const aggRes2 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
    expect(aggRes2.changed).toBe(false);
    expect(aggRes2.version).toBe(1);

    // CLI print-policy-hash runs cleanly against workspace
    const cli = buildCli(ws);
    let captured = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      await cli.parseAsync(["node", "gkd-feed", "print-policy-hash"]);
    } finally {
      process.stdout.write = origWrite;
    }
    expect(captured.trim()).toMatch(/^v1:[0-9a-f]{16}$/);
  });
});
