import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DiskBlobStoreAdapter,
  DiskCustomRuleStoreAdapter,
  DiskDistPublishStoreAdapter,
  DiskReadonlyBlobReader,
  readTextIfExists,
  writeFileAtomic
} from "../../src/adapters/storage/index.js";
import {
  type BlobStorePort,
  ErrorCode,
  FatalError,
  type FingerprintIndex,
  IsolatedError,
  type SafeRelPath,
  SafeRelPathSchema,
  type Sha256Hex
} from "../../src/contracts/index.js";
import { sanitizeMarkdownBlock, sha256Hex } from "../../src/domain/index.js";
import { runBlobStoreContractTests } from "../contracts/ports/blob-store.contract.js";

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-storage-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

class InMemoryFakeBlobStore implements BlobStorePort {
  private readonly blobs = new Map<string, Uint8Array>();
  private readonly fps = new Map<string, FingerprintIndex>();

  async writeBlob(rawBytes: Uint8Array, rawSha256: Sha256Hex): Promise<SafeRelPath> {
    const actual = sha256Hex(rawBytes);
    if (actual !== rawSha256) {
      throw new IsolatedError(ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH, "mismatch");
    }
    const rel = SafeRelPathSchema.parse(`.cache/discover/blobs/${rawSha256}.json5`);
    this.blobs.set(rel, new Uint8Array(rawBytes));
    return rel;
  }

  async readVerifiedBlob(
    relPath: SafeRelPath,
    expectedSha256: Sha256Hex
  ): Promise<Uint8Array | null> {
    const data = this.blobs.get(relPath);
    if (!data) return null;
    return sha256Hex(data) === expectedSha256 ? data : null;
  }

  async writeFingerprintIndex(index: FingerprintIndex): Promise<SafeRelPath> {
    const rel = SafeRelPathSchema.parse(`.cache/discover/fingerprints/${index.contentHash}.json`);
    this.fps.set(rel, index);
    return rel;
  }

  async readFingerprintIndex(relPath: SafeRelPath): Promise<FingerprintIndex | null> {
    return this.fps.get(relPath) ?? null;
  }

  async pruneOrphans(
    keepBlobs: ReadonlySet<string>,
    keepFps: ReadonlySet<string>
  ): Promise<number> {
    let removed = 0;
    for (const k of [...this.blobs.keys()]) {
      if (!keepBlobs.has(k)) {
        this.blobs.delete(k);
        removed += 1;
      }
    }
    for (const k of [...this.fps.keys()]) {
      if (!keepFps.has(k)) {
        this.fps.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}

runBlobStoreContractTests("InMemoryFake", async () => ({
  store: new InMemoryFakeBlobStore()
}));

runBlobStoreContractTests("DiskBlobStoreAdapter", async () => {
  const dir = createTempWorkspace();
  return {
    store: new DiskBlobStoreAdapter(dir),
    cleanup: async () => {
      rmSync(dir, { recursive: true, force: true });
    }
  };
});

describe("Adapters: AtomicFs & Domain Disk Stores", () => {
  it("writes files atomically without leaving .tmp-* files behind", async () => {
    const dir = createTempWorkspace();
    const target = path.join(dir, "nested", "state.json");
    await writeFileAtomic(target, '{"v":1}\n');
    await writeFileAtomic(target, '{"v":2}\n');

    expect(await readTextIfExists(target)).toBe('{"v":2}\n');
    const files = readdirSync(path.dirname(target));
    expect(files).toEqual(["state.json"]);
  });

  it("throws ERR_BLOB_INTEGRITY_MISMATCH in DiskReadonlyBlobReader if disk blob was tampered", async () => {
    const dir = createTempWorkspace();
    const writer = new DiskBlobStoreAdapter(dir);
    const reader = new DiskReadonlyBlobReader(dir);

    const bytes = new TextEncoder().encode("original-content");
    const sha = sha256Hex(bytes);
    const relPath = await writer.writeBlob(bytes, sha);

    // Tamper file on disk (simulating TOCTOU / disk corruption)
    writeFileSync(path.join(dir, relPath), "tampered-content", "utf8");

    try {
      await reader.readVerifiedBlob(relPath, sha);
      expect.unreachable("Should fail integrity check");
    } catch (err) {
      expect(err).toBeInstanceOf(IsolatedError);
      expect((err as IsolatedError).code).toBe(ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH);
    }
  });

  it("skips overwriting dist/audit-report.md when timestamp-stripped body is unchanged", async () => {
    const dir = createTempWorkspace();
    const store = new DiskDistPublishStoreAdapter(dir);

    const r1 = await store.writeDistArtifacts({
      auditReportMarkdown: sanitizeMarkdownBlock(
        "# Report\n\n- 构建时间: 2026-12-12T00:00:00Z\n- Count: 5\n"
      )
    });
    expect(r1.wroteReport).toBe(true);

    const r2 = await store.writeDistArtifacts({
      auditReportMarkdown: sanitizeMarkdownBlock(
        "# Report\n\n- 构建时间: 2026-12-13T12:00:00Z\n- Count: 5\n"
      )
    });
    expect(r2.wroteReport).toBe(false);
    expect(await readTextIfExists(path.join(dir, "dist", "audit-report.md"))).toContain(
      "2026-12-12T00:00:00Z"
    );
  });

  it("rejects duplicate .json5 and .json custom app files with ERR_DUPLICATE_CUSTOM_APP", async () => {
    const dir = createTempWorkspace();
    const customApps = path.join(dir, "custom", "apps");
    await writeFileAtomic(path.join(customApps, "com.example.demo.json5"), "{ groups: [] }");
    await writeFileAtomic(path.join(customApps, "com.example.demo.json"), '{"groups": []}');

    const store = new DiskCustomRuleStoreAdapter(dir);
    try {
      await store.listCustomAppFiles();
      expect.unreachable("Should throw ERR_DUPLICATE_CUSTOM_APP");
    } catch (err) {
      expect(err).toBeInstanceOf(FatalError);
      expect((err as FatalError).code).toBe(ErrorCode.ERR_DUPLICATE_CUSTOM_APP);
    }
  });
});
