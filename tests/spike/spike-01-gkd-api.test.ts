import { createRequire } from "node:module";
import path from "node:path";
import type {
  RawApp,
  RawAppGroup,
  RawGlobalGroup,
  RawRuleProps,
  RawSubscription
} from "@gkd-kit/api";
import { describe, expect, it } from "vitest";

describe("Spike 01: @gkd-kit/api exports (runtime vs type-only)", () => {
  it("resolves package metadata and confirms source-only TypeScript types", async () => {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("@gkd-kit/api/package.json");
    const pkg = require(pkgPath) as { main: string; version: string };
    expect(pkg.main).toBe("./src/index.ts");

    // In Vitest (which transforms TS), dynamic import returns an object with zero runtime values.
    // In plain Node.js ESM without tsx, importing @gkd-kit/api at runtime throws ERR_UNKNOWN_FILE_EXTENSION.
    const mod = await import("@gkd-kit/api");
    expect(Object.keys(mod)).toEqual([]);

    // Verify compile-time type-only usage works cleanly
    const sampleRule: RawRuleProps = {
      matches: ['[text="Skip"]'],
      action: "click"
    };
    const sampleGroup: RawAppGroup = {
      key: 0,
      name: "Splash",
      rules: [sampleRule]
    };
    const sampleGlobal: RawGlobalGroup = {
      key: 0,
      name: "Global",
      rules: [{ matches: ['[text="Skip"]'] }]
    };
    const sampleApp: RawApp = {
      id: "com.example.demo",
      groups: [sampleGroup]
    };
    const sampleSub: RawSubscription = {
      id: 1,
      name: "Example",
      version: 1,
      apps: [sampleApp],
      globalGroups: [sampleGlobal]
    };

    expect(path.basename(pkgPath)).toBe("package.json");
    expect(sampleSub.apps?.[0]?.id).toBe("com.example.demo");
  });
});
