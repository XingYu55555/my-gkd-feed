import { describe, expect, it } from "vitest";
import { ErrorCode, IsolatedError } from "../../src/contracts/index.js";
import { parseSafeJson5 } from "../../src/domain/index.js";

describe("Domain: SafeJson5", () => {
  it("parses valid JSON5 with comments, trailing commas, and UTF-8 BOM", () => {
    const raw = "\uFEFF{\n  // comment\n  id: 1,\n  name: 'Demo',\n}";
    const obj = parseSafeJson5<{ id: number; name: string }>(raw);
    expect(obj).toEqual({ id: 1, name: "Demo" });
  });

  it("throws IsolatedError ERR_INVALID_JSON5 on malformed input", () => {
    expect(() => parseSafeJson5("{ bad: ")).toThrowError(IsolatedError);
    try {
      parseSafeJson5("{ bad: ");
    } catch (err) {
      expect(err).toBeInstanceOf(IsolatedError);
      expect((err as IsolatedError).code).toBe(ErrorCode.ERR_INVALID_JSON5);
    }
  });

  it("throws IsolatedError ERR_MAX_DEPTH_EXCEEDED when nesting exceeds MAX_JSON_DEPTH (32)", () => {
    let nested = "1";
    for (let i = 0; i < 40; i += 1) {
      nested = `{"a":${nested}}`;
    }
    try {
      parseSafeJson5(nested);
      expect.unreachable("Should have thrown ERR_MAX_DEPTH_EXCEEDED");
    } catch (err) {
      expect(err).toBeInstanceOf(IsolatedError);
      expect((err as IsolatedError).code).toBe(ErrorCode.ERR_MAX_DEPTH_EXCEEDED);
    }
  });

  it("strips __proto__, constructor, and prototype keys recursively without polluting Object.prototype", () => {
    const evil =
      '{"__proto__": {"polluted": true}, "nested": {"constructor": {"x": 1}, "prototype": 2, "safe": "ok"}}';
    const parsed = parseSafeJson5<{ nested: Record<string, unknown> }>(evil);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsed.nested, "constructor")).toBe(false);
    expect(Object.hasOwn(parsed.nested, "prototype")).toBe(false);
    expect(parsed.nested.safe).toBe("ok");
  });
});
