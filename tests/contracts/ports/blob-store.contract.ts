import { describe, expect, it } from "vitest";
import {
  AppIdSchema,
  type BlobStorePort,
  ErrorCode,
  type FingerprintIndex,
  IsolatedError,
  RuleFingerprintSchema,
  Sha256HexSchema
} from "../../../src/contracts/index.js";
import { sha256Hex } from "../../../src/domain/index.js";

export interface BlobStoreHarness {
  readonly store: BlobStorePort;
  corruptBlob?: (relPath: string) => Promise<void>;
  cleanup?: () => Promise<void>;
}

export function runBlobStoreContractTests(
  label: string,
  createHarness: () => Promise<BlobStoreHarness>
): void {
  describe(`BlobStorePort Contract Tests (${label})`, () => {
    it("writes and verifies blobs by SHA-256 and rejects mismatched write hashes", async () => {
      const harness = await createHarness();
      try {
        const bytes = new TextEncoder().encode('{ id: 1, name: "Demo", version: 1, apps: [] }');
        const expectedSha = sha256Hex(bytes);

        const relPath = await harness.store.writeBlob(bytes, expectedSha);
        expect(relPath).toBe(`.cache/discover/blobs/${expectedSha}.json5`);

        const readBack = await harness.store.readVerifiedBlob(relPath, expectedSha);
        expect(readBack).not.toBeNull();
        expect(new TextDecoder().decode(readBack ?? new Uint8Array())).toBe(
          new TextDecoder().decode(bytes)
        );

        // Wrong expected sha on read returns null
        const wrongSha = Sha256HexSchema.parse("0".repeat(64));
        expect(await harness.store.readVerifiedBlob(relPath, wrongSha)).toBeNull();

        // Wrong sha on write throws ERR_BLOB_INTEGRITY_MISMATCH
        try {
          await harness.store.writeBlob(bytes, wrongSha);
          expect.unreachable("Should throw on hash mismatch");
        } catch (err) {
          expect(err).toBeInstanceOf(IsolatedError);
          expect((err as IsolatedError).code).toBe(ErrorCode.ERR_BLOB_INTEGRITY_MISMATCH);
        }
      } finally {
        await harness.cleanup?.();
      }
    });

    it("writes/reads FingerprintIndex and prunes orphan blobs/indexes without deleting kept ones", async () => {
      const harness = await createHarness();
      try {
        const bytes1 = new TextEncoder().encode("sub1");
        const bytes2 = new TextEncoder().encode("sub2");
        const sha1 = sha256Hex(bytes1);
        const sha2 = sha256Hex(bytes2);

        const blob1 = await harness.store.writeBlob(bytes1, sha1);
        const blob2 = await harness.store.writeBlob(bytes2, sha2);

        const idx1: FingerprintIndex = {
          schemaVersion: 1,
          contentHash: sha1,
          appIds: [AppIdSchema.parse("com.example.a")],
          ruleFingerprints: [RuleFingerprintSchema.parse("a".repeat(64))],
          globalFingerprints: []
        };
        const idx2: FingerprintIndex = {
          schemaVersion: 1,
          contentHash: sha2,
          appIds: [AppIdSchema.parse("com.example.b")],
          ruleFingerprints: [RuleFingerprintSchema.parse("b".repeat(64))],
          globalFingerprints: []
        };

        const fpPath1 = await harness.store.writeFingerprintIndex(idx1);
        const fpPath2 = await harness.store.writeFingerprintIndex(idx2);
        expect(await harness.store.readFingerprintIndex(fpPath1)).toEqual(idx1);

        const removed = await harness.store.pruneOrphans(new Set([blob1]), new Set([fpPath1]));
        expect(removed).toBe(2);

        expect(await harness.store.readVerifiedBlob(blob1, sha1)).not.toBeNull();
        expect(await harness.store.readVerifiedBlob(blob2, sha2)).toBeNull();
        expect(await harness.store.readFingerprintIndex(fpPath1)).toEqual(idx1);
        expect(await harness.store.readFingerprintIndex(fpPath2)).toBeNull();
      } finally {
        await harness.cleanup?.();
      }
    });
  });
}
