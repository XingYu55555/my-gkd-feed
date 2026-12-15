import {
  type AuditDecisionsConfig,
  type AuditedRuleEntry,
  ErrorCode,
  type SelectorParserPort,
  type Verdict
} from "../../../contracts/index.js";
import { evaluateHr10, type NormalizedRuleInstance } from "../../../domain/index.js";
import { ruleHasStrongSkipIntent } from "../static/index.js";

export interface PreKeyChainInfo {
  readonly depth: number;
  readonly rootHasSkipIntent: boolean;
}

export function analyzeGroupPreKeyChains(
  groupRules: readonly NormalizedRuleInstance[],
  selectorParser: SelectorParserPort
): Map<number, PreKeyChainInfo> {
  const byKey = new Map<number, NormalizedRuleInstance>();
  for (const r of groupRules) {
    if (r.ruleKey !== undefined && !byKey.has(r.ruleKey)) {
      byKey.set(r.ruleKey, r);
    }
  }

  const skipCache = new Map<number, boolean>();
  const hasSkip = (r: NormalizedRuleInstance): boolean => {
    const cached = skipCache.get(r.ruleIndex);
    if (cached !== undefined) return cached;
    const val = ruleHasStrongSkipIntent(r, selectorParser);
    skipCache.set(r.ruleIndex, val);
    return val;
  };

  const childrenByParentIdx = new Map<number, number[]>();
  const hasMissingParent = new Set<number>();
  for (const r of groupRules) {
    for (const pk of r.preKeys ?? []) {
      const parent = byKey.get(pk);
      if (!parent) {
        hasMissingParent.add(r.ruleIndex);
        continue;
      }
      const list = childrenByParentIdx.get(parent.ruleIndex) ?? [];
      list.push(r.ruleIndex);
      childrenByParentIdx.set(parent.ruleIndex, list);
    }
  }

  // Forward BFS from each root to collect all entry roots reaching each node (and propagate missing-parent taint)
  const reachingRoots = new Map<number, Set<number>>();
  const rootRules = groupRules.filter((r) => (r.preKeys ?? []).length === 0);
  const rootSkipMap = new Map<number, boolean>();

  for (const root of rootRules) {
    rootSkipMap.set(root.ruleIndex, hasSkip(root));
    const visited = new Set<number>([root.ruleIndex]);
    const queue: number[] = [root.ruleIndex];
    for (let head = 0; head < queue.length; head += 1) {
      const currIdx = queue[head];
      if (currIdx === undefined) continue;
      let rootsSet = reachingRoots.get(currIdx);
      if (!rootsSet) {
        rootsSet = new Set<number>();
        reachingRoots.set(currIdx, rootsSet);
      }
      rootsSet.add(root.ruleIndex);
      for (const childIdx of childrenByParentIdx.get(currIdx) ?? []) {
        if (!visited.has(childIdx)) {
          visited.add(childIdx);
          queue.push(childIdx);
        }
      }
    }
  }

  // Propagate missing-parent taint forward along reachable edges
  const missingTainted = new Set<number>(hasMissingParent);
  const taintQueue = [...hasMissingParent];
  for (let head = 0; head < taintQueue.length; head += 1) {
    const currIdx = taintQueue[head];
    if (currIdx === undefined) continue;
    for (const childIdx of childrenByParentIdx.get(currIdx) ?? []) {
      if (!missingTainted.has(childIdx)) {
        missingTainted.add(childIdx);
        taintQueue.push(childIdx);
      }
    }
  }

  // Bounded longest-path depth relaxation from roots (O(V * E))
  const depthMap = new Map<number, number>();
  for (const root of rootRules) {
    depthMap.set(root.ruleIndex, 1);
  }
  const maxRounds = groupRules.length;
  for (let round = 0; round < maxRounds; round += 1) {
    let changed = false;
    for (const r of groupRules) {
      if ((r.preKeys ?? []).length === 0) continue;
      let maxParentDepth = 0;
      for (const pk of r.preKeys ?? []) {
        const parent = byKey.get(pk);
        if (!parent) continue;
        const pd = depthMap.get(parent.ruleIndex) ?? 0;
        if (pd > maxParentDepth) {
          maxParentDepth = pd;
        }
      }
      if (maxParentDepth > 0) {
        const candidate = maxParentDepth + 1;
        if (candidate > (depthMap.get(r.ruleIndex) ?? 0)) {
          depthMap.set(r.ruleIndex, candidate);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  const out = new Map<number, PreKeyChainInfo>();
  for (const r of groupRules) {
    const pks = r.preKeys ?? [];
    if (pks.length === 0) {
      out.set(r.ruleIndex, {
        depth: 1,
        rootHasSkipIntent: rootSkipMap.get(r.ruleIndex) ?? hasSkip(r)
      });
      continue;
    }

    const roots = reachingRoots.get(r.ruleIndex);
    const rootHasSkipIntent =
      !missingTainted.has(r.ruleIndex) &&
      roots !== undefined &&
      roots.size > 0 &&
      [...roots].every((rootIdx) => rootSkipMap.get(rootIdx) === true);

    out.set(r.ruleIndex, {
      depth: depthMap.get(r.ruleIndex) ?? 1,
      rootHasSkipIntent
    });
  }
  return out;
}

export interface GroupRuleEvaluationInput {
  readonly rule: NormalizedRuleInstance;
  readonly staticVerdict: Verdict;
  readonly hrCodes: readonly string[];
  readonly semanticMrCodes: readonly string[];
  readonly mr08Codes: readonly string[];
  readonly overridable: boolean;
  readonly snapshotVerified: boolean;
}

export interface PropagatedRuleOutcome {
  readonly rule: NormalizedRuleInstance;
  readonly staticVerdict: Verdict;
  readonly finalVerdict: Verdict;
  readonly decisionSource: AuditedRuleEntry["auditProof"]["decisionSource"];
  readonly overriddenByHuman: boolean;
  readonly hrCodes: readonly string[];
  readonly dependencyWarnings: readonly string[];
  readonly nonOverridableAttemptWarning?: string;
}

export function propagateGroupDependencies(
  items: readonly GroupRuleEvaluationInput[],
  decisionsConfig: AuditDecisionsConfig
): PropagatedRuleOutcome[] {
  const hr10Map = evaluateHr10(
    items.map((it) => ({
      ruleIndex: it.rule.ruleIndex,
      ...(it.rule.ruleKey !== undefined ? { ruleKey: it.rule.ruleKey } : {}),
      ...(it.rule.preKeys !== undefined ? { preKeys: it.rule.preKeys } : {}),
      ...(it.rule.normalizedRule.actionCdKey !== undefined
        ? { actionCdKey: it.rule.normalizedRule.actionCdKey }
        : {}),
      ...(it.rule.normalizedRule.actionMaximumKey !== undefined
        ? { actionMaximumKey: it.rule.normalizedRule.actionMaximumKey }
        : {})
    }))
  );

  interface WorkingNode {
    readonly input: GroupRuleEvaluationInput;
    readonly hrCodes: Set<string>;
    readonly depWarnings: Set<string>;
    readonly staticVerdict: Verdict;
    workingVerdict: Verdict;
    decisionSource: AuditedRuleEntry["auditProof"]["decisionSource"];
    overriddenByHuman: boolean;
    nonOverridableAttemptWarning?: string;
  }

  const workingNodes: WorkingNode[] = items.map((it) => {
    const hr10List = hr10Map.get(it.rule.ruleIndex) ?? [];
    const mergedHr = new Set<string>(it.hrCodes);
    for (const v of hr10List) {
      mergedHr.add(v.code);
    }

    const effectiveStaticVerdict: Verdict = mergedHr.size > 0 ? "REJECT" : it.staticVerdict;
    const isOverridable = mergedHr.size > 0 && hr10List.length === 0 && it.overridable;

    const humanDec = decisionsConfig.decisions[it.rule.ruleFingerprint];

    let workingVerdict: Verdict = effectiveStaticVerdict;
    let decisionSource: AuditedRuleEntry["auditProof"]["decisionSource"] = "STATIC_AUTO";
    let overriddenByHuman = false;
    let nonOverridableAttemptWarning: string | undefined;

    if (effectiveStaticVerdict === "REJECT") {
      if (!isOverridable) {
        workingVerdict = "REJECT";
        if (humanDec?.overrideHardReject === true) {
          nonOverridableAttemptWarning = `${ErrorCode.ERR_NON_OVERRIDABLE_HR}: rule ${it.rule.ruleFingerprint} cannot be overridden (${[...mergedHr].join(",")})`;
        }
      } else if (
        humanDec?.decision === "APPROVE" &&
        humanDec.overrideHardReject === true &&
        typeof humanDec.ackReason === "string" &&
        humanDec.ackReason.trim().length > 0
      ) {
        workingVerdict = "PASS";
        decisionSource = "HUMAN_OVERRIDDEN_HARD_REJECT";
        overriddenByHuman = true;
      } else {
        workingVerdict = "REJECT";
      }
    } else if (effectiveStaticVerdict === "REVIEW") {
      if (humanDec?.decision === "REJECT") {
        workingVerdict = "REJECT";
      } else if (humanDec?.decision === "APPROVE") {
        workingVerdict = "PASS";
        decisionSource = "HUMAN_APPROVED";
      } else {
        workingVerdict = "REVIEW";
      }
    } else {
      // staticVerdict === "PASS"
      if (humanDec?.decision === "REJECT") {
        workingVerdict = "REJECT";
      } else if (humanDec?.decision === "APPROVE") {
        workingVerdict = "PASS";
        decisionSource = "HUMAN_APPROVED";
      } else {
        workingVerdict = "PASS";
      }
    }

    return {
      input: it,
      hrCodes: mergedHr,
      depWarnings: new Set<string>(),
      staticVerdict: effectiveStaticVerdict,
      workingVerdict,
      decisionSource,
      overriddenByHuman,
      ...(nonOverridableAttemptWarning !== undefined ? { nonOverridableAttemptWarning } : {})
    };
  });

  // Build lookup by unique valid ruleKey (exclude duplicate keys already flagged by HR-10)
  const keyCounts = new Map<number, number>();
  for (const w of workingNodes) {
    const rk = w.input.rule.ruleKey;
    if (rk !== undefined) {
      keyCounts.set(rk, (keyCounts.get(rk) ?? 0) + 1);
    }
  }

  const byKey = new Map<number, WorkingNode>();
  for (const w of workingNodes) {
    const rk = w.input.rule.ruleKey;
    if (rk !== undefined && keyCounts.get(rk) === 1) {
      byKey.set(rk, w);
    }
  }

  const preKeyDependents = new Map<number, WorkingNode[]>();
  for (const w of workingNodes) {
    for (const pk of w.input.rule.preKeys ?? []) {
      const list = preKeyDependents.get(pk) ?? [];
      list.push(w);
      preKeyDependents.set(pk, list);
    }
  }

  const maxIterations = workingNodes.length + 2;
  for (let iter = 0; iter < maxIterations; iter += 1) {
    let changed = false;

    // Rule A: Forward propagation (preKeys, actionCdKey, actionMaximumKey)
    for (const v of workingNodes) {
      const preKeyNodes = (v.input.rule.preKeys ?? [])
        .map((pk) => byKey.get(pk))
        .filter((u): u is WorkingNode => u !== undefined);

      const refNodes: WorkingNode[] = [];
      if (v.input.rule.normalizedRule.actionCdKey !== undefined) {
        const ref = byKey.get(v.input.rule.normalizedRule.actionCdKey);
        if (ref) refNodes.push(ref);
      }
      if (v.input.rule.normalizedRule.actionMaximumKey !== undefined) {
        const ref = byKey.get(v.input.rule.normalizedRule.actionMaximumKey);
        if (ref) refNodes.push(ref);
      }

      if (preKeyNodes.some((u) => u.workingVerdict === "REJECT")) {
        if (v.workingVerdict !== "REJECT") {
          v.workingVerdict = "REJECT";
          v.depWarnings.add(ErrorCode.DEP_PREKEY_REJECTED);
          changed = true;
        }
      } else if (refNodes.some((u) => u.workingVerdict === "REJECT")) {
        if (v.workingVerdict !== "REJECT") {
          v.workingVerdict = "REJECT";
          v.depWarnings.add(ErrorCode.DEP_KEY_REF_REJECTED);
          changed = true;
        }
      } else if (preKeyNodes.some((u) => u.workingVerdict === "REVIEW")) {
        if (v.workingVerdict === "PASS") {
          v.workingVerdict = "REVIEW";
          v.depWarnings.add(ErrorCode.DEP_PREKEY_REVIEW);
          changed = true;
        }
      } else if (refNodes.some((u) => u.workingVerdict === "REVIEW")) {
        if (v.workingVerdict === "PASS") {
          v.workingVerdict = "REVIEW";
          v.depWarnings.add(ErrorCode.DEP_KEY_REF_REVIEW);
          changed = true;
        }
      }
    }

    // Rule B: Backward orphan preKey step check (only for preKeys predecessors)
    for (const u of workingNodes) {
      if (u.input.rule.ruleKey === undefined || u.workingVerdict !== "PASS") continue;
      const dependents = preKeyDependents.get(u.input.rule.ruleKey);
      if (!dependents || dependents.length === 0) continue;

      const hasAnyPassingDependent = dependents.some((d) => d.workingVerdict === "PASS");
      if (!hasAnyPassingDependent) {
        const humanDec = decisionsConfig.decisions[u.input.rule.ruleFingerprint];
        if (humanDec?.decision === "APPROVE" && humanDec.allowOrphanPreKeyStep === true) {
          continue;
        }
        u.workingVerdict = "REVIEW";
        u.depWarnings.add(ErrorCode.DEP_ORPHAN_PREKEY_STEP);
        changed = true;
      }
    }

    if (!changed) break;
  }

  return workingNodes.map((w) => ({
    rule: w.input.rule,
    staticVerdict: w.staticVerdict,
    finalVerdict: w.workingVerdict,
    decisionSource: w.decisionSource,
    overriddenByHuman: w.overriddenByHuman,
    hrCodes: [...w.hrCodes].sort(),
    dependencyWarnings: [...w.depWarnings].sort(),
    ...(w.nonOverridableAttemptWarning !== undefined
      ? { nonOverridableAttemptWarning: w.nonOverridableAttemptWarning }
      : {})
  }));
}
