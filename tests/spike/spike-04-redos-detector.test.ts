import { isSafePattern } from "redos-detector";
import { describe, expect, it } from "vitest";

describe("Spike 04: redos-detector calibration on safe vs pathological regexes", () => {
  it("calibrates legitimate GKD regexes vs ReDoS patterns using full-match anchoring ^(?:...)$", () => {
    const safePatterns = [
      "^(跳过|关闭|Skip|Close)(\\s*\\d+s?)?$",
      "^\\d+\\s*秒.*跳过$",
      "^com\\.example\\.[a-z0-9_]+\\.MainActivity$",
      "^(?!.*取消).*跳过$",
      "[0-9]{1,3}s?\\s*跳过广告",
      ".*跳过",
      "跳过.*"
    ];

    const evilPatterns = ["(a+)+b", "(a|a)+", "(a|a)+b", "(.*a){6}b", "([a-zA-Z]+)*$"];

    for (const pattern of safePatterns) {
      const start = performance.now();
      const res = isSafePattern(`^(?:${pattern})$`, { timeout: 200, maxSteps: 20000 });
      const elapsed = performance.now() - start;
      expect(res.safe, `Expected safe for ${pattern}, got error=${String(res.error)}`).toBe(true);
      expect(elapsed).toBeLessThan(150);
    }

    for (const pattern of evilPatterns) {
      const start = performance.now();
      const res = isSafePattern(`^(?:${pattern})$`, { timeout: 200, maxSteps: 20000 });
      const elapsed = performance.now() - start;
      expect(res.safe, `Expected unsafe for ${pattern}`).toBe(false);
      expect(elapsed).toBeLessThan(250);
    }
  });
});
