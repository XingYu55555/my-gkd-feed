import { ErrorCode, ExitCode, FatalError } from "../../../contracts/index.js";

export { computeDisplayDigest } from "../../../domain/index.js";

export const DEFAULT_MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function assertOutputSizeLimit(serializedJson: string, maxBytes: number): void {
  const byteSize = utf8ByteLength(serializedJson);
  if (byteSize > maxBytes) {
    throw new FatalError(
      ErrorCode.ERR_OUTPUT_SIZE_LIMIT,
      ExitCode.SECURITY_OR_FUSE_ABORT,
      `Compiled dist/gkd.json5 size (${byteSize} bytes) exceeds limit (${maxBytes} bytes); use allowlist or narrow categories/sources`
    );
  }
}
