import { Selector, SelectorParseResult } from "@gkd-kit/selector";
import { describe, expect, it } from "vitest";

describe("Spike 02: @gkd-kit/selector AST structure and syntax", () => {
  it("parses comparison operators, logical combinators, target @, relations, and method syntax", () => {
    const cases = [
      'FrameLayout > @TextView[text="Skip" || desc*="Close"]',
      '[id^="ad_" && vid$="_btn" && text!="Cancel" && desc!~="free.*"]',
      '[text~="(?i)skip" && clickable=true]',
      "ViewGroup <<2 FrameLayout <1 ImageView -1 Button +1 TextView",
      '[text.get(0)="Skip" && childCount>0]',
      '[id="com.example:id/btn" || text^="Skip"]'
    ];

    const inspected: Array<{
      input: string;
      isSuccess: boolean;
      error?: string;
      valueKeys?: string[];
      positionKinds?: string[];
      tokenKinds?: string[];
    }> = [];

    for (const input of cases) {
      const parsed = Selector.parse(input);
      if (parsed instanceof SelectorParseResult.Failure) {
        inspected.push({
          input,
          isSuccess: false,
          error: parsed.error.message
        });
        continue;
      }
      const val = parsed.value as unknown as Record<string, unknown>;
      inspected.push({
        input,
        isSuccess: true,
        valueKeys: Object.keys(val),
        positionKinds: parsed.positions.map((p) => `${p.kind.name}:${input.slice(p.start, p.end)}`),
        tokenKinds: parsed.tokens.map(
          (t) => `${t.kind.name}(${t.scope.name}):${input.slice(t.start, t.end)}`
        )
      });
    }

    for (const row of inspected) {
      expect(row.isSuccess, `Failed on "${row.input}": ${row.error}`).toBe(true);
    }

    // Confirm public positions + tokens expose structured AST ranges even though internal Kotlin fields are mangled
    const detailed = Selector.parse(
      'FrameLayout > @TextView[text="Skip" || text.get(0)*="Ad"] <<2 ViewGroup'
    );
    expect(detailed).toBeInstanceOf(SelectorParseResult.Success);
    expect(detailed.positions.some((p) => p.kind.name === "LogicalCondition")).toBe(true);
    expect(detailed.positions.some((p) => p.kind.name === "Call")).toBe(true);
    expect(detailed.tokens.some((t) => t.kind.name === "Target")).toBe(true);
  });

  it("returns SelectorParseResult.Failure on invalid selector syntax (including non-GKD <-1)", () => {
    for (const badInput of ["FrameLayout > [text=", "ViewGroup <-1 ImageView"]) {
      const bad = Selector.parse(badInput);
      expect(bad).toBeInstanceOf(SelectorParseResult.Failure);
      if (bad instanceof SelectorParseResult.Failure) {
        expect(bad.error.message.length).toBeGreaterThan(0);
      }
    }
  });
});
