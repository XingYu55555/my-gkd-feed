import type {
  AuditedRuleEntry,
  AuditLedger,
  RuleFingerprint,
  SelectorParserPort,
  Sha256Hex,
  SourceId
} from "../../../contracts/index.js";
import { computeEffectiveAction, type NormalizedRuleInstance } from "../../../domain/index.js";

export type RuleDiffTag = "ADDED" | "MODIFIED" | "UNCHANGED";

export interface RuleDiffInfo {
  readonly diffTag: RuleDiffTag;
  readonly escalatedRiskReasons: readonly string[];
  readonly previousRuleFingerprint?: string;
}

function selectorHasAtTarget(
  selectors: readonly string[] | undefined,
  selectorParser: SelectorParserPort
): boolean {
  for (const sel of selectors ?? []) {
    const res = selectorParser.parse(sel);
    if (!res.ok) continue;
    if (res.ast.segments.some((s) => s.raw.startsWith("@"))) {
      return true;
    }
  }
  return false;
}

function selectorHasPreciseTextOrId(
  selectors: readonly string[] | undefined,
  selectorParser: SelectorParserPort
): boolean {
  for (const sel of selectors ?? []) {
    const res = selectorParser.parse(sel);
    if (!res.ok) continue;
    for (const seg of res.ast.segments) {
      if (!seg.isTarget) continue;
      if (
        seg.predicates.some(
          (p) => !p.negated && (p.attr === "text" || p.attr === "id" || p.attr === "vid")
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function detectEscalatedRiskReasons(
  oldRule: AuditedRuleEntry,
  newRule: NormalizedRuleInstance,
  selectorParser: SelectorParserPort
): string[] {
  const reasons: string[] = [];

  // 1. ENABLE_ACTIVATED
  if (oldRule.enable === false && newRule.enable === true) {
    reasons.push("ENABLE_ACTIVATED");
  }

  // 2. SCOPE_WIDENED
  const oldActs = oldRule.normalizedRule.activityIds ?? [];
  const newActs = newRule.normalizedRule.activityIds ?? [];
  const oldExActs = oldRule.normalizedRule.excludeActivityIds ?? [];
  const newExActs = newRule.normalizedRule.excludeActivityIds ?? [];

  let scopeWidened = false;
  if (oldActs.length > 0 && newActs.length === 0) {
    scopeWidened = true;
  } else if (oldActs.length > 0 && newActs.length > oldActs.length) {
    scopeWidened = true;
  }
  if (oldExActs.some((a) => !newExActs.includes(a))) {
    scopeWidened = true;
  }
  if (newRule.scope === "global") {
    if (
      oldRule.normalizedRule.matchAnyApp === false &&
      newRule.normalizedRule.matchAnyApp !== false
    ) {
      scopeWidened = true;
    }
    const oldEnabledApps = (oldRule.normalizedRule.globalApps ?? []).filter(
      (a) => a.enable !== false
    ).length;
    const newEnabledApps = (newRule.normalizedRule.globalApps ?? []).filter(
      (a) => a.enable !== false
    ).length;
    if (newEnabledApps > oldEnabledApps) {
      scopeWidened = true;
    }
  }
  if (scopeWidened) {
    reasons.push("SCOPE_WIDENED");
  }

  // 3. TARGET_CHANGED
  const oldEffective = computeEffectiveAction(oldRule.normalizedRule);
  const newEffective = newRule.effectiveAction;
  let targetChanged = false;

  const highRiskActions = new Set([
    "clickCenter",
    "swipe",
    "longClick",
    "longClickNode",
    "longClickCenter"
  ]);
  if (
    (oldEffective === "click" || oldEffective === "clickNode") &&
    highRiskActions.has(newEffective)
  ) {
    targetChanged = true;
  }
  if (
    oldRule.normalizedRule.position === undefined &&
    newRule.normalizedRule.position !== undefined
  ) {
    targetChanged = true;
  }
  const oldSels = [
    ...(oldRule.normalizedRule.matches ?? []),
    ...(oldRule.normalizedRule.anyMatches ?? [])
  ];
  const newSels = [
    ...(newRule.normalizedRule.matches ?? []),
    ...(newRule.normalizedRule.anyMatches ?? [])
  ];
  if (
    !selectorHasAtTarget(oldSels, selectorParser) &&
    selectorHasAtTarget(newSels, selectorParser)
  ) {
    targetChanged = true;
  }
  if (
    selectorHasPreciseTextOrId(oldSels, selectorParser) &&
    !selectorHasPreciseTextOrId(newSels, selectorParser)
  ) {
    targetChanged = true;
  }
  if (targetChanged) {
    reasons.push("TARGET_CHANGED");
  }

  return reasons;
}

export function computeSourceSlotDiff(input: {
  rules: readonly NormalizedRuleInstance[];
  newContentHash: Sha256Hex;
  newMetadataHash: Sha256Hex;
  prevSourceLedger: AuditLedger["sources"][SourceId] | undefined;
  prevPoolRulesByFp: ReadonlyMap<string, AuditedRuleEntry>;
  selectorParser: SelectorParserPort;
}): Map<string, RuleDiffInfo> {
  const result = new Map<string, RuleDiffInfo>();
  const { rules, newContentHash, newMetadataHash, prevSourceLedger, prevPoolRulesByFp } = input;

  if (!prevSourceLedger) {
    for (const r of rules) {
      result.set(r.slotKey, { diffTag: "ADDED", escalatedRiskReasons: [] });
    }
    return result;
  }

  if (newContentHash === prevSourceLedger.lastAuditedContentHash) {
    const metadataChanged = newMetadataHash !== prevSourceLedger.lastMetadataHash;
    for (const r of rules) {
      const reasons =
        metadataChanged && r.snapshotUrls.length > 0 ? ["METADATA_ONLY_SNAPSHOT_CHANGE"] : [];
      result.set(r.slotKey, {
        diffTag: "UNCHANGED",
        escalatedRiskReasons: reasons
      });
    }
    return result;
  }

  const oldFpSet = new Set<string>(Object.values(prevSourceLedger.slotMap));
  const newFpSet = new Set<string>(rules.map((r) => r.ruleFingerprint));

  // Step 1: exact fingerprint intersection -> UNCHANGED (prevents idx shift false MODIFIED)
  const unmatchedRules: NormalizedRuleInstance[] = [];
  for (const r of rules) {
    if (oldFpSet.has(r.ruleFingerprint)) {
      result.set(r.slotKey, { diffTag: "UNCHANGED", escalatedRiskReasons: [] });
    } else {
      unmatchedRules.push(r);
    }
  }

  // Step 2: pair remaining unmatched slots against remaining old slotMap entries whose fp disappeared
  const remainingOldBySlot = new Map<string, RuleFingerprint>();
  for (const [slotKey, oldFp] of Object.entries(prevSourceLedger.slotMap) as Array<
    [string, RuleFingerprint]
  >) {
    if (!newFpSet.has(oldFp)) {
      remainingOldBySlot.set(slotKey, oldFp);
    }
  }

  // Pair in 3 sub-passes so shifted unkeyed rules match their true predecessor first:
  // (a) exact ::key: slotKey match, (b) same-group selector-signature match, (c) remaining positional ::idx: slotKey match.
  const matchedDiff = new Map<string, RuleDiffInfo>();
  const pass2Remaining: NormalizedRuleInstance[] = [];

  for (const r of unmatchedRules) {
    if (r.ruleKey !== undefined) {
      const oldFp = remainingOldBySlot.get(r.slotKey);
      if (oldFp !== undefined) {
        remainingOldBySlot.delete(r.slotKey);
        const oldEntry = prevPoolRulesByFp.get(oldFp);
        matchedDiff.set(r.slotKey, {
          diffTag: "MODIFIED",
          escalatedRiskReasons: oldEntry
            ? detectEscalatedRiskReasons(oldEntry, r, input.selectorParser)
            : [],
          previousRuleFingerprint: oldFp
        });
        continue;
      }
    }
    pass2Remaining.push(r);
  }

  const pass3Remaining: NormalizedRuleInstance[] = [];
  for (const r of pass2Remaining) {
    const groupPrefix = `${r.scope}::${r.appId ?? "*"}::g:${r.groupKey}::`;
    const newSig = JSON.stringify({
      matches: r.normalizedRule.matches ?? [],
      anyMatches: r.normalizedRule.anyMatches ?? []
    });
    let sigMatchedFp: RuleFingerprint | undefined;
    for (const [oldSlot, candidateFp] of remainingOldBySlot.entries()) {
      if (!oldSlot.startsWith(groupPrefix)) continue;
      const candidateEntry = prevPoolRulesByFp.get(candidateFp);
      if (!candidateEntry) continue;
      const oldSig = JSON.stringify({
        matches: candidateEntry.normalizedRule.matches ?? [],
        anyMatches: candidateEntry.normalizedRule.anyMatches ?? []
      });
      if (oldSig === newSig) {
        sigMatchedFp = candidateFp;
        remainingOldBySlot.delete(oldSlot);
        break;
      }
    }

    if (sigMatchedFp !== undefined) {
      const oldEntry = prevPoolRulesByFp.get(sigMatchedFp);
      matchedDiff.set(r.slotKey, {
        diffTag: "MODIFIED",
        escalatedRiskReasons: oldEntry
          ? detectEscalatedRiskReasons(oldEntry, r, input.selectorParser)
          : [],
        previousRuleFingerprint: sigMatchedFp
      });
    } else {
      pass3Remaining.push(r);
    }
  }

  for (const r of pass3Remaining) {
    const oldFp = remainingOldBySlot.get(r.slotKey);
    if (oldFp === undefined) {
      matchedDiff.set(r.slotKey, { diffTag: "ADDED", escalatedRiskReasons: [] });
      continue;
    }
    remainingOldBySlot.delete(r.slotKey);
    const oldEntry = prevPoolRulesByFp.get(oldFp);
    matchedDiff.set(r.slotKey, {
      diffTag: "MODIFIED",
      escalatedRiskReasons: oldEntry
        ? detectEscalatedRiskReasons(oldEntry, r, input.selectorParser)
        : [],
      previousRuleFingerprint: oldFp
    });
  }

  for (const [slotKey, info] of matchedDiff.entries()) {
    result.set(slotKey, info);
  }

  return result;
}
