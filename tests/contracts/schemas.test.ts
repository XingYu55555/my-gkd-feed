import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AppIdSchema,
  AuditDecisionsConfigSchema,
  AuditPolicyConfigSchema,
  AuditPoolOutputSchema,
  brandSanitizedText,
  DiscoverConfigSchema,
  ErrorCode,
  ExitCode,
  FatalError,
  FeedMetaReadSchema,
  FeedMetaV1Schema,
  IsolatedError,
  RepoSlugSchema,
  RuleFingerprintSchema,
  resolveWorkspacePaths,
  SafeRelPathSchema,
  Sha256HexSchema,
  SlotKeySchema,
  SourceIdSchema,
  SubscribeConfigSchema
} from "../../src/contracts/index.js";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const ISO_NOW = "2026-12-12T00:00:00.000Z";

function readJson(relPath: string): unknown {
  return JSON.parse(readFileSync(path.resolve(process.cwd(), relPath), "utf8"));
}

describe("Contracts: Branded Primitives, Paths & Errors", () => {
  it("normalizes and brands Sha256Hex, RuleFingerprint, RepoSlug, SourceId, AppId, SlotKey, SafeRelPath", () => {
    const sha = Sha256HexSchema.parse("A".repeat(64));
    const fp = RuleFingerprintSchema.parse("B".repeat(64));
    expect(sha).toBe(HEX_A);
    expect(fp).toBe(HEX_B);
    expect(() => Sha256HexSchema.parse("zzzz")).toThrow();

    expect(RepoSlugSchema.parse("Example-Owner/Example-Repo")).toBe("example-owner/example-repo");
    expect(() => RepoSlugSchema.parse("invalid-slug")).toThrow();

    expect(SourceIdSchema.parse("GH:Example-Owner/Example-Sub")).toBe(
      "gh:example-owner/example-sub"
    );
    expect(SourceIdSchema.parse("URL:ABCDEF0123456789")).toBe("url:abcdef0123456789");
    expect(SourceIdSchema.parse("custom:apps/com.example.demo.json5")).toBe(
      "custom:apps/com.example.demo.json5"
    );
    expect(() => SourceIdSchema.parse("http://bad")).toThrow();

    expect(AppIdSchema.parse("com.example.demo")).toBe("com.example.demo");
    expect(() => AppIdSchema.parse("notapackage")).toThrow();

    expect(SlotKeySchema.parse("app::com.example.demo::g:0::key:1")).toBe(
      "app::com.example.demo::g:0::key:1"
    );
    expect(SlotKeySchema.parse("global::*::g:0::idx:2")).toBe("global::*::g:0::idx:2");
    expect(() => SlotKeySchema.parse("app::com.example.demo::g:0::bad:1")).toThrow();

    expect(SafeRelPathSchema.parse("dist/gkd.json5")).toBe("dist/gkd.json5");
    for (const evil of [
      "/etc/passwd",
      "../evil.json5",
      "dist/../../evil.json5",
      "dist/%2e%2e/evil.json5",
      "dist/%252e%252e/evil.json5",
      "dist\\evil.json5",
      "dist/gkd.json5?token=1",
      "dist/gkd.json5#frag",
      "C:evil.json5"
    ]) {
      expect(() => SafeRelPathSchema.parse(evil), `Expected reject for ${evil}`).toThrow();
    }

    const clean = brandSanitizedText("safe summary");
    expect(clean).toBe("safe summary");
  });

  it("computes deterministic POSIX workspace paths matching Open Spec v1", () => {
    const paths = resolveWorkspacePaths("D:\\workspace\\gkd-feed\\");
    expect(paths.root).toBe("D:/workspace/gkd-feed");
    expect(paths.discover.verifiedSources).toBe(
      "D:/workspace/gkd-feed/.cache/discover/verified-sources.json"
    );
    expect(paths.discover.blobRelPath(Sha256HexSchema.parse(HEX_A))).toBe(
      `.cache/discover/blobs/${HEX_A}.json5`
    );
    expect(paths.audit.pool).toBe("D:/workspace/gkd-feed/.cache/audit/audit-pool.json");
    expect(paths.audit.reviewPackRelPath(1)).toBe(".audit/review-pack-01.md");
    expect(paths.dist.subscription).toBe("D:/workspace/gkd-feed/dist/gkd.json5");
    expect(paths.dist.feedMeta).toBe("D:/workspace/gkd-feed/feed.meta.json");
  });

  it("exposes ErrorCode, ExitCode, IsolatedError and FatalError", () => {
    const iso = new IsolatedError(ErrorCode.ERR_SSRF_BLOCKED, "blocked", "gh:example/repo");
    expect(iso.code).toBe("ERR_SSRF_BLOCKED");
    expect(iso.targetId).toBe("gh:example/repo");

    const fatal = new FatalError(
      ErrorCode.ERR_ZERO_PASS_FUSE,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      "zero pass fuse"
    );
    expect(fatal.code).toBe("ERR_ZERO_PASS_FUSE");
    expect(fatal.exitCode).toBe(2);
  });
});

describe("Contracts: Config Schemas (.strict & .superRefine)", () => {
  it("validates all neutral config/*.example.json templates cleanly", () => {
    const sources = DiscoverConfigSchema.parse(readJson("config/sources.example.json"));
    expect(sources.self.repo).toBe("");

    const policy = AuditPolicyConfigSchema.parse(readJson("config/audit-policy.example.json"));
    expect(policy.sensitivePackages).toEqual([]);
    expect(policy.snapshots.verifySnapshots).toBe(false);

    const decisions = AuditDecisionsConfigSchema.parse(
      readJson("config/audit-decisions.example.json")
    );
    expect(decisions.decisions).toEqual({});

    const subscribe = SubscribeConfigSchema.parse(readJson("config/subscribe.example.json"));
    expect(subscribe.apps.mode).toBe("allowlist");
    expect(subscribe.apps.allowlist).toEqual([]);
  });

  it("rejects unknown typo keys in strict user configs (fail-closed)", () => {
    const sub = readJson("config/subscribe.example.json") as Record<string, unknown>;
    const badSub = structuredClone(sub) as { apps: Record<string, unknown> };
    badSub.apps.allowList = ["com.example.demo"];
    expect(() => SubscribeConfigSchema.parse(badSub)).toThrow();
  });

  it("enforces DiscoverConfig quotaRatio <= 1 and URL security", () => {
    const base = readJson("config/sources.example.json") as {
      discover: { queries: { keywordQuery: { quotaRatio: number } } };
      pinned: unknown[];
    };
    const badQuota = structuredClone(base);
    badQuota.discover.queries.keywordQuery.quotaRatio = 0.5; // 0.3 + 0.4 + 0.5 = 1.2 > 1
    expect(() => DiscoverConfigSchema.parse(badQuota)).toThrow();

    const badPinned = structuredClone(base);
    badPinned.pinned = [{ type: "url", id: "x", url: "http://example.com/gkd.json5" }];
    expect(() => DiscoverConfigSchema.parse(badPinned)).toThrow();

    const badUserinfo = structuredClone(base);
    badUserinfo.pinned = [{ type: "url", id: "x", url: "https://user:pass@example.com/gkd.json5" }];
    expect(() => DiscoverConfigSchema.parse(badUserinfo)).toThrow();
  });

  it("enforces AuditPolicyConfig apiKeyEnv safety and local loopback AI exemption", () => {
    const base = readJson("config/audit-policy.example.json") as {
      aiSuggest: { providers: unknown[] };
    };
    const badSecret = structuredClone(base);
    badSecret.aiSuggest.providers = [
      {
        id: "p1",
        type: "openai_compatible",
        baseUrl: "https://api.example.com/v1",
        model: "m1",
        apiKeyEnv: "sk-plaintext-secret"
      }
    ];
    expect(() => AuditPolicyConfigSchema.parse(badSecret)).toThrow();

    const validOllama = structuredClone(base);
    validOllama.aiSuggest.providers = [
      {
        id: "local",
        type: "openai_compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "llama",
        apiKeyEnv: "LOCAL_AI_KEY"
      }
    ];
    expect(() => AuditPolicyConfigSchema.parse(validOllama)).not.toThrow();
  });

  it("enforces AuditDecisionsConfig overrideHardReject requires APPROVE + non-empty ackReason", () => {
    expect(() =>
      AuditDecisionsConfigSchema.parse({
        schemaVersion: 1,
        decisions: {
          [HEX_A]: {
            decision: "APPROVE",
            overrideHardReject: true,
            ackReason: "   ",
            decidedAt: ISO_NOW
          }
        }
      })
    ).toThrow();

    expect(() =>
      AuditDecisionsConfigSchema.parse({
        schemaVersion: 1,
        decisions: {
          [HEX_A]: {
            decision: "REJECT",
            overrideHardReject: true,
            ackReason: "contradiction",
            decidedAt: ISO_NOW
          }
        }
      })
    ).toThrow();

    expect(() =>
      AuditDecisionsConfigSchema.parse({
        schemaVersion: 1,
        decisions: {
          [HEX_A]: {
            decision: "APPROVE",
            overrideHardReject: true,
            ackReason: "Verified safe in test app",
            decidedAt: ISO_NOW
          }
        }
      })
    ).not.toThrow();
  });

  it("enforces SubscribeConfig cross-field rules (exclusiveSource vs replaceUpstream, category prefixes, customBaseUrl)", () => {
    const base = readJson("config/subscribe.example.json") as {
      apps: { perAppOverrides: Record<string, unknown> };
      filters: { categories: { customMappings?: unknown[] } };
      distribution: { primaryChannel: string; customBaseUrl?: string };
    };

    const conflictOverride = structuredClone(base);
    conflictOverride.apps.perAppOverrides["com.example.demo"] = {
      exclusiveSource: "gh:example-owner/example-sub",
      replaceUpstream: true
    };
    expect(() => SubscribeConfigSchema.parse(conflictOverride)).toThrow();

    const prefixConflict = structuredClone(base);
    prefixConflict.filters.categories.customMappings = [
      { key: 10, name: "Ads", keywords: ["ad"] },
      { key: 11, name: "AdsPopup", keywords: ["popup"] }
    ];
    expect(() => SubscribeConfigSchema.parse(prefixConflict)).toThrow();

    const missingCustomBase = structuredClone(base);
    missingCustomBase.distribution.primaryChannel = "custom";
    expect(() => SubscribeConfigSchema.parse(missingCustomBase)).toThrow();

    const trailingSlashCustom = structuredClone(base);
    trailingSlashCustom.distribution.primaryChannel = "custom";
    trailingSlashCustom.distribution.customBaseUrl = "https://cdn.example.com/feed///";
    const parsed = SubscribeConfigSchema.parse(trailingSlashCustom);
    expect(parsed.distribution.customBaseUrl).toBe("https://cdn.example.com/feed");
  });
});

describe("Contracts: Handoff & Federation Schemas", () => {
  it("enforces FeedMetaReadSchema forward-compatibility and hop/path anti-forgery", () => {
    const valid = FeedMetaReadSchema.parse({
      schemaVersion: 1,
      nodeId: "gh:example-owner/example-sub",
      kind: "aggregator",
      hop: 1,
      artifactPath: "dist/gkd.json5",
      futureSpecField: "ignored-safely"
    });
    expect(valid.hop).toBe(1);

    expect(() =>
      FeedMetaReadSchema.parse({
        schemaVersion: 1,
        nodeId: "evil",
        kind: "aggregator",
        hop: 0
      })
    ).toThrow();

    expect(() =>
      FeedMetaReadSchema.parse({
        schemaVersion: 1,
        nodeId: "evil",
        kind: "original",
        hop: 1
      })
    ).toThrow();

    expect(() =>
      FeedMetaReadSchema.parse({
        schemaVersion: 1,
        nodeId: "evil",
        kind: "original",
        hop: 0,
        artifactPath: "../secret.json5"
      })
    ).toThrow();
  });

  it("validates FeedMetaV1Schema publish contract", () => {
    const meta = FeedMetaV1Schema.parse({
      schemaVersion: 1,
      specVersion: "1.0",
      nodeId: "gh:example-user/my-feed",
      kind: "original",
      hop: 0,
      artifactPath: "dist/gkd.json5",
      upstreams: [],
      subscriptionId: 100000001,
      version: 1,
      contentHash: HEX_A,
      generatedAt: ISO_NOW,
      stats: {
        appCount: 1,
        globalGroupCount: 0,
        ruleCount: 1,
        customRuleCount: 1,
        upstreamCount: 0
      }
    });
    expect(meta.artifactPath).toBe("dist/gkd.json5");
  });

  it("rejects any non-PASS rule inside AuditPoolOutputSchema via single-pass validator", () => {
    const pool = {
      schemaVersion: 1,
      generatedAt: ISO_NOW,
      auditPolicyVersion: "v1:0123456789abcdef",
      decisionsHash: HEX_A,
      sensitivePackagesSnapshot: [],
      partialRun: false,
      warnings: [],
      stats: {
        inputSourcesCount: 1,
        totalRulesEvaluated: 1,
        passedRulesCount: 1,
        reviewRulesCount: 0,
        rejectedRulesCount: 0,
        humanOverriddenCount: 0,
        cachedReusedRulesCount: 0
      },
      sourceRiskSummaries: [],
      sources: [
        {
          sourceId: "gh:example-owner/example-sub",
          tier: "pinned",
          kind: "original",
          contentHash: HEX_A,
          rawFileSha256: HEX_B,
          subscriptionMeta: { id: 1, name: "Sub", version: 1 },
          passedRuleCount: 1,
          rules: [
            {
              ruleFingerprint: HEX_A,
              scope: "app",
              sourceId: "gh:example-owner/example-sub",
              tier: "pinned",
              kind: "original",
              appId: "com.example.demo",
              groupKey: 0,
              groupName: "Splash",
              enable: true,
              normalizedRule: { matches: ['[text="Skip"]'] },
              auditProof: {
                staticVerdict: "PASS",
                finalVerdict: "PASS",
                decisionSource: "STATIC_AUTO",
                overriddenByHuman: false,
                snapshotVerified: false,
                cachedFromLedger: false
              }
            }
          ]
        }
      ]
    };

    expect(() => AuditPoolOutputSchema.parse(pool)).not.toThrow();

    const poisonedPool = structuredClone(pool);
    const firstSource = poisonedPool.sources[0];
    const firstRule = firstSource?.rules[0];
    if (firstRule) {
      (firstRule.auditProof as { finalVerdict: string }).finalVerdict = "REVIEW";
    }
    expect(() => AuditPoolOutputSchema.parse(poisonedPool)).toThrow(/ERR_INVALID_AUDIT_POOL/);
  });
});
