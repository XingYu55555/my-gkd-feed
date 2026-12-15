import {
  JsNodeAdapter,
  Selector,
  SelectorCompileResult,
  SelectorParseResult
} from "@gkd-kit/selector";
import { isSafePattern } from "redos-detector";
import { describe, expect, it } from "vitest";

interface NormalizedKotlinRegex {
  pattern: string;
  caseInsensitive: boolean;
  dotAll: boolean;
  multiLine: boolean;
  unicode: boolean;
}

function preprocessKotlinRegexForRedos(raw: string): NormalizedKotlinRegex {
  let caseInsensitive = false;
  let dotAll = false;
  let multiLine = false;
  let unicode = false;

  // 1) Strip standalone inline flag modifiers like (?i), (?is), (?m), (?u), (?-i) outside character classes
  // 2) Convert scoped inline flags (?i:expr) -> (?:expr) while conservatively enabling matching flags
  let out = "";
  let inCharClass = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) continue;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "[" && !inCharClass) {
      inCharClass = true;
      out += ch;
      continue;
    }
    if (ch === "]" && inCharClass) {
      inCharClass = false;
      out += ch;
      continue;
    }
    if (!inCharClass && raw.startsWith("(?", i)) {
      const flagMatch = /^\(\?([imsuxU-]+)([:)])/.exec(raw.slice(i));
      if (flagMatch) {
        const flagsStr = flagMatch[1] ?? "";
        const terminator = flagMatch[2] ?? ")";
        const enableFlags = flagsStr.split("-")[0] ?? "";
        if (enableFlags.includes("i")) caseInsensitive = true;
        if (enableFlags.includes("s")) dotAll = true;
        if (enableFlags.includes("m")) multiLine = true;
        if (enableFlags.includes("u") || enableFlags.includes("U")) unicode = true;
        if (terminator === ":") {
          out += "(?:";
        }
        i += flagMatch[0].length - 1;
        continue;
      }
    }
    out += ch;
  }

  return {
    pattern: out,
    caseInsensitive,
    dotAll,
    multiLine,
    unicode
  };
}

interface MockNode {
  text?: string;
  children: MockNode[];
}

class MockAdapter extends JsNodeAdapter<MockNode> {
  override getAttr(target: unknown, name: string): unknown {
    if (target && typeof target === "object" && name in target) {
      return (target as Record<string, unknown>)[name];
    }
    return undefined;
  }
  override getName(_node: MockNode): string {
    return "TextView";
  }
  override getChildCount(node: MockNode): number {
    return node.children.length;
  }
  override getChild(node: MockNode, index: number): MockNode | undefined {
    return node.children[index];
  }
  override getParent(_node: MockNode): MockNode | undefined {
    return undefined;
  }
  override getNodeKey(node: MockNode): NonNullable<unknown> {
    return node;
  }
}

describe("Spike 07: GKD/Kotlin inline regex flags compatibility", () => {
  it("confirms raw redos-detector rejects (?i) while @gkd-kit/selector accepts it with full-string matching", () => {
    const parsed = Selector.parse('[text~="(?i)skip"]');
    expect(parsed).toBeInstanceOf(SelectorParseResult.Success);
    expect(() => isSafePattern("(?i)skip")).toThrow();

    // Verify full-string match semantics in @gkd-kit/selector
    const compiled = Selector.compile('[text~="(?i)skip"]');
    expect(compiled).toBeInstanceOf(SelectorCompileResult.Success);
    const adapter = new MockAdapter();
    expect(adapter.match({ text: "SKIP", children: [] }, compiled.value)).not.toBeNull();
    expect(adapter.match({ text: "XSKIPX", children: [] }, compiled.value)).toBeNull();
  });

  it("safely checks Kotlin inline flags via dialect preprocessing + full-match anchoring", () => {
    const safePatterns = [
      "(?i)skip",
      "(?s)ad.*close",
      "(?m)^skip$",
      "(?u)跳过",
      "(?is)skip.*ad",
      "(?i:skip|close)"
    ];

    for (const raw of safePatterns) {
      expect(Selector.parse(`[text~=${JSON.stringify(raw)}]`)).toBeInstanceOf(
        SelectorParseResult.Success
      );
      const norm = preprocessKotlinRegexForRedos(raw);
      const res = isSafePattern(`^(?:${norm.pattern})$`, {
        timeout: 200,
        maxSteps: 20000,
        caseInsensitive: norm.caseInsensitive,
        dotAll: norm.dotAll,
        multiLine: norm.multiLine,
        unicode: norm.unicode
      });
      expect(res.safe, `Expected safe after preprocessing for ${raw}`).toBe(true);
    }

    // Pathological ReDoS wrapped with (?i) must still be caught as unsafe!
    const evil = "(?i)(a+)+b";
    expect(Selector.parse(`[text~=${JSON.stringify(evil)}]`)).toBeInstanceOf(
      SelectorParseResult.Success
    );
    const normEvil = preprocessKotlinRegexForRedos(evil);
    const evilRes = isSafePattern(`^(?:${normEvil.pattern})$`, {
      timeout: 200,
      maxSteps: 20000,
      caseInsensitive: normEvil.caseInsensitive,
      dotAll: normEvil.dotAll,
      multiLine: normEvil.multiLine,
      unicode: normEvil.unicode
    });
    expect(evilRes.safe).toBe(false);
  });
});
