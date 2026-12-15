import {
  ErrorCode,
  type NormalizedRuleBody,
  type ParsedSelectorAst,
  type SelectorParserPort,
  type SelectorPredicateAst
} from "../contracts/index.js";
import { computeEffectiveAction } from "./rule-normalizer.js";

const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;
const ALLOWED_EXPR_TOKEN_RE =
  /\b(?:left|top|right|bottom|width|height|screenWidth|screenHeight)\b|[0-9.\s+\-*/()]/g;

const VALID_ACTIONS = new Set([
  "click",
  "clickNode",
  "clickCenter",
  "back",
  "longClick",
  "longClickNode",
  "longClickCenter",
  "swipe",
  "none"
]);

export interface StaticGuardViolation {
  readonly code:
    | typeof ErrorCode.HR_01
    | typeof ErrorCode.HR_02
    | typeof ErrorCode.HR_08
    | typeof ErrorCode.HR_10;
  readonly reason: string;
}

export interface StaticGuardLimits {
  readonly maxSelectorLength: number;
  readonly maxAstSegments: number;
  readonly maxSelectorsPerRule: number;
  readonly maxRegexLength: number;
}

export const DEFAULT_STATIC_GUARD_LIMITS: StaticGuardLimits = {
  maxSelectorLength: 2048,
  maxAstSegments: 24,
  maxSelectorsPerRule: 32,
  maxRegexLength: 512
};

export function unescapeSelectorLiteral(raw: string): string {
  return raw.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([nrt\\'"bfv]))/g,
    (full, uBrace?: string, u4?: string, x2?: string, simple?: string) => {
      if (uBrace) {
        const cp = Number.parseInt(uBrace, 16);
        return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      if (u4) return String.fromCharCode(Number.parseInt(u4, 16));
      if (x2) return String.fromCharCode(Number.parseInt(x2, 16));
      switch (simple) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "v":
          return "\v";
        case "\\":
          return "\\";
        case "'":
          return "'";
        case '"':
          return '"';
        default:
          return full;
      }
    }
  );
}

export function deobfuscateSelectorLiteral(raw: string): string {
  return unescapeSelectorLiteral(raw)
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isValidCoordinateExpr(value: string | number | undefined): boolean {
  if (value === undefined) return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string" || value.trim().length === 0) return false;
  const remainder = value.replace(ALLOWED_EXPR_TOKEN_RE, "");
  return remainder.length === 0;
}

export function evaluateHr01AndHr02(
  rule: NormalizedRuleBody,
  selectorParser: Pick<SelectorParserPort, "parse" | "checkRegexSafety">,
  limits: StaticGuardLimits = DEFAULT_STATIC_GUARD_LIMITS
): {
  readonly violations: StaticGuardViolation[];
  readonly parsedAsts: readonly ParsedSelectorAst[];
} {
  const violations: StaticGuardViolation[] = [];
  const parsedAsts: ParsedSelectorAst[] = [];

  const allSelectors = [
    ...(rule.matches ?? []),
    ...(rule.anyMatches ?? []),
    ...(rule.excludeMatches ?? [])
  ];

  if (allSelectors.length > limits.maxSelectorsPerRule) {
    violations.push({
      code: ErrorCode.HR_01,
      reason: `Total selectors (${allSelectors.length}) exceeds maxSelectorsPerRule (${limits.maxSelectorsPerRule})`
    });
    return { violations, parsedAsts };
  }

  for (const sel of allSelectors) {
    if (sel.length > limits.maxSelectorLength) {
      violations.push({
        code: ErrorCode.HR_01,
        reason: `Selector length (${sel.length}) exceeds maxSelectorLength (${limits.maxSelectorLength})`
      });
      continue;
    }

    const parsed = selectorParser.parse(sel);
    if (!parsed.ok) {
      violations.push({
        code: ErrorCode.HR_01,
        reason: `Selector parse error: ${parsed.error}`
      });
      continue;
    }

    if (parsed.ast.segments.length > limits.maxAstSegments) {
      violations.push({
        code: ErrorCode.HR_01,
        reason: `Selector AST segments (${parsed.ast.segments.length}) exceeds maxAstSegments (${limits.maxAstSegments})`
      });
      continue;
    }

    parsedAsts.push(parsed.ast);

    for (const seg of parsed.ast.segments) {
      for (const pred of seg.predicates) {
        checkPredicateRegex(pred, selectorParser, limits, violations);
      }
    }
  }

  return { violations, parsedAsts };
}

function checkPredicateRegex(
  pred: SelectorPredicateAst,
  selectorParser: Pick<SelectorParserPort, "checkRegexSafety">,
  limits: StaticGuardLimits,
  violations: StaticGuardViolation[]
): void {
  if (pred.operator !== "~=" && pred.operator !== "!~=") return;
  if (typeof pred.value !== "string") {
    violations.push({
      code: ErrorCode.HR_02,
      reason: `Regex operator ${pred.operator} requires string literal`
    });
    return;
  }
  if (pred.value.length > limits.maxRegexLength) {
    violations.push({
      code: ErrorCode.HR_02,
      reason: `Regex length (${pred.value.length}) exceeds maxRegexLength (${limits.maxRegexLength})`
    });
    return;
  }
  const safety = selectorParser.checkRegexSafety(pred.value);
  if (!safety.syntaxValid || !safety.safe) {
    violations.push({
      code: ErrorCode.HR_02,
      reason: safety.reason ?? "Unsafe or invalid regex pattern"
    });
  }
}

export function evaluateHr08(rule: NormalizedRuleBody): StaticGuardViolation[] {
  const violations: StaticGuardViolation[] = [];
  const effectiveAction = computeEffectiveAction(rule);

  if (!VALID_ACTIONS.has(effectiveAction)) {
    violations.push({
      code: ErrorCode.HR_08,
      reason: `Invalid effectiveAction '${effectiveAction}'`
    });
  }

  if (rule.position !== undefined) {
    const pos = rule.position;
    for (const val of [pos.left, pos.top, pos.right, pos.bottom, pos.x, pos.y]) {
      if (!isValidCoordinateExpr(val)) {
        violations.push({
          code: ErrorCode.HR_08,
          reason: `Disallowed expression in position: ${String(val)}`
        });
      }
    }
  }

  if (rule.swipeArg !== undefined) {
    const sa = rule.swipeArg;
    if (
      sa.duration === undefined ||
      !Number.isFinite(sa.duration) ||
      sa.duration <= 0 ||
      sa.duration > 10000
    ) {
      violations.push({
        code: ErrorCode.HR_08,
        reason: `swipeArg.duration (${String(sa.duration)}) must be in (0, 10000]`
      });
    }
    for (const point of [sa.start, sa.end]) {
      if (point) {
        for (const val of [point.left, point.top, point.right, point.bottom, point.x, point.y]) {
          if (!isValidCoordinateExpr(val)) {
            violations.push({
              code: ErrorCode.HR_08,
              reason: `Disallowed expression in swipeArg: ${String(val)}`
            });
          }
        }
      }
    }
  }

  if (
    effectiveAction !== "none" &&
    rule.actionCd !== undefined &&
    rule.actionCd < 100 &&
    rule.actionMaximum === undefined &&
    rule.matchTime === undefined
  ) {
    violations.push({
      code: ErrorCode.HR_08,
      reason: `High-frequency unthrottled actionCd (${rule.actionCd}) without actionMaximum or matchTime`
    });
  }

  return violations;
}

export interface GroupRuleRefNode {
  readonly ruleIndex: number;
  readonly ruleKey?: number;
  readonly preKeys?: readonly number[];
  readonly actionCdKey?: number;
  readonly actionMaximumKey?: number;
}

export function evaluateHr10(
  groupRules: readonly GroupRuleRefNode[]
): Map<number, StaticGuardViolation[]> {
  const result = new Map<number, StaticGuardViolation[]>();
  const keyCounts = new Map<number, number>();

  for (const r of groupRules) {
    if (r.ruleKey !== undefined) {
      keyCounts.set(r.ruleKey, (keyCounts.get(r.ruleKey) ?? 0) + 1);
    }
  }

  const keyToNode = new Map<number, GroupRuleRefNode>();
  for (const r of groupRules) {
    if (r.ruleKey !== undefined && keyCounts.get(r.ruleKey) === 1) {
      keyToNode.set(r.ruleKey, r);
    }
  }

  function addViolation(ruleIndex: number, reason: string): void {
    const existing = result.get(ruleIndex) ?? [];
    existing.push({ code: ErrorCode.HR_10, reason });
    result.set(ruleIndex, existing);
  }

  // 1) Duplicate explicit keys and dangling references
  for (const r of groupRules) {
    if (r.ruleKey !== undefined && (keyCounts.get(r.ruleKey) ?? 0) > 1) {
      addViolation(r.ruleIndex, `Duplicate explicit rule.key ${r.ruleKey} in group`);
    }
    for (const pk of r.preKeys ?? []) {
      if (!keyCounts.has(pk)) {
        addViolation(r.ruleIndex, `Dangling preKeys reference ${pk}`);
      }
    }
    if (r.actionCdKey !== undefined && !keyCounts.has(r.actionCdKey)) {
      addViolation(r.ruleIndex, `Dangling actionCdKey reference ${r.actionCdKey}`);
    }
    if (r.actionMaximumKey !== undefined && !keyCounts.has(r.actionMaximumKey)) {
      addViolation(r.ruleIndex, `Dangling actionMaximumKey reference ${r.actionMaximumKey}`);
    }
  }

  // 2) Unreachable pure preKeys cycles (nodes with no path from any root rule lacking preKeys)
  const childrenByParentIdx = new Map<number, number[]>();
  for (const r of groupRules) {
    for (const pk of r.preKeys ?? []) {
      const parent = keyToNode.get(pk);
      if (parent) {
        const list = childrenByParentIdx.get(parent.ruleIndex) ?? [];
        list.push(r.ruleIndex);
        childrenByParentIdx.set(parent.ruleIndex, list);
      }
    }
  }

  const reachable = new Set<number>();
  const queue: number[] = [];
  for (const r of groupRules) {
    if ((r.preKeys ?? []).length === 0) {
      reachable.add(r.ruleIndex);
      queue.push(r.ruleIndex);
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const currIdx = queue[head];
    if (currIdx === undefined) continue;
    for (const childIdx of childrenByParentIdx.get(currIdx) ?? []) {
      if (!reachable.has(childIdx)) {
        reachable.add(childIdx);
        queue.push(childIdx);
      }
    }
  }

  for (const r of groupRules) {
    const preKeys = r.preKeys ?? [];
    if (preKeys.length > 0 && !reachable.has(r.ruleIndex)) {
      const hasOnlyValidRefs = preKeys.every((pk) => keyToNode.has(pk));
      if (hasOnlyValidRefs) {
        addViolation(r.ruleIndex, "Unreachable preKeys cycle with no entry rule");
      }
    }
  }

  return result;
}
