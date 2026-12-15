import { describe, expect, it } from "vitest";
import { ErrorCode, type RuleFingerprint } from "../../src/contracts/index.js";
import { extractNormalizedSubscription } from "../../src/domain/index.js";
import { computeAuditPolicyVersion, runAudit } from "../../src/stages/audit/index.js";
import { InMemoryAuditHarness, makeDefaultTestPolicy } from "./helpers.js";

describe("Step 2 Audit Authoritative Acceptance Matrix: TC-01 ~ TC-09", () => {
  it("TC-01: enforces anti-TOCTOU blob SHA-256 verification and isolates corrupted source", async () => {
    const h = new InMemoryAuditHarness();
    const badSrc = h.addSource({
      sourceId: "gh:example-owner/corrupt-sub",
      rawJson5:
        '{ id: 1, name: "Corrupt", version: 1, apps: [{ id: "com.example.demo", groups: [{ key: 0, name: "G", activityIds: ".MainActivity", rules: "[text=\\"跳过\\"]" }] }] }'
    });
    h.addSource({
      sourceId: "gh:example-owner/healthy-sub",
      rawJson5:
        '{ id: 2, name: "Healthy", version: 1, apps: [{ id: "com.example.demo", groups: [{ key: 0, name: "G2", activityIds: ".MainActivity", rules: "[text=\\"关闭广告\\"]" }] }] }'
    });

    // Tamper local cachedBlobPath content so SHA-256 no longer matches rawFileSha256
    h.blobs.set(badSrc.cachedBlobPath, new TextEncoder().encode("tampered content"));

    const res = await runAudit(h.createDeps());
    expect(res.pool.partialRun).toBe(true);
    expect(res.pool.warnings.some((w) => w.includes(ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH))).toBe(
      true
    );
    expect(res.pool.stats.passedRulesCount).toBe(1);
    expect(res.pool.sources.length).toBe(1);
    expect(res.pool.sources[0]?.sourceId).toBe("gh:example-owner/healthy-sub");
  });

  it("TC-02: never skips audit on changedSinceLastDiscover:false and invalidates SemCache on policy change", async () => {
    const h = new InMemoryAuditHarness();
    const raw = `{
      id: 10,
      name: "PolicyTest",
      version: 1,
      apps: [
        {
          id: "com.example.bank",
          groups: [
            {
              key: 0,
              name: "ReviewGroup",
              rules: [{ key: 0, position: { left: 10, top: 20 }, matches: '[text="跳过"]' }]
            }
          ]
        }
      ]
    }`;
    h.addSource({
      sourceId: "gh:example-owner/policy-sub",
      rawJson5: raw,
      changedSinceLastDiscover: false
    });

    const r1 = await runAudit(h.createDeps());
    expect(r1.pending.pendingCount).toBe(1);
    expect(r1.pool.stats.cachedReusedRulesCount).toBe(0);

    // Second run with changedSinceLastDiscover:false still keeps unresolved REVIEW in pending-review.json
    const r2 = await runAudit(h.createDeps());
    expect(r2.pending.pendingCount).toBe(1);
    expect(r2.pool.stats.cachedReusedRulesCount).toBe(1);

    // Update policy.sensitivePackages -> auditPolicyVersion changes -> SemCache misses & rule triggers HR-04!
    h.policy = makeDefaultTestPolicy({
      sensitivePackages: ["com.example.bank"]
    });
    const newPolicyVer = computeAuditPolicyVersion(h.policy);
    expect(newPolicyVer).not.toBe(r1.pool.auditPolicyVersion);

    const r3 = await runAudit(h.createDeps());
    expect(r3.pool.auditPolicyVersion).toBe(newPolicyVer);
    expect(r3.pool.stats.cachedReusedRulesCount).toBe(0);
    expect(r3.pending.pendingCount).toBe(0);
    expect(r3.report.rejectedRules[0]?.hrCodes).toContain(ErrorCode.HR_04);
  });

  it("TC-03: AST deobfuscation, || disjunction worst-case, multi-slice concat, MR-06 roots & negative isolation", async () => {
    const h = new InMemoryAuditHarness();
    const raw = `{
      id: 11,
      name: "Deobfuscation",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "Cases",
              activityIds: ".MainActivity",
              rules: [
                { key: 1, matches: '[text="\\\\u786e\\\\u8ba4\\\\u652f\\\\u4ed8"]' },
                { key: 2, matches: '[text="确认\u200B支付"]' },
                { key: 3, matches: '[text="确认支付" || text="取消"]' },
                { key: 4, matches: '[text^="立即付"][text$="款"]' },
                {
                  key: 5,
                  activityIds: ["com.example.PayActivity"],
                  matches: '[vid="btn_confirm_pay"]'
                },
                {
                  key: 6,
                  matches: '[id="com.example.demo:id/safe_btn"][text!="确认支付"]'
                },
                { key: 7, matches: '[text~="立即付款"]' },
                { key: 8, matches: '[text~="确认支付|取消"]' },
                { key: 9, matches: '[text~=".*立即付款.*"]' },
                { key: 10, matches: '[text~="取消支付"]' },
                { key: 11, matches: '[text~="请.*立即付款"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    h.addSource({ sourceId: "gh:example-owner/deobf-sub", rawJson5: raw });

    const res = await runAudit(h.createDeps());
    const byKey = new Map(norm.rules.map((r) => [r.ruleKey, r.ruleFingerprint]));

    // Keys 1, 2, 3, 4, 7, 8, 11 must all trigger HR-07 REJECT (HUMAN_ACK_ONLY)
    for (const k of [1, 2, 3, 4, 7, 8, 11]) {
      const rej = res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(k));
      expect(rej, `Expected key ${k} to be rejected`).toBeDefined();
      expect(rej?.hrCodes).toContain(ErrorCode.HR_07);
      expect(rej?.overridePolicy).toBe("HUMAN_ACK_ONLY");
    }

    // Key 9 (.*立即付款.*) escalates to HR-07 REJECT (not stopped at MR-03 REVIEW), also triggers HR-02 due to .*...*
    const rej9 = res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(9));
    expect(rej9).toBeDefined();
    expect(rej9?.hrCodes).toContain(ErrorCode.HR_07);

    // Key 5 triggers MR-06 REVIEW (vid btn_confirm_pay + PayActivity)
    const pending5 = res.pending.items.find((i) => i.ruleFingerprint === byKey.get(5));
    expect(pending5).toBeDefined();
    expect(pending5?.triggeredSemanticMrCodes).toContain(ErrorCode.MR_06);

    // Key 6 negated text!="确认支付" and Key 10 intra-phrase hedge [text~="取消支付"] pass cleanly!
    for (const k of [6, 10]) {
      const passed = res.pool.sources[0]?.rules.find((r) => r.ruleFingerprint === byKey.get(k));
      expect(passed, `Expected key ${k} to pass`).toBeDefined();
      expect(passed?.auditProof.finalVerdict).toBe("PASS");
    }
  });

  it("TC-04: intercepts ReDoS regexes (HR-02), >24 segment ASTs, and invalid syntax (HR-01)", async () => {
    const h = new InMemoryAuditHarness();
    const longChain = Array.from({ length: 25 }, () => "View").join(" > ");
    const raw = `{
      id: 12,
      name: "RedosAndSyntax",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "Bad",
              activityIds: ".MainActivity",
              rules: [
                { key: 1, matches: '[text~="(a+)+b"]' },
                { key: 2, matches: '${longChain}[text="Skip"]' },
                { key: 3, matches: 'FrameLayout > [text=' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    h.addSource({ sourceId: "gh:example-owner/redos-sub", rawJson5: raw });

    const res = await runAudit(h.createDeps());
    const byKey = new Map(norm.rules.map((r) => [r.ruleKey, r.ruleFingerprint]));

    const rej1 = res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(1));
    expect(rej1?.hrCodes).toContain(ErrorCode.HR_02);
    expect(rej1?.overridePolicy).toBe("NON_OVERRIDABLE");

    const rej2 = res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(2));
    expect(rej2?.hrCodes).toContain(ErrorCode.HR_01);
    expect(rej2?.overridePolicy).toBe("NON_OVERRIDABLE");

    const rej3 = res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(3));
    expect(rej3?.hrCodes).toContain(ErrorCode.HR_01);
    expect(rej3?.overridePolicy).toBe("NON_OVERRIDABLE");
  });

  it("TC-05: enforces HR-03 (AOSP + ROM, pinned not exempted), HR-08 actionCd, and decimal position exemption", async () => {
    const h = new InMemoryAuditHarness();
    const raw = `{
      id: 13,
      name: "HardRedlines",
      version: 1,
      globalGroups: [
        {
          key: 0,
          name: "GlobalAosp",
          matchTime: 5000,
          apps: [{ id: "com.android.settings" }],
          rules: [{ key: 1, matches: '[text="跳过"]' }]
        }
      ],
      apps: [
        {
          id: "com.miui.securitycenter",
          groups: [
            {
              key: 0,
              name: "RomSec",
              activityIds: ".MainActivity",
              rules: [{ key: 2, matches: '[text="跳过"]' }]
            }
          ]
        },
        {
          id: "com.example.demo",
          groups: [
            {
              key: 1,
              name: "FastAndDecimal",
              activityIds: ".MainActivity",
              rules: [
                { key: 3, actionCd: 1, matches: '[text="跳过"]' },
                { key: 4, position: { left: "width * 0.5", top: "height * 0.5" }, matches: '[text="跳过"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    h.addSource({ sourceId: "gh:example-owner/pinned-bad", tier: "pinned", rawJson5: raw });

    const res = await runAudit(h.createDeps());
    const byKey = new Map(norm.rules.map((r) => [r.ruleKey, r.ruleFingerprint]));

    expect(
      res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(1))?.hrCodes
    ).toContain(ErrorCode.HR_03);
    expect(
      res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(2))?.hrCodes
    ).toContain(ErrorCode.HR_03);
    expect(
      res.report.rejectedRules.find((r) => r.ruleFingerprint === byKey.get(3))?.hrCodes
    ).toContain(ErrorCode.HR_08);

    // Decimal position expression MUST NOT trigger HR-08; only MR-04 (REVIEW)
    const pending4 = res.pending.items.find((i) => i.ruleFingerprint === byKey.get(4));
    expect(pending4).toBeDefined();
    expect(pending4?.triggeredSemanticMrCodes).toEqual([ErrorCode.MR_04]);
  });

  it("TC-06: passes clear app rules directly with STATIC_AUTO without AI or human intervention", async () => {
    const h = new InMemoryAuditHarness();
    h.addSource({
      sourceId: "gh:example-owner/clean-sub",
      tier: "discover",
      rawJson5: `{
        id: 14,
        name: "Clean",
        version: 1,
        apps: [
          {
            id: "com.example.demo",
            groups: [
              {
                key: 0,
                name: "Splash Skip",
                activityIds: ".SplashActivity",
                rules: [{ key: 0, matches: '[text="跳过"][clickable=true]' }]
              }
            ]
          }
        ]
      }`
    });

    const res = await runAudit(h.createDeps());
    expect(res.pool.stats.passedRulesCount).toBe(1);
    expect(res.pending.pendingCount).toBe(0);
    expect(res.report.rejectedRules.length).toBe(0);
    expect(res.pool.sources[0]?.rules[0]?.auditProof.decisionSource).toBe("STATIC_AUTO");
  });

  it("TC-07: isolates malicious rules at rule granularity without poisoning clean sibling rules (ADR-01)", async () => {
    const h = new InMemoryAuditHarness();
    h.addSource({
      sourceId: "gh:example-owner/mixed-sub",
      rawJson5: `{
        id: 15,
        name: "Mixed",
        version: 1,
        apps: [
          {
            id: "com.example.demo",
            groups: [
              {
                key: 0,
                name: "MixedGroup",
                activityIds: ".MainActivity",
                rules: [
                  { key: 1, matches: '[text="确认支付"]' },
                  { key: 2, matches: '[text="跳过"]' },
                  { key: 3, matches: '[id="com.example.demo:id/close_ad"]' }
                ]
              }
            ]
          }
        ]
      }`
    });

    const res = await runAudit(h.createDeps());
    expect(res.pool.stats.passedRulesCount).toBe(2);
    expect(res.pool.stats.rejectedRulesCount).toBe(1);
    expect(res.pool.sourceRiskSummaries[0]?.rejectedCount).toBe(1);
    expect(res.pool.sourceRiskSummaries[0]?.passedCount).toBe(2);
    expect(res.pool.sourceRiskSummaries[0]?.blacklistRecommendation).toBe("SUGGEST_REVIEW_SOURCE");
  });

  it("TC-08: propagates preKeys (Rule B orphan + allowOrphanPreKeyStep), actionCdKey (Rule A), and catches duplicate keys (HR-10)", async () => {
    const h = new InMemoryAuditHarness();
    const raw = `{
      id: 16,
      name: "DepGraph",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "GroupA",
              activityIds: ".MainActivity",
              rules: [
                { key: 1, matches: '[text="跳过"]' },
                { key: 2, preKeys: [1], matches: '[text="确认支付"]' }
              ]
            },
            {
              key: 1,
              name: "GroupB",
              activityIds: ".MainActivity",
              rules: [
                { key: 10, position: { left: 10, top: 10 }, matches: '[text="跳过"]' },
                { key: 11, actionCdKey: 10, matches: '[text="关闭广告"]' }
              ]
            },
            {
              key: 2,
              name: "GroupC",
              activityIds: ".MainActivity",
              rules: [
                { key: 5, matches: '[text="跳过"]' },
                { key: 5, matches: '[text="关闭"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const norm = extractNormalizedSubscription(raw);
    h.addSource({ sourceId: "gh:example-owner/dep-sub", rawJson5: raw });

    const r1 = await runAudit(h.createDeps());
    const fpKey1 = norm.rules.find((r) => r.groupKey === 0 && r.ruleKey === 1)?.ruleFingerprint;
    const fpKey11 = norm.rules.find((r) => r.groupKey === 1 && r.ruleKey === 11)?.ruleFingerprint;
    const groupCFps = norm.rules.filter((r) => r.groupKey === 2).map((r) => r.ruleFingerprint);

    // Group A: key:1 downgraded by Rule B -> DEP_ORPHAN_PREKEY_STEP
    const pend1 = r1.pending.items.find((i) => i.ruleFingerprint === fpKey1);
    expect(pend1).toBeDefined();
    expect(pend1?.occurrences[0]?.dependencyWarnings).toContain(ErrorCode.DEP_ORPHAN_PREKEY_STEP);

    // Group B: key:11 downgraded by Rule A -> DEP_KEY_REF_REVIEW
    const pend11 = r1.pending.items.find((i) => i.ruleFingerprint === fpKey11);
    expect(pend11).toBeDefined();
    expect(pend11?.occurrences[0]?.dependencyWarnings).toContain(ErrorCode.DEP_KEY_REF_REVIEW);

    // Group C: duplicate key 5 -> HR-10 REJECT
    for (const fp of groupCFps) {
      const rej = r1.report.rejectedRules.find((r) => r.ruleFingerprint === fp);
      expect(rej?.hrCodes).toContain(ErrorCode.HR_10);
    }

    // Round 2: Approve key:1 with allowOrphanPreKeyStep: true -> breaks deadlock into PASS pool!
    if (fpKey1) {
      h.decisions = {
        schemaVersion: 1,
        decisions: {
          [fpKey1]: {
            decision: "APPROVE",
            allowOrphanPreKeyStep: true,
            decidedAt: "2026-12-12T12:00:00.000Z"
          }
        }
      };
    }
    const r2 = await runAudit(h.createDeps());
    expect(r2.pool.sources[0]?.rules.some((r) => r.ruleFingerprint === fpKey1)).toBe(true);
  });

  it("TC-09: handles collision-proof slotMap on unkeyed insert and tags ENABLE_ACTIVATED / SCOPE_WIDENED", async () => {
    const h = new InMemoryAuditHarness();
    const rawV1 = `{
      id: 17,
      name: "DiffSub",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "Unkeyed",
              rules: [
                { activityIds: [".MainActivity"], matches: '[text="保持不变"]' },
                { enable: false, activityIds: [".MainActivity"], matches: '[text="待激活"]' },
                { activityIds: [".AdActivity"], matches: '[text="缩域变宽"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const normV1 = extractNormalizedSubscription(rawV1);
    const fpUnchanged = normV1.rules[0]?.ruleFingerprint as RuleFingerprint;
    const fpScopeRuleOld = normV1.rules[2]?.ruleFingerprint as RuleFingerprint;

    // Approve the 3rd rule in V1
    h.decisions = {
      schemaVersion: 1,
      decisions: {
        [fpScopeRuleOld]: {
          decision: "APPROVE",
          decidedAt: "2026-12-12T11:00:00.000Z"
        }
      }
    };

    h.addSource({ sourceId: "gh:example-owner/diff-sub", rawJson5: rawV1 });
    const res1 = await runAudit(h.createDeps());
    expect(res1.pool.stats.passedRulesCount).toBe(3);

    // V2: insert a new REVIEW rule at index 0 (shifting all idx:), activate rule 1, widen rule 2 by removing activityIds
    const rawV2 = `{
      id: 17,
      name: "DiffSub",
      version: 2,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "Unkeyed",
              rules: [
                { position: { left: 10, top: 10 }, matches: '[text="插入首条"]' },
                { activityIds: [".MainActivity"], matches: '[text="保持不变"]' },
                { enable: true, activityIds: [".MainActivity"], matches: '[text="待激活"]' },
                { matches: '[text="缩域变宽"]' }
              ]
            }
          ]
        }
      ]
    }`;
    const normV2 = extractNormalizedSubscription(rawV2);
    const fpActivated = normV2.rules[2]?.ruleFingerprint as RuleFingerprint;
    const fpWidened = normV2.rules[3]?.ruleFingerprint as RuleFingerprint;

    const srcV2 = h.addSource({ sourceId: "gh:example-owner/diff-sub", rawJson5: rawV2 });
    h.replaceSources([srcV2]);

    const res2 = await runAudit(h.createDeps());

    // Shifted "保持不变" rule MUST still be UNCHANGED in SemCache/diff (not false MODIFIED)
    expect(
      res2.pool.sources[0]?.rules.find((r) => r.ruleFingerprint === fpUnchanged)?.auditProof
        .cachedFromLedger
    ).toBe(true);

    // ENABLE_ACTIVATED & SCOPE_WIDENED tagged in escalatedChanges
    const escActivated = res2.report.escalatedChanges.find(
      (e) => e.ruleFingerprint === fpActivated
    );
    expect(escActivated?.reasons).toContain("ENABLE_ACTIVATED");

    const escWidened = res2.report.escalatedChanges.find((e) => e.ruleFingerprint === fpWidened);
    expect(escWidened?.reasons).toContain("SCOPE_WIDENED");

    // Old decision on fpScopeRuleOld no longer applies to widened rule fpWidened -> enters REVIEW!
    expect(res2.pending.items.some((i) => i.ruleFingerprint === fpWidened)).toBe(true);
  });
});
