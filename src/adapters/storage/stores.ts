import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  type AdvisoryCache,
  AdvisoryCacheSchema,
  type AuditDecisionsConfig,
  AuditDecisionsConfigSchema,
  type AuditLedger,
  AuditLedgerSchema,
  type AuditLedgerStorePort,
  type AuditPolicyConfig,
  AuditPolicyConfigSchema,
  type AuditPoolOutput,
  AuditPoolOutputSchema,
  type AuditReport,
  AuditReportSchema,
  type BlobStorePort,
  type CandidatesReport,
  CandidatesReportSchema,
  type CustomRuleFile,
  type CustomRuleStorePort,
  type DiscoverConfig,
  DiscoverConfigSchema,
  type DiscoverState,
  DiscoverStateSchema,
  type DiscoverStateStorePort,
  type DistPublishStorePort,
  ErrorCode,
  ExitCode,
  FatalError,
  type FeedMetaV1,
  FeedMetaV1Schema,
  type FingerprintIndex,
  FingerprintIndexSchema,
  type GkdSubscriptionOutput,
  GkdSubscriptionOutputSchema,
  type GkdSubscriptionVersion,
  IsolatedError,
  type PendingReviewOutput,
  PendingReviewOutputSchema,
  type PoolCatalogOutput,
  PoolCatalogOutputSchema,
  type PreviousDistSnapshot,
  type ReadonlyAuditPoolPort,
  type ReadonlyBlobStorePort,
  type ReadonlyVerifiedSourcesPort,
  resolveWorkspacePaths,
  type SafeRelPath,
  SafeRelPathSchema,
  type SanitizedText,
  type Sha256Hex,
  Sha256HexSchema,
  type SubscribeConfig,
  SubscribeConfigSchema,
  type VerifiedSourcesOutput,
  VerifiedSourcesOutputSchema,
  type WorkspacePaths
} from "../../contracts/index.js";
import {
  computeContentHash,
  computeDisplayDigest,
  extractNormalizedSubscription,
  parseSafeJson5,
  sha256Hex
} from "../../domain/index.js";
import {
  fileExists,
  readBytesIfExists,
  readTextIfExists,
  removeIfExists,
  writeFileAtomic
} from "./atomic-fs.js";

function resolveInsideRoot(rootDir: string, relPath: string): string {
  const safeRel = SafeRelPathSchema.parse(relPath);
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, safeRel);
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new FatalError(
      ErrorCode.ERR_IO_FAILURE,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Path escapes workspace root: ${relPath}`
    );
  }
  return absTarget;
}

function parseJsonOrFail<T>(
  rawText: string,
  schema: { parse: (v: unknown) => T },
  code: ErrorCode,
  exitCode: ExitCode,
  fileLabel: string
): T {
  try {
    const obj = parseSafeJson5<unknown>(rawText);
    return schema.parse(obj);
  } catch (err) {
    throw new FatalError(
      code,
      exitCode,
      `Failed to parse/validate ${fileLabel}: ${err instanceof Error ? err.message : String(err)}`,
      err
    );
  }
}

export function stripReportTimestamp(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .filter((line) => !/^-\s*构建时间:/.test(line.trim()))
    .join("\n")
    .trim();
}

export class DiskBlobStoreAdapter implements BlobStorePort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async writeBlob(rawBytes: Uint8Array, rawSha256: Sha256Hex): Promise<SafeRelPath> {
    const actual = createHash("sha256").update(rawBytes).digest("hex");
    if (actual !== rawSha256) {
      throw new IsolatedError(
        ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH,
        `Refusing to store blob: sha256 ${actual} !== expected ${rawSha256}`
      );
    }
    const relPath = this.paths.discover.blobRelPath(rawSha256);
    const absPath = resolveInsideRoot(this.paths.root, relPath);
    if (!(await fileExists(absPath))) {
      await writeFileAtomic(absPath, rawBytes);
    }
    return relPath;
  }

  async readVerifiedBlob(
    relPath: SafeRelPath,
    expectedSha256: Sha256Hex
  ): Promise<Uint8Array | null> {
    const absPath = resolveInsideRoot(this.paths.root, relPath);
    const bytes = await readBytesIfExists(absPath);
    if (!bytes) return null;
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expectedSha256) return null;
    return bytes;
  }

  async writeFingerprintIndex(index: FingerprintIndex): Promise<SafeRelPath> {
    const validated = FingerprintIndexSchema.parse(index);
    const relPath = this.paths.discover.fingerprintIndexRelPath(validated.contentHash);
    const absPath = resolveInsideRoot(this.paths.root, relPath);
    await writeFileAtomic(absPath, `${JSON.stringify(validated, null, 2)}\n`);
    return relPath;
  }

  async readFingerprintIndex(relPath: SafeRelPath): Promise<FingerprintIndex | null> {
    const absPath = resolveInsideRoot(this.paths.root, relPath);
    const text = await readTextIfExists(absPath);
    if (text === null) return null;
    try {
      return FingerprintIndexSchema.parse(JSON.parse(text));
    } catch {
      return null;
    }
  }

  async pruneOrphans(
    keepBlobPaths: ReadonlySet<string>,
    keepFingerprintPaths: ReadonlySet<string>
  ): Promise<number> {
    let removed = 0;

    removed += await pruneDir(this.paths.discover.blobsDir, (fileName) => {
      const rel = `.cache/discover/blobs/${fileName}`;
      return keepBlobPaths.has(rel);
    });

    removed += await pruneDir(this.paths.discover.fingerprintsDir, (fileName) => {
      const rel = `.cache/discover/fingerprints/${fileName}`;
      return keepFingerprintPaths.has(rel);
    });

    return removed;
  }
}

export class DiskReadonlyBlobReader implements ReadonlyBlobStorePort {
  private readonly store: DiskBlobStoreAdapter;

  constructor(workspaceRoot: string) {
    this.store = new DiskBlobStoreAdapter(workspaceRoot);
  }

  async readVerifiedBlob(
    cachedBlobPath: SafeRelPath,
    expectedSha256: Sha256Hex
  ): Promise<Uint8Array> {
    const bytes = await this.store.readVerifiedBlob(cachedBlobPath, expectedSha256);
    if (bytes === null) {
      throw new IsolatedError(
        ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH,
        `Blob missing or SHA-256 mismatch at ${cachedBlobPath}`
      );
    }
    return bytes;
  }
}

async function pruneDir(
  dirPath: string,
  shouldKeep: (fileName: string) => boolean
): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }

  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.includes(".tmp-")) continue;
    if (!shouldKeep(entry.name)) {
      await rm(path.join(dirPath, entry.name), { force: true });
      count += 1;
    }
  }
  return count;
}

export class DiskDiscoverStateStoreAdapter implements DiscoverStateStorePort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async loadConfig(): Promise<DiscoverConfig> {
    const raw = await readTextIfExists(this.paths.config.sources);
    if (raw === null) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CONFIG,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Missing required config file: ${this.paths.config.sources}`
      );
    }
    return parseJsonOrFail(
      raw,
      DiscoverConfigSchema,
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "config/sources.json"
    );
  }

  async loadState(): Promise<DiscoverState | null> {
    const raw = await readTextIfExists(this.paths.discover.state);
    if (raw === null) return null;
    try {
      return DiscoverStateSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async saveState(state: DiscoverState): Promise<void> {
    const validated = DiscoverStateSchema.parse(state);
    await writeFileAtomic(this.paths.discover.state, `${JSON.stringify(validated, null, 2)}\n`);
  }

  async loadVerifiedSourcesIfPresent(): Promise<VerifiedSourcesOutput | null> {
    const raw = await readTextIfExists(this.paths.discover.verifiedSources);
    if (raw === null) return null;
    try {
      return VerifiedSourcesOutputSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async saveVerifiedSources(output: VerifiedSourcesOutput): Promise<void> {
    const validated = VerifiedSourcesOutputSchema.parse(output);
    await writeFileAtomic(
      this.paths.discover.verifiedSources,
      `${JSON.stringify(validated, null, 2)}\n`
    );
  }

  async saveCandidatesReport(report: CandidatesReport): Promise<void> {
    const validated = CandidatesReportSchema.parse(report);
    await writeFileAtomic(
      this.paths.discover.candidates,
      `${JSON.stringify(validated, null, 2)}\n`
    );
  }
}

export const DEFAULT_AUDIT_POLICY: AuditPolicyConfig = AuditPolicyConfigSchema.parse({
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
});

export class DiskAuditLedgerStoreAdapter implements AuditLedgerStorePort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async loadPolicy(): Promise<AuditPolicyConfig> {
    const raw = await readTextIfExists(this.paths.config.auditPolicy);
    if (raw === null) {
      return DEFAULT_AUDIT_POLICY;
    }
    return parseJsonOrFail(
      raw,
      AuditPolicyConfigSchema,
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "config/audit-policy.json"
    );
  }

  async loadDecisions(): Promise<{ config: AuditDecisionsConfig; rawHash: Sha256Hex }> {
    const bytes = await readBytesIfExists(this.paths.config.auditDecisions);
    if (bytes === null) {
      return {
        config: { schemaVersion: 1, decisions: {} },
        rawHash: sha256Hex("{}")
      };
    }
    const rawText = Buffer.from(bytes).toString("utf8");
    const config = parseJsonOrFail(
      rawText,
      AuditDecisionsConfigSchema,
      ErrorCode.ERR_INVALID_AUDIT_DECISIONS,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "config/audit-decisions.json"
    );
    return {
      config,
      rawHash: sha256Hex(bytes)
    };
  }

  async saveDecisions(config: AuditDecisionsConfig): Promise<void> {
    const validated = AuditDecisionsConfigSchema.parse(config);
    await writeFileAtomic(
      this.paths.config.auditDecisions,
      `${JSON.stringify(validated, null, 2)}\n`
    );
  }

  async loadVerifiedSources(): Promise<VerifiedSourcesOutput> {
    const raw = await readTextIfExists(this.paths.discover.verifiedSources);
    if (raw === null) {
      throw new FatalError(
        ErrorCode.ERR_RUNTIME_ARTIFACT_MISSING,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Missing upstream verified-sources.json at ${this.paths.discover.verifiedSources}`
      );
    }
    return parseJsonOrFail(
      raw,
      VerifiedSourcesOutputSchema,
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      ".cache/discover/verified-sources.json"
    );
  }

  async loadAuditPoolIfPresent(): Promise<AuditPoolOutput | null> {
    const raw = await readTextIfExists(this.paths.audit.pool);
    if (raw === null) return null;
    try {
      return AuditPoolOutputSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async saveAuditPool(pool: AuditPoolOutput): Promise<void> {
    const validated = AuditPoolOutputSchema.parse(pool);
    await writeFileAtomic(this.paths.audit.pool, `${JSON.stringify(validated, null, 2)}\n`);
  }

  async loadLedger(): Promise<AuditLedger | null> {
    const raw = await readTextIfExists(this.paths.audit.ledger);
    if (raw === null) return null;
    try {
      return AuditLedgerSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async saveLedger(ledger: AuditLedger): Promise<void> {
    const validated = AuditLedgerSchema.parse(ledger);
    await writeFileAtomic(this.paths.audit.ledger, `${JSON.stringify(validated, null, 2)}\n`);
  }

  async loadAdvisoryCache(): Promise<AdvisoryCache | null> {
    const raw = await readTextIfExists(this.paths.audit.advisoryCache);
    if (raw === null) return null;
    try {
      return AdvisoryCacheSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async saveAdvisoryCache(cache: AdvisoryCache): Promise<void> {
    const validated = AdvisoryCacheSchema.parse(cache);
    await writeFileAtomic(
      this.paths.audit.advisoryCache,
      `${JSON.stringify(validated, null, 2)}\n`
    );
  }

  async savePendingReview(pending: PendingReviewOutput): Promise<void> {
    const validated = PendingReviewOutputSchema.parse(pending);
    await writeFileAtomic(
      this.paths.audit.pendingReview,
      `${JSON.stringify(validated, null, 2)}\n`
    );
    const keepNames = new Set(
      validated.reviewPackFiles.map((relPath) => path.posix.basename(relPath))
    );
    await pruneDir(path.dirname(this.paths.audit.pendingReview), (fileName) => {
      if (!/^review-pack(?:-\d+)?\.md$/.test(fileName)) return true;
      return keepNames.has(fileName);
    });
  }

  async loadPendingReviewIfPresent(): Promise<PendingReviewOutput | null> {
    const raw = await readTextIfExists(this.paths.audit.pendingReview);
    if (raw === null) return null;
    return parseJsonOrFail(
      raw,
      PendingReviewOutputSchema,
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      ".audit/pending-review.json"
    );
  }

  async saveAuditReport(report: AuditReport): Promise<void> {
    const validated = AuditReportSchema.parse(report);
    await writeFileAtomic(this.paths.audit.report, `${JSON.stringify(validated, null, 2)}\n`);
  }

  async saveReviewPack(index: number | undefined, content: SanitizedText): Promise<SafeRelPath> {
    const relPath = this.paths.audit.reviewPackRelPath(index);
    const absPath = resolveInsideRoot(this.paths.root, relPath);
    await writeFileAtomic(absPath, content);
    return relPath;
  }

  async pruneStaleSnapshots(maxAgeDays: number, now: Date): Promise<number> {
    const cutoffMs = now.getTime() - maxAgeDays * 86_400_000;
    let entries: Dirent[];
    try {
      entries = await readdir(this.paths.audit.snapshotsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw err;
    }

    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fullPath = path.join(this.paths.audit.snapshotsDir, entry.name);
      const st = await stat(fullPath);
      if (st.mtimeMs < cutoffMs) {
        await rm(fullPath, { force: true });
        removed += 1;
      }
    }
    return removed;
  }
}

export const DEFAULT_SUBSCRIBE_CONFIG: SubscribeConfig = SubscribeConfigSchema.parse({
  schemaVersion: 1,
  subscription: {
    name: "My Personal GKD Feed"
  },
  apps: {
    mode: "allowlist",
    allowlist: [],
    blocklist: [],
    perAppOverrides: {}
  },
  globalRules: {
    enabled: true,
    blockSources: [],
    maxGroups: 20,
    applySensitiveExclusionsToCustom: false
  },
  filters: {
    includeDisabledGroups: false,
    categories: {
      include: [],
      exclude: []
    }
  },
  ruleOverrides: {
    byFingerprint: {},
    bySourceGroup: {}
  },
  distribution: {
    primaryChannel: "raw",
    pagesEnabled: false,
    bumpVersionOnMetadataChange: false
  },
  federation: {
    enabled: true,
    publishFeedMeta: true
  }
});

export class DiskReadonlyAuditPoolAdapter implements ReadonlyAuditPoolPort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async loadAuditPool(): Promise<AuditPoolOutput> {
    const raw = await readTextIfExists(this.paths.audit.pool);
    if (raw === null) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_AUDIT_POOL,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Missing audit-pool.json at ${this.paths.audit.pool}`
      );
    }
    return parseJsonOrFail(
      raw,
      AuditPoolOutputSchema,
      ErrorCode.ERR_INVALID_AUDIT_POOL,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      ".cache/audit/audit-pool.json"
    );
  }
}

export class DiskReadonlyVerifiedSourcesAdapter implements ReadonlyVerifiedSourcesPort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async loadVerifiedSourcesIfPresent(): Promise<VerifiedSourcesOutput | null> {
    const raw = await readTextIfExists(this.paths.discover.verifiedSources);
    if (raw === null) return null;
    try {
      return VerifiedSourcesOutputSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }
}

export class DiskCustomRuleStoreAdapter implements CustomRuleStorePort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async listCustomAppFiles(): Promise<CustomRuleFile[]> {
    return listCustomDir(
      this.paths.custom.appsDir,
      "custom/apps",
      ErrorCode.ERR_DUPLICATE_CUSTOM_APP
    );
  }

  async listCustomGlobalFiles(): Promise<CustomRuleFile[]> {
    return listCustomDir(
      this.paths.custom.globalDir,
      "custom/global",
      ErrorCode.ERR_DUPLICATE_CUSTOM_GLOBAL
    );
  }
}

async function listCustomDir(
  dirPath: string,
  relPrefix: string,
  duplicateErrorCode: ErrorCode
): Promise<CustomRuleFile[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  const seenBases = new Set<string>();
  const out: CustomRuleFile[] = [];
  const sortedNames = entries
    .filter((e) => e.isFile() && (e.name.endsWith(".json5") || e.name.endsWith(".json")))
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const name of sortedNames) {
    const ext = name.endsWith(".json5") ? ".json5" : ".json";
    const baseName = name.slice(0, -ext.length);
    if (seenBases.has(baseName)) {
      throw new FatalError(
        duplicateErrorCode,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Duplicate custom rule file for '${baseName}' (.json5 and .json both exist in ${relPrefix})`
      );
    }
    seenBases.add(baseName);
    const rawText = (await readTextIfExists(path.join(dirPath, name))) ?? "";
    out.push({
      relPath: SafeRelPathSchema.parse(`${relPrefix}/${name}`),
      baseName,
      ext,
      rawText
    });
  }

  return out;
}

export class DiskDistPublishStoreAdapter implements DistPublishStorePort {
  private readonly paths: WorkspacePaths;

  constructor(workspaceRoot: string) {
    this.paths = resolveWorkspacePaths(workspaceRoot);
  }

  async loadSubscribeConfig(): Promise<SubscribeConfig> {
    const raw = await readTextIfExists(this.paths.config.subscribe);
    if (raw === null) {
      return DEFAULT_SUBSCRIBE_CONFIG;
    }
    return parseJsonOrFail(
      raw,
      SubscribeConfigSchema,
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "config/subscribe.json"
    );
  }

  async saveSubscribeConfig(config: SubscribeConfig): Promise<void> {
    const validated = SubscribeConfigSchema.parse(config);
    await writeFileAtomic(this.paths.config.subscribe, `${JSON.stringify(validated, null, 2)}\n`);
  }

  async loadSourcesConfigIfPresent(): Promise<DiscoverConfig | null> {
    const raw = await readTextIfExists(this.paths.config.sources);
    if (raw === null) return null;
    return parseJsonOrFail(
      raw,
      DiscoverConfigSchema,
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "config/sources.json"
    );
  }

  async readPreviousDist(): Promise<PreviousDistSnapshot | null> {
    const prevSubRaw = await readTextIfExists(this.paths.dist.subscription);
    if (prevSubRaw === null) {
      if (!(await fileExists(this.paths.dist.version))) return null;
      throw new FatalError(
        ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        "Missing dist/gkd.json5; restore the matching subscription and version before rebuilding"
      );
    }
    const prevReportRaw = await readTextIfExists(this.paths.dist.auditReport);
    try {
      const prevParsed = GkdSubscriptionOutputSchema.parse(parseSafeJson5(prevSubRaw));
      const empty = prevParsed.apps?.length === 0 && !prevParsed.globalGroups?.length;
      const normalized = empty ? null : extractNormalizedSubscription(prevParsed);
      return {
        prevVersion: prevParsed.version,
        prevRuleCount: normalized?.meta.validRuleCount ?? 0,
        prevDistContentHash: normalized?.contentHash ?? computeContentHash([]),
        prevId: prevParsed.id,
        prevDisplayDigest: computeDisplayDigest(prevParsed),
        ...(typeof prevParsed.updateUrl === "string"
          ? { prevUpdateUrl: prevParsed.updateUrl }
          : {}),
        ...(typeof prevParsed.checkUpdateUrl === "string"
          ? { prevCheckUpdateUrl: prevParsed.checkUpdateUrl }
          : {}),
        ...(prevReportRaw !== null
          ? { prevAuditReportBody: stripReportTimestamp(prevReportRaw) }
          : {})
      };
    } catch (cause) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_SUBSCRIPTION_SCHEMA,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        "Invalid dist/gkd.json5; restore the previous release before rebuilding",
        cause
      );
    }
  }

  async writePoolCatalog(catalog: PoolCatalogOutput): Promise<void> {
    const validated = PoolCatalogOutputSchema.parse(catalog);
    await writeFileAtomic(
      this.paths.aggregate.poolCatalog,
      `${JSON.stringify(validated, null, 2)}\n`
    );
  }

  async writeDistArtifacts(input: {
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
  }> {
    let wroteDist = false;
    let wroteReport = false;
    let wroteFeedMeta = false;
    let removedFeedMeta = false;

    if (input.subscription) {
      await writeFileAtomic(this.paths.dist.subscription, input.subscription.gkdJson5);
      await writeFileAtomic(this.paths.dist.version, input.subscription.versionJson5);
      wroteDist = true;
    }

    if (input.auditReportMarkdown !== undefined) {
      const existingReport = await readTextIfExists(this.paths.dist.auditReport);
      const incomingBody = stripReportTimestamp(input.auditReportMarkdown);
      const existingBody = existingReport !== null ? stripReportTimestamp(existingReport) : null;
      if (existingBody !== incomingBody) {
        await writeFileAtomic(this.paths.dist.auditReport, input.auditReportMarkdown);
        wroteReport = true;
      }
    }

    if (input.removeFeedMeta) {
      removedFeedMeta = await removeIfExists(this.paths.dist.feedMeta);
    } else if (input.feedMeta) {
      const validated = FeedMetaV1Schema.parse(input.feedMeta);
      const nextJson = `${JSON.stringify(validated, null, 2)}\n`;
      const existingRaw = await readTextIfExists(this.paths.dist.feedMeta);
      let sameSubstantive = false;
      if (existingRaw !== null) {
        try {
          const prev = JSON.parse(existingRaw) as Record<string, unknown>;
          const { generatedAt: _a, ...prevRest } = prev;
          const { generatedAt: _b, ...nextRest } = validated;
          sameSubstantive = JSON.stringify(prevRest) === JSON.stringify(nextRest);
        } catch {
          sameSubstantive = false;
        }
      }
      if (!sameSubstantive) {
        await writeFileAtomic(this.paths.dist.feedMeta, nextJson);
        wroteFeedMeta = true;
      }
    }

    return { wroteDist, wroteReport, wroteFeedMeta, removedFeedMeta };
  }
}

export function computeSha256Hex(bytes: Uint8Array | string): Sha256Hex {
  const hex = createHash("sha256").update(bytes).digest("hex");
  return Sha256HexSchema.parse(hex);
}
