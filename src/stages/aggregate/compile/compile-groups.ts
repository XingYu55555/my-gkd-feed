import {
  type AppId,
  type AuditPoolOutput,
  ErrorCode,
  ExitCode,
  FatalError,
  type SubscribeConfig,
  WarningCode
} from "../../../contracts/index.js";
import {
  canonicalJsonStringify,
  sanitizeUntrustedField,
  sha256Hex
} from "../../../domain/index.js";
import type { DeduplicatedSubgroup } from "./cluster-and-dedup.js";

const INT32_MOD = 2_147_483_646;

const HOISTABLE_RULE_KEYS = [
  "action",
  "position",
  "swipeArg",
  "fastQuery",
  "matchRoot",
  "activityIds",
  "excludeActivityIds",
  "versionCodes",
  "excludeVersionCodes",
  "versionNames",
  "excludeVersionNames",
  "versionCode",
  "versionName",
  "actionCd",
  "actionDelay",
  "actionMaximum",
  "matchTime",
  "matchDelay",
  "resetMatch",
  "forcedTime",
  "order",
  "priorityTime",
  "priorityActionMaximum"
] as const;

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function deriveGroupIdentity(params: {
  readonly origin: "custom" | "upstream";
  readonly sourceId: string;
  readonly scope: "app" | "global";
  readonly appId?: string;
  readonly originalGroupAnchor: number;
  readonly enable: boolean;
}): string {
  const appPart = params.scope === "global" ? "*" : (params.appId ?? "*");
  return `${params.origin}::${params.sourceId}::${appPart}::g:${params.originalGroupAnchor}::e:${params.enable ? 1 : 0}`;
}

export function deriveStableGroupKey(identity: string, usedKeys: Set<number>): number {
  const hashHex = sha256Hex(identity);
  const first8 = hashHex.slice(0, 8);
  const rawU32 = Number.parseInt(first8, 16) >>> 0;
  let candidate = (rawU32 % INT32_MOD) + 1;
  while (usedKeys.has(candidate)) {
    candidate = (candidate % INT32_MOD) + 1;
  }
  usedKeys.add(candidate);
  return candidate;
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export interface CompiledCategoryUsage {
  readonly key: number;
  readonly name: string;
  readonly enable: true;
}

export interface CompiledArtifacts {
  readonly categories: readonly CompiledCategoryUsage[];
  readonly globalGroups: Array<Record<string, unknown> & { key: number; name: string }>;
  readonly apps: Array<{
    id: string;
    name?: string;
    groups: Array<Record<string, unknown> & { key: number; name: string }>;
  }>;
  readonly totalRules: number;
  readonly globalRulesCount: number;
  readonly appRulesCount: number;
  readonly customRulesCount: number;
  readonly contributingUpstreamSourceIds: ReadonlySet<string>;
  readonly warnings: readonly string[];
  readonly humanOverriddenSensitiveAppCount: number;
  readonly wildcardUnexpandedCount: number;
}

export function compileDeduplicatedGroups(params: {
  readonly deduplicated: readonly DeduplicatedSubgroup[];
  readonly pool: AuditPoolOutput;
  readonly subscribe: SubscribeConfig;
  readonly customAppIds: ReadonlySet<AppId>;
  readonly customAppNames: ReadonlyMap<AppId, string>;
}): CompiledArtifacts {
  const { deduplicated, pool, subscribe, customAppIds, customAppNames } = params;

  // Known packages for sensitive wildcard expansion
  const knownPackages = new Set<string>([
    ...subscribe.apps.allowlist,
    ...subscribe.apps.blocklist,
    ...Object.keys(subscribe.apps.perAppOverrides),
    ...customAppIds
  ]);
  for (const src of pool.sources) {
    for (const r of src.rules) {
      if (r.appId) knownPackages.add(r.appId);
    }
  }

  const usedGlobalKeys = new Set<number>();
  const usedAppKeysByAppId = new Map<string, Set<number>>();
  const globalGroups: Array<Record<string, unknown> & { key: number; name: string }> = [];
  const appsMap = new Map<
    string,
    {
      appName?: string;
      groups: Array<Record<string, unknown> & { key: number; name: string }>;
    }
  >();

  const usedCategories = new Map<number, string>();
  const contributingUpstreamSourceIds = new Set<string>();
  const warnings: string[] = [];
  let wildcardUnexpandedWarned = false;
  let wildcardUnexpandedCount = 0;
  let humanOverriddenSensitiveAppCount = 0;

  let totalRules = 0;
  let globalRulesCount = 0;
  let appRulesCount = 0;
  let customRulesCount = 0;

  for (const { subgroup: sg, rules } of deduplicated) {
    if (rules.length === 0) continue;

    // Step 6a: Stable 31-bit Int32 groupKey with per-scope collision probing
    let usedKeys: Set<number>;
    if (sg.scope === "global") {
      usedKeys = usedGlobalKeys;
    } else {
      const appId = sg.appId ?? "";
      let existing = usedAppKeysByAppId.get(appId);
      if (!existing) {
        existing = new Set<number>();
        usedAppKeysByAppId.set(appId, existing);
      }
      usedKeys = existing;
    }

    const identity = deriveGroupIdentity({
      origin: sg.origin,
      sourceId: sg.sourceId,
      scope: sg.scope,
      ...(sg.appId ? { appId: sg.appId } : {}),
      originalGroupAnchor: sg.originalGroupAnchor,
      enable: sg.enable
    });
    const groupKey = deriveStableGroupKey(identity, usedKeys);

    // Step 6b: Compact ruleKey 0..m-1 renumbering + reference rewriting
    const oldKeyToNewKey = new Map<number, number>();
    for (let idx = 0; idx < rules.length; idx += 1) {
      const r = rules[idx];
      if (!r) continue;
      if (r.ruleKey !== undefined) {
        if (oldKeyToNewKey.has(r.ruleKey)) {
          throw new FatalError(
            ErrorCode.ERR_BROKEN_GROUP_KEY_REF,
            ExitCode.SECURITY_OR_FUSE_ABORT,
            `Duplicate ruleKey ${r.ruleKey} inside compiled subgroup ${identity}`
          );
        }
        oldKeyToNewKey.set(r.ruleKey, idx);
      }
    }

    const newKeySet = new Set<number>(Array.from({ length: rules.length }, (_, i) => i));
    const compiledRules: Array<Record<string, unknown>> = [];

    for (let idx = 0; idx < rules.length; idx += 1) {
      const r = rules[idx];
      if (!r) continue;

      const body: Record<string, unknown> = structuredClone(
        r.normalizedRule as unknown as Record<string, unknown>
      );
      // Global-only properties belong on RawGlobalGroup, never leaked onto child rules
      delete body.matchAnyApp;
      delete body.matchLauncher;
      delete body.matchSystemApp;
      delete body.globalApps;

      if (r.preKeys && r.preKeys.length > 0) {
        const mappedPreKeys: number[] = [];
        for (const pk of r.preKeys) {
          const mapped = oldKeyToNewKey.get(pk);
          if (mapped === undefined || !newKeySet.has(mapped)) {
            throw new FatalError(
              ErrorCode.ERR_BROKEN_GROUP_KEY_REF,
              ExitCode.SECURITY_OR_FUSE_ABORT,
              `Broken preKeys reference ${pk} in compiled group ${identity}`
            );
          }
          mappedPreKeys.push(mapped);
        }
        body.preKeys = mappedPreKeys;
      }

      if (r.normalizedRule.actionCdKey !== undefined) {
        const mapped = oldKeyToNewKey.get(r.normalizedRule.actionCdKey);
        if (mapped === undefined || !newKeySet.has(mapped)) {
          throw new FatalError(
            ErrorCode.ERR_BROKEN_GROUP_KEY_REF,
            ExitCode.SECURITY_OR_FUSE_ABORT,
            `Broken actionCdKey reference ${r.normalizedRule.actionCdKey} in compiled group ${identity}`
          );
        }
        body.actionCdKey = mapped;
      }

      if (r.normalizedRule.actionMaximumKey !== undefined) {
        const mapped = oldKeyToNewKey.get(r.normalizedRule.actionMaximumKey);
        if (mapped === undefined || !newKeySet.has(mapped)) {
          throw new FatalError(
            ErrorCode.ERR_BROKEN_GROUP_KEY_REF,
            ExitCode.SECURITY_OR_FUSE_ABORT,
            `Broken actionMaximumKey reference ${r.normalizedRule.actionMaximumKey} in compiled group ${identity}`
          );
        }
        body.actionMaximumKey = mapped;
      }

      const ruleObj: Record<string, unknown> = {
        key: idx,
        ...(r.ruleName !== undefined ? { name: r.ruleName } : {}),
        ...(r.ruleDesc !== undefined ? { desc: r.ruleDesc } : {}),
        ...body
      };

      compiledRules.push(ruleObj);
    }

    // Step 6c: Strict all-non-undefined equal property hoisting
    const hoistedProps: Record<string, unknown> = {};
    for (const prop of HOISTABLE_RULE_KEYS) {
      const firstVal = compiledRules[0]?.[prop];
      if (firstVal === undefined) continue;
      let allDefinedAndEqual = true;
      const firstCanonical = canonicalJsonStringify(firstVal);
      for (let i = 1; i < compiledRules.length; i += 1) {
        const val = compiledRules[i]?.[prop];
        if (val === undefined || canonicalJsonStringify(val) !== firstCanonical) {
          allDefinedAndEqual = false;
          break;
        }
      }
      if (allDefinedAndEqual) {
        hoistedProps[prop] = structuredClone(firstVal);
        for (const cr of compiledRules) {
          delete cr[prop];
        }
      }
    }

    const groupName = sg.formattedGroupName ?? sg.groupName;
    if (sg.categoryKey !== undefined && sg.categoryName !== undefined) {
      usedCategories.set(sg.categoryKey, sg.categoryName);
    }

    totalRules += compiledRules.length;
    if (sg.origin === "custom") {
      customRulesCount += compiledRules.length;
    } else {
      contributingUpstreamSourceIds.add(sg.sourceId);
    }

    const groupObj: Record<string, unknown> & { key: number; name: string } = {
      key: groupKey,
      name: groupName,
      enable: sg.enable,
      ...(sg.groupDesc !== undefined ? { desc: sg.groupDesc } : {}),
      ...hoistedProps,
      rules: compiledRules
    };

    if (sg.scope === "global") {
      globalRulesCount += compiledRules.length;

      // Step 7: Global rule isolation & sensitivePackagesSnapshot injection
      const matchAnyApp = !rules.every((r) => r.normalizedRule.matchAnyApp === false);
      const groupAppsMap = new Map<string, Record<string, unknown>>();
      for (const r of rules) {
        for (const appEntry of r.normalizedRule.globalApps ?? []) {
          const pkgId = typeof appEntry.id === "string" ? appEntry.id : "";
          if (!pkgId) continue;
          knownPackages.add(pkgId);
          if (!groupAppsMap.has(pkgId)) {
            groupAppsMap.set(pkgId, structuredClone(appEntry));
          }
        }
      }

      if (sg.origin !== "custom") {
        groupObj.matchAnyApp = matchAnyApp;
        groupObj.matchSystemApp = false;
        groupObj.matchLauncher = false;

        if (matchAnyApp) {
          const isHumanOverridden = rules.some(
            (r) => r.decisionSource === "HUMAN_OVERRIDDEN_HARD_REJECT"
          );
          let groupOverriddenCount = 0;

          const applyExclusion = (pkg: string): void => {
            const existing = groupAppsMap.get(pkg);
            if (isHumanOverridden && existing && existing.enable !== false) {
              groupOverriddenCount += 1;
              humanOverriddenSensitiveAppCount += 1;
              return;
            }
            groupAppsMap.set(pkg, {
              ...(existing ?? {}),
              id: pkg,
              enable: false
            });
          };

          for (const pat of pool.sensitivePackagesSnapshot) {
            if (pat.includes("*")) {
              const re = wildcardToRegex(pat);
              const allKnown = new Set<string>([...knownPackages, ...groupAppsMap.keys()]);
              let expandedHere = 0;
              for (const pkg of allKnown) {
                if (re.test(pkg)) {
                  applyExclusion(pkg);
                  expandedHere += 1;
                }
              }
              wildcardUnexpandedCount += 1;
              if (!wildcardUnexpandedWarned) {
                wildcardUnexpandedWarned = true;
                warnings.push(
                  `${WarningCode.GLOBAL_SENSITIVE_WILDCARD_UNEXPANDED}: 检测到通配敏感包规则 (已展开 ${expandedHere} 个已知包名)，GKD 客户端全局规则 apps[] 仅支持精确包名匹配，建议改写为精确包名`
                );
              }
            } else {
              applyExclusion(pat);
            }
          }

          if (groupOverriddenCount > 0) {
            const safeGroup = sanitizeUntrustedField(groupName, 60);
            const safeSource = sanitizeUntrustedField(sg.sourceId, 40);
            warnings.push(
              `${WarningCode.HUMAN_OVERRIDDEN_SENSITIVE_GLOBAL_APP}: 组 [${safeGroup}] (${safeSource}) 保留人类特批敏感包配置 (${groupOverriddenCount} 项)`
            );
          }
        }
      } else {
        // custom/global/: respect user settings by default
        const firstRule = rules[0];
        if (firstRule?.normalizedRule.matchAnyApp !== undefined) {
          groupObj.matchAnyApp = firstRule.normalizedRule.matchAnyApp;
        }
        if (firstRule?.normalizedRule.matchSystemApp !== undefined) {
          groupObj.matchSystemApp = firstRule.normalizedRule.matchSystemApp;
        }
        if (firstRule?.normalizedRule.matchLauncher !== undefined) {
          groupObj.matchLauncher = firstRule.normalizedRule.matchLauncher;
        }
        if (subscribe.globalRules.applySensitiveExclusionsToCustom === true && matchAnyApp) {
          for (const pat of pool.sensitivePackagesSnapshot) {
            if (pat.includes("*")) {
              const re = wildcardToRegex(pat);
              const allKnown = new Set<string>([...knownPackages, ...groupAppsMap.keys()]);
              for (const pkg of allKnown) {
                if (re.test(pkg)) {
                  const existing = groupAppsMap.get(pkg);
                  groupAppsMap.set(pkg, { ...(existing ?? {}), id: pkg, enable: false });
                }
              }
              wildcardUnexpandedCount += 1;
              if (!wildcardUnexpandedWarned) {
                wildcardUnexpandedWarned = true;
                warnings.push(
                  `${WarningCode.GLOBAL_SENSITIVE_WILDCARD_UNEXPANDED}: 检测到通配敏感包规则，GKD 客户端全局规则 apps[] 仅支持精确包名匹配，建议改写为精确包名`
                );
              }
            } else {
              const existing = groupAppsMap.get(pat);
              groupAppsMap.set(pat, { ...(existing ?? {}), id: pat, enable: false });
            }
          }
        }
      }

      if (groupAppsMap.size > 0) {
        groupObj.apps = [...groupAppsMap.values()].sort((a, b) =>
          compareAscii(String(a.id), String(b.id))
        );
      }

      globalGroups.push(groupObj);
    } else if (sg.appId) {
      appRulesCount += compiledRules.length;
      let appEntry = appsMap.get(sg.appId);
      if (!appEntry) {
        const preferredName = customAppNames.get(sg.appId) ?? sg.appName;
        appEntry = {
          ...(preferredName ? { appName: preferredName } : {}),
          groups: []
        };
        appsMap.set(sg.appId, appEntry);
      } else if (!appEntry.appName && sg.appName) {
        appEntry.appName = sg.appName;
      }
      appEntry.groups.push(groupObj);
    }
  }

  const categories: CompiledCategoryUsage[] = [...usedCategories.entries()]
    .sort(([a], [b]) => {
      if (a === 99 && b !== 99) return 1;
      if (b === 99 && a !== 99) return -1;
      return a - b;
    })
    .map(([key, name]) => ({ key, name, enable: true as const }));

  const apps = [...appsMap.entries()]
    .sort(([a], [b]) => compareAscii(a, b))
    .map(([id, data]) => ({
      id,
      ...(data.appName ? { name: data.appName } : {}),
      groups: data.groups
    }));

  return {
    categories,
    globalGroups,
    apps,
    totalRules,
    globalRulesCount,
    appRulesCount,
    customRulesCount,
    contributingUpstreamSourceIds,
    warnings,
    humanOverriddenSensitiveAppCount,
    wildcardUnexpandedCount
  };
}
