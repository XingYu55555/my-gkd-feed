import { createHash } from "node:crypto";
import type {
  RawApp,
  RawAppGroup,
  RawGlobalApp,
  RawGlobalGroup,
  RawSubscription
} from "@gkd-kit/api";
import {
  type AppId,
  AppIdSchema,
  ErrorCode,
  type GkdSubscriptionOutput,
  IsolatedError,
  type NormalizedRuleBody,
  type RuleFingerprint,
  RuleFingerprintSchema,
  type Sha256Hex,
  Sha256HexSchema,
  type SlotKey,
  SlotKeySchema
} from "../contracts/index.js";
import { MAX_JSON_DEPTH, parseSafeJson5 } from "./json5-safe.js";

export type EffectiveAction =
  | "click"
  | "clickNode"
  | "clickCenter"
  | "back"
  | "longClick"
  | "longClickNode"
  | "longClickCenter"
  | "swipe"
  | "none";

export interface NormalizedRuleInstance {
  readonly scope: "app" | "global";
  readonly appId?: AppId;
  readonly appName?: string;
  readonly groupKey: number;
  readonly groupName: string;
  readonly groupDesc?: string;
  readonly ruleIndex: number;
  readonly ruleKey?: number;
  readonly preKeys?: readonly number[];
  readonly ruleName?: string;
  readonly ruleDesc?: string;
  readonly enable: boolean;
  readonly slotKey: SlotKey;
  readonly snapshotUrls: readonly string[];
  readonly normalizedRule: NormalizedRuleBody;
  readonly effectiveAction: EffectiveAction;
  readonly ruleFingerprint: RuleFingerprint;
}

export interface NormalizedSubscriptionSummary {
  readonly meta: {
    readonly id: number;
    readonly name: string;
    readonly version: number;
    readonly author?: string;
    readonly appCount: number;
    readonly globalGroupCount: number;
    readonly validRuleCount: number;
  };
  readonly rules: readonly NormalizedRuleInstance[];
  readonly appIds: readonly AppId[];
  readonly ruleFingerprints: readonly RuleFingerprint[];
  readonly globalFingerprints: readonly RuleFingerprint[];
  readonly contentHash: Sha256Hex;
  readonly metadataHash: Sha256Hex;
}

function toArray<T>(val: T | readonly T[] | undefined): T[] {
  if (val === undefined) return [];
  return Array.isArray(val) ? [...val] : [val as T];
}

function normalizeStringArray(val: string | readonly string[] | undefined): string[] | undefined {
  if (val === undefined) return undefined;
  const items = toArray(val).filter((s): s is string => typeof s === "string" && s.length > 0);
  return items;
}

function normalizeUniqueSortedStrings(
  val: string | readonly string[] | undefined,
  dotPrefixAppId?: string
): string[] | undefined {
  if (val === undefined) return undefined;
  const raw = toArray(val).filter((s): s is string => typeof s === "string" && s.length > 0);
  const mapped = dotPrefixAppId
    ? raw.map((item) => (item.startsWith(".") ? `${dotPrefixAppId}${item}` : item))
    : raw;
  return [...new Set(mapped)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeUniqueSortedNumbers(
  val: number | readonly number[] | undefined
): number[] | undefined {
  if (val === undefined) return undefined;
  const nums = toArray(val).filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  return [...new Set(nums)].sort((a, b) => a - b);
}

function normalizeIntegerMatcher(matcher: unknown): number | Record<string, unknown> | undefined {
  if (matcher === undefined) return undefined;
  if (typeof matcher === "number" && Number.isFinite(matcher)) return matcher;
  return normalizeMatcherObject(matcher);
}

function normalizeStringMatcher(matcher: unknown): string | Record<string, unknown> | undefined {
  if (matcher === undefined) return undefined;
  if (typeof matcher === "string") return matcher;
  return normalizeMatcherObject(matcher);
}

function normalizeMatcherObject(matcher: unknown): Record<string, unknown> | undefined {
  if (matcher === undefined || typeof matcher !== "object" || matcher === null) return undefined;
  const obj = matcher as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (obj.include !== undefined) {
    const arr = toArray(obj.include as unknown[]).filter(
      (v) => typeof v === "number" || typeof v === "string"
    );
    out.include = [...new Set(arr)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  if (obj.exclude !== undefined) {
    const arr = toArray(obj.exclude as unknown[]).filter(
      (v) => typeof v === "number" || typeof v === "string"
    );
    out.exclude = [...new Set(arr)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  if (typeof obj.minimum === "number") out.minimum = obj.minimum;
  if (typeof obj.maximum === "number") out.maximum = obj.maximum;
  if (typeof obj.pattern === "string") out.pattern = obj.pattern;
  return out;
}

function normalizeGlobalApps(
  apps: readonly RawGlobalApp[] | undefined
): Array<Record<string, unknown>> | undefined {
  if (apps === undefined) return undefined;
  const normalized: Array<Record<string, unknown>> = [];
  for (const app of apps) {
    if (!app || typeof app.id !== "string" || app.id.length === 0) continue;
    const entry: Record<string, unknown> = {
      id: app.id,
      enable: app.enable !== undefined ? Boolean(app.enable) : true
    };
    const actIds = normalizeUniqueSortedStrings(app.activityIds);
    if (actIds !== undefined) entry.activityIds = actIds;
    const exActIds = normalizeUniqueSortedStrings(app.excludeActivityIds);
    if (exActIds !== undefined) entry.excludeActivityIds = exActIds;
    const vCodes = normalizeUniqueSortedNumbers(app.versionCodes);
    if (vCodes !== undefined) entry.versionCodes = vCodes;
    const exVCodes = normalizeUniqueSortedNumbers(app.excludeVersionCodes);
    if (exVCodes !== undefined) entry.excludeVersionCodes = exVCodes;
    const vNames = normalizeUniqueSortedStrings(app.versionNames);
    if (vNames !== undefined) entry.versionNames = vNames;
    const exVNames = normalizeUniqueSortedStrings(app.excludeVersionNames);
    if (exVNames !== undefined) entry.excludeVersionNames = exVNames;
    const vc = normalizeIntegerMatcher(app.versionCode);
    if (vc !== undefined) entry.versionCode = vc;
    const vn = normalizeStringMatcher(app.versionName);
    if (vn !== undefined) entry.versionName = vn;
    normalized.push(entry);
  }
  return normalized.sort((a, b) => {
    const idA = String(a.id);
    const idB = String(b.id);
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

export function computeEffectiveAction(rule: NormalizedRuleBody): EffectiveAction {
  if (rule.action !== undefined) {
    return rule.action as EffectiveAction;
  }
  if (rule.position !== undefined) {
    return "clickCenter";
  }
  if (rule.swipeArg !== undefined) {
    return "swipe";
  }
  return "click";
}

export function canonicalJsonStringify(value: unknown, maxDepth: number = MAX_JSON_DEPTH): string {
  function serialize(val: unknown, depth: number): string {
    if (depth > maxDepth) {
      throw new IsolatedError(
        ErrorCode.ERR_MAX_DEPTH_EXCEEDED,
        `Canonical JSON depth ${depth} exceeds ${maxDepth}`
      );
    }
    if (val === null) return "null";
    if (typeof val === "boolean" || typeof val === "number") {
      return JSON.stringify(val);
    }
    if (typeof val === "string") {
      return JSON.stringify(val);
    }
    if (Array.isArray(val)) {
      const items = val.map((item) => (item === undefined ? "null" : serialize(item, depth + 1)));
      return `[${items.join(",")}]`;
    }
    if (typeof val === "object") {
      const obj = val as Record<string, unknown>;
      const keys = Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: string[] = [];
      for (const k of keys) {
        parts.push(`${JSON.stringify(k)}:${serialize(obj[k], depth + 1)}`);
      }
      return `{${parts.join(",")}}`;
    }
    return "null";
  }

  return serialize(value, 1);
}

export function sha256Hex(input: string | Uint8Array): Sha256Hex {
  const hex = createHash("sha256").update(input).digest("hex");
  return Sha256HexSchema.parse(hex);
}

export function computeSlotKey(params: {
  scope: "app" | "global";
  appId?: string;
  groupKey: number;
  ruleKey?: number;
  ruleIndex: number;
}): SlotKey {
  const scopePart = params.scope;
  const appPart = params.scope === "global" ? "*" : (params.appId ?? "*");
  const suffix = params.ruleKey !== undefined ? `key:${params.ruleKey}` : `idx:${params.ruleIndex}`;
  return SlotKeySchema.parse(`${scopePart}::${appPart}::g:${params.groupKey}::${suffix}`);
}

interface InheritedRuleDraft {
  readonly scope: "app" | "global";
  readonly appId?: AppId;
  readonly appName?: string;
  readonly groupKey: number;
  readonly groupName: string;
  readonly groupDesc?: string;
  readonly ruleIndex: number;
  readonly ruleKey?: number;
  readonly preKeys?: readonly number[];
  readonly ruleName?: string;
  readonly ruleDesc?: string;
  readonly enable: boolean;
  readonly snapshotUrls: readonly string[];
  readonly normalizedRule: NormalizedRuleBody;
  readonly canonicalBase: Record<string, unknown>;
}

function pickInherited<T>(ruleVal: T | undefined, groupVal: T | undefined): T | undefined {
  return ruleVal !== undefined ? ruleVal : groupVal;
}

function buildRuleDraft(
  scope: "app" | "global",
  group: RawAppGroup | RawGlobalGroup,
  rawItem: unknown,
  ruleIndex: number,
  appMeta?: { appId: AppId; appName?: string }
): InheritedRuleDraft | null {
  const ruleObj: Record<string, unknown> =
    typeof rawItem === "string"
      ? { matches: [rawItem] }
      : rawItem && typeof rawItem === "object"
        ? (rawItem as Record<string, unknown>)
        : {};

  const matches = normalizeStringArray(ruleObj.matches as string | string[] | undefined);
  const anyMatches = normalizeStringArray(ruleObj.anyMatches as string | string[] | undefined);
  const excludeMatches = normalizeStringArray(
    ruleObj.excludeMatches as string | string[] | undefined
  );

  if (
    (matches === undefined || matches.length === 0) &&
    (anyMatches === undefined || anyMatches.length === 0)
  ) {
    return null;
  }

  const g = group as unknown as Record<string, unknown>;

  const enable =
    ruleObj.enable !== undefined
      ? Boolean(ruleObj.enable)
      : g.enable !== undefined
        ? Boolean(g.enable)
        : true;

  const dotPrefix = scope === "app" ? appMeta?.appId : undefined;

  const action = pickInherited(
    typeof ruleObj.action === "string" ? ruleObj.action : undefined,
    typeof g.action === "string" ? g.action : undefined
  );
  const position = pickInherited(
    ruleObj.position as NormalizedRuleBody["position"] | undefined,
    g.position as NormalizedRuleBody["position"] | undefined
  );
  const swipeArg = pickInherited(
    ruleObj.swipeArg as NormalizedRuleBody["swipeArg"] | undefined,
    g.swipeArg as NormalizedRuleBody["swipeArg"] | undefined
  );
  const fastQuery = pickInherited(
    typeof ruleObj.fastQuery === "boolean" ? ruleObj.fastQuery : undefined,
    typeof g.fastQuery === "boolean" ? g.fastQuery : undefined
  );
  const matchRoot = pickInherited(
    typeof ruleObj.matchRoot === "boolean" ? ruleObj.matchRoot : undefined,
    typeof g.matchRoot === "boolean" ? g.matchRoot : undefined
  );
  const activityIds = normalizeUniqueSortedStrings(
    pickInherited(
      ruleObj.activityIds as string | string[] | undefined,
      g.activityIds as string | string[] | undefined
    ),
    dotPrefix
  );
  const excludeActivityIds = normalizeUniqueSortedStrings(
    pickInherited(
      ruleObj.excludeActivityIds as string | string[] | undefined,
      g.excludeActivityIds as string | string[] | undefined
    ),
    dotPrefix
  );
  const versionCodes = normalizeUniqueSortedNumbers(
    pickInherited(
      ruleObj.versionCodes as number | number[] | undefined,
      g.versionCodes as number | number[] | undefined
    )
  );
  const excludeVersionCodes = normalizeUniqueSortedNumbers(
    pickInherited(
      ruleObj.excludeVersionCodes as number | number[] | undefined,
      g.excludeVersionCodes as number | number[] | undefined
    )
  );
  const versionNames = normalizeUniqueSortedStrings(
    pickInherited(
      ruleObj.versionNames as string | string[] | undefined,
      g.versionNames as string | string[] | undefined
    )
  );
  const excludeVersionNames = normalizeUniqueSortedStrings(
    pickInherited(
      ruleObj.excludeVersionNames as string | string[] | undefined,
      g.excludeVersionNames as string | string[] | undefined
    )
  );
  const versionCode = normalizeIntegerMatcher(pickInherited(ruleObj.versionCode, g.versionCode));
  const versionName = normalizeStringMatcher(pickInherited(ruleObj.versionName, g.versionName));

  const actionCd = pickInherited(
    typeof ruleObj.actionCd === "number" ? ruleObj.actionCd : undefined,
    typeof g.actionCd === "number" ? g.actionCd : undefined
  );
  const actionCdKey = pickInherited(
    typeof ruleObj.actionCdKey === "number" ? ruleObj.actionCdKey : undefined,
    typeof g.actionCdKey === "number" ? g.actionCdKey : undefined
  );
  const actionDelay = pickInherited(
    typeof ruleObj.actionDelay === "number" ? ruleObj.actionDelay : undefined,
    typeof g.actionDelay === "number" ? g.actionDelay : undefined
  );
  const actionMaximum = pickInherited(
    typeof ruleObj.actionMaximum === "number" ? ruleObj.actionMaximum : undefined,
    typeof g.actionMaximum === "number" ? g.actionMaximum : undefined
  );
  const actionMaximumKey = pickInherited(
    typeof ruleObj.actionMaximumKey === "number" ? ruleObj.actionMaximumKey : undefined,
    typeof g.actionMaximumKey === "number" ? g.actionMaximumKey : undefined
  );
  const matchTime = pickInherited(
    typeof ruleObj.matchTime === "number" ? ruleObj.matchTime : undefined,
    typeof g.matchTime === "number" ? g.matchTime : undefined
  );
  const matchDelay = pickInherited(
    typeof ruleObj.matchDelay === "number" ? ruleObj.matchDelay : undefined,
    typeof g.matchDelay === "number" ? g.matchDelay : undefined
  );
  const resetMatch = pickInherited(
    typeof ruleObj.resetMatch === "string" ? ruleObj.resetMatch : undefined,
    typeof g.resetMatch === "string" ? g.resetMatch : undefined
  );
  const forcedTime = pickInherited(
    typeof ruleObj.forcedTime === "number" ? ruleObj.forcedTime : undefined,
    typeof g.forcedTime === "number" ? g.forcedTime : undefined
  );
  const order = pickInherited(
    typeof ruleObj.order === "number" ? ruleObj.order : undefined,
    typeof g.order === "number" ? g.order : undefined
  );
  const priorityTime = pickInherited(
    typeof ruleObj.priorityTime === "number" ? ruleObj.priorityTime : undefined,
    typeof g.priorityTime === "number" ? g.priorityTime : undefined
  );
  const priorityActionMaximum = pickInherited(
    typeof ruleObj.priorityActionMaximum === "number" ? ruleObj.priorityActionMaximum : undefined,
    typeof g.priorityActionMaximum === "number" ? g.priorityActionMaximum : undefined
  );

  // Global-only properties
  const matchAnyApp =
    scope === "global"
      ? (pickInherited(
          typeof ruleObj.matchAnyApp === "boolean" ? ruleObj.matchAnyApp : undefined,
          typeof g.matchAnyApp === "boolean" ? g.matchAnyApp : undefined
        ) ?? true)
      : undefined;
  const matchLauncher =
    scope === "global"
      ? (pickInherited(
          typeof ruleObj.matchLauncher === "boolean" ? ruleObj.matchLauncher : undefined,
          typeof g.matchLauncher === "boolean" ? g.matchLauncher : undefined
        ) ?? false)
      : undefined;
  const matchSystemApp =
    scope === "global"
      ? (pickInherited(
          typeof ruleObj.matchSystemApp === "boolean" ? ruleObj.matchSystemApp : undefined,
          typeof g.matchSystemApp === "boolean" ? g.matchSystemApp : undefined
        ) ?? false)
      : undefined;
  const globalApps =
    scope === "global"
      ? normalizeGlobalApps(
          pickInherited(
            Array.isArray(ruleObj.apps) ? (ruleObj.apps as RawGlobalApp[]) : undefined,
            Array.isArray(g.apps) ? (g.apps as RawGlobalApp[]) : undefined
          )
        )
      : undefined;

  const normalizedRule: NormalizedRuleBody = {};
  if (matches !== undefined && matches.length > 0) normalizedRule.matches = matches;
  if (anyMatches !== undefined && anyMatches.length > 0) normalizedRule.anyMatches = anyMatches;
  if (excludeMatches !== undefined && excludeMatches.length > 0) {
    normalizedRule.excludeMatches = excludeMatches;
  }
  // CRITICAL: strictly omit undefined action (never backfill effectiveAction into normalizedRule)
  if (action !== undefined) normalizedRule.action = action;
  if (position !== undefined) normalizedRule.position = position;
  if (swipeArg !== undefined) normalizedRule.swipeArg = swipeArg;
  if (fastQuery !== undefined) normalizedRule.fastQuery = fastQuery;
  if (matchRoot !== undefined) normalizedRule.matchRoot = matchRoot;
  if (activityIds !== undefined) normalizedRule.activityIds = activityIds;
  if (excludeActivityIds !== undefined) normalizedRule.excludeActivityIds = excludeActivityIds;
  if (versionCodes !== undefined) normalizedRule.versionCodes = versionCodes;
  if (excludeVersionCodes !== undefined) normalizedRule.excludeVersionCodes = excludeVersionCodes;
  if (versionNames !== undefined) normalizedRule.versionNames = versionNames;
  if (excludeVersionNames !== undefined) normalizedRule.excludeVersionNames = excludeVersionNames;
  if (versionCode !== undefined) normalizedRule.versionCode = versionCode;
  if (versionName !== undefined) normalizedRule.versionName = versionName;
  if (actionCd !== undefined) normalizedRule.actionCd = actionCd;
  if (actionCdKey !== undefined) normalizedRule.actionCdKey = actionCdKey;
  if (actionDelay !== undefined) normalizedRule.actionDelay = actionDelay;
  if (actionMaximum !== undefined) normalizedRule.actionMaximum = actionMaximum;
  if (actionMaximumKey !== undefined) normalizedRule.actionMaximumKey = actionMaximumKey;
  if (matchTime !== undefined) normalizedRule.matchTime = matchTime;
  if (matchDelay !== undefined) normalizedRule.matchDelay = matchDelay;
  if (resetMatch !== undefined) normalizedRule.resetMatch = resetMatch;
  if (forcedTime !== undefined) normalizedRule.forcedTime = forcedTime;
  if (order !== undefined) normalizedRule.order = order;
  if (priorityTime !== undefined) normalizedRule.priorityTime = priorityTime;
  if (priorityActionMaximum !== undefined) {
    normalizedRule.priorityActionMaximum = priorityActionMaximum;
  }
  if (matchAnyApp !== undefined) normalizedRule.matchAnyApp = matchAnyApp;
  if (matchLauncher !== undefined) normalizedRule.matchLauncher = matchLauncher;
  if (matchSystemApp !== undefined) normalizedRule.matchSystemApp = matchSystemApp;
  if (globalApps !== undefined) normalizedRule.globalApps = globalApps;

  const canonicalBase: Record<string, unknown> = {
    scope,
    enable,
    ...normalizedRule
  };
  if (scope === "app" && appMeta) {
    canonicalBase.appId = appMeta.appId;
  }

  const ruleKey =
    typeof ruleObj.key === "number" && Number.isSafeInteger(ruleObj.key) ? ruleObj.key : undefined;
  const preKeysRaw = toArray(ruleObj.preKeys as number | number[] | undefined).filter(
    (k): k is number => typeof k === "number" && Number.isSafeInteger(k)
  );
  const preKeys = preKeysRaw.length > 0 ? preKeysRaw : undefined;

  const snapshotUrls = [
    ...toArray(g.snapshotUrls as string | string[] | undefined),
    ...toArray(ruleObj.snapshotUrls as string | string[] | undefined)
  ].filter((s): s is string => typeof s === "string" && s.length > 0);

  return {
    scope,
    ...(appMeta
      ? { appId: appMeta.appId, ...(appMeta.appName ? { appName: appMeta.appName } : {}) }
      : {}),
    groupKey: Number.isSafeInteger(group.key) ? group.key : 0,
    groupName: typeof group.name === "string" ? group.name : `group_${group.key}`,
    ...(typeof group.desc === "string" ? { groupDesc: group.desc } : {}),
    ruleIndex,
    ...(ruleKey !== undefined ? { ruleKey } : {}),
    ...(preKeys !== undefined ? { preKeys } : {}),
    ...(typeof ruleObj.name === "string" ? { ruleName: ruleObj.name } : {}),
    ...(typeof ruleObj.desc === "string" ? { ruleDesc: ruleObj.desc } : {}),
    enable,
    snapshotUrls,
    normalizedRule,
    canonicalBase
  };
}

function finalizeGroupFingerprints(
  drafts: readonly InheritedRuleDraft[]
): NormalizedRuleInstance[] {
  const byKey = new Map<number, InheritedRuleDraft>();
  for (const d of drafts) {
    if (d.ruleKey !== undefined && !byKey.has(d.ruleKey)) {
      byKey.set(d.ruleKey, d);
    }
  }

  const memo = new Map<number, string>();

  function resolveKeyDigest(key: number, stack: number[]): string {
    const stackIdx = stack.indexOf(key);
    if (stackIdx !== -1) {
      const cycleKeys = stack.slice(stackIdx).sort((a, b) => a - b);
      return `CYCLE:${cycleKeys.join(",")}`;
    }
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const target = byKey.get(key);
    if (!target) {
      return `MISSING:${key}`;
    }

    const payload: Record<string, unknown> = { ...target.canonicalBase };
    if (target.preKeys && target.preKeys.length > 0) {
      const nextStack = [...stack, key];
      const deps = target.preKeys.map((pk) => resolveKeyDigest(pk, nextStack)).sort();
      payload.preKeyDeps = deps;
    }

    const digest = sha256Hex(canonicalJsonStringify(payload));
    memo.set(key, digest);
    return digest;
  }

  const out: NormalizedRuleInstance[] = [];
  for (const d of drafts) {
    let fingerprintHex: string;
    if (d.preKeys && d.preKeys.length > 0) {
      const stack = d.ruleKey !== undefined ? [d.ruleKey] : [];
      const deps = d.preKeys.map((pk) => resolveKeyDigest(pk, stack)).sort();
      const payload: Record<string, unknown> = { ...d.canonicalBase, preKeyDeps: deps };
      fingerprintHex = sha256Hex(canonicalJsonStringify(payload));
    } else {
      fingerprintHex = sha256Hex(canonicalJsonStringify(d.canonicalBase));
    }

    const ruleFingerprint = RuleFingerprintSchema.parse(fingerprintHex);
    const slotKey = computeSlotKey({
      scope: d.scope,
      ...(d.appId ? { appId: d.appId } : {}),
      groupKey: d.groupKey,
      ...(d.ruleKey !== undefined ? { ruleKey: d.ruleKey } : {}),
      ruleIndex: d.ruleIndex
    });

    out.push({
      scope: d.scope,
      ...(d.appId ? { appId: d.appId } : {}),
      ...(d.appName ? { appName: d.appName } : {}),
      groupKey: d.groupKey,
      groupName: d.groupName,
      ...(d.groupDesc !== undefined ? { groupDesc: d.groupDesc } : {}),
      ruleIndex: d.ruleIndex,
      ...(d.ruleKey !== undefined ? { ruleKey: d.ruleKey } : {}),
      ...(d.preKeys !== undefined ? { preKeys: d.preKeys } : {}),
      ...(d.ruleName !== undefined ? { ruleName: d.ruleName } : {}),
      ...(d.ruleDesc !== undefined ? { ruleDesc: d.ruleDesc } : {}),
      enable: d.enable,
      slotKey,
      snapshotUrls: d.snapshotUrls,
      normalizedRule: d.normalizedRule,
      effectiveAction: computeEffectiveAction(d.normalizedRule),
      ruleFingerprint
    });
  }
  return out;
}

export function computeContentHash(
  rules: readonly Pick<NormalizedRuleInstance, "ruleFingerprint">[]
): Sha256Hex {
  const unique = [...new Set(rules.map((r) => r.ruleFingerprint))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return sha256Hex(unique.join("\n"));
}

export function computeMetadataHash(
  meta: { readonly name: string; readonly author?: string },
  rules: readonly Pick<NormalizedRuleInstance, "ruleFingerprint" | "snapshotUrls">[]
): Sha256Hex {
  const snapshotsMap: Record<string, string[]> = {};
  for (const r of rules) {
    if (r.snapshotUrls.length > 0) {
      const existing = snapshotsMap[r.ruleFingerprint] ?? [];
      snapshotsMap[r.ruleFingerprint] = [...new Set([...existing, ...r.snapshotUrls])].sort();
    }
  }
  return sha256Hex(
    canonicalJsonStringify({
      name: meta.name,
      author: meta.author,
      snapshots: snapshotsMap
    })
  );
}

export function extractNormalizedSubscription(
  rawTextOrObj: string | unknown,
  maxJsonDepth: number = MAX_JSON_DEPTH
): NormalizedSubscriptionSummary {
  const raw =
    typeof rawTextOrObj === "string"
      ? parseSafeJson5<RawSubscription>(rawTextOrObj, maxDepthOrDefault(maxJsonDepth))
      : (rawTextOrObj as RawSubscription);

  if (!raw || typeof raw !== "object") {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
      "Subscription payload is not an object"
    );
  }
  if (!Number.isSafeInteger(raw.id)) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
      "Subscription id must be a safe integer"
    );
  }
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
      "Subscription name must be a non-empty string"
    );
  }
  if (typeof raw.version !== "number" || !Number.isFinite(raw.version)) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
      "Subscription version must be a finite number"
    );
  }
  if (raw.apps !== undefined && !Array.isArray(raw.apps)) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
      "Subscription apps must be an array"
    );
  }
  if (raw.globalGroups !== undefined && !Array.isArray(raw.globalGroups)) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
      "Subscription globalGroups must be an array"
    );
  }

  const allRules: NormalizedRuleInstance[] = [];
  const appIdSet = new Set<AppId>();
  const globalFpSet = new Set<RuleFingerprint>();

  for (const group of raw.globalGroups ?? []) {
    if (!group || typeof group !== "object") continue;
    const rawRules = toArray((group as RawGlobalGroup).rules as unknown);
    const drafts: InheritedRuleDraft[] = [];
    for (let idx = 0; idx < rawRules.length; idx += 1) {
      const draft = buildRuleDraft("global", group, rawRules[idx], idx);
      if (draft) drafts.push(draft);
    }
    const finalized = finalizeGroupFingerprints(drafts);
    for (const r of finalized) {
      allRules.push(r);
      globalFpSet.add(r.ruleFingerprint);
    }
  }

  for (const app of raw.apps ?? []) {
    if (!app || typeof app !== "object") continue;
    const typedApp = app as RawApp;
    const appIdParsed = AppIdSchema.safeParse(typedApp.id);
    if (!appIdParsed.success) continue;
    const appId = appIdParsed.data;
    const appName = typeof typedApp.name === "string" ? typedApp.name : undefined;

    for (const group of typedApp.groups ?? []) {
      if (!group || typeof group !== "object") continue;
      const rawRules = toArray((group as RawAppGroup).rules as unknown);
      const drafts: InheritedRuleDraft[] = [];
      for (let idx = 0; idx < rawRules.length; idx += 1) {
        const draft = buildRuleDraft("app", group, rawRules[idx], idx, {
          appId,
          ...(appName !== undefined ? { appName } : {})
        });
        if (draft) drafts.push(draft);
      }
      const finalized = finalizeGroupFingerprints(drafts);
      if (finalized.length > 0) {
        appIdSet.add(appId);
        allRules.push(...finalized);
      }
    }
  }

  if (allRules.length === 0) {
    throw new IsolatedError(
      ErrorCode.ERR_ZERO_RULES,
      "Subscription contains zero valid matching rules"
    );
  }

  const appIds = [...appIdSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ruleFingerprints = [...new Set(allRules.map((r) => r.ruleFingerprint))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  const globalFingerprints = [...globalFpSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const contentHash = computeContentHash(allRules);
  const metadataHash = computeMetadataHash(
    { name: raw.name, ...(typeof raw.author === "string" ? { author: raw.author } : {}) },
    allRules
  );

  return {
    meta: {
      id: raw.id,
      name: raw.name,
      version: raw.version,
      ...(typeof raw.author === "string" ? { author: raw.author } : {}),
      appCount: (raw.apps ?? []).length,
      globalGroupCount: (raw.globalGroups ?? []).length,
      validRuleCount: allRules.length
    },
    rules: allRules,
    appIds,
    ruleFingerprints,
    globalFingerprints,
    contentHash,
    metadataHash
  };
}

export function computeDisplayDigest(gkdObj: GkdSubscriptionOutput): Sha256Hex {
  const globalMeta = (gkdObj.globalGroups ?? []).map((g) => {
    const gr = g as Record<string, unknown>;
    const rules = Array.isArray(gr.rules)
      ? (gr.rules as Array<Record<string, unknown>>).map((r) => ({
          name: r.name,
          desc: r.desc
        }))
      : [];
    return {
      key: g.key,
      name: g.name,
      desc: gr.desc,
      rules
    };
  });

  const appsMeta = (gkdObj.apps ?? []).map((a) => {
    const appRec = a as Record<string, unknown>;
    return {
      id: a.id,
      name: appRec.name,
      groups: a.groups.map((g) => {
        const gr = g as Record<string, unknown>;
        const rules = Array.isArray(gr.rules)
          ? (gr.rules as Array<Record<string, unknown>>).map((r) => ({
              name: r.name,
              desc: r.desc
            }))
          : [];
        return {
          key: g.key,
          name: g.name,
          desc: gr.desc,
          rules
        };
      })
    };
  });

  return sha256Hex(
    canonicalJsonStringify({
      name: gkdObj.name,
      author: gkdObj.author,
      supportUri: gkdObj.supportUri,
      categories: gkdObj.categories,
      globalGroups: globalMeta,
      apps: appsMeta
    })
  );
}

function maxDepthOrDefault(maxJsonDepth: number): number {
  return Number.isSafeInteger(maxJsonDepth) && maxJsonDepth > 0 ? maxJsonDepth : MAX_JSON_DEPTH;
}
