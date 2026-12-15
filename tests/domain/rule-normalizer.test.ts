import { describe, expect, it } from "vitest";
import { ErrorCode, IsolatedError } from "../../src/contracts/index.js";
import {
  computeEffectiveAction,
  computeSlotKey,
  extractNormalizedSubscription
} from "../../src/domain/index.js";

describe("Domain: RuleNormalizer & Fingerprinter", () => {
  it("expands IArray<string | RawRule> shorthands, inherits group props, and preserves enable: false", () => {
    const sub = {
      id: 1,
      name: "Test Sub",
      version: 10,
      apps: [
        {
          id: "com.example.demo",
          name: "Demo",
          groups: [
            {
              key: 0,
              name: "Splash",
              enable: false,
              activityIds: [".MainActivity", "com.example.demo.MainActivity"],
              actionCd: 1500,
              swipeArg: { start: { left: 100, top: 200 }, duration: 300 },
              rules: [
                '[text="Skip"]',
                {
                  key: 2,
                  matches: '[desc="Close"]',
                  enable: true,
                  position: { left: "width * 0.5", top: 10 }
                }
              ]
            }
          ]
        }
      ]
    };

    const res = extractNormalizedSubscription(sub);
    expect(res.rules.length).toBe(2);

    const r0 = res.rules[0];
    const r1 = res.rules[1];
    expect(r0?.enable).toBe(false);
    expect(r0?.normalizedRule.activityIds).toEqual(["com.example.demo.MainActivity"]);
    expect(r0?.normalizedRule.actionCd).toBe(1500);
    // Strict undefined action preservation
    expect(r0?.normalizedRule.action).toBeUndefined();
    expect(r0?.effectiveAction).toBe("swipe");
    expect(r0?.slotKey).toBe("app::com.example.demo::g:0::idx:0");

    expect(r1?.enable).toBe(true);
    expect(r1?.normalizedRule.action).toBeUndefined();
    expect(r1 ? computeEffectiveAction(r1.normalizedRule) : undefined).toBe("clickCenter");
    expect(r1?.slotKey).toBe("app::com.example.demo::g:0::key:2");
  });

  it("produces identical fingerprints for dot-short vs full activityIds and preserves key-renumbering invariance when preKeys omitted", () => {
    const subA = extractNormalizedSubscription({
      id: 1,
      name: "A",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 1,
              name: "Group A",
              rules: [{ key: 10, activityIds: ".SplashActivity", matches: '[text="Skip"]' }]
            }
          ]
        }
      ]
    });

    const subB = extractNormalizedSubscription({
      id: 99,
      name: "B",
      version: 99,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 5,
              name: "Renamed Group",
              rules: [
                {
                  key: 200,
                  activityIds: "com.example.demo.SplashActivity",
                  matches: '[text="Skip"]'
                }
              ]
            }
          ]
        }
      ]
    });

    expect(subA.rules[0]?.ruleFingerprint).toBe(subB.rules[0]?.ruleFingerprint);
    expect(subA.contentHash).toBe(subB.contentHash);
  });

  it("handles preKeys mutual cycles deterministically without stack overflow", () => {
    const sub = extractNormalizedSubscription({
      id: 1,
      name: "Cycle",
      version: 1,
      apps: [
        {
          id: "com.example.demo",
          groups: [
            {
              key: 0,
              name: "Cycle Group",
              rules: [
                { key: 1, preKeys: [2], matches: '[text="Step1"]' },
                { key: 2, preKeys: [1], matches: '[text="Step2"]' },
                { key: 3, preKeys: [999], matches: '[text="Dangling"]' }
              ]
            }
          ]
        }
      ]
    });

    expect(sub.rules.length).toBe(3);
    expect(sub.rules[0]?.ruleFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("distinguishes explicit key vs implicit idx in computeSlotKey", () => {
    expect(
      computeSlotKey({
        scope: "app",
        appId: "com.example.a",
        groupKey: 1,
        ruleKey: 5,
        ruleIndex: 0
      })
    ).toBe("app::com.example.a::g:1::key:5");
    expect(computeSlotKey({ scope: "global", groupKey: 2, ruleIndex: 3 })).toBe(
      "global::*::g:2::idx:3"
    );
  });

  it("throws ERR_ZERO_RULES and ERR_INVALID_SUBSCRIPTION_SCHEMA appropriately", () => {
    try {
      extractNormalizedSubscription({ id: 1, name: "Empty", version: 1, apps: [] });
      expect.unreachable("Should throw ERR_ZERO_RULES");
    } catch (err) {
      expect(err).toBeInstanceOf(IsolatedError);
      expect((err as IsolatedError).code).toBe(ErrorCode.ERR_ZERO_RULES);
    }

    try {
      extractNormalizedSubscription({ id: 1.5, name: "BadId", version: 1 });
      expect.unreachable("Should throw ERR_INVALID_SUBSCRIPTION_SCHEMA");
    } catch (err) {
      expect(err).toBeInstanceOf(IsolatedError);
      expect((err as IsolatedError).code).toBe(ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA);
    }
  });
});
