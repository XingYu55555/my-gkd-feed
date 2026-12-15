import type { RuleFingerprint, SafeRelPath, Sha256Hex } from "./primitives.js";

export interface WorkspacePaths {
  readonly root: string;
  readonly config: {
    readonly sources: string;
    readonly auditPolicy: string;
    readonly auditDecisions: string;
    readonly subscribe: string;
  };
  readonly custom: {
    readonly appsDir: string;
    readonly globalDir: string;
  };
  readonly discover: {
    readonly state: string;
    readonly verifiedSources: string;
    readonly candidates: string;
    readonly blobsDir: string;
    readonly fingerprintsDir: string;
    blobPath(rawFileSha256: Sha256Hex): string;
    blobRelPath(rawFileSha256: Sha256Hex): SafeRelPath;
    fingerprintIndexPath(contentHash: Sha256Hex): string;
    fingerprintIndexRelPath(contentHash: Sha256Hex): SafeRelPath;
  };
  readonly audit: {
    readonly pool: string;
    readonly ledger: string;
    readonly advisoryCache: string;
    readonly snapshotsDir: string;
    readonly pendingReview: string;
    readonly report: string;
    snapshotCachePath(ruleFingerprint: RuleFingerprint, urlSha256: Sha256Hex): string;
    reviewPackPath(index?: number): string;
    reviewPackRelPath(index?: number): SafeRelPath;
  };
  readonly aggregate: {
    readonly poolCatalog: string;
  };
  readonly dist: {
    readonly subscription: string;
    readonly version: string;
    readonly auditReport: string;
    readonly feedMeta: string;
  };
}

function normalizeRoot(workspaceRoot: string): string {
  const posix = workspaceRoot.replace(/\\/g, "/");
  if (posix === "/") return "/";
  return posix.replace(/\/+$/, "");
}

function joinPosix(root: string, rel: string): string {
  if (root === "" || root === ".") return rel;
  if (root === "/") return `/${rel}`;
  return `${root}/${rel}`;
}

export function resolveWorkspacePaths(workspaceRoot: string): WorkspacePaths {
  const root = normalizeRoot(workspaceRoot);

  const blobRelPath = (rawFileSha256: Sha256Hex): SafeRelPath =>
    `.cache/discover/blobs/${rawFileSha256}.json5` as SafeRelPath;
  const fingerprintIndexRelPath = (contentHash: Sha256Hex): SafeRelPath =>
    `.cache/discover/fingerprints/${contentHash}.json` as SafeRelPath;
  const reviewPackRelPath = (index?: number): SafeRelPath => {
    if (index === undefined) return ".audit/review-pack.md" as SafeRelPath;
    const padded = String(index).padStart(2, "0");
    return `.audit/review-pack-${padded}.md` as SafeRelPath;
  };

  return {
    root,
    config: {
      sources: joinPosix(root, "config/sources.json"),
      auditPolicy: joinPosix(root, "config/audit-policy.json"),
      auditDecisions: joinPosix(root, "config/audit-decisions.json"),
      subscribe: joinPosix(root, "config/subscribe.json")
    },
    custom: {
      appsDir: joinPosix(root, "custom/apps"),
      globalDir: joinPosix(root, "custom/global")
    },
    discover: {
      state: joinPosix(root, ".cache/discover/discover-state.json"),
      verifiedSources: joinPosix(root, ".cache/discover/verified-sources.json"),
      candidates: joinPosix(root, ".cache/discover/candidates.json"),
      blobsDir: joinPosix(root, ".cache/discover/blobs"),
      fingerprintsDir: joinPosix(root, ".cache/discover/fingerprints"),
      blobPath: (rawFileSha256) => joinPosix(root, blobRelPath(rawFileSha256)),
      blobRelPath,
      fingerprintIndexPath: (contentHash) => joinPosix(root, fingerprintIndexRelPath(contentHash)),
      fingerprintIndexRelPath
    },
    audit: {
      pool: joinPosix(root, ".cache/audit/audit-pool.json"),
      ledger: joinPosix(root, ".cache/audit/audit-ledger.json"),
      advisoryCache: joinPosix(root, ".cache/audit/advisory-cache.json"),
      snapshotsDir: joinPosix(root, ".cache/audit/snapshots"),
      pendingReview: joinPosix(root, ".audit/pending-review.json"),
      report: joinPosix(root, ".audit/audit-report.json"),
      snapshotCachePath: (ruleFingerprint, urlSha256) =>
        joinPosix(root, `.cache/audit/snapshots/${ruleFingerprint}-${urlSha256}.json`),
      reviewPackPath: (index) => joinPosix(root, reviewPackRelPath(index)),
      reviewPackRelPath
    },
    aggregate: {
      poolCatalog: joinPosix(root, ".cache/aggregate/pool-catalog.json")
    },
    dist: {
      subscription: joinPosix(root, "dist/gkd.json5"),
      version: joinPosix(root, "dist/gkd.version.json5"),
      auditReport: joinPosix(root, "dist/audit-report.md"),
      feedMeta: joinPosix(root, "feed.meta.json")
    }
  };
}
