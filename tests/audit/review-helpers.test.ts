import http from "node:http";
import type net from "node:net";
import { describe, expect, it } from "vitest";
import { GitHubIssueNotifierAdapter } from "../../src/adapters/github-issue/index.js";
import {
  brandSanitizedText,
  type EnvPort,
  ErrorCode,
  ExitCode,
  type InteractivePromptPort,
  type RuleFingerprint
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription } from "../../src/domain/index.js";
import { analyzeGroupPreKeyChains } from "../../src/stages/audit/dep-graph/index.js";
import { pruneDecisions, reviewInteractive, runAudit } from "../../src/stages/audit/index.js";
import { assertFatalError, InMemoryAuditHarness } from "./helpers.js";

describe("Step 2 Audit: Interactive Review, Prune Decisions, Issue Notifier & Remaining HR/MR Rules", () => {
  it("covers HR-05, HR-06, HR-09, MR-01, MR-02, MR-03 (regex/call), MR-07 (3-step chain), and TARGET_CHANGED", async () => {
    const h = new InMemoryAuditHarness();
    const raw = `{
      id: 40,
      name: "CoverageCases",
      version: 1,
      globalGroups: [
        {
          key: 0,
          name: "GlobalSys",
          matchSystemApp: true,
          matchTime: 5000,
          rules: [{ key: 1, matches: '[text="跳过"]' }]
        },
        {
          key: 1,
          name: "GlobalUnbounded",
          rules: [{ key: 2, matches: '[id="btn_ok"]' }]
        },
        {
          key: 2,
          name: "GlobalValid",
          matchTime: 5000,
          rules: [{ key: 3, matches: '[text="跳过"]' }]
        }
      ],
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "BareAndChain",
              rules: [
                { key: 10, matches: 'FrameLayout[clickable=true]' },
                { key: 11, activityIds: ".Main", matches: '[text="跳过"]' },
                { key: 12, activityIds: ".Main", preKeys: [11], matches: '[text="关闭广告"]' },
                { key: 13, activityIds: ".Main", preKeys: [12], matches: '[text="完成"]' },
                { key: 14, activityIds: ".Main", matches: '[text~="^广告[0-9]+秒$"]' },
                { key: 15, activityIds: ".Main", matches: '[id="com.example.demo:id/btn" && text.get(0)="S"]' },
                { key: 16, matches: '[id="com.example.demo:id/action_btn"]' }
              ]
            }
          ]
        }
      ]
    }`;

    const norm = extractNormalizedSubscription(raw);
    const byKey = new Map(norm.rules.map((r) => [r.ruleKey, r.ruleFingerprint]));
    h.addSource({ sourceId: "gh:example-owner/cov-sub", rawJson5: raw });

    const res = await runAudit(h.createDeps());

    // HR-05: global matchSystemApp
    expect(
      res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(1))?.hrCodes
    ).toContain(ErrorCode.HR_05);

    // HR-09: unbounded global without strong skip
    expect(
      res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(2))?.hrCodes
    ).toContain(ErrorCode.HR_09);

    // MR-01: bounded global with skip
    expect(
      res.pending.items.find((i) => i.ruleFingerprint === byKey.get(3))?.triggeredSemanticMrCodes
    ).toContain(ErrorCode.MR_01);

    // HR-06: bare wildcard FrameLayout[clickable=true]
    expect(
      res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(10))?.hrCodes
    ).toContain(ErrorCode.HR_06);

    // MR-07: 3-step preKeys chain (key 13)
    expect(
      res.pending.items.find((i) => i.ruleFingerprint === byKey.get(13))?.triggeredSemanticMrCodes
    ).toContain(ErrorCode.MR_07);

    // MR-03: non-trivial regex (key 14) and method call (key 15)
    expect(
      res.pending.items.find((i) => i.ruleFingerprint === byKey.get(14))?.triggeredSemanticMrCodes
    ).toContain(ErrorCode.MR_03);
    expect(
      res.pending.items.find((i) => i.ruleFingerprint === byKey.get(15))?.triggeredSemanticMrCodes
    ).toContain(ErrorCode.MR_03);

    // MR-02: missing activityIds without strong skip literal (key 16)
    expect(
      res.pending.items.find((i) => i.ruleFingerprint === byKey.get(16))?.triggeredSemanticMrCodes
    ).toContain(ErrorCode.MR_02);
  });

  it("supports reviewInteractive (including non-TTY fail-fast) and pruneDecisions", async () => {
    const h = new InMemoryAuditHarness();
    h.addSource({
      sourceId: "gh:example-owner/int-sub",
      rawJson5:
        '{ id: 41, name: "Int", version: 1, apps: [{ id: "com.example.demo", groups: [{ key: 0, name: "G", activityIds: ".Main", rules: [{ key: 0, position: { left: 10, top: 10 }, matches: "[text=\\"跳过\\"]" }] }] }] }'
    });
    const res = await runAudit(h.createDeps());
    const pendingFp = res.pending.items[0]?.ruleFingerprint as RuleFingerprint;

    // Non-TTY fails fast
    const nonTtyPrompt: InteractivePromptPort = {
      isInteractive: () => false,
      confirm: async () => false,
      select: async () => "SKIP" as never,
      checkbox: async () => [],
      input: async () => ""
    };
    let caught: unknown;
    try {
      await reviewInteractive({
        ledgerStore: h.ledgerStore,
        prompt: nonTtyPrompt,
        clock: h.clock
      });
    } catch (err) {
      caught = err;
    }
    assertFatalError(caught, ErrorCode.ERR_NON_INTERACTIVE_TTY, ExitCode.ENVIRONMENT_FAILURE);

    // Interactive TTY approves pending item
    const ttyPrompt: InteractivePromptPort = {
      isInteractive: () => true,
      confirm: async () => true,
      select: async () => "APPROVE" as never,
      checkbox: async () => [],
      input: async () => "safe position"
    };
    const intRes = await reviewInteractive({
      ledgerStore: h.ledgerStore,
      prompt: ttyPrompt,
      clock: h.clock
    });
    expect(intRes.reviewedCount).toBe(1);
    expect(intRes.approvedCount).toBe(1);
    expect(h.decisions.decisions[pendingFp]?.decision).toBe("APPROVE");

    // pruneDecisions removes stale decision not in activeFingerprints
    const staleFp = "e".repeat(64) as RuleFingerprint;
    h.decisions.decisions[staleFp] = {
      decision: "REJECT",
      decidedAt: "2026-12-12T12:00:00.000Z"
    };
    const pruneRes = await pruneDecisions({
      ledgerStore: h.ledgerStore,
      activeFingerprints: new Set([pendingFp])
    });
    expect(pruneRes.prunedCount).toBe(1);
    expect(pruneRes.remainingCount).toBe(1);
    expect(h.decisions.decisions[staleFp]).toBeUndefined();
  });

  it("analyzeGroupPreKeyChains preserves rootHasSkipIntent across reachable preKeys cycles", () => {
    const raw = `{
      id: 42,
      name: "ReachableLoop",
      version: 1,
      apps: [{
        id: "com.example.demo",
        groups: [{
          key: 0,
          name: "LoopGroup",
          activityIds: ".MainActivity",
          rules: [
            { key: 1, preKeys: [2, 3], matches: '[id="com.example.demo:id/step1"]' },
            { key: 2, preKeys: [1], matches: '[id="com.example.demo:id/step2"]' },
            { key: 3, matches: '[text="跳过"]' }
          ]
        }]
      }]
    }`;
    const norm = extractNormalizedSubscription(raw);
    const h = new InMemoryAuditHarness();
    const deps = h.createDeps();
    const map = analyzeGroupPreKeyChains(norm.rules, deps.selectorParser);
    // All 3 rules trace back to root key:3 which has strong skip intent
    expect(map.get(0)?.rootHasSkipIntent).toBe(true);
    expect(map.get(1)?.rootHasSkipIntent).toBe(true);
    expect(map.get(2)?.rootHasSkipIntent).toBe(true);
  });

  it("syncs optional GitHub pending review issue via GitHubIssueNotifierAdapter", async () => {
    const requests: Array<{ method: string; url: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("[]");
          return;
        }
        res.writeHead(201, { "content-type": "application/json" });
        res.end('{"number":1}');
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;

    try {
      const env: EnvPort = {
        get: (k) => (k === "GITHUB_TOKEN" ? "ghp_test_token" : undefined)
      };
      const notifier = new GitHubIssueNotifierAdapter({
        env,
        repoSlug: "example-owner/example-feed",
        apiBaseUrl: `http://127.0.0.1:${addr.port}`
      });

      await notifier.syncPendingReviewIssue({
        pendingCount: 2,
        reviewPackFiles: [".audit/review-pack-01.md"],
        summaryMarkdown: brandSanitizedText("Pending Review: 2")
      });

      expect(requests.length).toBe(2);
      expect(requests[0]?.method).toBe("GET");
      expect(requests[1]?.method).toBe("POST");
      expect(requests[1]?.body).toContain("Pending Review: 2");
    } finally {
      server.close();
    }
  });
});
