import { describe, expect, it } from "vitest";
import {
  AuditPoolOutputSchema,
  FeedMetaReadSchema,
  FeedMetaV1Schema,
  SafeRelPathSchema,
  Sha256HexSchema,
  SourceIdSchema,
  VerifiedSourcesOutputSchema
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription, sha256Hex } from "../../src/domain/index.js";

describe("Contracts: Golden Cross-Stage Handoff & TC-17 Bit-Identical Fingerprints", () => {
  it("TC-17: produces bit-identical ruleFingerprint and contentHash across position, swipeArg, and omitted action", () => {
    const rawSubJson5 = `{
      id: 1001,
      name: "TC17 Fixture",
      version: 7,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "Mixed Actions",
              rules: [
                {
                  key: 0,
                  activityIds: ".MainActivity",
                  matches: '[text="Skip"]'
                },
                {
                  key: 1,
                  position: { left: "width * 0.5", top: "height * 0.5" },
                  matches: '[id="btn_pos"]'
                },
                {
                  key: 2,
                  swipeArg: { start: { left: 100, top: 800 }, end: { left: 100, top: 200 }, duration: 250 },
                  matches: '[id="swipe_area"]'
                },
                {
                  key: 3,
                  enable: false,
                  preKeys: [0],
                  matches: '[text="Secondary"]'
                }
              ]
            }
          ]
        }
      ]
    }`;

    const step1 = extractNormalizedSubscription(rawSubJson5);
    const step2 = extractNormalizedSubscription(rawSubJson5);
    const step3 = extractNormalizedSubscription(
      JSON.parse(
        JSON.stringify({
          id: 1001,
          name: "TC17 Fixture",
          version: 7,
          apps: [
            {
              id: "com.example.demo",
              groups: [
                {
                  key: 0,
                  name: "Mixed Actions",
                  rules: step1.rules.map((r) => ({
                    key: r.ruleKey,
                    ...(r.preKeys ? { preKeys: [...r.preKeys] } : {}),
                    enable: r.enable,
                    ...r.normalizedRule
                  }))
                }
              ]
            }
          ]
        })
      )
    );

    expect(step1.contentHash).toBe(step2.contentHash);
    expect(step1.contentHash).toBe(step3.contentHash);
    expect(step1.ruleFingerprints).toEqual(step2.ruleFingerprints);
    expect(step1.ruleFingerprints).toEqual(step3.ruleFingerprints);

    // Ensure effectiveAction did NOT pollute normalizedRule.action
    expect(step1.rules[0]?.normalizedRule.action).toBeUndefined();
    expect(step1.rules[0]?.effectiveAction).toBe("click");
    expect(step1.rules[1]?.normalizedRule.action).toBeUndefined();
    expect(step1.rules[1]?.effectiveAction).toBe("clickCenter");
    expect(step1.rules[2]?.normalizedRule.action).toBeUndefined();
    expect(step1.rules[2]?.effectiveAction).toBe("swipe");
  });

  it("validates Step 1 -> Step 2 -> Step 3 -> Step 1 Golden Handoff chain", () => {
    const now = "2026-12-12T00:00:00.000Z";
    const subText =
      '{ id: 1, name: "Golden", version: 1, apps: [{ id: "com.example.demo", groups: [{ key: 0, name: "Splash", rules: "[text=\\"Skip\\"]" }] }] }';
    const norm = extractNormalizedSubscription(subText);
    const rawSha = sha256Hex(subText);
    const r0 = norm.rules[0];
    expect(r0).toBeDefined();
    if (!r0) return;

    const verifiedOut = VerifiedSourcesOutputSchema.parse({
      schemaVersion: 1,
      generatedAt: now,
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
          sourceId: SourceIdSchema.parse("gh:example-owner/example-sub"),
          tier: "pinned",
          kind: "original",
          repo: "example-owner/example-sub",
          defaultBranch: "main",
          resolvedUrl:
            "https://raw.githubusercontent.com/example-owner/example-sub/main/dist/gkd.json5",
          mirrorUrls: [],
          locateLevel: 1,
          cachedBlobPath: SafeRelPathSchema.parse(`.cache/discover/blobs/${rawSha}.json5`),
          rawFileSha256: rawSha,
          byteSize: Buffer.byteLength(subText),
          subscriptionMeta: norm.meta,
          fingerprints: {
            contentHash: norm.contentHash,
            metadataHash: norm.metadataHash,
            totalRuleCount: 1,
            novelRuleCount: 1,
            novelAppCount: 1,
            novelGlobalRuleCount: 0,
            overlapRatio: 0,
            fingerprintIndexPath: SafeRelPathSchema.parse(
              `.cache/discover/fingerprints/${norm.contentHash}.json`
            )
          },
          liveness: {
            status: "ALIVE",
            changeSignal: "FIRST_SEEN",
            changedSinceLastDiscover: true,
            lastSubstantiveChangeAt: null,
            emptyBumpStreak: 0,
            consecutiveFailures: 0,
            lastVerifiedAt: now
          },
          federation: { hasFeedMeta: false, hop: 0, upstreams: [], cycleWarning: false }
        }
      ]
    });

    const poolOut = AuditPoolOutputSchema.parse({
      schemaVersion: 1,
      generatedAt: now,
      auditPolicyVersion: "v1:0123456789abcdef",
      decisionsHash: Sha256HexSchema.parse("0".repeat(64)),
      sensitivePackagesSnapshot: [],
      partialRun: false,
      warnings: [],
      stats: {
        inputSourcesCount: verifiedOut.sources.length,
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
          sourceId: verifiedOut.sources[0]?.sourceId ?? "gh:example-owner/example-sub",
          tier: "pinned",
          kind: "original",
          contentHash: norm.contentHash,
          rawFileSha256: rawSha,
          subscriptionMeta: { id: norm.meta.id, name: norm.meta.name, version: norm.meta.version },
          passedRuleCount: 1,
          rules: [
            {
              ruleFingerprint: r0.ruleFingerprint,
              scope: "app",
              sourceId: "gh:example-owner/example-sub",
              tier: "pinned",
              kind: "original",
              appId: "com.example.demo",
              groupKey: r0.groupKey,
              groupName: r0.groupName,
              enable: r0.enable,
              normalizedRule: r0.normalizedRule,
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
    });
    expect(poolOut.sources[0]?.rules[0]?.ruleFingerprint).toBe(r0.ruleFingerprint);

    const feedMetaV1 = FeedMetaV1Schema.parse({
      schemaVersion: 1,
      specVersion: "1.0",
      nodeId: "gh:example-user/my-feed",
      kind: "aggregator",
      hop: 1,
      artifactPath: "dist/gkd.json5",
      upstreams: ["example-owner/example-sub"],
      subscriptionId: 1482930172,
      version: 1,
      contentHash: norm.contentHash,
      generatedAt: now,
      stats: {
        appCount: 1,
        globalGroupCount: 0,
        ruleCount: 1,
        customRuleCount: 0,
        upstreamCount: 1
      }
    });

    // Step 3 output feed.meta.json must pass Step 1 FeedMetaReadSchema
    const readBack = FeedMetaReadSchema.parse(feedMetaV1);
    expect(readBack.kind).toBe("aggregator");
    expect(readBack.hop).toBe(1);
    expect(readBack.artifactPath).toBe("dist/gkd.json5");
  });
});
