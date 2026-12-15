import {
  Selector,
  SelectorParseResult,
  type SelectorPosition,
  type SelectorToken
} from "@gkd-kit/selector";
import { isSafePattern } from "redos-detector";
import type {
  CompareOperatorKind,
  CustomSelectorGuardPort,
  ParsedSelectorAst,
  RegexSafetyResult,
  SelectorParseOutcome,
  SelectorParserPort,
  SelectorPredicateAst,
  SelectorSegmentAst
} from "../../contracts/index.js";

const KIND_PRIORITY: Record<string, number> = {
  Selector: 0,
  LogicalSelector: 1,
  NegatedSelector: 2,
  Unit: 3,
  PropertySelector: 4,
  Property: 5,
  LogicalCondition: 6,
  NegatedCondition: 7,
  Comparison: 8,
  Relation: 9,
  Call: 10,
  MemberAccess: 11,
  TupleRange: 12,
  PolynomialRange: 13,
  StringLiteral: 14,
  IntLiteral: 15,
  BooleanLiteral: 16,
  NullLiteral: 17,
  Identifier: 18
};

interface PosNode {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly children: PosNode[];
}

function getKindPriority(kindName: string): number {
  return KIND_PRIORITY[kindName] ?? 99;
}

function buildPositionTree(positions: readonly SelectorPosition[]): PosNode[] {
  const sorted = [...positions].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.end !== b.end) return b.end - a.end;
    return getKindPriority(a.kind.name) - getKindPriority(b.kind.name);
  });

  const roots: PosNode[] = [];
  const stack: PosNode[] = [];

  for (const pos of sorted) {
    const node: PosNode = {
      kind: pos.kind.name,
      start: pos.start,
      end: pos.end,
      children: []
    };

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top) break;
      if (node.start >= top.start && node.end <= top.end) {
        top.children.push(node);
        break;
      }
      stack.pop();
    }

    if (stack.length === 0) {
      roots.push(node);
    }
    stack.push(node);
  }

  return roots;
}

function decodeGkdStringLiteral(rawToken: string): string {
  if (rawToken.length < 2) return rawToken;
  const inner = rawToken.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\") {
      out += ch ?? "";
      continue;
    }
    i += 1;
    const esc = inner[i];
    if (esc === undefined) break;
    switch (esc) {
      case "\\":
      case "'":
      case '"':
      case "`":
        out += esc;
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "x": {
        const hex = inner.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
        } else {
          out += "\\x";
        }
        break;
      }
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          out += "\\u";
        }
        break;
      }
      default:
        out += esc;
        break;
    }
  }
  return out;
}

function hasDescendantKind(node: PosNode, kind: string): boolean {
  if (node.kind === kind) return true;
  for (const child of node.children) {
    if (hasDescendantKind(child, kind)) return true;
  }
  return false;
}

function findFirstTokenInRange(
  tokens: readonly SelectorToken[],
  kindName: string,
  start: number,
  end: number
): SelectorToken | undefined {
  for (const tok of tokens) {
    if (tok.start >= start && tok.end <= end && tok.kind.name === kindName) {
      return tok;
    }
  }
  return undefined;
}

type BoolExpr =
  | { readonly type: "pred"; readonly pred: SelectorPredicateAst }
  | { readonly type: "not"; readonly child: BoolExpr }
  | { readonly type: "and"; readonly left: BoolExpr; readonly right: BoolExpr }
  | { readonly type: "or"; readonly left: BoolExpr; readonly right: BoolExpr };

const MAX_DNF_BRANCHES = 64;

function flipPredicateNegation(pred: SelectorPredicateAst): SelectorPredicateAst {
  return {
    ...pred,
    negated: !pred.negated
  };
}

function exprToDnf(expr: BoolExpr, negate = false, inOr = false): SelectorPredicateAst[][] {
  switch (expr.type) {
    case "pred": {
      const base = negate ? flipPredicateNegation(expr.pred) : expr.pred;
      const pred: SelectorPredicateAst =
        inOr && !base.inDisjunction ? { ...base, inDisjunction: true } : base;
      return [[pred]];
    }
    case "not":
      return exprToDnf(expr.child, !negate, inOr);
    case "and": {
      if (negate) {
        // !(A && B) => (!A) || (!B)
        const leftBranches = exprToDnf(expr.left, true, true);
        const rightBranches = exprToDnf(expr.right, true, true);
        return [...leftBranches, ...rightBranches].slice(0, MAX_DNF_BRANCHES);
      }
      const leftBranches = exprToDnf(expr.left, false, inOr);
      const rightBranches = exprToDnf(expr.right, false, inOr);
      const combined: SelectorPredicateAst[][] = [];
      for (const lb of leftBranches) {
        for (const rb of rightBranches) {
          combined.push([...lb, ...rb]);
          if (combined.length >= MAX_DNF_BRANCHES) return combined;
        }
      }
      return combined;
    }
    case "or": {
      if (negate) {
        // !(A || B) => (!A) && (!B)
        const leftBranches = exprToDnf(expr.left, true, inOr);
        const rightBranches = exprToDnf(expr.right, true, inOr);
        const combined: SelectorPredicateAst[][] = [];
        for (const lb of leftBranches) {
          for (const rb of rightBranches) {
            combined.push([...lb, ...rb]);
            if (combined.length >= MAX_DNF_BRANCHES) return combined;
          }
        }
        return combined;
      }
      const leftBranches = exprToDnf(expr.left, false, true);
      const rightBranches = exprToDnf(expr.right, false, true);
      return [...leftBranches, ...rightBranches].slice(0, MAX_DNF_BRANCHES);
    }
  }
}

function combineAndBranches(
  existing: SelectorPredicateAst[][],
  next: SelectorPredicateAst[][]
): SelectorPredicateAst[][] {
  if (existing.length === 0) return next;
  if (next.length === 0) return existing;
  const out: SelectorPredicateAst[][] = [];
  for (const a of existing) {
    for (const b of next) {
      out.push([...a, ...b]);
      if (out.length >= MAX_DNF_BRANCHES) return out;
    }
  }
  return out;
}

interface NormalizedKotlinRegex {
  readonly pattern: string;
  readonly caseInsensitive: boolean;
  readonly dotAll: boolean;
  readonly multiLine: boolean;
  readonly unicode: boolean;
}

export function preprocessKotlinRegex(raw: string): NormalizedKotlinRegex {
  let caseInsensitive = false;
  let dotAll = false;
  let multiLine = false;
  let unicode = false;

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

export class GkdSelectorParserAdapter implements SelectorParserPort, CustomSelectorGuardPort {
  parse(selectorStr: string): SelectorParseOutcome {
    const parsed = Selector.parse(selectorStr);
    if (parsed instanceof SelectorParseResult.Failure) {
      return {
        ok: false,
        error: parsed.error.message
      };
    }

    const tokens = parsed.tokens;
    const tree = buildPositionTree(parsed.positions);

    let hasTopLevelOr = false;
    const segments: SelectorSegmentAst[] = [];
    const targetSegmentIndices: number[] = [];

    const parseComparison = (
      compNode: PosNode,
      selectorLevelInOr: boolean,
      selectorLevelNegated: boolean
    ): SelectorPredicateAst => {
      const raw = selectorStr.slice(compNode.start, compNode.end);
      const opToken = findFirstTokenInRange(
        tokens,
        "CompareOperator",
        compNode.start,
        compNode.end
      );
      if (!opToken) {
        return {
          raw,
          attr: raw.trim(),
          operator: "=",
          value: null,
          valueKind: "null",
          negated: selectorLevelNegated,
          isMethodCall: hasDescendantKind(compNode, "Call"),
          inDisjunction: selectorLevelInOr
        };
      }

      const operator = selectorStr.slice(opToken.start, opToken.end) as CompareOperatorKind;
      const attr = selectorStr.slice(compNode.start, opToken.start).trim();
      const rhsRaw = selectorStr.slice(opToken.end, compNode.end).trim();

      const hasCall = compNode.children.some((c) => hasDescendantKind(c, "Call"));

      // Determine RHS value & kind from the rightmost value node inside [opToken.end, compNode.end]
      const rhsNode = [...compNode.children]
        .reverse()
        .find((c) => c.start >= opToken.end && c.end <= compNode.end);

      let value: string | number | boolean | null = rhsRaw;
      let valueKind: SelectorPredicateAst["valueKind"] = "string";

      if (rhsNode) {
        const rhsSlice = selectorStr.slice(rhsNode.start, rhsNode.end);
        if (rhsNode.kind === "StringLiteral") {
          value = decodeGkdStringLiteral(rhsSlice);
          valueKind = "string";
        } else if (rhsNode.kind === "IntLiteral") {
          value = Number.parseInt(rhsSlice, 10);
          valueKind = "int";
        } else if (rhsNode.kind === "BooleanLiteral") {
          value = rhsSlice === "true";
          valueKind = "boolean";
        } else if (rhsNode.kind === "NullLiteral") {
          value = null;
          valueKind = "null";
        } else {
          value = rhsRaw;
          valueKind = "string";
        }
      }

      const opNegated = operator.startsWith("!");
      const negated = selectorLevelNegated ? !opNegated : opNegated;

      return {
        raw,
        attr,
        operator,
        value,
        valueKind,
        negated,
        isMethodCall: hasCall,
        inDisjunction: selectorLevelInOr
      };
    };

    const parseConditionNode = (
      node: PosNode,
      selectorLevelInOr: boolean,
      selectorLevelNegated: boolean
    ): BoolExpr | null => {
      if (node.kind === "Comparison") {
        return {
          type: "pred",
          pred: parseComparison(node, selectorLevelInOr, selectorLevelNegated)
        };
      }
      if (node.kind === "NegatedCondition") {
        const child = node.children[0];
        if (!child) return null;
        const inner = parseConditionNode(child, selectorLevelInOr, selectorLevelNegated);
        return inner ? { type: "not", child: inner } : null;
      }
      if (node.kind === "LogicalCondition") {
        const leftNode = node.children[0];
        const rightNode = node.children[1];
        if (!leftNode || !rightNode) return null;
        const opToken = findFirstTokenInRange(
          tokens,
          "LogicalOperator",
          leftNode.end,
          rightNode.start
        );
        const opText = opToken ? selectorStr.slice(opToken.start, opToken.end) : "&&";
        const isOr = opText === "||";
        if (isOr) {
          hasTopLevelOr = true;
        }
        const leftExpr = parseConditionNode(leftNode, selectorLevelInOr, selectorLevelNegated);
        const rightExpr = parseConditionNode(rightNode, selectorLevelInOr, selectorLevelNegated);
        if (!leftExpr) return rightExpr;
        if (!rightExpr) return leftExpr;
        return {
          type: isOr ? "or" : "and",
          left: leftExpr,
          right: rightExpr
        };
      }
      for (const child of node.children) {
        const res = parseConditionNode(child, selectorLevelInOr, selectorLevelNegated);
        if (res) return res;
      }
      return null;
    };

    const extractUnitSegments = (
      unitNode: PosNode,
      selectorLevelInOr: boolean,
      selectorLevelNegated: boolean
    ): void => {
      const unitSegStartIdx = segments.length;
      const explicitTargetsInUnit: number[] = [];
      let pendingRelationBefore: string | null = null;
      let sawFirstPropSelector = false;

      for (const child of unitNode.children) {
        if (child.kind === "Relation") {
          pendingRelationBefore = selectorStr.slice(child.start, child.end).trim();
          continue;
        }
        if (child.kind !== "PropertySelector") continue;

        const relationBefore = sawFirstPropSelector ? (pendingRelationBefore ?? " ") : null;
        pendingRelationBefore = null;
        sawFirstPropSelector = true;

        const raw = selectorStr.slice(child.start, child.end);
        const hasTargetToken =
          findFirstTokenInRange(tokens, "Target", child.start, child.end) !== undefined;

        const firstProp = child.children.find((c) => c.kind === "Property");
        const headerEnd = firstProp ? firstProp.start : child.end;
        const header = selectorStr.slice(child.start, headerEnd).replace(/^@/, "").trim();
        const typeName = header.length > 0 ? header : "*";

        let orBranches: SelectorPredicateAst[][] = [];
        for (const propNode of child.children) {
          if (propNode.kind !== "Property") continue;
          const condChild = propNode.children[0];
          if (!condChild) continue;
          const boolExpr = parseConditionNode(condChild, selectorLevelInOr, selectorLevelNegated);
          if (!boolExpr) continue;
          const propDnf = exprToDnf(boolExpr);
          orBranches = combineAndBranches(orBranches, propDnf);
        }

        // Flatten predicates preserving unique comparison instances across branches
        const seenPredStarts = new Set<string>();
        const flatPredicates: SelectorPredicateAst[] = [];
        for (const branch of orBranches) {
          for (const pred of branch) {
            const key = `${pred.raw}::${String(pred.negated)}::${String(pred.inDisjunction)}`;
            if (!seenPredStarts.has(key)) {
              seenPredStarts.add(key);
              flatPredicates.push(pred);
            }
          }
        }

        const segHasMethodCall = hasDescendantKind(child, "Call");
        const segIdx = segments.length;
        if (hasTargetToken) {
          explicitTargetsInUnit.push(segIdx);
        }

        segments.push({
          raw,
          isTarget: hasTargetToken,
          typeName,
          relationBefore,
          predicates: flatPredicates,
          orBranches,
          hasMethodCall: segHasMethodCall
        });
      }

      if (explicitTargetsInUnit.length > 0) {
        targetSegmentIndices.push(...explicitTargetsInUnit);
      } else if (segments.length > unitSegStartIdx) {
        const lastIdx = segments.length - 1;
        const lastSeg = segments[lastIdx];
        if (lastSeg) {
          segments[lastIdx] = { ...lastSeg, isTarget: true };
          targetSegmentIndices.push(lastIdx);
        }
      }
    };

    const visitSelectorTree = (
      node: PosNode,
      selectorLevelInOr: boolean,
      selectorLevelNegated: boolean
    ): void => {
      if (node.kind === "Unit") {
        extractUnitSegments(node, selectorLevelInOr, selectorLevelNegated);
        return;
      }
      if (node.kind === "NegatedSelector") {
        for (const child of node.children) {
          visitSelectorTree(child, selectorLevelInOr, !selectorLevelNegated);
        }
        return;
      }
      if (node.kind === "LogicalSelector") {
        const leftNode = node.children[0];
        const rightNode = node.children[1];
        let isOr = false;
        if (leftNode && rightNode) {
          const opToken = findFirstTokenInRange(
            tokens,
            "LogicalOperator",
            leftNode.end,
            rightNode.start
          );
          const opText = opToken ? selectorStr.slice(opToken.start, opToken.end) : "&&";
          isOr = opText === "||";
          if (isOr) {
            hasTopLevelOr = true;
          }
        }
        for (const child of node.children) {
          visitSelectorTree(child, selectorLevelInOr || isOr, selectorLevelNegated);
        }
        return;
      }
      for (const child of node.children) {
        visitSelectorTree(child, selectorLevelInOr, selectorLevelNegated);
      }
    };

    for (const root of tree) {
      visitSelectorTree(root, false, false);
    }

    const hasLogicalOr =
      hasTopLevelOr ||
      segments.some(
        (seg) => seg.orBranches.length > 1 || seg.predicates.some((p) => p.inDisjunction)
      );
    const hasMethodCall = segments.some((seg) => seg.hasMethodCall);

    const ast: ParsedSelectorAst = {
      raw: selectorStr,
      segments,
      targetSegmentIndices,
      hasLogicalOr,
      hasMethodCall
    };

    return { ok: true, ast };
  }

  parseSelector(selectorStr: string): SelectorParseOutcome {
    return this.parse(selectorStr);
  }

  checkRegexSafety(
    pattern: string,
    options?: { timeoutMs?: number; maxSteps?: number }
  ): RegexSafetyResult {
    if (pattern.length === 0) {
      return { safe: false, syntaxValid: false, reason: "Empty regex pattern" };
    }

    const norm = preprocessKotlinRegex(pattern);
    const anchored = `^(?:${norm.pattern})$`;

    try {
      const res = isSafePattern(anchored, {
        timeout: options?.timeoutMs ?? 200,
        maxSteps: options?.maxSteps ?? 20000,
        caseInsensitive: norm.caseInsensitive,
        dotAll: norm.dotAll,
        multiLine: norm.multiLine,
        unicode: norm.unicode
      });

      if (!res.safe) {
        return {
          safe: false,
          syntaxValid: true,
          reason: res.error
            ? `ReDoS risk: ${String(res.error)}`
            : "Potential ReDoS backtracking risk"
        };
      }

      return { safe: true, syntaxValid: true };
    } catch (err) {
      return {
        safe: false,
        syntaxValid: false,
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  }
}
