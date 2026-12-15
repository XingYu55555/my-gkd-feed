import {
  type AppId,
  AppIdSchema,
  type CustomRuleFile,
  type CustomRuleStorePort,
  type CustomSelectorGuardPort,
  ErrorCode,
  ExitCode,
  FatalError,
  IsolatedError,
  type LoggerPort,
  SourceIdSchema
} from "../../../contracts/index.js";
import {
  evaluateHr01AndHr02,
  evaluateHr08,
  evaluateHr10,
  extractNormalizedSubscription,
  MAX_JSON_DEPTH,
  parseSafeJson5
} from "../../../domain/index.js";
import type { AggregateRuleItem, CustomAppData, CustomLoadedGroup } from "../types.js";

export interface LoadedCustomRules {
  readonly apps: ReadonlyMap<AppId, CustomAppData>;
  readonly globalGroups: readonly CustomLoadedGroup[];
}

function toArray<T>(val: T | readonly T[] | undefined): T[] {
  if (val === undefined) return [];
  return Array.isArray(val) ? [...val] : [val as T];
}

function hasRuleMatches(rawRule: unknown): boolean {
  if (typeof rawRule === "string") {
    return rawRule.trim().length > 0;
  }
  if (!rawRule || typeof rawRule !== "object") {
    return false;
  }
  const r = rawRule as Record<string, unknown>;
  const matches = toArray(r.matches as string | string[] | undefined).filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0
  );
  const anyMatches = toArray(r.anyMatches as string | string[] | undefined).filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0
  );
  return matches.length > 0 || anyMatches.length > 0;
}

function parseCustomJson5Object(file: CustomRuleFile): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseSafeJson5<unknown>(file.rawText, MAX_JSON_DEPTH);
  } catch (err) {
    if (err instanceof IsolatedError) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath}: ${err.message}`,
        err
      );
    }
    throw err;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FatalError(
      ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `${file.relPath}: custom rule file must be a JSON5 object`
    );
  }
  return parsed as Record<string, unknown>;
}

function validateAndNormalizeGroup(params: {
  readonly file: CustomRuleFile;
  readonly sourceId: string;
  readonly scope: "app" | "global";
  readonly appId?: AppId;
  readonly appName?: string;
  readonly rawGroup: unknown;
  readonly groupOrderIndex: number;
  readonly selectorGuard: CustomSelectorGuardPort;
  readonly logger: LoggerPort;
  readonly strictCustom: boolean;
}): CustomLoadedGroup {
  const { file, sourceId, scope, appId, appName, rawGroup, groupOrderIndex, selectorGuard } =
    params;

  if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) {
    throw new FatalError(
      ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `${file.relPath} group[${groupOrderIndex}]: group must be an object`
    );
  }

  const g = rawGroup as Record<string, unknown>;
  let anchor = groupOrderIndex;
  if (g.key !== undefined) {
    if (typeof g.key !== "number" || !Number.isSafeInteger(g.key)) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath} group[${groupOrderIndex}]: group.key must be a safe integer`
      );
    }
    anchor = g.key;
  }

  let explicitCategoryKey: number | undefined;
  if (g.categoryKey !== undefined) {
    if (typeof g.categoryKey !== "number" || !Number.isSafeInteger(g.categoryKey)) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath} group[${groupOrderIndex}]: categoryKey must be a safe integer`
      );
    }
    explicitCategoryKey = g.categoryKey;
  }

  const rawRules = toArray(g.rules as unknown);
  if (rawRules.length === 0) {
    throw new FatalError(
      ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `${file.relPath} group[${groupOrderIndex}] (key=${anchor}): group must contain at least one rule`
    );
  }

  for (let i = 0; i < rawRules.length; i += 1) {
    if (!hasRuleMatches(rawRules[i])) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath} group[${groupOrderIndex}] (key=${anchor}) rule[${i}]: missing non-empty matches or anyMatches`
      );
    }
  }

  const groupName =
    typeof g.name === "string" && g.name.trim().length > 0 ? g.name.trim() : `group_${anchor}`;

  const preparedGroup: Record<string, unknown> = {
    ...g,
    key: anchor,
    name: groupName
  };
  delete preparedGroup.categoryKey;

  const syntheticSub =
    scope === "app" && appId
      ? {
          id: 1,
          name: "custom",
          version: 1,
          apps: [
            {
              id: appId,
              ...(appName ? { name: appName } : {}),
              groups: [preparedGroup]
            }
          ]
        }
      : {
          id: 1,
          name: "custom-global",
          version: 1,
          globalGroups: [preparedGroup]
        };

  let normalized: ReturnType<typeof extractNormalizedSubscription>;
  try {
    normalized = extractNormalizedSubscription(syntheticSub, MAX_JSON_DEPTH);
  } catch (err) {
    throw new FatalError(
      ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `${file.relPath} group[${groupOrderIndex}] (key=${anchor}): ${err instanceof Error ? err.message : String(err)}`,
      err
    );
  }

  if (normalized.rules.length !== rawRules.length) {
    throw new FatalError(
      ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `${file.relPath} group[${groupOrderIndex}] (key=${anchor}): invalid rule definition`
    );
  }

  // Run crash guards: HR-01, HR-02, HR-08, HR-10 (no MR blocking!)
  const hr10Map = evaluateHr10(
    normalized.rules.map((r) => ({
      ruleIndex: r.ruleIndex,
      ...(r.ruleKey !== undefined ? { ruleKey: r.ruleKey } : {}),
      ...(r.preKeys !== undefined ? { preKeys: r.preKeys } : {}),
      ...(r.normalizedRule.actionCdKey !== undefined
        ? { actionCdKey: r.normalizedRule.actionCdKey }
        : {}),
      ...(r.normalizedRule.actionMaximumKey !== undefined
        ? { actionMaximumKey: r.normalizedRule.actionMaximumKey }
        : {})
    }))
  );

  const parserShim = {
    parse: (s: string) => selectorGuard.parseSelector(s),
    checkRegexSafety: (p: string, o?: { timeoutMs?: number; maxSteps?: number }) =>
      selectorGuard.checkRegexSafety(p, o)
  };

  for (const r of normalized.rules) {
    const hr0102 = evaluateHr01AndHr02(r.normalizedRule, parserShim);
    if (hr0102.violations.length > 0) {
      const first = hr0102.violations[0];
      if (first) {
        throw new FatalError(
          first.code,
          ExitCode.SECURITY_OR_FUSE_ABORT,
          `${file.relPath} group[${groupOrderIndex}] (key=${anchor}) rule[${r.ruleIndex}]: ${first.code} ${first.reason}`
        );
      }
    }
    const hr08 = evaluateHr08(r.normalizedRule);
    if (hr08.length > 0) {
      const first = hr08[0];
      if (first) {
        throw new FatalError(
          first.code,
          ExitCode.SECURITY_OR_FUSE_ABORT,
          `${file.relPath} group[${groupOrderIndex}] (key=${anchor}) rule[${r.ruleIndex}]: ${first.code} ${first.reason}`
        );
      }
    }
    const hr10 = hr10Map.get(r.ruleIndex);
    if (hr10 && hr10.length > 0) {
      const first = hr10[0];
      if (first) {
        throw new FatalError(
          first.code,
          ExitCode.SECURITY_OR_FUSE_ABORT,
          `${file.relPath} group[${groupOrderIndex}] (key=${anchor}) rule[${r.ruleIndex}]: ${first.code} ${first.reason}`
        );
      }
    }

    if (params.strictCustom) {
      if (
        scope === "app" &&
        (!r.normalizedRule.activityIds || r.normalizedRule.activityIds.length === 0)
      ) {
        params.logger.warn(
          `[strict-custom] ${file.relPath} group[${groupOrderIndex}] rule[${r.ruleIndex}] has no activityIds`
        );
      }
      if (r.normalizedRule.actionDelay !== undefined && r.normalizedRule.actionDelay > 1000) {
        params.logger.warn(
          `[strict-custom] ${file.relPath} group[${groupOrderIndex}] rule[${r.ruleIndex}] has large actionDelay=${r.normalizedRule.actionDelay}`
        );
      }
    }
  }

  const items: AggregateRuleItem[] = normalized.rules.map((r) => ({
    origin: "custom",
    sourceId,
    tier: "custom",
    kind: "original",
    scope,
    ...(appId ? { appId } : {}),
    ...(appName ? { appName } : {}),
    originalGroupKey: anchor,
    originalGroupAnchor: anchor,
    groupOrderIndex,
    groupName: r.groupName,
    ...(r.groupDesc !== undefined ? { groupDesc: r.groupDesc } : {}),
    ...(explicitCategoryKey !== undefined ? { explicitCategoryKey } : {}),
    ruleIndex: r.ruleIndex,
    ...(r.ruleKey !== undefined ? { ruleKey: r.ruleKey } : {}),
    ...(r.preKeys !== undefined ? { preKeys: r.preKeys } : {}),
    ...(r.ruleName !== undefined ? { ruleName: r.ruleName } : {}),
    ...(r.ruleDesc !== undefined ? { ruleDesc: r.ruleDesc } : {}),
    enable: r.enable,
    normalizedRule: r.normalizedRule,
    ruleFingerprint: r.ruleFingerprint,
    decisionSource: "CUSTOM"
  }));

  const firstRule = items[0];
  return {
    sourceId,
    relPath: file.relPath,
    scope,
    ...(appId ? { appId } : {}),
    ...(appName ? { appName } : {}),
    groupOrderIndex,
    originalGroupKey: anchor,
    originalGroupAnchor: anchor,
    groupName: firstRule?.groupName ?? groupName,
    ...(firstRule?.groupDesc !== undefined ? { groupDesc: firstRule.groupDesc } : {}),
    ...(explicitCategoryKey !== undefined ? { explicitCategoryKey } : {}),
    rules: items
  };
}

export async function loadCustomRules(params: {
  readonly customRuleStore: CustomRuleStorePort;
  readonly selectorGuard: CustomSelectorGuardPort;
  readonly logger: LoggerPort;
  readonly strictCustom?: boolean;
}): Promise<LoadedCustomRules> {
  const appFiles = await params.customRuleStore.listCustomAppFiles();
  const globalFiles = await params.customRuleStore.listCustomGlobalFiles();

  const apps = new Map<AppId, CustomAppData>();
  const seenAppBases = new Set<string>();

  const sortedAppFiles = [...appFiles].sort((a, b) =>
    a.baseName < b.baseName ? -1 : a.baseName > b.baseName ? 1 : 0
  );

  for (const file of sortedAppFiles) {
    if (seenAppBases.has(file.baseName)) {
      throw new FatalError(
        ErrorCode.ERR_DUPLICATE_CUSTOM_APP,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Duplicate custom app rule file for '${file.baseName}'`
      );
    }
    seenAppBases.add(file.baseName);

    const parsedId = AppIdSchema.safeParse(file.baseName);
    if (!parsedId.success) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_APPID_MISMATCH,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Invalid custom app filename '${file.relPath}': expected valid Android package name`
      );
    }
    const appId = parsedId.data;
    const obj = parseCustomJson5Object(file);

    if (obj.id !== undefined) {
      if (typeof obj.id !== "string" || obj.id.trim() !== appId) {
        throw new FatalError(
          ErrorCode.ERR_CUSTOM_APPID_MISMATCH,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          `${file.relPath}: declared id '${String(obj.id)}' does not match filename appId '${appId}'`
        );
      }
    }

    if (obj.replaceUpstream !== undefined && typeof obj.replaceUpstream !== "boolean") {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath}: replaceUpstream must be a boolean`
      );
    }
    const replaceUpstream = Boolean(obj.replaceUpstream);
    const appName =
      typeof obj.name === "string" && obj.name.trim().length > 0 ? obj.name.trim() : undefined;

    if (!Array.isArray(obj.groups) || obj.groups.length === 0) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath}: groups must be a non-empty array`
      );
    }

    const sourceId = SourceIdSchema.parse(`custom:${file.relPath}`);
    const groups: CustomLoadedGroup[] = [];
    for (let idx = 0; idx < obj.groups.length; idx += 1) {
      groups.push(
        validateAndNormalizeGroup({
          file,
          sourceId,
          scope: "app",
          appId,
          ...(appName ? { appName } : {}),
          rawGroup: obj.groups[idx],
          groupOrderIndex: idx,
          selectorGuard: params.selectorGuard,
          logger: params.logger,
          strictCustom: Boolean(params.strictCustom)
        })
      );
    }

    apps.set(appId, {
      appId,
      ...(appName ? { appName } : {}),
      replaceUpstream,
      relPath: file.relPath,
      groups
    });
  }

  const globalGroups: CustomLoadedGroup[] = [];
  const seenGlobalBases = new Set<string>();
  const sortedGlobalFiles = [...globalFiles].sort((a, b) =>
    a.baseName < b.baseName ? -1 : a.baseName > b.baseName ? 1 : 0
  );

  for (const file of sortedGlobalFiles) {
    if (seenGlobalBases.has(file.baseName)) {
      throw new FatalError(
        ErrorCode.ERR_DUPLICATE_CUSTOM_GLOBAL,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Duplicate custom global rule file for '${file.baseName}'`
      );
    }
    seenGlobalBases.add(file.baseName);

    const obj = parseCustomJson5Object(file);
    if (!Array.isArray(obj.groups) || obj.groups.length === 0) {
      throw new FatalError(
        ErrorCode.ERR_CUSTOM_VALIDATION_FAILED,
        ExitCode.SECURITY_OR_FUSE_ABORT,
        `${file.relPath}: global groups must be a non-empty array`
      );
    }

    const sourceId = SourceIdSchema.parse(`custom:${file.relPath}`);
    for (let idx = 0; idx < obj.groups.length; idx += 1) {
      globalGroups.push(
        validateAndNormalizeGroup({
          file,
          sourceId,
          scope: "global",
          rawGroup: obj.groups[idx],
          groupOrderIndex: idx,
          selectorGuard: params.selectorGuard,
          logger: params.logger,
          strictCustom: Boolean(params.strictCustom)
        })
      );
    }
  }

  return { apps, globalGroups };
}
