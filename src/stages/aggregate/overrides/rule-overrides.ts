import type { RuleOverrideAction, SubscribeConfig } from "../../../contracts/index.js";
import type { AggregateRuleItem, CascadeDropRecord } from "../types.js";

export function makeSourceGroupKey(rule: {
  readonly sourceId: string;
  readonly scope: "app" | "global";
  readonly appId?: string;
  readonly originalGroupKey: number;
}): string {
  const appPart = rule.scope === "global" ? "*" : (rule.appId ?? "*");
  return `${rule.sourceId}::${appPart}::${rule.originalGroupKey}`;
}

export function resolveEffectiveRuleOverride(
  rule: AggregateRuleItem,
  ruleOverrides: SubscribeConfig["ruleOverrides"]
): RuleOverrideAction | undefined {
  if (rule.origin === "custom") {
    return undefined;
  }
  const byFingerprintMap = ruleOverrides.byFingerprint as Record<string, RuleOverrideAction>;
  const bySourceGroupMap = ruleOverrides.bySourceGroup as Record<string, RuleOverrideAction>;
  const byFp = byFingerprintMap[rule.ruleFingerprint];
  const bySg = bySourceGroupMap[makeSourceGroupKey(rule)];

  if (!byFp && !bySg) {
    return undefined;
  }
  if (byFp?.action === "drop" || bySg?.action === "drop") {
    const keepOrphanPrecursors =
      (byFp?.action === "drop" && Boolean(byFp.keepOrphanPrecursors)) ||
      (bySg?.action === "drop" && Boolean(bySg.keepOrphanPrecursors));
    return {
      action: "drop",
      ...(keepOrphanPrecursors ? { keepOrphanPrecursors: true } : {})
    };
  }
  return { action: "disable" };
}

export function applyRuleDropCascade(
  groupRules: readonly AggregateRuleItem[],
  ruleOverrides: SubscribeConfig["ruleOverrides"]
): {
  readonly surviving: readonly AggregateRuleItem[];
  readonly drops: readonly CascadeDropRecord[];
} {
  if (groupRules.length === 0) {
    return { surviving: [], drops: [] };
  }

  const aliveIndices = new Set<number>(groupRules.map((_, i) => i));
  const droppedInfo = new Map<
    number,
    { reason: CascadeDropRecord["reason"]; keepOrphanPrecursors: boolean }
  >();

  // Map each precursor rule index -> indices of rules in the original group referencing it via preKeys
  const originalPrecursorUsers = new Map<number, number[]>();
  const keyToIndices = new Map<number, number[]>();

  for (let i = 0; i < groupRules.length; i += 1) {
    const r = groupRules[i];
    if (r?.ruleKey !== undefined) {
      const list = keyToIndices.get(r.ruleKey) ?? [];
      list.push(i);
      keyToIndices.set(r.ruleKey, list);
    }
  }

  for (let wIdx = 0; wIdx < groupRules.length; wIdx += 1) {
    const w = groupRules[wIdx];
    if (!w?.preKeys || w.preKeys.length === 0) continue;
    for (const pk of w.preKeys) {
      const targetIndices = keyToIndices.get(pk) ?? [];
      for (const uIdx of targetIndices) {
        const users = originalPrecursorUsers.get(uIdx) ?? [];
        if (!users.includes(wIdx)) {
          users.push(wIdx);
          originalPrecursorUsers.set(uIdx, users);
        }
      }
    }
  }

  // Step 1a: Direct drops
  for (let i = 0; i < groupRules.length; i += 1) {
    const r = groupRules[i];
    if (!r) continue;
    const action = resolveEffectiveRuleOverride(r, ruleOverrides);
    if (action?.action === "drop") {
      aliveIndices.delete(i);
      droppedInfo.set(i, {
        reason: "DIRECT_DROP",
        keepOrphanPrecursors: Boolean(action.keepOrphanPrecursors)
      });
    }
  }

  // Step 1b: Alternating fixed-point iteration (forward cascade + backward orphan preKeys precursor)
  let changed = true;
  while (changed) {
    changed = false;

    const droppedByKey = new Map<number, boolean>();
    for (const [dIdx, info] of droppedInfo) {
      const rk = groupRules[dIdx]?.ruleKey;
      if (rk !== undefined) {
        const prev = droppedByKey.get(rk);
        droppedByKey.set(rk, prev === true || info.keepOrphanPrecursors);
      }
    }

    // Forward cascade: preKeys / actionCdKey / actionMaximumKey referencing a dropped rule
    for (const idx of [...aliveIndices]) {
      const r = groupRules[idx];
      if (!r) continue;
      const refs: Array<number | undefined> = [
        ...(r.preKeys ?? []),
        r.normalizedRule.actionCdKey,
        r.normalizedRule.actionMaximumKey
      ];
      let matchedKeep = false;
      let hit = false;
      for (const refKey of refs) {
        if (refKey !== undefined && droppedByKey.has(refKey)) {
          hit = true;
          matchedKeep = matchedKeep || Boolean(droppedByKey.get(refKey));
        }
      }
      if (hit) {
        aliveIndices.delete(idx);
        droppedInfo.set(idx, {
          reason: "CASCADE_DROPPED",
          keepOrphanPrecursors: matchedKeep
        });
        changed = true;
      }
    }

    // Backward orphan precursor removal: ONLY preKeys precursors (not actionCdKey/actionMaximumKey)
    for (const uIdx of [...aliveIndices]) {
      const u = groupRules[uIdx];
      if (!u || u.ruleKey === undefined) continue;
      const origSuccs = originalPrecursorUsers.get(uIdx);
      if (!origSuccs || origSuccs.length === 0) continue;

      const hasAliveSuccessor = origSuccs.some((sIdx) => aliveIndices.has(sIdx));
      if (hasAliveSuccessor) continue;

      const allKeep = origSuccs.every(
        (sIdx) => droppedInfo.get(sIdx)?.keepOrphanPrecursors === true
      );
      if (!allKeep) {
        aliveIndices.delete(uIdx);
        droppedInfo.set(uIdx, {
          reason: "CASCADE_DROPPED_ORPHAN_PRECURSOR",
          keepOrphanPrecursors: false
        });
        changed = true;
      }
    }
  }

  const surviving: AggregateRuleItem[] = [];
  const drops: CascadeDropRecord[] = [];
  for (let i = 0; i < groupRules.length; i += 1) {
    const r = groupRules[i];
    if (!r) continue;
    if (aliveIndices.has(i)) {
      surviving.push(r);
    } else {
      const info = droppedInfo.get(i);
      if (info) {
        drops.push({
          sourceId: r.sourceId,
          scope: r.scope,
          ...(r.appId ? { appId: r.appId } : {}),
          originalGroupKey: r.originalGroupKey,
          groupName: r.groupName,
          ruleFingerprint: r.ruleFingerprint,
          ...(r.ruleKey !== undefined ? { ruleKey: r.ruleKey } : {}),
          reason: info.reason
        });
      }
    }
  }

  return { surviving, drops };
}
