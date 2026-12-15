import { Unzip, UnzipInflate, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

describe("Spike 05: fflate.Unzip streaming zip bomb interception", () => {
  it("aborts immediately on a 150:1 Zip Bomb without decompressing full payload", () => {
    // 2 MiB of zero bytes compresses down to ~2 KiB -> compression ratio ~1000:1 (> 150:1)
    const rawBomb = new Uint8Array(2 * 1024 * 1024);
    const zipped = zipSync({ "snapshot.json": rawBomb }, { level: 9 });

    const ratio = rawBomb.byteLength / zipped.byteLength;
    expect(ratio).toBeGreaterThan(150);

    const maxCompressionRatio = 100;
    const maxUnzippedBytes = 20 * 1024 * 1024;

    let compressedSeen = 0;
    let unzippedSeen = 0;
    let abortedReason: string | null = null;

    const unzipper = new Unzip((file) => {
      if (file.name !== "snapshot.json") {
        return;
      }
      file.ondata = (err, data) => {
        if (err) {
          abortedReason = err.message;
          return;
        }
        unzippedSeen += data.byteLength;
        const effectiveCompressed = Math.max(compressedSeen, 1024);
        if (unzippedSeen > maxUnzippedBytes) {
          abortedReason = "SNAPSHOT_INVALID_ARCHIVE: maxUnzippedBytes exceeded";
          file.terminate();
          return;
        }
        if (unzippedSeen / effectiveCompressed > maxCompressionRatio) {
          abortedReason = "SNAPSHOT_INVALID_ARCHIVE: compression ratio exceeded";
          file.terminate();
        }
      };
      file.start();
    });
    unzipper.register(UnzipInflate);

    // Feed in 512-byte chunks to verify early streaming abort
    const chunkSize = 512;
    for (let offset = 0; offset < zipped.byteLength; offset += chunkSize) {
      if (abortedReason !== null) break;
      const chunk = zipped.subarray(offset, Math.min(offset + chunkSize, zipped.byteLength));
      compressedSeen += chunk.byteLength;
      unzipper.push(chunk, offset + chunkSize >= zipped.byteLength);
    }

    expect(abortedReason).toContain("SNAPSHOT_INVALID_ARCHIVE");
    expect(unzippedSeen).toBeLessThan(rawBomb.byteLength);
  });
});
