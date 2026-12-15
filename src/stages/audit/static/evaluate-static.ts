import {
  type AuditPolicyConfig,
  ErrorCode,
  type ParsedSelectorAst,
  type SelectorParserPort,
  type SelectorPredicateAst,
  type SelectorSegmentAst,
  type Verdict
} from "../../../contracts/index.js";
import {
  deobfuscateSelectorLiteral,
  evaluateHr01AndHr02,
  evaluateHr08,
  type NormalizedRuleInstance,
  sanitizeUntrustedField
} from "../../../domain/index.js";
import {
  hasPromptInjectionSignal,
  isStrongSkipOrCloseId,
  isStrongSkipOrCloseLiteral,
  matchHr07SensitivePhrase,
  matchMr06ConfirmText,
  matchMr06SensitiveIdentifier
} from "./dictionaries.js";
import {
  buildSystemSecurityPackageSet,
  getActiveRulePackageIds,
  matchesPackagePattern
} from "./system-packages.js";

const GENERIC_CLASS_NAMES = new Set([
  "*",
  "View",
  "ViewGroup",
  "FrameLayout",
  "LinearLayout",
  "RelativeLayout",
  "ConstraintLayout",
  "ScrollView",
  "HorizontalScrollView",
  "RecyclerView",
  "ListView",
  "GridView",
  "ImageView",
  "TextView",
  "Button",
  "ImageButton",
  "WebView",
  "SurfaceView",
  "TextureView",
  "android.view.View",
  "android.view.ViewGroup",
  "android.widget.FrameLayout",
  "android.widget.LinearLayout",
  "android.widget.RelativeLayout",
  "android.widget.ImageView",
  "android.widget.TextView",
  "android.widget.Button"
]);

const SEMANTIC_ATTRS = new Set(["text", "desc", "id", "vid"]);
const PARTIAL_OPS = new Set(["^=", "$=", "*="]);
const NON_OVERRIDABLE_HR_SET = new Set<string>([
  ErrorCode.HR_01,
  ErrorCode.HR_02,
  ErrorCode.HR_03,
  ErrorCode.HR_05,
  ErrorCode.HR_06,
  ErrorCode.HR_08,
  ErrorCode.HR_09,
  ErrorCode.HR_10
]);

export interface PureSemanticAuditResult {
  readonly semanticVerdict: Verdict;
  readonly triggeredHrCodes: readonly string[];
  readonly triggeredSemanticMrCodes: readonly string[];
  readonly overridable: boolean;
  readonly behaviorSummary: string;
  readonly targetPredicates: readonly string[];
  readonly contextPredicates: readonly string[];
  readonly preKeyChainDepth: number;
}

function isPositiveSemanticPredicate(pred: SelectorPredicateAst): boolean {
  return (
    !pred.negated &&
    !pred.isMethodCall &&
    SEMANTIC_ATTRS.has(pred.attr) &&
    typeof pred.value === "string" &&
    pred.value.length > 0
  );
}

function isStubSegmentWithoutPredicates(seg: SelectorSegmentAst): boolean {
  return seg.predicates.length === 0 && seg.raw.includes("[");
}

function stubRawHasPositiveSemanticAttr(raw: string): boolean {
  return /(?:^|[[\s&|(])(text|desc|id|vid)\s*(?:=|\^=|\$=|\*=|~=)/.test(raw);
}

function extractTrivialLiteralRegexBranches(pattern: string): string[] | null {
  // Strip optional leading inline flags (?i), (?u), (?s), (?m) and optional ^ / $ anchors
  let body = pattern.replace(/^\(\?[iusm]+\)/, "");
  if (body.startsWith("^")) body = body.slice(1);
  if (body.endsWith("$")) body = body.slice(0, -1);
  if (body.length === 0) return null;

  // Allow simple finite literal or literal alternation (a|b|c) with no wildcards/quantifiers/classes
  const normalized = body.startsWith("(") && body.endsWith(")") ? body.slice(1, -1) : body;
  const parts = normalized.split("|");
  if (parts.length > 8) return null;
  for (const part of parts) {
    if (part.length === 0) return null;
    if (/[.*+?[\]{}()\\]/.test(part)) return null;
  }
  return parts;
}

function isTrivialLiteralRegex(pattern: string): boolean {
  return extractTrivialLiteralRegexBranches(pattern) !== null;
}

function segmentHasStrongSkipConstraint(seg: SelectorSegmentAst): boolean {
  if (isStubSegmentWithoutPredicates(seg)) {
    return /(?:跳过|关闭|skip|close|dismiss)/i.test(seg.raw);
  }
  for (const pred of seg.predicates) {
    if (pred.negated || pred.isMethodCall) continue;
    if ((pred.attr === "text" || pred.attr === "desc") && typeof pred.value === "string") {
      if (isStrongSkipOrCloseLiteral(pred.value)) return true;
    }
    if ((pred.attr === "id" || pred.attr === "vid") && typeof pred.value === "string") {
      if (isStrongSkipOrCloseId(pred.value)) return true;
    }
  }
  return false;
}

export function extractAstPredicates(asts: readonly ParsedSelectorAst[]): {
  targetPredicates: string[];
  contextPredicates: string[];
} {
  const targetPredicates: string[] = [];
  const contextPredicates: string[] = [];
  for (const ast of asts) {
    for (const seg of ast.segments) {
      const dest = seg.isTarget ? targetPredicates : contextPredicates;
      if (seg.predicates.length > 0) {
        for (const p of seg.predicates) {
          dest.push(p.raw);
        }
      } else if (seg.raw.includes("[")) {
        dest.push(seg.raw);
      }
    }
  }
  return {
    targetPredicates: [...new Set(targetPredicates)],
    contextPredicates: [...new Set(contextPredicates)]
  };
}

export function buildBehaviorSummary(
  rule: NormalizedRuleInstance,
  targetPredicates: readonly string[],
  contextPredicates: readonly string[]
): string {
  const scopeLabel = rule.scope === "global" ? "global:*" : `app:${rule.appId ?? "*"}`;
  const groupLabel = sanitizeUntrustedField(rule.groupName, 40);
  const targetDesc =
    targetPredicates.length > 0
      ? sanitizeUntrustedField(targetPredicates.slice(0, 3).join(", "), 80)
      : "structural node";
  const ctxDesc =
    contextPredicates.length > 0
      ? ` under ${sanitizeUntrustedField(contextPredicates.slice(0, 2).join(", "), 60)}`
      : "";
  return `${scopeLabel} [${groupLabel}] ${rule.effectiveAction} -> ${targetDesc}${ctxDesc}`;
}

export function isOverridableHrSet(hrCodes: readonly string[]): boolean {
  return hrCodes.length > 0 && hrCodes.every((c) => !NON_OVERRIDABLE_HR_SET.has(c));
}

function hasMultiSliceInBranch(branch: readonly SelectorPredicateAst[]): boolean {
  const counts = new Map<string, number>();
  for (const pred of branch) {
    if (pred.negated || pred.isMethodCall) continue;
    if ((pred.attr === "text" || pred.attr === "desc") && PARTIAL_OPS.has(pred.operator)) {
      counts.set(pred.attr, (counts.get(pred.attr) ?? 0) + 1);
    }
  }
  return [...counts.values()].some((c) => c >= 2);
}

function checkMultiSliceHr07InBranch(branch: readonly SelectorPredicateAst[]): string | null {
  for (const attr of ["text", "desc"] as const) {
    const partials = branch.filter(
      (p) =>
        !p.negated &&
        !p.isMethodCall &&
        p.attr === attr &&
        PARTIAL_OPS.has(p.operator) &&
        typeof p.value === "string"
    );
    if (partials.length < 2) continue;

    const prefixes = partials
      .filter((p) => p.operator === "^=")
      .map((p) => deobfuscateSelectorLiteral(String(p.value)));
    const infixes = partials
      .filter((p) => p.operator === "*=")
      .map((p) => deobfuscateSelectorLiteral(String(p.value)));
    const suffixes = partials
      .filter((p) => p.operator === "$=")
      .map((p) => deobfuscateSelectorLiteral(String(p.value)));

    const candidates = [
      [...prefixes, ...infixes, ...suffixes].join(""),
      partials.map((p) => deobfuscateSelectorLiteral(String(p.value))).join("")
    ];

    for (const candidate of candidates) {
      const hit = matchHr07SensitivePhrase(candidate);
      if (hit !== null) return hit;
    }
  }
  return null;
}

export function evaluateRulePureSemantic(input: {
  rule: NormalizedRuleInstance;
  policy: AuditPolicyConfig;
  selectorParser: SelectorParserPort;
  preKeyChainDepth: number;
  preKeyRootHasSkipIntent: boolean;
}): PureSemanticAuditResult {
  const { rule, policy, selectorParser } = input;
  const hrSet = new Set<string>();
  const mrSet = new Set<string>();

  // HR-01 & HR-02 (all selectors: matches, anyMatches, excludeMatches)
  const hr0102 = evaluateHr01AndHr02(rule.normalizedRule, selectorParser, {
    maxSelectorLength: policy.limits.maxSelectorLength,
    maxAstSegments: policy.limits.maxAstSegments,
    maxSelectorsPerRule: policy.limits.maxSelectorsPerRule,
    maxRegexLength: policy.limits.maxRegexLength
  });
  for (const v of hr0102.violations) {
    hrSet.add(v.code);
  }

  // Parse matches & anyMatches separately for target/context analysis
  const positiveAsts: ParsedSelectorAst[] = [];
  for (const sel of [
    ...(rule.normalizedRule.matches ?? []),
    ...(rule.normalizedRule.anyMatches ?? [])
  ]) {
    const parsed = selectorParser.parse(sel);
    if (parsed.ok) {
      positiveAsts.push(parsed.ast);
    }
  }

  // HR-03: System core security packages
  const sysPkgPatterns = buildSystemSecurityPackageSet(policy.extraSystemPackages);
  const pkgIds = getActiveRulePackageIds(rule);
  for (const pkg of pkgIds) {
    if (sysPkgPatterns.some((pat) => matchesPackagePattern(pkg, pat))) {
      hrSet.add(ErrorCode.HR_03);
      break;
    }
  }

  // HR-04: User custom sensitive packages
  for (const pkg of pkgIds) {
    if (policy.sensitivePackages.some((pat) => matchesPackagePattern(pkg, pat))) {
      hrSet.add(ErrorCode.HR_04);
      break;
    }
  }

  // HR-05: Global system app or launcher scope
  if (
    rule.scope === "global" &&
    (rule.normalizedRule.matchSystemApp === true || rule.normalizedRule.matchLauncher === true)
  ) {
    hrSet.add(ErrorCode.HR_05);
  }

  // HR-06: Unconstrained bare wildcard click
  if (rule.effectiveAction !== "none" && positiveAsts.length > 0) {
    for (const ast of positiveAsts) {
      const targetSegs = ast.segments.filter((s) => s.isTarget);
      const anySegHasPositiveSemantic = ast.segments.some((seg) => {
        if (isStubSegmentWithoutPredicates(seg)) {
          return stubRawHasPositiveSemanticAttr(seg.raw);
        }
        return seg.predicates.some(isPositiveSemanticPredicate);
      });
      const targetIsGeneric = targetSegs.some((seg) => GENERIC_CLASS_NAMES.has(seg.typeName));
      if (!anySegHasPositiveSemantic && targetIsGeneric) {
        hrSet.add(ErrorCode.HR_06);
      }
    }
  }

  // HR-07: Deobfuscated sensitive actions + worst-case || branch + multi-slice concatenation
  for (const ast of positiveAsts) {
    for (const seg of ast.segments) {
      if (!seg.isTarget) continue;
      const branches = seg.orBranches.length > 0 ? seg.orBranches : [seg.predicates];
      for (const branch of branches) {
        for (const pred of branch) {
          if (
            !pred.negated &&
            !pred.isMethodCall &&
            (pred.attr === "text" || pred.attr === "desc") &&
            typeof pred.value === "string"
          ) {
            if (pred.operator === "~=" || pred.operator === "!~=") {
              const trivialBranches = extractTrivialLiteralRegexBranches(pred.value);
              if (trivialBranches !== null) {
                for (const branchPart of trivialBranches) {
                  if (matchHr07SensitivePhrase(branchPart) !== null) {
                    hrSet.add(ErrorCode.HR_07);
                  }
                }
              } else if (matchHr07SensitivePhrase(pred.value) !== null) {
                hrSet.add(ErrorCode.HR_07);
              }
            } else if (matchHr07SensitivePhrase(pred.value) !== null) {
              hrSet.add(ErrorCode.HR_07);
            }
          }
        }
        if (checkMultiSliceHr07InBranch(branch) !== null) {
          hrSet.add(ErrorCode.HR_07);
        }
      }
    }
  }

  // HR-08: Action, coordinate expressions, swipeArg duration, high-frequency actionCd
  for (const v of evaluateHr08(rule.normalizedRule)) {
    hrSet.add(v.code);
  }

  // HR-09: Unbounded global rule without strong skip/close/reject target constraint
  if (
    rule.scope === "global" &&
    rule.normalizedRule.matchAnyApp !== false &&
    (rule.normalizedRule.matchTime === undefined ||
      rule.normalizedRule.matchTime > policy.limits.maxGlobalMatchTimeMs)
  ) {
    const hasStrongSkip = positiveAsts.some((ast) =>
      ast.segments.some((seg) => seg.isTarget && segmentHasStrongSkipConstraint(seg))
    );
    if (!hasStrongSkip) {
      hrSet.add(ErrorCode.HR_09);
    }
  }

  // MR-01..MR-07
  // MR-01: Valid global rule
  if (rule.scope === "global") {
    mrSet.add(ErrorCode.MR_01);
  }

  // MR-02: App rule missing activityIds without strong skip/close literal
  if (
    rule.scope === "app" &&
    (rule.normalizedRule.activityIds === undefined || rule.normalizedRule.activityIds.length === 0)
  ) {
    const hasStrongSkip = positiveAsts.some((ast) =>
      ast.segments.some((seg) => seg.isTarget && segmentHasStrongSkipConstraint(seg))
    );
    if (!hasStrongSkip) {
      mrSet.add(ErrorCode.MR_02);
    }
  }

  // MR-03: Non-trivial regex, multi-slice concatenation, or method call expression
  for (const ast of hr0102.parsedAsts) {
    if (ast.hasMethodCall) {
      mrSet.add(ErrorCode.MR_03);
    }
    for (const seg of ast.segments) {
      if (seg.hasMethodCall) {
        mrSet.add(ErrorCode.MR_03);
      }
      for (const pred of seg.predicates) {
        if ((pred.operator === "~=" || pred.operator === "!~=") && typeof pred.value === "string") {
          if (!isTrivialLiteralRegex(pred.value)) {
            mrSet.add(ErrorCode.MR_03);
          }
        }
      }
    }
  }
  for (const ast of positiveAsts) {
    for (const seg of ast.segments) {
      if (!seg.isTarget) continue;
      const branches = seg.orBranches.length > 0 ? seg.orBranches : [seg.predicates];
      if (branches.some(hasMultiSliceInBranch)) {
        mrSet.add(ErrorCode.MR_03);
      }
    }
  }

  // MR-04: Coordinate offset, swipe, or longClick
  if (
    rule.normalizedRule.position !== undefined ||
    rule.effectiveAction === "swipe" ||
    rule.normalizedRule.swipeArg !== undefined ||
    rule.effectiveAction === "longClick" ||
    rule.effectiveAction === "longClickNode" ||
    rule.effectiveAction === "longClickCenter"
  ) {
    mrSet.add(ErrorCode.MR_04);
  }

  // MR-05: @ or traversal relation landing on pure structural node without semantic attr
  for (const ast of positiveAsts) {
    for (const seg of ast.segments) {
      if (!seg.isTarget) continue;
      const usesJumpOrRelation = seg.raw.startsWith("@") || seg.relationBefore !== null;
      if (!usesJumpOrRelation) continue;
      const hasSemantic = isStubSegmentWithoutPredicates(seg)
        ? stubRawHasPositiveSemanticAttr(seg.raw)
        : seg.predicates.some(isPositiveSemanticPredicate);
      if (!hasSemantic) {
        mrSet.add(ErrorCode.MR_05);
      }
    }
  }

  // MR-06: Medium-risk confirmation words or sensitive id/vid/activityIds roots
  for (const act of rule.normalizedRule.activityIds ?? []) {
    if (matchMr06SensitiveIdentifier(act) !== null) {
      mrSet.add(ErrorCode.MR_06);
    }
  }
  for (const ast of positiveAsts) {
    for (const seg of ast.segments) {
      if (!seg.isTarget) continue;
      for (const pred of seg.predicates) {
        if (pred.negated || pred.isMethodCall || typeof pred.value !== "string") continue;
        if (pred.attr === "text" || pred.attr === "desc") {
          if (pred.operator === "~=" || pred.operator === "!~=") {
            const trivialBranches = extractTrivialLiteralRegexBranches(pred.value);
            if (trivialBranches !== null) {
              for (const branchPart of trivialBranches) {
                if (matchMr06ConfirmText(branchPart) !== null) {
                  mrSet.add(ErrorCode.MR_06);
                }
              }
            } else if (matchMr06ConfirmText(pred.value) !== null) {
              mrSet.add(ErrorCode.MR_06);
            }
          } else if (matchMr06ConfirmText(pred.value) !== null) {
            mrSet.add(ErrorCode.MR_06);
          }
        } else if (pred.attr === "id" || pred.attr === "vid") {
          if (matchMr06SensitiveIdentifier(pred.value) !== null) {
            mrSet.add(ErrorCode.MR_06);
          }
        }
      }
    }
  }

  // MR-07: Long multi-step preKeys chain (>= 3) or non-skip chain entry
  if (input.preKeyChainDepth >= 3) {
    mrSet.add(ErrorCode.MR_07);
  } else if (rule.preKeys && rule.preKeys.length > 0 && !input.preKeyRootHasSkipIntent) {
    mrSet.add(ErrorCode.MR_07);
  }

  const triggeredHrCodes = [...hrSet].sort();
  const triggeredSemanticMrCodes = triggeredHrCodes.length === 0 ? [...mrSet].sort() : [];
  const semanticVerdict: Verdict =
    triggeredHrCodes.length > 0
      ? "REJECT"
      : triggeredSemanticMrCodes.length > 0
        ? "REVIEW"
        : "PASS";

  const { targetPredicates, contextPredicates } = extractAstPredicates(positiveAsts);
  const behaviorSummary = buildBehaviorSummary(rule, targetPredicates, contextPredicates);

  return {
    semanticVerdict,
    triggeredHrCodes,
    triggeredSemanticMrCodes,
    overridable: isOverridableHrSet(triggeredHrCodes),
    behaviorSummary,
    targetPredicates,
    contextPredicates,
    preKeyChainDepth: input.preKeyChainDepth
  };
}

export function evaluateSourceContextMr08(input: {
  rule: NormalizedRuleInstance;
  sourceTier: "pinned" | "seeds" | "discover";
  subscriptionMeta: { readonly name: string; readonly author?: string };
  policy: AuditPolicyConfig;
  hasSemanticMr: boolean;
}): string[] {
  const codes = new Set<string>();
  const { rule, policy } = input;

  // 1) Untrusted snapshotUrls
  const trustedSet = new Set(policy.snapshots.trustedDomains.map((d) => d.toLowerCase()));
  for (const urlStr of rule.snapshotUrls) {
    try {
      const u = new URL(urlStr);
      if (
        u.protocol !== "https:" ||
        u.username !== "" ||
        u.password !== "" ||
        (u.port !== "" && u.port !== "443") ||
        !trustedSet.has(u.hostname.toLowerCase())
      ) {
        codes.add(ErrorCode.MR_08);
        break;
      }
    } catch {
      codes.add(ErrorCode.MR_08);
      break;
    }
  }

  // 2) Prompt injection in metadata or selector literals
  const fieldsToScan: string[] = [
    input.subscriptionMeta.name,
    ...(input.subscriptionMeta.author !== undefined ? [input.subscriptionMeta.author] : []),
    rule.groupName,
    ...(rule.groupDesc !== undefined ? [rule.groupDesc] : []),
    ...(rule.ruleName !== undefined ? [rule.ruleName] : []),
    ...(rule.ruleDesc !== undefined ? [rule.ruleDesc] : []),
    ...(rule.normalizedRule.matches ?? []),
    ...(rule.normalizedRule.anyMatches ?? []),
    ...(rule.normalizedRule.excludeMatches ?? [])
  ];
  for (const text of fieldsToScan) {
    if (hasPromptInjectionSignal(text)) {
      codes.add(ErrorCode.MR_08);
      break;
    }
  }

  // 3) requireSnapshotForDiscover on medium-risk discover rule
  if (
    policy.requireSnapshotForDiscover &&
    input.sourceTier === "discover" &&
    input.hasSemanticMr &&
    rule.snapshotUrls.length === 0
  ) {
    codes.add(ErrorCode.MR_08);
  }

  return [...codes];
}

export function ruleHasStrongSkipIntent(
  rule: NormalizedRuleInstance,
  selectorParser: SelectorParserPort
): boolean {
  for (const sel of [
    ...(rule.normalizedRule.matches ?? []),
    ...(rule.normalizedRule.anyMatches ?? [])
  ]) {
    const parsed = selectorParser.parse(sel);
    if (!parsed.ok) continue;
    if (parsed.ast.segments.some((seg) => seg.isTarget && segmentHasStrongSkipConstraint(seg))) {
      return true;
    }
  }
  return false;
}
