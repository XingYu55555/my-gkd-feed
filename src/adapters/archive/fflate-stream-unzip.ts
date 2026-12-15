import { Unzip, UnzipInflate } from "fflate";
import {
  ErrorCode,
  IsolatedError,
  type SnapshotDocument,
  type SnapshotNode
} from "../../contracts/index.js";
import { parseSafeJson5 } from "../../domain/index.js";

export interface SnapshotArchiveLimits {
  readonly maxUnzippedBytes: number;
  readonly maxCompressionRatio: number;
  readonly maxJsonDepth?: number;
}

export interface SnapshotArchivePort {
  extractSnapshotJson(
    archiveBytes: Uint8Array,
    limits: SnapshotArchiveLimits
  ): Promise<SnapshotDocument>;
}

const DEFAULT_MAX_UNZIPPED_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const DEFAULT_MAX_JSON_DEPTH = 64;
const STREAM_CHUNK_SIZE = 4096;

function hasPathTraversal(entryName: string): boolean {
  if (entryName.length === 0) return true;
  if (entryName.startsWith("/") || entryName.startsWith("\\")) return true;
  if (entryName.includes("\\") || entryName.includes("\0")) return true;
  const parts = entryName.split("/");
  return parts.some((p) => p === ".." || p === ".");
}

function isValidSnapshotNode(node: unknown): node is SnapshotNode {
  return typeof node === "object" && node !== null && !Array.isArray(node);
}

function validateSnapshotDocument(raw: unknown): SnapshotDocument {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new IsolatedError(
      ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
      "snapshot.json root must be an object"
    );
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.appId !== "string" || obj.appId.trim().length === 0) {
    throw new IsolatedError(
      ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
      "snapshot.json missing valid appId"
    );
  }
  if (!Array.isArray(obj.nodes) || !obj.nodes.every(isValidSnapshotNode)) {
    throw new IsolatedError(
      ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
      "snapshot.json missing valid nodes array"
    );
  }
  if (obj.activityId !== undefined && typeof obj.activityId !== "string") {
    throw new IsolatedError(
      ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
      "snapshot.json activityId must be a string"
    );
  }
  return {
    appId: obj.appId,
    ...(obj.activityId !== undefined ? { activityId: obj.activityId } : {}),
    nodes: obj.nodes
  };
}

export class FflateStreamUnzipAdapter implements SnapshotArchivePort {
  async extractSnapshotJson(
    archiveBytes: Uint8Array,
    limits: SnapshotArchiveLimits = {
      maxUnzippedBytes: DEFAULT_MAX_UNZIPPED_BYTES,
      maxCompressionRatio: DEFAULT_MAX_COMPRESSION_RATIO,
      maxJsonDepth: DEFAULT_MAX_JSON_DEPTH
    }
  ): Promise<SnapshotDocument> {
    if (archiveBytes.byteLength === 0) {
      throw new IsolatedError(ErrorCode.SNAPSHOT_INVALID_ARCHIVE, "Empty snapshot archive payload");
    }

    const maxUnzippedBytes = limits.maxUnzippedBytes;
    const maxCompressionRatio = limits.maxCompressionRatio;
    const maxJsonDepth = Math.min(limits.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH, 64);

    let compressedSeen = 0;
    let unzippedSeen = 0;
    let foundSnapshot = false;
    let abortReason: string | null = null;
    const chunks: Uint8Array[] = [];

    const unzipper = new Unzip((file) => {
      if (abortReason !== null) {
        file.terminate();
        return;
      }
      if (hasPathTraversal(file.name)) {
        abortReason = `Path traversal detected in archive entry: ${file.name}`;
        file.terminate();
        return;
      }
      if (file.name !== "snapshot.json") {
        return;
      }
      if (foundSnapshot) {
        abortReason = "Duplicate snapshot.json entry in archive";
        file.terminate();
        return;
      }
      foundSnapshot = true;

      file.ondata = (err, data) => {
        if (err) {
          abortReason = err.message || "Decompression error";
          file.terminate();
          return;
        }
        if (abortReason !== null) {
          file.terminate();
          return;
        }
        unzippedSeen += data.byteLength;
        if (unzippedSeen > maxUnzippedBytes) {
          abortReason = `Unzipped bytes (${unzippedSeen}) exceed maxUnzippedBytes (${maxUnzippedBytes})`;
          file.terminate();
          return;
        }
        const effectiveCompressed = Math.max(compressedSeen, 1024);
        if (unzippedSeen / effectiveCompressed > maxCompressionRatio) {
          abortReason = `Compression ratio (${(unzippedSeen / effectiveCompressed).toFixed(1)}:1) exceeds maxCompressionRatio (${maxCompressionRatio}:1)`;
          file.terminate();
          return;
        }
        chunks.push(data);
      };
      file.start();
    });
    unzipper.register(UnzipInflate);

    try {
      for (let offset = 0; offset < archiveBytes.byteLength; offset += STREAM_CHUNK_SIZE) {
        if (abortReason !== null) break;
        const end = Math.min(offset + STREAM_CHUNK_SIZE, archiveBytes.byteLength);
        const chunk = archiveBytes.subarray(offset, end);
        compressedSeen += chunk.byteLength;
        unzipper.push(chunk, end >= archiveBytes.byteLength);
      }
    } catch (err) {
      throw new IsolatedError(
        ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
        `Invalid zip stream: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        err
      );
    }

    if (abortReason !== null) {
      throw new IsolatedError(
        ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
        `${ErrorCode.SNAPSHOT_INVALID_ARCHIVE}: ${abortReason}`
      );
    }

    if (!foundSnapshot) {
      throw new IsolatedError(
        ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
        `${ErrorCode.SNAPSHOT_INVALID_ARCHIVE}: snapshot.json not found in archive`
      );
    }

    const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }

    const jsonText = new TextDecoder("utf-8").decode(merged);
    let parsed: unknown;
    try {
      parsed = parseSafeJson5<unknown>(jsonText, maxJsonDepth);
    } catch (err) {
      throw new IsolatedError(
        ErrorCode.SNAPSHOT_INVALID_ARCHIVE,
        `${ErrorCode.SNAPSHOT_INVALID_ARCHIVE}: invalid snapshot JSON or depth > ${maxJsonDepth}`,
        undefined,
        err
      );
    }

    return validateSnapshotDocument(parsed);
  }
}
