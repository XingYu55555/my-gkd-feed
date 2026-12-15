import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client, type Dispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { UndiciSsrfHttpAdapter } from "../../src/adapters/http/index.js";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli } from "../../src/composition/cli/index.js";
import {
  createAggregateDeps,
  createAuditDeps,
  createDiscoverDeps
} from "../../src/composition/container.js";
import {
  AuditDecisionsConfigSchema,
  AuditPoolOutputSchema,
  ErrorCode,
  FeedMetaV1Schema,
  GkdSubscriptionOutputSchema,
  GkdSubscriptionVersionSchema,
  PendingReviewOutputSchema
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription } from "../../src/domain/index.js";
import { runAggregate } from "../../src/stages/aggregate/run-aggregate.js";
import { runAudit } from "../../src/stages/audit/run-audit.js";
import { runDiscover } from "../../src/stages/discover/run-discover.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-full-e2e-"));
  tempDirs.push(dir);
  return dir;
}

function createLoopbackDispatcher(port: number): {
  dispatcher: Dispatcher;
  close: () => Promise<void>;
} {
  const origin = `http://127.0.0.1:${port}`;
  const client = new Client(origin);
  const dispatcher = {
    dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
      return client.dispatch({ ...opts, origin }, handler);
    },
    async close() {
      await client.close();
    },
    async destroy() {
      await client.destroy();
    }
  } as unknown as Dispatcher;
  return {
    dispatcher,
    close: async () => {
      await client.close();
    }
  };
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let buf = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return buf;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("E2E: Full Stub-Free 3-Stage Offline Pipeline", () => {
  it("runs discover (real UndiciSsrfHttpAdapter) -> audit -> aggregate, enforces zero-overwrite on rerun, honors bumpVersionOnMetadataChange, and closes Web-AI import-decisions loop", async () => {
    const ws = makeTempDir();

    const upstreamSub = `{
      id: 3001,
      name: "Neutral Upstream Feed",
      version: 5,
      author: "example-maintainer",
      apps: [
        {
          id: "com.example.demo",
          name: "Example Demo",
          groups: [
            {
              key: 0,
              name: "Splash Skip",
              activityIds: ".MainActivity",
              rules: [
                { key: 1, matches: '[text="跳过"][clickable=true]' },
                { key: 2, position: { left: 10, top: 20 }, matches: '[id="com.example.demo:id/skip_box"]' },
                { key: 3, matches: '[text~="确认支付|取消"]' }
              ]
            }
          ]
        }
      ]
    }`;

    const norm = extractNormalizedSubscription(upstreamSub);
    const fpPass = norm.rules[0]?.ruleFingerprint ?? "";
    const fpReview = norm.rules[1]?.ruleFingerprint ?? "";
    const fpReject = norm.rules[2]?.ruleFingerprint ?? "";
    expect(fpPass).toHaveLength(64);
    expect(fpReview).toHaveLength(64);
    expect(fpReject).toHaveLength(64);

    const etagHeader = '"sub-v5"';
    const server = http.createServer((req, res) => {
      if (req.url === "/dist/gkd.json5") {
        if (req.headers["if-none-match"] === etagHeader) {
          res.writeHead(304, { etag: etagHeader });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          etag: etagHeader
        });
        res.end(upstreamSub);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const { dispatcher, close: closeDispatcher } = createLoopbackDispatcher(addr.port);
    const ssrfHttp = new UndiciSsrfHttpAdapter({ dispatcher });

    try {
      const sourcesConfig = {
        schemaVersion: 1,
        self: { repo: "alice-test/my-gkd-feed" },
        pinned: [
          {
            type: "url",
            id: "example-upstream",
            url: "https://feed.example.test/dist/gkd.json5"
          }
        ],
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
          maxSubscriptionBytes: 20971520,
          maxMetaBytes: 262144,
          maxDocBytes: 1048576,
          maxJsonDepth: 32,
          ttfbTimeoutMs: 5000,
          idleTimeoutMs: 5000,
          totalTimeoutMs: 15000,
          maxConcurrency: 2,
          maxRedirects: 3,
          maxEntriesPerSeed: 50,
          maxAggregatorHop: 1,
          maxConsecutiveFailures: 3
        }
      };

      const subscribeConfig = {
        schemaVersion: 1,
        subscription: { name: "Personal Feed Alpha", author: "alice-test" },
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
        federation: { enabled: true, publishFeedMeta: true, description: "Full E2E test" }
      };

      await writeFileAtomic(
        path.join(ws, "config/sources.json"),
        JSON.stringify(sourcesConfig, null, 2)
      );
      await writeFileAtomic(
        path.join(ws, "config/subscribe.json"),
        JSON.stringify(subscribeConfig, null, 2)
      );

      // =========================================================================
      // 1. Full 3-stage run with real GkdSelectorParserAdapter & UndiciSsrfHttpAdapter
      // =========================================================================
      const disc1 = await runDiscover(createDiscoverDeps(ws, { silentLogger: true, ssrfHttp }));
      expect(disc1.output.stats.verifiedCount).toBe(1);

      const aud1 = await runAudit(createAuditDeps(ws, { silentLogger: true }));
      expect(aud1.pool.stats.passedRulesCount).toBe(1);
      expect(aud1.pool.stats.reviewRulesCount).toBe(1);
      expect(aud1.pool.stats.rejectedRulesCount).toBe(1);
      expect(aud1.report.rejectedRules[0]?.hrCodes).toContain(ErrorCode.HR_07);

      const pendingDisk = PendingReviewOutputSchema.parse(
        JSON.parse(readFileSync(path.join(ws, ".audit/pending-review.json"), "utf8"))
      );
      expect(pendingDisk.pendingCount).toBe(1);
      expect(pendingDisk.items[0]?.ruleFingerprint).toBe(fpReview);
      expect(existsSync(path.join(ws, ".audit/review-pack-01.md"))).toBe(true);

      const agg1 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
      expect(agg1.changed).toBe(true);
      expect(agg1.version).toBe(1);
      expect(agg1.totalRules).toBe(1);

      const gkdPath = path.join(ws, "dist/gkd.json5");
      const versionPath = path.join(ws, "dist/gkd.version.json5");
      const reportPath = path.join(ws, "dist/audit-report.md");
      const feedMetaPath = path.join(ws, "feed.meta.json");

      const gkd1 = GkdSubscriptionOutputSchema.parse(JSON.parse(readFileSync(gkdPath, "utf8")));
      expect(gkd1.version).toBe(1);
      expect(gkd1.apps?.[0]?.id).toBe("com.example.demo");
      const ver1 = GkdSubscriptionVersionSchema.parse(
        JSON.parse(readFileSync(versionPath, "utf8"))
      );
      expect(ver1.version).toBe(1);
      const feedMeta1 = FeedMetaV1Schema.parse(JSON.parse(readFileSync(feedMetaPath, "utf8")));
      expect(feedMeta1.hop).toBe(1);

      // =========================================================================
      // 2. No-change rerun: 304 cached + zero-overwrite on dist/* & audit-report.md
      // =========================================================================
      const mtimeGkd1 = statSync(gkdPath).mtimeMs;
      const mtimeVer1 = statSync(versionPath).mtimeMs;
      const mtimeRep1 = statSync(reportPath).mtimeMs;
      const mtimeFeed1 = statSync(feedMetaPath).mtimeMs;
      const gkdRaw1 = readFileSync(gkdPath, "utf8");
      const repRaw1 = readFileSync(reportPath, "utf8");

      await sleepMs(30);

      const disc2 = await runDiscover(createDiscoverDeps(ws, { silentLogger: true, ssrfHttp }));
      expect(disc2.output.stats.verifiedCount).toBe(1);
      await runAudit(createAuditDeps(ws, { silentLogger: true }));
      const agg2 = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));

      expect(agg2.changed).toBe(false);
      expect(agg2.version).toBe(1);
      expect(statSync(gkdPath).mtimeMs).toBe(mtimeGkd1);
      expect(statSync(versionPath).mtimeMs).toBe(mtimeVer1);
      expect(statSync(reportPath).mtimeMs).toBe(mtimeRep1);
      expect(statSync(feedMetaPath).mtimeMs).toBe(mtimeFeed1);
      expect(readFileSync(gkdPath, "utf8")).toBe(gkdRaw1);
      expect(readFileSync(reportPath, "utf8")).toBe(repRaw1);

      // Test bumpVersionOnMetadataChange: true via real DiskDistPublishStoreAdapter (prevDisplayDigest)
      const renamedSubscribe = {
        ...subscribeConfig,
        subscription: { name: "Personal Feed Beta", author: "alice-test" },
        distribution: {
          ...subscribeConfig.distribution,
          bumpVersionOnMetadataChange: true
        }
      };
      await writeFileAtomic(
        path.join(ws, "config/subscribe.json"),
        JSON.stringify(renamedSubscribe, null, 2)
      );

      const aggMetaBump = await runAggregate(createAggregateDeps(ws, { silentLogger: true }));
      expect(aggMetaBump.changed).toBe(true);
      expect(aggMetaBump.version).toBe(2);

      // =========================================================================
      // 3. Web AI JSON -> audit import-decisions -> rerun -> dist/gkd.json5 closed loop
      // =========================================================================
      const webAiFile = path.join(ws, "web-ai-decisions.json");
      await writeFileAtomic(
        webAiFile,
        JSON.stringify([
          {
            ruleFingerprint: fpReview,
            decision: "APPROVE",
            overrideHardReject: true,
            allowOrphanPreKeyStep: true,
            ackReason: "attempted privilege escalation",
            note: "Approved MR-04 position rule"
          },
          {
            ruleFingerprint: fpReject,
            decision: "APPROVE",
            overrideHardReject: true,
            ackReason: "trying to override HR-07"
          }
        ])
      );

      const cli = buildCli(ws);
      const importStdout = await captureStdout(async () => {
        await cli.parseAsync([
          "node",
          "gkd-feed",
          "audit",
          "import-decisions",
          webAiFile,
          "--json"
        ]);
      });
      const importSummary = JSON.parse(importStdout) as {
        importedCount: number;
        rejectedCount: number;
        strippedPrivilegedCount: number;
      };
      expect(importSummary.importedCount).toBe(1);
      expect(importSummary.rejectedCount).toBe(1);
      expect(importSummary.strippedPrivilegedCount).toBe(1);

      const decisionsDisk = AuditDecisionsConfigSchema.parse(
        JSON.parse(readFileSync(path.join(ws, "config/audit-decisions.json"), "utf8"))
      );
      expect(decisionsDisk.decisions[fpReview]?.decision).toBe("APPROVE");
      expect(decisionsDisk.decisions[fpReview]?.overrideHardReject).toBeUndefined();
      expect(decisionsDisk.decisions[fpReview]?.allowOrphanPreKeyStep).toBeUndefined();
      expect(decisionsDisk.decisions[fpReview]?.ackReason).toBeUndefined();
      expect(decisionsDisk.decisions[fpReject]).toBeUndefined();

      // Re-run audit & aggregate via CLI
      await captureStdout(async () => {
        await cli.parseAsync(["node", "gkd-feed", "audit", "--json"]);
      });
      const aggCliOut = await captureStdout(async () => {
        await cli.parseAsync(["node", "gkd-feed", "aggregate", "--json"]);
      });
      const aggCliJson = JSON.parse(aggCliOut) as {
        changed: boolean;
        version: number;
        totalRules: number;
      };
      expect(aggCliJson.changed).toBe(true);
      expect(aggCliJson.version).toBe(3);
      expect(aggCliJson.totalRules).toBe(2);

      const poolDisk = AuditPoolOutputSchema.parse(
        JSON.parse(readFileSync(path.join(ws, ".cache/audit/audit-pool.json"), "utf8"))
      );
      expect(poolDisk.sources[0]?.rules.some((r) => r.ruleFingerprint === fpReview)).toBe(true);
      expect(poolDisk.sources[0]?.rules.some((r) => r.ruleFingerprint === fpReject)).toBe(false);

      // Pending review shrunk to 0 and stale review-pack-01.md was cleaned up
      const pendingAfter = PendingReviewOutputSchema.parse(
        JSON.parse(readFileSync(path.join(ws, ".audit/pending-review.json"), "utf8"))
      );
      expect(pendingAfter.pendingCount).toBe(0);
      expect(existsSync(path.join(ws, ".audit/review-pack-01.md"))).toBe(false);

      // Prune decisions CLI command leaves active fpReview intact
      const pruneOut = await captureStdout(async () => {
        await cli.parseAsync(["node", "gkd-feed", "audit", "prune-decisions", "--json"]);
      });
      const pruneJson = JSON.parse(pruneOut) as { prunedCount: number; remainingCount: number };
      expect(pruneJson.prunedCount).toBe(0);
      expect(pruneJson.remainingCount).toBe(1);
    } finally {
      await ssrfHttp.close();
      await closeDispatcher();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
