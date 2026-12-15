import type { AppId, NormalizedRuleBody } from "../../contracts/index.js";

export type RuleOrigin = "custom" | "upstream";

export interface AggregateRuleItem {
  readonly origin: RuleOrigin;
  readonly sourceId: string;
  readonly tier: "pinned" | "seeds" | "discover" | "custom";
  readonly kind: "original" | "aggregator";
  readonly scope: "app" | "global";
  readonly appId?: AppId;
  readonly appName?: string;
  readonly originalGroupKey: number;
  readonly originalGroupAnchor: number;
  readonly groupOrderIndex: number;
  readonly groupName: string;
  readonly groupDesc?: string;
  readonly explicitCategoryKey?: number;
  readonly ruleIndex: number;
  readonly ruleKey?: number;
  readonly preKeys?: readonly number[];
  readonly ruleName?: string;
  readonly ruleDesc?: string;
  readonly enable: boolean;
  readonly normalizedRule: NormalizedRuleBody;
  readonly ruleFingerprint: string;
  readonly decisionSource:
    | "STATIC_AUTO"
    | "HUMAN_APPROVED"
    | "HUMAN_OVERRIDDEN_HARD_REJECT"
    | "CUSTOM";
}

export interface AtomicCluster {
  readonly rules: readonly AggregateRuleItem[];
  readonly enable: boolean;
}

export interface LogicalSubgroup {
  readonly origin: RuleOrigin;
  readonly sourceId: string;
  readonly tier: "pinned" | "seeds" | "discover" | "custom";
  readonly kind: "original" | "aggregator";
  readonly scope: "app" | "global";
  readonly appId?: AppId;
  readonly appName?: string;
  readonly originalGroupKey: number;
  readonly originalGroupAnchor: number;
  readonly groupOrderIndex: number;
  readonly groupName: string;
  readonly groupDesc?: string;
  readonly explicitCategoryKey?: number;
  readonly enable: boolean;
  readonly clusters: readonly AtomicCluster[];
  categoryKey?: number;
  categoryName?: string;
  formattedGroupName?: string;
}

export interface CustomLoadedGroup {
  readonly sourceId: string;
  readonly relPath: string;
  readonly scope: "app" | "global";
  readonly appId?: AppId;
  readonly appName?: string;
  readonly groupOrderIndex: number;
  readonly originalGroupKey: number;
  readonly originalGroupAnchor: number;
  readonly groupName: string;
  readonly groupDesc?: string;
  readonly explicitCategoryKey?: number;
  readonly rules: readonly AggregateRuleItem[];
}

export interface CustomAppData {
  readonly appId: AppId;
  readonly appName?: string;
  readonly replaceUpstream: boolean;
  readonly relPath: string;
  readonly groups: readonly CustomLoadedGroup[];
}

export interface CascadeDropRecord {
  readonly sourceId: string;
  readonly scope: "app" | "global";
  readonly appId?: string;
  readonly originalGroupKey: number;
  readonly groupName: string;
  readonly ruleFingerprint: string;
  readonly ruleKey?: number;
  readonly reason: "DIRECT_DROP" | "CASCADE_DROPPED" | "CASCADE_DROPPED_ORPHAN_PRECURSOR";
}
