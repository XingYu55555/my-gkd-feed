import dns from "node:dns";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { Agent, type Dispatcher, request } from "undici";
import {
  ErrorCode,
  IsolatedError,
  type SsrfHttpPort,
  type SsrfHttpRequestOptions,
  type SsrfHttpResponse
} from "../../contracts/index.js";
import { isBlockedIp } from "./ip-guard.js";
import { validateSsrfRequestUrl } from "./url-guard.js";

export type LookupAddress = { address: string; family: number };

export type LookupFunction = (
  hostname: string,
  options: dns.LookupOptions | number | undefined,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number
  ) => void
) => void;

export interface UndiciSsrfHttpAdapterOptions {
  /** Custom DNS lookup implementation for testing DNS rebinding via real connect.lookup. */
  readonly lookupFn?: LookupFunction;
  /** Optional custom undici Dispatcher (intended only for loopback test transport). */
  readonly dispatcher?: Dispatcher;
}

const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

export function createSsrfSafeLookup(
  baseLookup: LookupFunction = dns.lookup as LookupFunction
): LookupFunction {
  return (hostname, options, callback) => {
    const normalizedOpts: dns.LookupOptions =
      typeof options === "number" ? { family: options } : (options ?? {});
    const isAll = normalizedOpts.all === true;

    baseLookup(hostname, normalizedOpts, (err, addressOrList, family) => {
      if (err) {
        callback(err, isAll ? [] : "", family);
        return;
      }

      if (Array.isArray(addressOrList)) {
        if (addressOrList.length === 0) {
          callback(
            new IsolatedError(
              ErrorCode.ERR_SSRF_BLOCKED,
              `DNS lookup returned no addresses for '${hostname}'`
            ) as unknown as NodeJS.ErrnoException,
            []
          );
          return;
        }
        for (const entry of addressOrList) {
          if (isBlockedIp(entry.address)) {
            callback(
              new IsolatedError(
                ErrorCode.ERR_SSRF_BLOCKED,
                `ERR_SSRF_BLOCKED: resolved private/reserved IP ${entry.address} for '${hostname}'`
              ) as unknown as NodeJS.ErrnoException,
              []
            );
            return;
          }
        }
        callback(null, addressOrList);
        return;
      }

      if (typeof addressOrList !== "string" || isBlockedIp(addressOrList)) {
        callback(
          new IsolatedError(
            ErrorCode.ERR_SSRF_BLOCKED,
            `ERR_SSRF_BLOCKED: resolved private/reserved IP '${String(addressOrList)}' for '${hostname}'`
          ) as unknown as NodeJS.ErrnoException,
          "",
          family
        );
        return;
      }

      callback(null, addressOrList, family);
    });
  };
}

function findIsolatedError(err: unknown, depth = 0): IsolatedError | null {
  if (depth > 5 || err === null || typeof err !== "object") return null;
  if (err instanceof IsolatedError) return err;
  if (err instanceof Error) {
    if (err.message.includes("ERR_SSRF_BLOCKED")) {
      return new IsolatedError(ErrorCode.ERR_SSRF_BLOCKED, err.message, undefined, err);
    }
    if ("cause" in err) {
      return findIsolatedError((err as { cause?: unknown }).cause, depth + 1);
    }
  }
  return null;
}

function getHeaderSingle(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const value = headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function readBodyStreamWithLimits(
  bodyStream: Readable,
  contentEncoding: string,
  options: SsrfHttpRequestOptions,
  totalSignal: AbortSignal
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let totalBytes = 0;
    let rawCompressedBytes = 0;
    const chunks: Buffer[] = [];

    const enc = contentEncoding.trim().toLowerCase();
    const decompressor =
      enc === "gzip" || enc === "x-gzip"
        ? zlib.createGunzip()
        : enc === "deflate"
          ? zlib.createInflate()
          : null;

    const cleanup = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      totalSignal.removeEventListener("abort", onTotalAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      bodyStream.destroy();
      decompressor?.destroy();
      reject(err);
    };

    const resetIdleTimer = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(
          new IsolatedError(
            ErrorCode.ERR_TIMEOUT,
            `Response stream idle timeout exceeded (${options.idleTimeoutMs}ms)`
          )
        );
      }, options.idleTimeoutMs);
    };

    const onTotalAbort = () => {
      const reason = totalSignal.reason;
      const isolated = findIsolatedError(reason);
      fail(
        isolated ??
          new IsolatedError(
            ErrorCode.ERR_TIMEOUT,
            `Request exceeded totalTimeoutMs (${options.totalTimeoutMs}ms)`
          )
      );
    };

    if (totalSignal.aborted) {
      onTotalAbort();
      return;
    }
    totalSignal.addEventListener("abort", onTotalAbort, { once: true });
    resetIdleTimer();

    if (decompressor) {
      bodyStream.on("data", (rawChunk: Buffer) => {
        if (settled) return;
        resetIdleTimer();
        rawCompressedBytes += rawChunk.length;
        if (rawCompressedBytes > options.maxBytes) {
          fail(
            new IsolatedError(
              ErrorCode.ERR_SIZE_LIMIT,
              `Compressed response exceeded maxBytes (${options.maxBytes})`
            )
          );
        }
      });

      bodyStream.on("error", (err) => {
        if (settled) return;
        const isolated = findIsolatedError(err);
        fail(
          isolated ??
            new IsolatedError(
              ErrorCode.ERR_HTTP_STATUS,
              `Response stream error: ${err instanceof Error ? err.message : String(err)}`,
              undefined,
              err
            )
        );
      });

      decompressor.on("data", (chunk: Buffer) => {
        if (settled) return;
        resetIdleTimer();
        totalBytes += chunk.length;
        if (totalBytes > options.maxBytes) {
          fail(
            new IsolatedError(
              ErrorCode.ERR_SIZE_LIMIT,
              `Decompressed response exceeded maxBytes (${options.maxBytes})`
            )
          );
          return;
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      decompressor.on("error", (err) => {
        if (settled) return;
        fail(
          new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `Decompression failed: ${err instanceof Error ? err.message : String(err)}`,
            undefined,
            err
          )
        );
      });

      decompressor.on("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks, totalBytes));
      });

      bodyStream.pipe(decompressor);
      return;
    }

    bodyStream.on("data", (chunk: Buffer) => {
      if (settled) return;
      resetIdleTimer();
      totalBytes += chunk.length;
      if (totalBytes > options.maxBytes) {
        fail(
          new IsolatedError(
            ErrorCode.ERR_SIZE_LIMIT,
            `Response body exceeded maxBytes (${options.maxBytes})`
          )
        );
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    bodyStream.on("error", (err) => {
      if (settled) return;
      const isolated = findIsolatedError(err);
      fail(
        isolated ??
          new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `Response stream error: ${err instanceof Error ? err.message : String(err)}`,
            undefined,
            err
          )
      );
    });

    bodyStream.on("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    });
  });
}

export class UndiciSsrfHttpAdapter implements SsrfHttpPort {
  private readonly dispatcher: Dispatcher;
  private readonly ownsDispatcher: boolean;

  constructor(options: UndiciSsrfHttpAdapterOptions = {}) {
    if (options.dispatcher) {
      this.dispatcher = options.dispatcher;
      this.ownsDispatcher = false;
    } else {
      const safeLookup = createSsrfSafeLookup(options.lookupFn);
      this.dispatcher = new Agent({
        connect: {
          lookup: safeLookup as never
        }
      });
      this.ownsDispatcher = true;
    }
  }

  async close(): Promise<void> {
    if (this.ownsDispatcher) {
      await this.dispatcher.close();
    }
  }

  async fetch(url: string, options: SsrfHttpRequestOptions): Promise<SsrfHttpResponse> {
    let currentUrl = validateSsrfRequestUrl(url, options).toString();

    const totalController = new AbortController();
    const totalTimer = setTimeout(() => {
      totalController.abort(
        new IsolatedError(
          ErrorCode.ERR_TIMEOUT,
          `Request exceeded totalTimeoutMs (${options.totalTimeoutMs}ms)`
        )
      );
    }, options.totalTimeoutMs);

    try {
      for (let hop = 0; ; hop += 1) {
        if (totalController.signal.aborted) {
          throw (
            findIsolatedError(totalController.signal.reason) ??
            new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              `Request exceeded totalTimeoutMs (${options.totalTimeoutMs}ms)`
            )
          );
        }

        const headers: Record<string, string> = {};
        if (options.headers) {
          for (const [k, v] of Object.entries(options.headers)) {
            if (k.toLowerCase() !== "accept-encoding" && k.toLowerCase() !== "authorization") {
              headers[k.toLowerCase()] = v;
            }
          }
        }
        headers["accept-encoding"] = "identity";
        if (options.etag) {
          headers["if-none-match"] = options.etag;
        }
        if (options.lastModified) {
          headers["if-modified-since"] = options.lastModified;
        }

        const attemptController = new AbortController();
        let ttfbTimedOut = false;
        const onTotalAbort = () => attemptController.abort(totalController.signal.reason);
        totalController.signal.addEventListener("abort", onTotalAbort, { once: true });

        const ttfbTimer = setTimeout(() => {
          ttfbTimedOut = true;
          attemptController.abort(
            new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              `TTFB timeout exceeded (${options.ttfbTimeoutMs}ms)`
            )
          );
        }, options.ttfbTimeoutMs);

        let res: Awaited<ReturnType<typeof request>>;
        try {
          res = await request(currentUrl, {
            method: "GET",
            dispatcher: this.dispatcher,
            headers,
            signal: attemptController.signal,
            headersTimeout: options.ttfbTimeoutMs,
            bodyTimeout: options.idleTimeoutMs
          });
        } catch (err) {
          clearTimeout(ttfbTimer);
          totalController.signal.removeEventListener("abort", onTotalAbort);
          if (ttfbTimedOut) {
            throw new IsolatedError(
              ErrorCode.ERR_TIMEOUT,
              `TTFB timeout exceeded (${options.ttfbTimeoutMs}ms)`,
              undefined,
              err
            );
          }
          const isolated =
            findIsolatedError(err) ?? findIsolatedError(attemptController.signal.reason);
          if (isolated) {
            throw isolated;
          }
          if (
            err instanceof Error &&
            (err.name === "HeadersTimeoutError" ||
              err.name === "BodyTimeoutError" ||
              err.name === "ConnectTimeoutError")
          ) {
            throw new IsolatedError(ErrorCode.ERR_TIMEOUT, err.message, undefined, err);
          }
          throw new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `HTTP request failed for ${currentUrl}: ${err instanceof Error ? err.message : String(err)}`,
            undefined,
            err
          );
        }

        clearTimeout(ttfbTimer);
        totalController.signal.removeEventListener("abort", onTotalAbort);

        const respHeaders = res.headers as Record<string, string | string[] | undefined>;
        const etag = getHeaderSingle(respHeaders, "etag");
        const lastModified = getHeaderSingle(respHeaders, "last-modified");

        if (REDIRECT_STATUSES.has(res.statusCode)) {
          res.body.destroy();
          if (hop >= options.maxRedirects) {
            throw new IsolatedError(
              ErrorCode.ERR_TOO_MANY_REDIRECTS,
              `Exceeded maxRedirects (${options.maxRedirects}) starting from ${url}`
            );
          }
          const location = getHeaderSingle(respHeaders, "location");
          if (!location || location.trim().length === 0) {
            throw new IsolatedError(
              ErrorCode.ERR_HTTP_STATUS,
              `HTTP ${res.statusCode} missing Location header for ${currentUrl}`
            );
          }
          let resolvedNext: string;
          try {
            resolvedNext = new URL(location, currentUrl).toString();
          } catch {
            throw new IsolatedError(
              ErrorCode.ERR_SSRF_BLOCKED,
              `Invalid redirect Location '${location}'`
            );
          }
          currentUrl = validateSsrfRequestUrl(resolvedNext, options).toString();
          continue;
        }

        if (res.statusCode === 304) {
          res.body.destroy();
          return {
            status: 304,
            finalUrl: currentUrl,
            ...(etag !== undefined ? { etag } : {}),
            ...(lastModified !== undefined ? { lastModified } : {})
          };
        }

        if (res.statusCode !== 200) {
          res.body.destroy();
          throw new IsolatedError(
            ErrorCode.ERR_HTTP_STATUS,
            `HTTP ${res.statusCode} for ${currentUrl}`
          );
        }

        const contentType = getHeaderSingle(respHeaders, "content-type") ?? "";
        if (contentType.toLowerCase().includes("text/html")) {
          res.body.destroy();
          throw new IsolatedError(
            ErrorCode.ERR_HTML_RESPONSE,
            `Unexpected HTML response (Content-Type: ${contentType}) at ${currentUrl}`
          );
        }

        const contentEncoding = getHeaderSingle(respHeaders, "content-encoding") ?? "";
        const bodyBuf = await readBodyStreamWithLimits(
          res.body as unknown as Readable,
          contentEncoding,
          options,
          totalController.signal
        );

        if (bodyBuf.byteLength === 0) {
          throw new IsolatedError(
            ErrorCode.ERR_EMPTY_PAYLOAD,
            `Empty response body from ${currentUrl}`
          );
        }

        const headText = new TextDecoder("utf-8").decode(
          bodyBuf.subarray(0, Math.min(bodyBuf.byteLength, 4096))
        );
        const trimmedHead = headText.replace(/^\uFEFF/, "").trimStart();
        if (trimmedHead.startsWith("<")) {
          throw new IsolatedError(
            ErrorCode.ERR_HTML_RESPONSE,
            `HTML/XML markup detected in response body from ${currentUrl}`
          );
        }
        if (trimmedHead.length === 0) {
          const fullTrimmed = new TextDecoder("utf-8")
            .decode(bodyBuf)
            .replace(/^\uFEFF/, "")
            .trimStart();
          if (fullTrimmed.length === 0) {
            throw new IsolatedError(
              ErrorCode.ERR_EMPTY_PAYLOAD,
              `Whitespace-only response body from ${currentUrl}`
            );
          }
          if (fullTrimmed.startsWith("<")) {
            throw new IsolatedError(
              ErrorCode.ERR_HTML_RESPONSE,
              `HTML/XML markup detected in response body from ${currentUrl}`
            );
          }
        }

        return {
          status: 200,
          finalUrl: currentUrl,
          contentType,
          ...(etag !== undefined ? { etag } : {}),
          ...(lastModified !== undefined ? { lastModified } : {}),
          body: new Uint8Array(bodyBuf.buffer, bodyBuf.byteOffset, bodyBuf.byteLength)
        };
      }
    } finally {
      clearTimeout(totalTimer);
    }
  }
}
