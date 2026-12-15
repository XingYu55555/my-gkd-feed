import { Unzip, UnzipInflate } from "fflate";
import type { SnapshotArchivePort } from "../../src/adapters/archive/index.js";
import {
  ErrorCode,
  IsolatedError,
  type SelectorMatcherPort,
  type SelectorParserPort,
  type SelectorPredicateAst,
  type SelectorSegmentAst,
  type SnapshotDocument,
  type SnapshotNode
} from "../../src/contracts/index.js";
import { parseSafeJson5 } from "../../src/domain/index.js";
import {
  runSelectorMatcherPortContractTests,
  runSelectorParserPortContractTests,
  runSnapshotArchivePortContractTests
} from "../contracts/ports/audit-ports.contract.js";

function createFakeParser(): SelectorParserPort {
  return {
    parse(selectorStr: string) {
      if (selectorStr.includes("[text=") && !selectorStr.includes("]")) {
        return { ok: false, error: "Unclosed bracket" };
      }
      const rawSegs = selectorStr.split(/\s*(>|<<2)\s*/);
      const segments: SelectorSegmentAst[] = [];
      const targetSegmentIndices: number[] = [];
      let pendingRel: string | null = null;
      let hasLogicalOr = false;
      let hasMethodCall = false;

      for (const token of rawSegs) {
        if (token === ">" || token === "<<2") {
          pendingRel = token;
          continue;
        }
        const isTarget = token.startsWith("@");
        const header = token.replace(/^@/, "").split("[")[0] || "*";
        const bracketMatch = /\[([^\]]+)\]/.exec(token);
        const preds: SelectorPredicateAst[] = [];
        const orBranches: SelectorPredicateAst[][] = [];
        let segMethodCall = false;

        if (bracketMatch?.[1]) {
          const inner = bracketMatch[1];
          const isOr = inner.includes("||");
          if (isOr) hasLogicalOr = true;
          const parts = inner.split(/\s*(?:\|\||&&)\s*/);
          for (const part of parts) {
            const m = /^([a-zA-Z0-9_.()]+)\s*(!=|~=|!~=|\*=|=)\s*(.+)$/.exec(part.trim());
            if (!m) continue;
            const attr = m[1] ?? "";
            const op = (m[2] ?? "=") as SelectorPredicateAst["operator"];
            const valRaw = m[3] ?? "";
            const isCall = attr.includes("(");
            if (isCall) {
              segMethodCall = true;
              hasMethodCall = true;
            }
            const valueKind: SelectorPredicateAst["valueKind"] =
              valRaw === "true" || valRaw === "false"
                ? "boolean"
                : valRaw === "null"
                  ? "null"
                  : /^-?\d+$/.test(valRaw)
                    ? "int"
                    : "string";
            const value =
              valueKind === "boolean"
                ? valRaw === "true"
                : valueKind === "null"
                  ? null
                  : valueKind === "int"
                    ? Number.parseInt(valRaw, 10)
                    : valRaw.slice(1, -1);
            const pred: SelectorPredicateAst = {
              raw: part.trim(),
              attr,
              operator: op,
              value,
              valueKind,
              negated: op.startsWith("!"),
              isMethodCall: isCall,
              inDisjunction: isOr
            };
            preds.push(pred);
            if (isOr) {
              orBranches.push([pred]);
            }
          }
          if (!isOr && preds.length > 0) {
            orBranches.push(preds);
          }
        }

        const idx = segments.length;
        if (isTarget) targetSegmentIndices.push(idx);
        segments.push({
          raw: token,
          isTarget,
          typeName: header,
          relationBefore: pendingRel,
          predicates: preds,
          orBranches,
          hasMethodCall: segMethodCall
        });
        pendingRel = null;
      }

      if (targetSegmentIndices.length === 0 && segments.length > 0) {
        const lastIdx = segments.length - 1;
        const last = segments[lastIdx];
        if (last) {
          segments[lastIdx] = { ...last, isTarget: true };
          targetSegmentIndices.push(lastIdx);
        }
      }

      return {
        ok: true,
        ast: {
          raw: selectorStr,
          segments,
          targetSegmentIndices,
          hasLogicalOr,
          hasMethodCall
        }
      };
    },
    checkRegexSafety(pattern: string) {
      if (pattern.includes("(a+)+")) {
        return { safe: false, syntaxValid: true, reason: "ReDoS" };
      }
      return { safe: true, syntaxValid: true };
    }
  };
}

function createFakeMatcher(): SelectorMatcherPort {
  return {
    async matchSnapshot(input) {
      if (input.maxSteps <= 1) return { status: "TIMEOUT" };
      const allNodes: SnapshotNode[] = [];
      const parentTexts: string[] = [];
      const walk = (n: SnapshotNode, siblings: readonly SnapshotNode[]) => {
        allNodes.push(n);
        for (const s of siblings) {
          if (s !== n && s.text) parentTexts.push(s.text);
        }
        for (const c of n.children ?? []) {
          walk(c, n.children ?? []);
        }
      };
      for (const root of input.snapshot.nodes) walk(root, input.snapshot.nodes);

      const sel = input.selectors[0] ?? "";
      const textMatch = /text="([^"]+)"/.exec(sel);
      if (textMatch) {
        const target = allNodes.find((n) => n.text === textMatch[1]);
        if (!target) return { status: "NO_MATCH" };
        return {
          status: "MATCHED",
          matchedTargetTexts: target.text ? [target.text] : [],
          matchedTargetDescs: target.desc ? [target.desc] : [],
          neighborTexts: [...new Set([target.text ?? "", ...parentTexts].filter(Boolean))]
        };
      }
      return { status: "NO_MATCH" };
    }
  };
}

function createFakeArchive(): SnapshotArchivePort {
  return {
    async extractSnapshotJson(archiveBytes, limits) {
      const files: Record<string, Uint8Array> = {};
      const u = new Unzip((f) => {
        if (f.name.includes("..") || f.name.startsWith("/")) {
          throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Path traversal");
        }
        const chunks: Uint8Array[] = [];
        f.ondata = (err, data, final) => {
          if (err) throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, err.message);
          chunks.push(data);
          if (final) {
            const total = chunks.reduce((a, c) => a + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let p = 0;
            for (const c of chunks) {
              merged.set(c, p);
              p += c.byteLength;
            }
            files[f.name] = merged;
          }
        };
        f.start();
      });
      u.register(UnzipInflate);
      u.push(archiveBytes, true);
      const entry = files["snapshot.json"];
      if (!entry) {
        throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Missing snapshot.json");
      }
      try {
        return parseSafeJson5<SnapshotDocument>(
          new TextDecoder().decode(entry),
          limits.maxJsonDepth ?? 64
        );
      } catch {
        throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Depth/JSON error");
      }
    }
  };
}

runSelectorParserPortContractTests("Fake: SelectorParserPort", createFakeParser);
runSelectorMatcherPortContractTests("Fake: SelectorMatcherPort", createFakeMatcher);
runSnapshotArchivePortContractTests("Fake: SnapshotArchivePort", createFakeArchive);
