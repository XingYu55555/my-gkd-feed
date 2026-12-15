import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { SnapshotArchivePort } from "../../../src/adapters/archive/index.js";
import {
  ErrorCode,
  IsolatedError,
  type SelectorMatcherPort,
  type SelectorParserPort,
  type SnapshotDocument
} from "../../../src/contracts/index.js";

export function runSelectorParserPortContractTests(
  label: string,
  createParser: () => SelectorParserPort
): void {
  describe(`SelectorParserPort Contract (${label})`, () => {
    it("parses segments, @ target indices, relations, predicates, || orBranches, and method calls", () => {
      const parser = createParser();
      const res = parser.parse(
        'FrameLayout > @TextView[text="Skip" || text.get(0)*="Ad"] <<2 ViewGroup'
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.ast.hasLogicalOr).toBe(true);
      expect(res.ast.hasMethodCall).toBe(true);
      expect(res.ast.segments.length).toBe(3);
      expect(res.ast.targetSegmentIndices).toEqual([1]);

      const seg0 = res.ast.segments[0];
      const seg1 = res.ast.segments[1];
      const seg2 = res.ast.segments[2];
      expect(seg0?.typeName).toBe("FrameLayout");
      expect(seg0?.relationBefore).toBeNull();
      expect(seg1?.isTarget).toBe(true);
      expect(seg1?.typeName).toBe("TextView");
      expect(seg1?.relationBefore).toBe(">");
      expect(seg1?.hasMethodCall).toBe(true);
      expect(seg1?.orBranches.length).toBe(2);
      expect(
        seg1?.predicates.some((p) => p.attr === "text" && p.value === "Skip" && p.inDisjunction)
      ).toBe(true);
      expect(seg1?.predicates.some((p) => p.isMethodCall && p.operator === "*=")).toBe(true);
      expect(seg2?.relationBefore).toBe("<<2");
    });

    it("defaults targetSegmentIndices to trailing segment when @ is omitted and handles negated operators", () => {
      const parser = createParser();
      const res = parser.parse('LinearLayout > TextView[text!="Cancel" && clickable=true]');
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.ast.targetSegmentIndices).toEqual([1]);
      expect(res.ast.hasLogicalOr).toBe(false);
      const targetSeg = res.ast.segments[1];
      expect(targetSeg?.isTarget).toBe(true);
      const negPred = targetSeg?.predicates.find((p) => p.attr === "text");
      expect(negPred?.negated).toBe(true);
      expect(negPred?.operator).toBe("!=");
      expect(negPred?.valueKind).toBe("string");
      const boolPred = targetSeg?.predicates.find((p) => p.attr === "clickable");
      expect(boolPred?.value).toBe(true);
      expect(boolPred?.valueKind).toBe("boolean");
      expect(boolPred?.negated).toBe(false);
    });

    it("returns ok:false on invalid syntax", () => {
      const parser = createParser();
      const bad = parser.parse("FrameLayout > [text=");
      expect(bad.ok).toBe(false);
    });

    it("evaluates regex safety including Kotlin inline flags and catastrophic backtracking", () => {
      const parser = createParser();
      const safe = parser.checkRegexSafety("(?i)skip|close");
      expect(safe.syntaxValid).toBe(true);
      expect(safe.safe).toBe(true);

      const unsafe = parser.checkRegexSafety("(a+)+b");
      expect(unsafe.safe).toBe(false);
    });
  });
}

export function runSelectorMatcherPortContractTests(
  label: string,
  createMatcher: () => SelectorMatcherPort
): void {
  describe(`SelectorMatcherPort Contract (${label})`, () => {
    const snapshot: SnapshotDocument = {
      appId: "com.example.demo",
      activityId: "com.example.demo.MainActivity",
      nodes: [
        {
          name: "FrameLayout",
          children: [
            {
              name: "TextView",
              id: "com.example.demo:id/ad_label",
              text: "Sponsored",
              children: []
            },
            {
              name: "Button",
              id: "com.example.demo:id/skip_btn",
              text: "Skip",
              desc: "Skip Ad",
              clickable: true,
              children: []
            }
          ]
        }
      ]
    };

    it("matches valid selectors and returns target texts and neighbor texts", async () => {
      const matcher = createMatcher();
      const outcome = await matcher.matchSnapshot({
        selectors: ['FrameLayout > Button[text="Skip"][clickable=true]'],
        snapshot,
        maxSteps: 5000,
        timeoutMs: 1000
      });

      expect(outcome.status).toBe("MATCHED");
      if (outcome.status === "MATCHED") {
        expect(outcome.matchedTargetTexts).toContain("Skip");
        expect(outcome.matchedTargetDescs).toContain("Skip Ad");
        expect(outcome.neighborTexts).toContain("Sponsored");
      }
    });

    it("returns NO_MATCH when selector does not match snapshot", async () => {
      const matcher = createMatcher();
      const outcome = await matcher.matchSnapshot({
        selectors: ['Button[text="NonExistent"]'],
        snapshot,
        maxSteps: 5000,
        timeoutMs: 1000
      });
      expect(outcome.status).toBe("NO_MATCH");
    });

    it("returns TIMEOUT when maxSteps is exceeded", async () => {
      const matcher = createMatcher();
      const outcome = await matcher.matchSnapshot({
        selectors: ['Button[text="Skip"]'],
        snapshot,
        maxSteps: 1,
        timeoutMs: 1000
      });
      expect(outcome.status).toBe("TIMEOUT");
    });
  });
}

export function runSnapshotArchivePortContractTests(
  label: string,
  createArchive: () => SnapshotArchivePort
): void {
  describe(`SnapshotArchivePort Contract (${label})`, () => {
    it("extracts valid snapshot.json from zip archive", async () => {
      const archive = createArchive();
      const doc: SnapshotDocument = {
        appId: "com.example.demo",
        activityId: "com.example.demo.MainActivity",
        nodes: [{ name: "FrameLayout", children: [{ name: "TextView", text: "Skip" }] }]
      };
      const zipped = zipSync({
        "snapshot.json": new TextEncoder().encode(JSON.stringify(doc))
      });

      const extracted = await archive.extractSnapshotJson(zipped, {
        maxUnzippedBytes: 20 * 1024 * 1024,
        maxCompressionRatio: 100,
        maxJsonDepth: 64
      });

      expect(extracted.appId).toBe("com.example.demo");
      expect(extracted.activityId).toBe("com.example.demo.MainActivity");
      expect(extracted.nodes.length).toBe(1);
    });

    it("rejects path traversal entries with SNAPSHOT_INVALID_ARCHIVE", async () => {
      const archive = createArchive();
      const zipped = zipSync({
        "../snapshot.json": new TextEncoder().encode('{"appId":"com.example.demo","nodes":[]}')
      });

      await expect(
        archive.extractSnapshotJson(zipped, {
          maxUnzippedBytes: 20 * 1024 * 1024,
          maxCompressionRatio: 100,
          maxJsonDepth: 64
        })
      ).rejects.toMatchObject({
        code: ErrorCode.SNAPSHOT_INVALID_ARCHIVE
      });
    });

    it("rejects deeply nested JSON exceeding depth 64", async () => {
      const archive = createArchive();
      let deep: Record<string, unknown> = { name: "Leaf" };
      for (let i = 0; i < 70; i += 1) {
        deep = { child: deep };
      }
      const payload = JSON.stringify({ appId: "com.example.demo", nodes: [deep] });
      const zipped = zipSync({
        "snapshot.json": new TextEncoder().encode(payload)
      });

      try {
        await archive.extractSnapshotJson(zipped, {
          maxUnzippedBytes: 20 * 1024 * 1024,
          maxCompressionRatio: 100,
          maxJsonDepth: 64
        });
        expect.unreachable("Should reject depth > 64");
      } catch (err) {
        expect(err).toBeInstanceOf(IsolatedError);
        expect((err as IsolatedError).code).toBe(ErrorCode.SNAPSHOT_INVALID_ARCHIVE);
      }
    });
  });
}
