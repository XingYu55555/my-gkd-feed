import {
  type AppId,
  AppIdSchema,
  type AuditedRuleEntry,
  type AuditPoolOutput,
  type PoolCatalogAppEntry,
  type PoolCatalogOutput,
  PoolCatalogOutputSchema,
  type SubscribeConfig
} from "../../../contracts/index.js";
import { type CategoryTable, classifyGroupCategory } from "../compile/categories.js";
import type { LoadedCustomRules } from "../custom/load-custom.js";

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildPoolCatalog(params: {
  readonly pool: AuditPoolOutput;
  readonly subscribe: SubscribeConfig;
  readonly customRules: LoadedCustomRules;
  readonly categoryTable: CategoryTable;
  readonly nowIso: string;
}): PoolCatalogOutput {
  const { pool, subscribe, customRules, categoryTable, nowIso } = params;

  const catalogMap = new Map<
    string,
    {
      appId: AppId;
      appName?: string;
      totalPassedRules: number;
      categoryKeys: Set<number>;
      sources: Map<
        string,
        {
          sourceId: AuditedRuleEntry["sourceId"];
          tier: AuditedRuleEntry["tier"];
          kind: AuditedRuleEntry["kind"];
          ruleCount: number;
        }
      >;
    }
  >();

  const globalGroupIds = new Set<string>();
  const groupTextBySrcGroup = new Map<
    string,
    { appId: AppId; groupName: string; ruleNames: string[] }
  >();

  for (const src of pool.sources) {
    for (const rule of src.rules) {
      if (rule.scope === "global") {
        globalGroupIds.add(`${src.sourceId}::${rule.groupKey}`);
        continue;
      }
      if (!rule.appId) continue;

      const appId = AppIdSchema.parse(rule.appId);
      let entry = catalogMap.get(appId);
      if (!entry) {
        entry = {
          appId,
          ...(rule.appName ? { appName: rule.appName } : {}),
          totalPassedRules: 0,
          categoryKeys: new Set<number>(),
          sources: new Map()
        };
        catalogMap.set(appId, entry);
      } else if (!entry.appName && rule.appName) {
        entry.appName = rule.appName;
      }

      entry.totalPassedRules += 1;
      const prevSrc = entry.sources.get(src.sourceId);
      entry.sources.set(src.sourceId, {
        sourceId: src.sourceId,
        tier: src.tier,
        kind: src.kind,
        ruleCount: (prevSrc?.ruleCount ?? 0) + 1
      });

      const sgKey = `${src.sourceId}::${appId}::${rule.groupKey}`;
      let grpMeta = groupTextBySrcGroup.get(sgKey);
      if (!grpMeta) {
        grpMeta = { appId, groupName: rule.groupName, ruleNames: [] };
        groupTextBySrcGroup.set(sgKey, grpMeta);
      }
      if (rule.ruleName) {
        grpMeta.ruleNames.push(rule.ruleName);
      }
    }
  }

  for (const grpMeta of groupTextBySrcGroup.values()) {
    const cat = classifyGroupCategory({
      table: categoryTable,
      groupName: grpMeta.groupName,
      ruleNames: grpMeta.ruleNames
    });
    catalogMap.get(grpMeta.appId)?.categoryKeys.add(cat.key);
  }

  for (const [appId, customApp] of customRules.apps) {
    let entry = catalogMap.get(appId);
    if (!entry) {
      entry = {
        appId,
        ...(customApp.appName ? { appName: customApp.appName } : {}),
        totalPassedRules: 0,
        categoryKeys: new Set<number>(),
        sources: new Map()
      };
      catalogMap.set(appId, entry);
    } else if (!entry.appName && customApp.appName) {
      entry.appName = customApp.appName;
    }

    for (const grp of customApp.groups) {
      const cat = classifyGroupCategory({
        table: categoryTable,
        groupName: grp.groupName,
        ruleNames: grp.rules.map((r) => r.ruleName).filter((n): n is string => Boolean(n)),
        ...(grp.explicitCategoryKey !== undefined
          ? { explicitCategoryKey: grp.explicitCategoryKey }
          : {})
      });
      entry.categoryKeys.add(cat.key);
    }
  }

  const allowSet = new Set<string>(subscribe.apps.allowlist);
  const blockSet = new Set<string>(subscribe.apps.blocklist);

  function isAppSubscribed(appId: string): boolean {
    if (subscribe.apps.mode === "allowlist") {
      return allowSet.has(appId) || customRules.apps.has(appId as AppId);
    }
    return !blockSet.has(appId);
  }

  const apps: PoolCatalogAppEntry[] = [...catalogMap.values()]
    .sort((a, b) => compareAscii(a.appId, b.appId))
    .map((entry) => ({
      appId: entry.appId,
      ...(entry.appName ? { appName: entry.appName } : {}),
      totalPassedRules: entry.totalPassedRules,
      categoryKeys: [...entry.categoryKeys].sort((a, b) => a - b),
      sources: [...entry.sources.values()]
        .sort((a, b) => compareAscii(a.sourceId, b.sourceId))
        .map((s) => ({
          sourceId: s.sourceId as PoolCatalogAppEntry["sources"][number]["sourceId"],
          tier: s.tier,
          kind: s.kind,
          ruleCount: s.ruleCount
        })),
      hasCustomRules: customRules.apps.has(entry.appId),
      isSubscribed: isAppSubscribed(entry.appId)
    }));

  return PoolCatalogOutputSchema.parse({
    schemaVersion: 1,
    generatedAt: nowIso,
    filterMode: subscribe.apps.mode,
    globalGroupCandidatesCount: globalGroupIds.size + customRules.globalGroups.length,
    totalAppsCount: apps.length,
    apps
  });
}
