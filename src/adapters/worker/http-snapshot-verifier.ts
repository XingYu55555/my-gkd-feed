import {
  type AppId,
  type AuditPolicyConfig,
  ErrorCode,
  IsolatedError,
  type RuleFingerprint,
  resolveWorkspacePaths,
  type SelectorMatcherPort,
  type SelectorParserPort,
  type SnapshotDocument,
  type SnapshotNode,
  type SnapshotVerifierPort,
  type SnapshotVerifyResult,
  type SsrfHttpPort
} from "../../contracts/index.js";
import { evaluateHr01AndHr02, parseSafeJson5, sha256Hex } from "../../domain/index.js";
import type { SnapshotArchivePort } from "../archive/index.js";
import { readTextIfExists, writeFileAtomic } from "../storage/index.js";
import { matchSensitiveActionText } from "./sensitive-text-check.js";

export type SnapshotVerifyOutcome = SnapshotVerifyResult & {
  matchedTargetText?: string;
  matchedTargetDesc?: string;
  sensitiveTargetHit?: boolean;
};

type CachedSnapshotFetch =
  | { readonly ok: true; readonly snapshot: SnapshotDocument }
  | {
      readonly ok: false;
      readonly status: SnapshotVerifyResult["status"];
      readonly details: string;
    };

function isTrustedSnapshotUrl(rawUrl: string, trustedDomains: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (parsed.port !== "" && parsed.port !== "443") return false;
    const host = parsed.hostname.toLowerCase();
    return trustedDomains.some((d) => host === d.toLowerCase());
  } catch {
    return false;
  }
}

function isValidSnapshotNode(node: unknown): node is SnapshotNode {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

function parseRawJsonSnapshot(body: Uint8Array): SnapshotDocument {
  const text = new TextDecoder("utf-8").decode(body);
  const parsed = parseSafeJson5<unknown>(text, 64);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new IsolatedError(
      ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
      "Snapshot JSON root must be an object"
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.appId !== "string" || obj.appId.trim().length === 0) {
    throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Snapshot JSON missing appId");
  }
  if (!Array.isArray(obj.nodes) || !obj.nodes.every(isValidSnapshotNode)) {
    throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Snapshot JSON missing nodes");
  }
  if (obj.activityId !== undefined && typeof obj.activityId !== "string") {
    throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Snapshot JSON invalid activityId");
  }
  return {
    appId: obj.appId,
    ...(obj.activityId !== undefined ? { activityId: obj.activityId } : {}),
    nodes: obj.nodes
  };
}

export interface HttpSnapshotVerifierOptions {
  readonly ssrfHttp: SsrfHttpPort;
  readonly archive: SnapshotArchivePort;
  readonly matcher: SelectorMatcherPort;
  readonly selectorParser: SelectorParserPort;
  readonly workspaceRoot?: string;
}

export class HttpSnapshotVerifierAdapter implements SnapshotVerifierPort {
  private readonly inRunFetches = new Map<string, Promise<CachedSnapshotFetch>>();

  constructor(private readonly deps: HttpSnapshotVerifierOptions) {}

  private async fetchAndExtractSnapshot(
    url: string,
    urlSha256: string,
    policy: AuditPolicyConfig["snapshots"]
  ): Promise<CachedSnapshotFetch> {
    const existing = this.inRunFetches.get(urlSha256);
    if (existing) return existing;

    const promise = (async (): Promise<CachedSnapshotFetch> => {
      try {
        const res = await this.deps.ssrfHttp.fetch(url, {
          maxBytes: policy.maxDownloadBytes,
          ttfbTimeoutMs: 10_000,
          idleTimeoutMs: 10_000,
          totalTimeoutMs: 20_000,
          maxRedirects: 3,
          allowedHosts: policy.trustedDomains
        });

        if (res.status === 304) {
          return { ok: false, status: "FETCH_ERROR", details: "Unexpected 304 response" };
        }

        if (!isTrustedSnapshotUrl(res.finalUrl, policy.trustedDomains)) {
          return {
            ok: false,
            status: "SKIPPED_NO_TRUSTED_URL",
            details: `Redirected final URL outside trustedDomains: ${res.finalUrl}`
          };
        }

        const isZipMagic = res.body.byteLength >= 2 && res.body[0] === 0x50 && res.body[1] === 0x4b;
        const isJsonObject = res.body.byteLength >= 1 && res.body[0] === 0x7b;
        const isZipContentType = res.contentType.toLowerCase().includes("zip");

        let snapshot: SnapshotDocument;
        if (isZipMagic || (isZipContentType && !isJsonObject)) {
          snapshot = await this.deps.archive.extractSnapshotJson(res.body, {
            maxUnzippedBytes: policy.maxUnzippedBytes,
            maxCompressionRatio: policy.maxCompressionRatio,
            maxJsonDepth: 64
          });
        } else if (isJsonObject) {
          snapshot = parseRawJsonSnapshot(res.body);
        } else {
          snapshot = await this.deps.archive.extractSnapshotJson(res.body, {
            maxUnzippedBytes: policy.maxUnzippedBytes,
            maxCompressionRatio: policy.maxCompressionRatio,
            maxJsonDepth: 64
          });
        }

        return { ok: true, snapshot };
      } catch (err) {
        if (err instanceof IsolatedError) {
          return { ok: false, status: "FETCH_ERROR", details: `${err.code}: ${err.message}` };
        }
        return {
          ok: false,
          status: "FETCH_ERROR",
          details: err instanceof Error ? err.message : String(err)
        };
      }
    })();

    this.inRunFetches.set(urlSha256, promise);
    return promise;
  }

  async verifySnapshotUrl(input: {
    url: string;
    ruleFingerprint: RuleFingerprint;
    scope: "app" | "global";
    expectedAppId?: AppId;
    activityIds?: readonly string[];
    excludeActivityIds?: readonly string[];
    selectors: readonly string[];
    anySelectors?: readonly string[];
    policy: AuditPolicyConfig["snapshots"];
  }): Promise<SnapshotVerifyOutcome> {
    const urlSha256 = sha256Hex(input.url);

    if (!input.policy.verifySnapshots) {
      return {
        urlSha256,
        status: "SKIPPED_OFFLINE",
        details: "verifySnapshots is disabled"
      };
    }

    if (!isTrustedSnapshotUrl(input.url, input.policy.trustedDomains)) {
      return {
        urlSha256,
        status: "SKIPPED_NO_TRUSTED_URL",
        details: `Snapshot URL host is not in trustedDomains`
      };
    }

    // Check persistent (ruleFingerprint, urlSha256) cache
    const cachePath = this.deps.workspaceRoot
      ? resolveWorkspacePaths(this.deps.workspaceRoot).audit.snapshotCachePath(
          input.ruleFingerprint,
          urlSha256
        )
      : undefined;

    if (cachePath) {
      const cachedRaw = await readTextIfExists(cachePath);
      if (cachedRaw !== null) {
        try {
          const parsed = JSON.parse(cachedRaw) as SnapshotVerifyOutcome;
          if (parsed && typeof parsed.status === "string" && parsed.urlSha256 === urlSha256) {
            return parsed;
          }
        } catch {
          // Ignore corrupted cache entry and re-verify
        }
      }
    }

    // Safety guard: never pass unvalidated regexes or syntax-broken selectors to runtime matcher
    const staticCheck = evaluateHr01AndHr02(
      {
        ...(input.selectors.length > 0 ? { matches: [...input.selectors] } : {}),
        ...(input.anySelectors && input.anySelectors.length > 0
          ? { anyMatches: [...input.anySelectors] }
          : {})
      },
      this.deps.selectorParser
    );
    if (staticCheck.violations.length > 0) {
      return {
        urlSha256,
        status: "MISMATCH",
        details: `Selector failed static safety guard: ${staticCheck.violations.map((v) => v.code).join(",")}`
      };
    }

    const fetched = await this.fetchAndExtractSnapshot(input.url, urlSha256, input.policy);
    if (!fetched.ok) {
      return {
        urlSha256,
        status: fetched.status,
        details: fetched.details
      };
    }

    const snapshot = fetched.snapshot;

    // AppId check
    if (input.scope === "app" && input.expectedAppId && snapshot.appId !== input.expectedAppId) {
      const result: SnapshotVerifyOutcome = {
        urlSha256,
        status: "MISMATCH",
        details: `${ErrorCode.SNAPSHOT_APP_MISMATCH}: expected ${input.expectedAppId}, got ${snapshot.appId}`
      };
      if (cachePath) await writeFileAtomic(cachePath, `${JSON.stringify(result)}\n`);
      return result;
    }

    // ActivityId check
    if (snapshot.activityId !== undefined) {
      if (input.excludeActivityIds?.includes(snapshot.activityId)) {
        const result: SnapshotVerifyOutcome = {
          urlSha256,
          status: "MISMATCH",
          details: `${ErrorCode.SNAPSHOT_ACTIVITY_MISMATCH}: ${snapshot.activityId} is excluded`
        };
        if (cachePath) await writeFileAtomic(cachePath, `${JSON.stringify(result)}\n`);
        return result;
      }
      if (
        input.activityIds &&
        input.activityIds.length > 0 &&
        !input.activityIds.includes(snapshot.activityId)
      ) {
        const result: SnapshotVerifyOutcome = {
          urlSha256,
          status: "MISMATCH",
          details: `${ErrorCode.SNAPSHOT_ACTIVITY_MISMATCH}: ${snapshot.activityId} not in activityIds`
        };
        if (cachePath) await writeFileAtomic(cachePath, `${JSON.stringify(result)}\n`);
        return result;
      }
    }

    const matchOutcome = await this.deps.matcher.matchSnapshot({
      selectors: input.selectors,
      ...(input.anySelectors !== undefined ? { anySelectors: input.anySelectors } : {}),
      snapshot,
      maxSteps: 5000,
      timeoutMs: input.policy.matchTimeoutMs
    });

    let result: SnapshotVerifyOutcome;
    if (matchOutcome.status === "TIMEOUT") {
      result = {
        urlSha256,
        status: "MATCH_TIMEOUT",
        details: `${ErrorCode.SNAPSHOT_MATCH_TIMEOUT}: selector matching exceeded ${input.policy.matchTimeoutMs}ms`
      };
    } else if (matchOutcome.status === "NO_MATCH") {
      result = {
        urlSha256,
        status: "MISMATCH",
        details: `${ErrorCode.SNAPSHOT_SELECTOR_NO_MATCH}: selector matched no node in snapshot`
      };
    } else if (matchOutcome.status === "ERROR") {
      result = {
        urlSha256,
        status: "FETCH_ERROR",
        details: matchOutcome.message
      };
    } else {
      const matchedTargetText = matchOutcome.matchedTargetTexts[0];
      const matchedTargetDesc = matchOutcome.matchedTargetDescs[0];
      const allTexts = [
        ...matchOutcome.matchedTargetTexts,
        ...matchOutcome.matchedTargetDescs,
        ...matchOutcome.neighborTexts
      ];

      let sensitiveHitPhrase: string | null = null;
      for (const txt of allTexts) {
        const hit = matchSensitiveActionText(txt);
        if (hit !== null) {
          sensitiveHitPhrase = hit;
          break;
        }
      }

      if (sensitiveHitPhrase !== null) {
        result = {
          urlSha256,
          status: "VERIFIED_MATCH",
          details: `${ErrorCode.SNAPSHOT_TARGET_SENSITIVE}: matched node/neighbor contains sensitive action '${sensitiveHitPhrase}'`,
          sensitiveTargetHit: true,
          ...(matchedTargetText !== undefined ? { matchedTargetText } : {}),
          ...(matchedTargetDesc !== undefined ? { matchedTargetDesc } : {})
        };
      } else {
        result = {
          urlSha256,
          status: "VERIFIED_MATCH",
          details: "Snapshot matched target node safely",
          sensitiveTargetHit: false,
          ...(matchedTargetText !== undefined ? { matchedTargetText } : {}),
          ...(matchedTargetDesc !== undefined ? { matchedTargetDesc } : {})
        };
      }
    }

    if (cachePath && result.status !== "FETCH_ERROR") {
      await writeFileAtomic(cachePath, `${JSON.stringify(result)}\n`);
    }

    return result;
  }
}
