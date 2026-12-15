import { GkdSelectorParserAdapter } from "../../src/adapters/gkd-selector/index.js";
import {
  type AdvisoryCache,
  type AuditDecisionsConfig,
  AuditDecisionsConfigSchema,
  type AuditDeps,
  type AuditLedger,
  type AuditLedgerStorePort,
  type AuditPolicyConfig,
  AuditPolicyConfigSchema,
  type AuditPoolOutput,
  type AuditReport,
  type ClockPort,
  type EntropyPort,
  ErrorCode,
  type ExitCode,
  FatalError,
  IsolatedError,
  type LoggerPort,
  type PendingReviewOutput,
  type ReadonlyBlobStorePort,
  type SafeRelPath,
  SafeRelPathSchema,
  type SanitizedText,
  type VerifiedSource,
  type VerifiedSourcesOutput
} from "../../src/contracts/index.js";
import { extractNormalizedSubscription, sha256Hex } from "../../src/domain/index.js";

export function makeDefaultTestPolicy(
  overrides: Partial<AuditPolicyConfig> = {}
): AuditPolicyConfig {
  const base: AuditPolicyConfig = {
    schemaVersion: 1,
    keywordsVersion: 1,
    sensitivePackages: [],
    extraSystemPackages: [],
    requireSnapshotForDiscover: false,
    limits: {
      maxSelectorLength: 2048,
      maxAstSegments: 24,
      maxSelectorsPerRule: 32,
      maxRegexLength: 512,
      maxGlobalMatchTimeMs: 15000,
      maxPackItems: 15,
      maxPackBytes: 32768
    },
    snapshots: {
      verifySnapshots: false,
      trustedDomains: ["i.gkd.li"],
      maxSnapshotsPerRun: 30,
      maxSnapshotsPerRule: 2,
      maxDownloadBytes: 10 * 1024 * 1024,
      maxUnzippedBytes: 20 * 1024 * 1024,
      maxCompressionRatio: 100,
      matchTimeoutMs: 500
    },
    aiSuggest: {
      enabled: false,
      maxBatchSize: 10,
      maxCallsPerRun: 20,
      timeoutMs: 30000,
      providers: []
    }
  };
  return AuditPolicyConfigSchema.parse({ ...base, ...overrides });
}

export class InMemoryAuditHarness {
  nowDate = new Date("2026-12-12T12:00:00.000Z");
  policy: AuditPolicyConfig = makeDefaultTestPolicy();
  decisions: AuditDecisionsConfig = { schemaVersion: 1, decisions: {} };
  verifiedSources: VerifiedSourcesOutput = {
    schemaVersion: 1,
    generatedAt: "2026-12-12T12:00:00.000Z",
    discoverMode: "auto",
    partialRun: false,
    warnings: [],
    stats: {
      totalProbed: 0,
      verifiedCount: 0,
      changedSinceLastDiscoverCount: 0,
      degradedCachedCount: 0,
      redundantSkippedCount: 0,
      deadCount: 0,
      pendingApprovalCount: 0
    },
    sources: []
  };
  pool: AuditPoolOutput | null = null;
  ledger: AuditLedger | null = null;
  advisoryCache: AdvisoryCache | null = null;
  pendingReview: PendingReviewOutput | null = null;
  report: AuditReport | null = null;
  reviewPacks = new Map<string, string>();
  blobs = new Map<string, Uint8Array>();
  snapshotFiles = new Map<string, { mtimeMs: number }>();

  readonly clock: ClockPort = {
    now: () => this.nowDate,
    nowIso: () => this.nowDate.toISOString()
  };

  readonly entropy: EntropyPort = {
    randomHex: (byteLength) => "a1".repeat(byteLength).slice(0, byteLength * 2)
  };

  readonly logger: LoggerPort = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {}
  };

  readonly blobReader: ReadonlyBlobStorePort = {
    readVerifiedBlob: async (cachedBlobPath, expectedSha256) => {
      const bytes = this.blobs.get(cachedBlobPath);
      if (!bytes) {
        throw new IsolatedError(
          ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH,
          `Missing blob at ${cachedBlobPath}`
        );
      }
      const actual = sha256Hex(bytes);
      if (actual !== expectedSha256) {
        throw new IsolatedError(
          ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH,
          `Blob SHA-256 mismatch at ${cachedBlobPath}`
        );
      }
      return bytes;
    }
  };

  readonly ledgerStore: AuditLedgerStorePort = {
    loadPolicy: async () => this.policy,
    loadDecisions: async () => {
      const validated = AuditDecisionsConfigSchema.parse(this.decisions);
      return {
        config: validated,
        rawHash: sha256Hex(JSON.stringify(validated))
      };
    },
    saveDecisions: async (config) => {
      this.decisions = AuditDecisionsConfigSchema.parse(config);
    },
    loadVerifiedSources: async () => this.verifiedSources,
    loadAuditPoolIfPresent: async () => this.pool,
    saveAuditPool: async (pool) => {
      this.pool = structuredClone(pool);
    },
    loadLedger: async () => this.ledger,
    saveLedger: async (ledger) => {
      this.ledger = structuredClone(ledger);
    },
    loadAdvisoryCache: async () => this.advisoryCache,
    saveAdvisoryCache: async (cache) => {
      this.advisoryCache = structuredClone(cache);
    },
    savePendingReview: async (pending) => {
      this.pendingReview = structuredClone(pending);
    },
    loadPendingReviewIfPresent: async () => this.pendingReview,
    saveAuditReport: async (report) => {
      this.report = structuredClone(report);
    },
    saveReviewPack: async (index, content: SanitizedText): Promise<SafeRelPath> => {
      const rel =
        index === undefined
          ? (".audit/review-pack.md" as SafeRelPath)
          : (`.audit/review-pack-${String(index).padStart(2, "0")}.md` as SafeRelPath);
      this.reviewPacks.set(rel, content);
      return rel;
    },
    pruneStaleSnapshots: async (maxAgeDays, now) => {
      const cutoff = now.getTime() - maxAgeDays * 86_400_000;
      let removed = 0;
      for (const [key, meta] of this.snapshotFiles.entries()) {
        if (meta.mtimeMs < cutoff) {
          this.snapshotFiles.delete(key);
          removed += 1;
        }
      }
      return removed;
    }
  };

  addSource(params: {
    sourceId: string;
    tier?: "pinned" | "seeds" | "discover";
    kind?: "original" | "aggregator";
    rawJson5: string;
    changedSinceLastDiscover?: boolean;
  }): VerifiedSource {
    const bytes = new TextEncoder().encode(params.rawJson5);
    const rawSha = sha256Hex(bytes);
    const norm = extractNormalizedSubscription(params.rawJson5);
    const blobPath = SafeRelPathSchema.parse(`.cache/discover/blobs/${rawSha}.json5`);
    this.blobs.set(blobPath, bytes);

    const src: VerifiedSource = {
      sourceId: params.sourceId as VerifiedSource["sourceId"],
      tier: params.tier ?? "pinned",
      kind: params.kind ?? "original",
      resolvedUrl: `https://example.com/${encodeURIComponent(params.sourceId)}/gkd.json5`,
      mirrorUrls: [],
      locateLevel: 1,
      cachedBlobPath: blobPath,
      rawFileSha256: rawSha,
      byteSize: bytes.byteLength,
      subscriptionMeta: norm.meta,
      fingerprints: {
        contentHash: norm.contentHash,
        metadataHash: norm.metadataHash,
        totalRuleCount: norm.meta.validRuleCount,
        novelRuleCount: norm.meta.validRuleCount,
        novelAppCount: norm.appIds.length,
        novelGlobalRuleCount: norm.globalFingerprints.length,
        overlapRatio: 0,
        fingerprintIndexPath: SafeRelPathSchema.parse(
          `.cache/discover/fingerprints/${norm.contentHash}.json`
        )
      },
      liveness: {
        status: "ALIVE",
        changeSignal: "FIRST_SEEN",
        changedSinceLastDiscover: params.changedSinceLastDiscover ?? true,
        lastSubstantiveChangeAt: null,
        emptyBumpStreak: 0,
        consecutiveFailures: 0,
        lastVerifiedAt: this.clock.nowIso()
      },
      federation: {
        hasFeedMeta: false,
        hop: 0,
        upstreams: [],
        cycleWarning: false
      }
    };

    this.verifiedSources = {
      ...this.verifiedSources,
      sources: [...this.verifiedSources.sources, src],
      stats: {
        ...this.verifiedSources.stats,
        totalProbed: this.verifiedSources.sources.length + 1,
        verifiedCount: this.verifiedSources.sources.length + 1
      }
    };
    return src;
  }

  replaceSources(sources: VerifiedSource[], partialRun = false): void {
    this.verifiedSources = {
      ...this.verifiedSources,
      partialRun,
      sources,
      stats: {
        ...this.verifiedSources.stats,
        totalProbed: sources.length,
        verifiedCount: sources.length
      }
    };
  }

  createDeps(overrides: Partial<AuditDeps> = {}): AuditDeps {
    return {
      clock: this.clock,
      entropy: this.entropy,
      logger: this.logger,
      selectorParser: new GkdSelectorParserAdapter(),
      blobReader: this.blobReader,
      ledgerStore: this.ledgerStore,
      ...overrides
    };
  }
}

export function assertFatalError(err: unknown, code: ErrorCode, exitCode: ExitCode): void {
  if (!(err instanceof FatalError)) {
    throw new Error(`Expected FatalError, got ${String(err)}`);
  }
  if (err.code !== code || err.exitCode !== exitCode) {
    throw new Error(
      `Expected FatalError(${code}, ${exitCode}), got FatalError(${err.code}, ${err.exitCode})`
    );
  }
}
