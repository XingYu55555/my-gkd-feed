import { describe, expect, it } from "vitest";
import { ErrorCode, type SelectorParserPort } from "../../src/contracts/index.js";
import {
  deobfuscateSelectorLiteral,
  evaluateHr01AndHr02,
  evaluateHr08,
  evaluateHr10
} from "../../src/domain/index.js";

function makeMockParser(
  regexResult: { safe: boolean; syntaxValid: boolean } = { safe: true, syntaxValid: true }
): SelectorParserPort {
  return {
    parse(selectorStr: string) {
      if (selectorStr.includes("INVALID")) {
        return { ok: false, error: "syntax error" };
      }
      if (selectorStr.includes("LONG_AST")) {
        return {
          ok: true,
          ast: {
            raw: selectorStr,
            segments: Array.from({ length: 25 }, () => ({
              raw: "View",
              isTarget: false,
              typeName: "View",
              relationBefore: null,
              predicates: [],
              orBranches: [],
              hasMethodCall: false
            })),
            targetSegmentIndices: [24],
            hasLogicalOr: false,
            hasMethodCall: false
          }
        };
      }
      const regexMatch = /~=\s*"([^"]*)"/.exec(selectorStr);
      return {
        ok: true,
        ast: {
          raw: selectorStr,
          segments: [
            {
              raw: selectorStr,
              isTarget: true,
              typeName: "TextView",
              relationBefore: null,
              predicates: regexMatch
                ? [
                    {
                      raw: regexMatch[0],
                      attr: "text",
                      operator: "~=",
                      value: regexMatch[1] ?? "",
                      valueKind: "string",
                      negated: false,
                      isMethodCall: false,
                      inDisjunction: false
                    }
                  ]
                : [],
              orBranches: [],
              hasMethodCall: false
            }
          ],
          targetSegmentIndices: [0],
          hasLogicalOr: false,
          hasMethodCall: false
        }
      };
    },
    checkRegexSafety() {
      return regexResult;
    }
  };
}

describe("Domain: SelectorAst & Shared Static Guards (HR-01/02/08/10)", () => {
  it("deobfuscates escaped unicode, fullwidth NFKC, zero-width chars, and extra whitespace", () => {
    const raw = "\\u786e\\u8ba4\u200B  \\x41\\u0042  Ａｌｌｏｗ";
    expect(deobfuscateSelectorLiteral(raw)).toBe("确认 AB Allow");
  });

  it("enforces HR-01 selector limits and syntax errors", () => {
    const parser = makeMockParser();
    const tooMany = evaluateHr01AndHr02(
      { matches: Array.from({ length: 33 }, () => '[text="Skip"]') },
      parser
    );
    expect(tooMany.violations[0]?.code).toBe(ErrorCode.HR_01);

    const badAst = evaluateHr01AndHr02({ matches: ["LONG_AST"] }, parser);
    expect(badAst.violations[0]?.code).toBe(ErrorCode.HR_01);

    const badSyntax = evaluateHr01AndHr02({ matches: ["INVALID"] }, parser);
    expect(badSyntax.violations[0]?.code).toBe(ErrorCode.HR_01);
  });

  it("enforces HR-02 regex length and safety", () => {
    const unsafeParser = makeMockParser({ safe: false, syntaxValid: true });
    const res = evaluateHr01AndHr02({ matches: ['[text~="(a+)+b"]'] }, unsafeParser);
    expect(res.violations[0]?.code).toBe(ErrorCode.HR_02);
  });

  it("enforces HR-08 coordinate expressions, swipeArg duration, and high-frequency actionCd", () => {
    expect(evaluateHr08({ position: { left: "width * 0.5", top: "(height - 10) / 2" } })).toEqual(
      []
    );

    const badPos = evaluateHr08({ position: { left: "process.exit(1)" } });
    expect(badPos[0]?.code).toBe(ErrorCode.HR_08);

    const badSwipe = evaluateHr08({
      swipeArg: { start: { left: 0, top: 0 }, duration: 20000 }
    });
    expect(badSwipe[0]?.code).toBe(ErrorCode.HR_08);

    const fastLoop = evaluateHr08({ actionCd: 10 });
    expect(fastLoop[0]?.code).toBe(ErrorCode.HR_08);

    // Exempt when action === "none" or matchTime is bounded
    expect(evaluateHr08({ action: "none", actionCd: 10 })).toEqual([]);
    expect(evaluateHr08({ actionCd: 10, matchTime: 5000 })).toEqual([]);
  });

  it("enforces HR-10 duplicate keys, dangling refs, and unreachable cycles", () => {
    const dupMap = evaluateHr10([
      { ruleIndex: 0, ruleKey: 5 },
      { ruleIndex: 1, ruleKey: 5 }
    ]);
    expect(dupMap.get(0)?.[0]?.code).toBe(ErrorCode.HR_10);

    const danglingMap = evaluateHr10([{ ruleIndex: 0, ruleKey: 1, actionCdKey: 99 }]);
    expect(danglingMap.get(0)?.[0]?.code).toBe(ErrorCode.HR_10);

    const cycleMap = evaluateHr10([
      { ruleIndex: 0, ruleKey: 1, preKeys: [2] },
      { ruleIndex: 1, ruleKey: 2, preKeys: [1] }
    ]);
    expect(cycleMap.get(0)?.[0]?.code).toBe(ErrorCode.HR_10);
    expect(cycleMap.get(1)?.[0]?.code).toBe(ErrorCode.HR_10);

    // Reachable chain starting from root rule 0
    const okMap = evaluateHr10([
      { ruleIndex: 0, ruleKey: 0 },
      { ruleIndex: 1, ruleKey: 1, preKeys: [0], actionCdKey: 0 }
    ]);
    expect(okMap.size).toBe(0);

    // Reachable cycle with entry root R2(key:3): [R0(key:1, preKeys:[2,3]), R1(key:2, preKeys:[1]), R2(key:3)] MUST NOT trigger HR-10
    const reachableLoopMap = evaluateHr10([
      { ruleIndex: 0, ruleKey: 1, preKeys: [2, 3] },
      { ruleIndex: 1, ruleKey: 2, preKeys: [1] },
      { ruleIndex: 2, ruleKey: 3 }
    ]);
    expect(reachableLoopMap.size).toBe(0);
  });
});
