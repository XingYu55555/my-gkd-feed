import type { DiscoverConfig, SubscribeConfig } from "../../../contracts/index.js";
import { sha256Hex } from "../../../domain/index.js";
import { resolveEffectiveRuleOverride } from "../overrides/rule-overrides.js";
import type { AggregateRuleItem, AtomicCluster, LogicalSubgroup } from "../types.js";
import {
  type CategoryTable,
  classifyGroupCategory,
  formatCategoryGroupName
} from "./categories.js";

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildAtomicClustersAndSubgroups(params: {
  readonly survivingRules: readonly AggregateRuleItem[];
  readonly ruleOverrides: SubscribeConfig["ruleOverrides"];
}): readonly LogicalSubgroup[] {
  const { survivingRules, ruleOverrides } = params;
  if (survivingRules.length === 0) return [];

  const n = survivingRules.length;
  const keyToIndices = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const rk = survivingRules[i]?.ruleKey;
    if (rk !== undefined) {
      const list = keyToIndices.get(rk) ?? [];
      list.push(i);
      keyToIndices.set(rk, list);
    }
  }

  // Build undirected adjacency list
  const adj: number[][] = Array.from({ length: n }, () => []);
  const addEdge = (u: number, v: number): void => {
    if (u === v) return;
    adj[u]?.push(v);
    adj[v]?.push(u);
  };

  for (let i = 0; i < n; i += 1) {
    const r = survivingRules[i];
    if (!r) continue;
    const refs: Array<number | undefined> = [
      ...(r.preKeys ?? []),
      r.normalizedRule.actionCdKey,
      r.normalizedRule.actionMaximumKey
    ];
    for (const refKey of refs) {
      if (refKey === undefined) continue;
      for (const targetIdx of keyToIndices.get(refKey) ?? []) {
        addEdge(i, targetIdx);
      }
    }
  }

  // BFS connected components
  const visited = new Uint8Array(n);
  const clusters: AtomicCluster[] = [];

  for (let i = 0; i < n; i += 1) {
    if (visited[i]) continue;
    const queue: number[] = [i];
    visited[i] = 1;
    const componentIndices: number[] = [];

    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === undefined) break;
      componentIndices.push(cur);
      for (const nxt of adj[cur] ?? []) {
        if (!visited[nxt]) {
          visited[nxt] = 1;
          queue.push(nxt);
        }
      }
    }

    componentIndices.sort((a, b) => a - b);
    const clusterRules: AggregateRuleItem[] = [];
    let clusterEnabled = true;

    for (const idx of componentIndices) {
      const rule = survivingRules[idx];
      if (!rule) continue;
      clusterRules.push(rule);
      const override = resolveEffectiveRuleOverride(rule, ruleOverrides);
      if (!rule.enable || override?.action === "disable") {
        clusterEnabled = false;
      }
    }

    clusters.push({
      rules: clusterRules,
      enable: clusterEnabled
    });
  }

  const first = survivingRules[0];
  if (!first) return [];

  const enabledClusters = clusters.filter((c) => c.enable);
  const disabledClusters = clusters.filter((c) => !c.enable);

  const subgroups: LogicalSubgroup[] = [];
  const baseMeta = {
    origin: first.origin,
    sourceId: first.sourceId,
    tier: first.tier,
    kind: first.kind,
    scope: first.scope,
    ...(first.appId ? { appId: first.appId } : {}),
    ...(first.appName ? { appName: first.appName } : {}),
    originalGroupKey: first.originalGroupKey,
    originalGroupAnchor: first.originalGroupAnchor,
    groupOrderIndex: first.groupOrderIndex,
    groupName: first.groupName,
    ...(first.groupDesc !== undefined ? { groupDesc: first.groupDesc } : {}),
    ...(first.explicitCategoryKey !== undefined
      ? { explicitCategoryKey: first.explicitCategoryKey }
      : {})
  };

  if (enabledClusters.length > 0) {
    subgroups.push({
      ...baseMeta,
      enable: true,
      clusters: enabledClusters
    });
  }
  if (disabledClusters.length > 0) {
    subgroups.push({
      ...baseMeta,
      enable: false,
      clusters: disabledClusters
    });
  }

  return subgroups;
}

export function pruneSubgroupsBeforeDedup(params: {
  readonly subgroups: readonly LogicalSubgroup[];
  readonly subscribe: SubscribeConfig;
  readonly categoryTable: CategoryTable;
}): LogicalSubgroup[] {
  const { subgroups, subscribe, categoryTable } = params;
  const includeSet = new Set(subscribe.filters.categories.include);
  const excludeSet = new Set(subscribe.filters.categories.exclude);

  const kept: LogicalSubgroup[] = [];

  for (const sg of subgroups) {
    // Step 4a: sleep pruning
    if (!subscribe.filters.includeDisabledGroups && !sg.enable) {
      continue;
    }

    // Step 4b: category classification
    const ruleNames: string[] = [];
    for (const c of sg.clusters) {
      for (const r of c.rules) {
        if (r.ruleName) ruleNames.push(r.ruleName);
      }
    }

    const cat = classifyGroupCategory({
      table: categoryTable,
      groupName: sg.groupName,
      ruleNames,
      ...(sg.explicitCategoryKey !== undefined
        ? { explicitCategoryKey: sg.explicitCategoryKey }
        : {})
    });

    // Step 4c: category include/exclude/per-app disabledCategories
    if (includeSet.size > 0 && !includeSet.has(cat.key)) {
      continue;
    }
    if (excludeSet.has(cat.key)) {
      continue;
    }
    if (sg.scope === "app" && sg.appId) {
      const appDisabled = subscribe.apps.perAppOverrides[sg.appId]?.disabledCategories;
      if (appDisabled?.includes(cat.key)) {
        continue;
      }
    }

    const formattedGroupName = formatCategoryGroupName({
      categoryName: cat.name,
      rawGroupName: sg.groupName,
      origin: sg.origin,
      sourceId: sg.sourceId,
      isDisabled: !sg.enable
    });

    kept.push({
      ...sg,
      categoryKey: cat.key,
      categoryName: cat.name,
      formattedGroupName
    });
  }

  return kept;
}

function buildPinnedOrderMap(sourcesConfig: DiscoverConfig | null): Map<string, number> {
  const map = new Map<string, number>();
  if (!sourcesConfig) return map;
  for (let i = 0; i < sourcesConfig.pinned.length; i += 1) {
    const entry = sourcesConfig.pinned[i];
    if (!entry) continue;
    if (entry.type === "repo") {
      map.set(`gh:${entry.repo.toLowerCase()}`, i);
    } else {
      const fullHex = sha256Hex(entry.url);
      map.set(`url:${fullHex.slice(0, 16)}`, i);
      map.set(`url:${fullHex}`, i);
    }
  }
  return map;
}

function getSourceRank(
  sg: LogicalSubgroup,
  subscribe: SubscribeConfig,
  pinnedOrderMap: Map<string, number>
): [number, number] {
  if (sg.origin === "custom") {
    return [0, 0];
  }
  if (sg.scope === "app" && sg.appId) {
    const pref = subscribe.apps.perAppOverrides[sg.appId]?.preferredSources;
    if (pref) {
      const idx = pref.indexOf(sg.sourceId);
      if (idx !== -1) {
        return [1, idx];
      }
    }
  }
  if (sg.tier === "pinned") {
    return [2, pinnedOrderMap.get(sg.sourceId) ?? Number.MAX_SAFE_INTEGER];
  }
  if (sg.tier === "seeds") {
    return [3, 0];
  }
  return [4, 0];
}

export function sortSubgroupsDeterministically(params: {
  readonly subgroups: readonly LogicalSubgroup[];
  readonly subscribe: SubscribeConfig;
  readonly sourcesConfig: DiscoverConfig | null;
}): LogicalSubgroup[] {
  const { subgroups, subscribe, sourcesConfig } = params;
  const pinnedOrderMap = buildPinnedOrderMap(sourcesConfig);

  return [...subgroups].sort((a, b) => {
    const scopeA = a.scope === "global" ? 0 : 1;
    const scopeB = b.scope === "global" ? 0 : 1;
    if (scopeA !== scopeB) return scopeA - scopeB;

    if (a.scope === "app" && b.scope === "app") {
      const appCmp = compareAscii(a.appId ?? "", b.appId ?? "");
      if (appCmp !== 0) return appCmp;
    }

    const [rankA, subRankA] = getSourceRank(a, subscribe, pinnedOrderMap);
    const [rankB, subRankB] = getSourceRank(b, subscribe, pinnedOrderMap);
    if (rankA !== rankB) return rankA - rankB;
    if (subRankA !== subRankB) return subRankA - subRankB;

    const kindA = a.origin === "custom" || a.kind === "original" ? 0 : 1;
    const kindB = b.origin === "custom" || b.kind === "original" ? 0 : 1;
    if (kindA !== kindB) return kindA - kindB;

    const srcCmp = compareAscii(a.sourceId, b.sourceId);
    if (srcCmp !== 0) return srcCmp;

    if (a.originalGroupAnchor !== b.originalGroupAnchor) {
      return a.originalGroupAnchor - b.originalGroupAnchor;
    }
    if (a.groupOrderIndex !== b.groupOrderIndex) {
      return a.groupOrderIndex - b.groupOrderIndex;
    }

    const enableA = a.enable ? 0 : 1;
    const enableB = b.enable ? 0 : 1;
    return enableA - enableB;
  });
}

export interface DeduplicatedSubgroup {
  readonly subgroup: LogicalSubgroup;
  readonly rules: readonly AggregateRuleItem[];
}

export interface DedupResult {
  readonly groups: readonly DeduplicatedSubgroup[];
  readonly dedupEliminatedRuleCount: number;
  readonly partialOverlapPreservedCount: number;
}

export function deduplicateSubgroups(params: {
  readonly sortedSubgroups: readonly LogicalSubgroup[];
  readonly subscribe: SubscribeConfig;
}): DedupResult {
  const { sortedSubgroups, subscribe } = params;
  const emittedFingerprints = new Set<string>();
  const allowGlobalSources = subscribe.globalRules.allowSources
    ? new Set(subscribe.globalRules.allowSources)
    : null;
  const blockGlobalSources = new Set(subscribe.globalRules.blockSources);

  let emittedThirdPartyGlobalGroups = 0;
  let dedupEliminatedRuleCount = 0;
  let partialOverlapPreservedCount = 0;
  const groups: DeduplicatedSubgroup[] = [];

  for (const sg of sortedSubgroups) {
    const isThirdPartyGlobal = sg.scope === "global" && sg.origin !== "custom";
    if (isThirdPartyGlobal) {
      if (!subscribe.globalRules.enabled) continue;
      if (allowGlobalSources !== null && !allowGlobalSources.has(sg.sourceId)) continue;
      if (blockGlobalSources.has(sg.sourceId)) continue;
      if (emittedThirdPartyGlobalGroups >= subscribe.globalRules.maxGroups) {
        continue;
      }
    }

    const survivingRules: AggregateRuleItem[] = [];
    for (const cluster of sg.clusters) {
      if (cluster.rules.length === 1) {
        const r = cluster.rules[0];
        if (!r) continue;
        if (emittedFingerprints.has(r.ruleFingerprint)) {
          dedupEliminatedRuleCount += 1;
        } else {
          emittedFingerprints.add(r.ruleFingerprint);
          survivingRules.push(r);
        }
      } else if (cluster.rules.length >= 2) {
        let coveredCount = 0;
        for (const r of cluster.rules) {
          if (emittedFingerprints.has(r.ruleFingerprint)) {
            coveredCount += 1;
          }
        }
        if (coveredCount === cluster.rules.length) {
          dedupEliminatedRuleCount += cluster.rules.length;
        } else {
          for (const r of cluster.rules) {
            emittedFingerprints.add(r.ruleFingerprint);
            survivingRules.push(r);
          }
          if (coveredCount > 0) {
            partialOverlapPreservedCount += 1;
          }
        }
      }
    }

    if (survivingRules.length === 0) {
      continue;
    }

    // Restore original relative rule order inside the subgroup
    survivingRules.sort((a, b) => a.ruleIndex - b.ruleIndex);

    if (isThirdPartyGlobal) {
      emittedThirdPartyGlobalGroups += 1;
    }

    groups.push({
      subgroup: sg,
      rules: survivingRules
    });
  }

  return {
    groups,
    dedupEliminatedRuleCount,
    partialOverlapPreservedCount
  };
}
