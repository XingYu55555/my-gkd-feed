import type { SafeRelPath, SanitizedText, Sha256Hex } from "../primitives.js";
import type {
  FeedMetaV1,
  GkdSubscriptionOutput,
  GkdSubscriptionVersion,
  PoolCatalogOutput
} from "../schemas/aggregate.js";
import type { AuditPoolOutput } from "../schemas/audit.js";
import type { DiscoverConfig, SubscribeConfig } from "../schemas/config.js";
import type { VerifiedSourcesOutput } from "../schemas/discover.js";
import type { RegexSafetyResult, SelectorParseOutcome } from "./audit.js";
import type {
  ClockPort,
  EnvPort,
  GitIdentityPort,
  InteractivePromptPort,
  LoggerPort
} from "./common.js";

export type { GitIdentityPort } from "./common.js";

export interface ReadonlyAuditPoolPort {
  loadAuditPool(): Promise<AuditPoolOutput>;
}

export interface ReadonlyVerifiedSourcesPort {
  loadVerifiedSourcesIfPresent(): Promise<VerifiedSourcesOutput | null>;
}

export interface CustomRuleFile {
  readonly relPath: SafeRelPath;
  readonly baseName: string;
  readonly ext: ".json5" | ".json";
  readonly rawText: string;
}

export interface CustomRuleStorePort {
  listCustomAppFiles(): Promise<CustomRuleFile[]>;
  listCustomGlobalFiles(): Promise<CustomRuleFile[]>;
}

export interface CustomSelectorGuardPort {
  parseSelector(selectorStr: string): SelectorParseOutcome;
  checkRegexSafety(
    pattern: string,
    options?: { timeoutMs?: number; maxSteps?: number }
  ): RegexSafetyResult;
}

export interface PreviousDistSnapshot {
  readonly prevVersion: number;
  readonly prevRuleCount: number;
  readonly prevDistContentHash: Sha256Hex;
  readonly prevId: number;
  readonly prevUpdateUrl?: string | undefined;
  readonly prevCheckUpdateUrl?: string | undefined;
  readonly prevDisplayDigest?: string | undefined;
  readonly prevAuditReportBody?: string | undefined;
}

export interface DistPublishStorePort {
  loadSubscribeConfig(): Promise<SubscribeConfig>;
  saveSubscribeConfig(config: SubscribeConfig): Promise<void>;
  loadSourcesConfigIfPresent(): Promise<DiscoverConfig | null>;
  readPreviousDist(): Promise<PreviousDistSnapshot | null>;
  writePoolCatalog(catalog: PoolCatalogOutput): Promise<void>;
  writeDistArtifacts(input: {
    subscription?: {
      gkdJson5: string;
      gkdData: GkdSubscriptionOutput;
      versionJson5: string;
      versionData: GkdSubscriptionVersion;
    };
    auditReportMarkdown?: SanitizedText;
    feedMeta?: FeedMetaV1;
    removeFeedMeta?: boolean;
  }): Promise<{
    wroteDist: boolean;
    wroteReport: boolean;
    wroteFeedMeta: boolean;
    removedFeedMeta: boolean;
  }>;
}

/**
 * Narrow ISP dependency bundle for Step 3 (`03_aggregate-distribute`).
 * Compile-time guarantee: ZERO network ports (100% offline).
 */
export interface AggregateDeps {
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly env: EnvPort;
  readonly gitIdentity: GitIdentityPort;
  readonly poolReader: ReadonlyAuditPoolPort;
  readonly verifiedSourcesReader: ReadonlyVerifiedSourcesPort;
  readonly customRuleStore: CustomRuleStorePort;
  readonly selectorGuard: CustomSelectorGuardPort;
  readonly distStore: DistPublishStorePort;
}

export interface CliDeps {
  readonly logger: LoggerPort;
  readonly prompt: InteractivePromptPort;
  readonly runDiscover: (options?: Record<string, unknown>) => Promise<void>;
  readonly runAudit: (options?: Record<string, unknown>) => Promise<void>;
  readonly runAggregate: (options?: Record<string, unknown>) => Promise<void>;
}
