import http from "node:http";
import type net from "node:net";
import zlib from "node:zlib";
import { Client, type Dispatcher, MockAgent } from "undici";
import { describe, expect, it } from "vitest";
import { GitHubRestAdapter } from "../../src/adapters/github/index.js";
import {
  inferRepoSlugFromUrl,
  isBlockedIp,
  UndiciSsrfHttpAdapter,
  validateSsrfRequestUrl
} from "../../src/adapters/http/index.js";
import {
  ErrorCode,
  IsolatedError,
  RepoSlugSchema,
  type SsrfHttpPort,
  type SsrfHttpRequestOptions,
  type SsrfHttpResponse
} from "../../src/contracts/index.js";
import { runSsrfHttpPortContractTests } from "../contracts/ports/ssrf-http.contract.js";

class InMemoryFakeSsrfHttp implements SsrfHttpPort {
  async fetch(url: string, options: SsrfHttpRequestOptions): Promise<SsrfHttpResponse> {
    let current = validateSsrfRequestUrl(url, options).toString();
    for (let hop = 0; ; hop += 1) {
      const u = new URL(current);
      if (u.pathname === "/redirect-ok") {
        if (hop >= options.maxRedirects) {
          throw new IsolatedError(ErrorCode.ERR_TOO_MANY_REDIRECTS, "Too many redirects");
        }
        current = validateSsrfRequestUrl(`${u.origin}/ok.json5`, options).toString();
        continue;
      }
      if (u.pathname === "/redirect-ssrf") {
        if (hop >= options.maxRedirects) {
          throw new IsolatedError(ErrorCode.ERR_TOO_MANY_REDIRECTS, "Too many redirects");
        }
        current = validateSsrfRequestUrl("https://169.254.169.254/latest", options).toString();
        continue;
      }
      if (u.pathname === "/redirect-blacklist") {
        if (hop >= options.maxRedirects) {
          throw new IsolatedError(ErrorCode.ERR_TOO_MANY_REDIRECTS, "Too many redirects");
        }
        current = validateSsrfRequestUrl(`${u.origin}/evil/gkd.json5`, options).toString();
        continue;
      }
      if (u.pathname === "/redirect-loop") {
        if (hop >= options.maxRedirects) {
          throw new IsolatedError(ErrorCode.ERR_TOO_MANY_REDIRECTS, "Too many redirects");
        }
        current = validateSsrfRequestUrl(`${u.origin}/redirect-loop`, options).toString();
        continue;
      }
      if (u.pathname === "/ok.json5") {
        if (options.etag === '"v1"' || options.lastModified === "Wed, 01 Jan 2026 00:00:00 GMT") {
          return {
            status: 304,
            finalUrl: current,
            etag: '"v1"',
            lastModified: "Wed, 01 Jan 2026 00:00:00 GMT"
          };
        }
        return {
          status: 200,
          finalUrl: current,
          contentType: "application/json",
          etag: '"v1"',
          lastModified: "Wed, 01 Jan 2026 00:00:00 GMT",
          body: new TextEncoder().encode(
            '{ id: 1, name: "Fake", version: 1, apps: [{ id: "com.example.demo" }] }'
          )
        };
      }
      if (u.pathname === "/oversize") {
        const size = 4096;
        if (size > options.maxBytes) {
          throw new IsolatedError(ErrorCode.ERR_SIZE_LIMIT, "Size limit exceeded");
        }
        return {
          status: 200,
          finalUrl: current,
          contentType: "application/json",
          body: new Uint8Array(size)
        };
      }
      if (u.pathname === "/html-header" || u.pathname === "/html-bom") {
        throw new IsolatedError(ErrorCode.ERR_HTML_RESPONSE, "HTML response blocked");
      }
      if (u.pathname === "/empty") {
        throw new IsolatedError(ErrorCode.ERR_EMPTY_PAYLOAD, "Empty payload");
      }
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, `HTTP 404 for ${current}`);
    }
  }
}

function createLoopbackDispatcher(port: number): {
  dispatcher: Dispatcher;
  close: () => Promise<void>;
} {
  const client = new Client(`http://127.0.0.1:${port}`);
  const origin = `http://127.0.0.1:${port}`;
  const mockAgent = new MockAgent();
  // Delegate dispatch directly to the real loopback HTTP Client so real TCP/chunks/headers run
  const dispatcher = {
    dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
      return client.dispatch({ ...opts, origin }, handler);
    },
    async close() {
      await client.close();
      await mockAgent.close();
    },
    async destroy() {
      await client.destroy();
      await mockAgent.destroy();
    }
  } as unknown as Dispatcher;
  return {
    dispatcher,
    close: async () => {
      await client.close();
      await mockAgent.close();
    }
  };
}

function createContractHttpServer(): Promise<{
  server: http.Server;
  port: number;
  lastAcceptEncoding: () => string | undefined;
}> {
  let acceptEncoding: string | undefined;
  const server = http.createServer((req, res) => {
    acceptEncoding = req.headers["accept-encoding"];
    const reqPath = req.url ?? "/";

    if (reqPath === "/ok.json5") {
      if (
        req.headers["if-none-match"] === '"v1"' ||
        req.headers["if-modified-since"] === "Wed, 01 Jan 2026 00:00:00 GMT"
      ) {
        res.writeHead(304, {
          etag: '"v1"',
          "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT"
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        etag: '"v1"',
        "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT"
      });
      res.end('{ id: 1, name: "Real", version: 1, apps: [{ id: "com.example.demo" }] }');
      return;
    }

    if (reqPath === "/redirect-ok") {
      res.writeHead(302, { location: "https://feed.example.test/ok.json5" });
      res.end();
      return;
    }

    if (reqPath === "/redirect-ssrf") {
      res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data" });
      res.end();
      return;
    }

    if (reqPath === "/redirect-blacklist") {
      res.writeHead(307, { location: "https://feed.example.test/evil/gkd.json5" });
      res.end();
      return;
    }

    if (reqPath === "/redirect-loop") {
      res.writeHead(308, { location: "https://feed.example.test/redirect-loop" });
      res.end();
      return;
    }

    if (reqPath === "/oversize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(Buffer.alloc(8192, "x"));
      return;
    }

    if (reqPath === "/html-header") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('{"not":"html"}');
      return;
    }

    if (reqPath === "/html-bom") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("\uFEFF   \n<html><body>login</body></html>");
      return;
    }

    if (reqPath === "/empty") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("");
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        server,
        port: addr.port,
        lastAcceptEncoding: () => acceptEncoding
      });
    });
  });
}

runSsrfHttpPortContractTests("InMemoryFake", async () => ({
  client: new InMemoryFakeSsrfHttp(),
  baseOrigin: "https://feed.example.test"
}));

runSsrfHttpPortContractTests("UndiciSsrfHttpAdapter", async () => {
  const { server, port } = await createContractHttpServer();
  const loopback = createLoopbackDispatcher(port);
  const adapter = new UndiciSsrfHttpAdapter({ dispatcher: loopback.dispatcher });
  return {
    client: adapter,
    baseOrigin: "https://feed.example.test",
    cleanup: async () => {
      await adapter.close();
      await loopback.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
});

describe("UndiciSsrfHttpAdapter security & transport tests", () => {
  it("blocks all private/reserved IPv4 & IPv6 CIDR ranges and infers repos from proxy URLs", () => {
    expect(isBlockedIp("0.0.0.1")).toBe(true);
    expect(isBlockedIp("10.255.0.1")).toBe(true);
    expect(isBlockedIp("100.64.0.1")).toBe(true);
    expect(isBlockedIp("100.127.255.254")).toBe(true);
    expect(isBlockedIp("100.128.0.1")).toBe(false);
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("169.254.169.254")).toBe(true);
    expect(isBlockedIp("172.16.0.1")).toBe(true);
    expect(isBlockedIp("172.31.255.254")).toBe(true);
    expect(isBlockedIp("172.32.0.1")).toBe(false);
    expect(isBlockedIp("192.168.0.1")).toBe(true);
    expect(isBlockedIp("224.0.0.1")).toBe(true);
    expect(isBlockedIp("240.0.0.1")).toBe(true);
    expect(isBlockedIp("93.184.216.34")).toBe(false);

    expect(isBlockedIp("::")).toBe(true);
    expect(isBlockedIp("::1")).toBe(true);
    expect(isBlockedIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIp("::ffff:8.8.8.8")).toBe(false);
    expect(isBlockedIp("64:ff9b::1")).toBe(true);
    expect(isBlockedIp("64:ff9b:1::1")).toBe(true);
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("fd12::1")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
    expect(isBlockedIp("febf::1")).toBe(true);
    expect(isBlockedIp("ff02::1")).toBe(true);
    expect(isBlockedIp("2606:4700:4700::1111")).toBe(false);

    expect(
      inferRepoSlugFromUrl(
        "https://ghfast.top/https://raw.githubusercontent.com/Example-Owner/Sub-Repo/main/dist/gkd.json5"
      )
    ).toBe("example-owner/sub-repo");
    expect(
      inferRepoSlugFromUrl("https://cdn.jsdelivr.net/gh/Example-Owner/Sub-Repo@main/dist/gkd.json5")
    ).toBe("example-owner/sub-repo");
  });

  it("blocks DNS rebinding via connect.lookup (supporting options.all === true and single-address cb)", async () => {
    const observedAllFlags: Array<boolean | undefined> = [];
    let callCount = 0;

    const adapter = new UndiciSsrfHttpAdapter({
      lookupFn: (_hostname, options, cb) => {
        callCount += 1;
        const isAll = Boolean(
          options && typeof options === "object" && "all" in options && options.all === true
        );
        observedAllFlags.push(isAll);

        // 1st call returns TEST-NET-1, 2nd call rebinds to include 127.0.0.1
        const addrs =
          callCount === 1
            ? [{ address: "192.0.2.1", family: 4 }]
            : [
                { address: "192.0.2.1", family: 4 },
                { address: "127.0.0.1", family: 4 }
              ];

        if (isAll) {
          cb(null, addrs);
        } else {
          // Return 127.0.0.1 on single-address mode to test both branches
          cb(null, callCount === 1 ? "192.0.2.1" : "127.0.0.1", 4);
        }
      }
    });

    try {
      // Call 1 passes lookup (192.0.2.1) and times out at connect/TTFB without touching loopback
      await expect(
        adapter.fetch("https://rebind.example.test/gkd.json5", {
          maxBytes: 1024,
          ttfbTimeoutMs: 120,
          idleTimeoutMs: 120,
          totalTimeoutMs: 250,
          maxRedirects: 0
        })
      ).rejects.toThrow();

      // Call 2 is immediately blocked in connect.lookup with ERR_SSRF_BLOCKED
      try {
        await adapter.fetch("https://rebind.example.test/gkd.json5", {
          maxBytes: 1024,
          ttfbTimeoutMs: 2000,
          idleTimeoutMs: 2000,
          totalTimeoutMs: 2000,
          maxRedirects: 0
        });
        expect.unreachable("Expected ERR_SSRF_BLOCKED");
      } catch (err) {
        expect(err).toBeInstanceOf(IsolatedError);
        expect((err as IsolatedError).code).toBe(ErrorCode.ERR_SSRF_BLOCKED);
      }

      expect(callCount).toBe(2);
      expect(observedAllFlags.length).toBe(2);
    } finally {
      await adapter.close();
    }
  });

  it("enforces Accept-Encoding: identity, caps gzip bombs, and triggers TTFB/idle/total timeouts", async () => {
    const bigPayload = Buffer.alloc(256 * 1024, "a");
    const gzipped = zlib.gzipSync(bigPayload);
    let lastAcceptEncoding: string | undefined;

    const server = http.createServer((req, res) => {
      lastAcceptEncoding = req.headers["accept-encoding"];
      if (req.url === "/gzip-bomb") {
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip"
        });
        res.end(gzipped);
        return;
      }
      if (req.url === "/slow-ttfb") {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
          }
        }, 400);
        return;
      }
      if (req.url === "/slow-idle") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"a":');
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end("1}");
        }, 400);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      if (req.url === "/slow-total") {
        res.writeHead(200, { "content-type": "application/json" });
        const interval = setInterval(() => {
          if (!res.writableEnded) {
            res.write(" ");
          }
        }, 50);
        req.on("close", () => clearInterval(interval));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const loopback = createLoopbackDispatcher(port);
    const adapter = new UndiciSsrfHttpAdapter({ dispatcher: loopback.dispatcher });

    try {
      const okRes = await adapter.fetch("https://feed.example.test/ok", {
        maxBytes: 4096,
        ttfbTimeoutMs: 1000,
        idleTimeoutMs: 1000,
        totalTimeoutMs: 2000,
        maxRedirects: 0
      });
      expect(okRes.status).toBe(200);
      expect(lastAcceptEncoding).toBe("identity");

      // Gzip bomb exceeds decompressed maxBytes (32 KiB)
      await expect(
        adapter.fetch("https://feed.example.test/gzip-bomb", {
          maxBytes: 32 * 1024,
          ttfbTimeoutMs: 2000,
          idleTimeoutMs: 2000,
          totalTimeoutMs: 5000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_SIZE_LIMIT });

      // TTFB timeout
      await expect(
        adapter.fetch("https://feed.example.test/slow-ttfb", {
          maxBytes: 4096,
          ttfbTimeoutMs: 100,
          idleTimeoutMs: 2000,
          totalTimeoutMs: 2000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_TIMEOUT });

      // Idle timeout (headers arrive immediately, body stalls between chunks)
      await expect(
        adapter.fetch("https://feed.example.test/slow-idle", {
          maxBytes: 4096,
          ttfbTimeoutMs: 2000,
          idleTimeoutMs: 100,
          totalTimeoutMs: 2000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_TIMEOUT });

      // Total timeout (chunks trickle every 50ms < idleTimeoutMs, exceeds totalTimeoutMs)
      await expect(
        adapter.fetch("https://feed.example.test/slow-total", {
          maxBytes: 4096,
          ttfbTimeoutMs: 2000,
          idleTimeoutMs: 500,
          totalTimeoutMs: 180,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_TIMEOUT });
    } finally {
      await adapter.close();
      await loopback.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("GitHubRestAdapter tests", () => {
  it("isolates Bearer token to apiBaseUrl, tracks rate limits, handles 304/403/429, and implements all endpoints", async () => {
    const authHeadersReceived: Array<string | undefined> = [];
    const externalAuthHeaders: Array<string | undefined> = [];

    const externalServer = http.createServer((req, res) => {
      externalAuthHeaders.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          full_name: "a/b",
          archived: false,
          disabled: false,
          default_branch: "main",
          stargazers_count: 1,
          size: 10
        })
      );
    });
    await new Promise<void>((resolve) => externalServer.listen(0, "127.0.0.1", resolve));
    const externalPort = (externalServer.address() as net.AddressInfo).port;

    const apiServer = http.createServer((req, res) => {
      authHeadersReceived.push(req.headers.authorization);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname === "/search/repositories") {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-ratelimit-remaining": "29",
          "x-ratelimit-reset": "1800000000"
        });
        res.end(
          JSON.stringify({
            items: [
              {
                full_name: "alice/sub-one",
                archived: false,
                disabled: false,
                default_branch: "main",
                stargazers_count: 42,
                size: 120,
                pushed_at: "2026-12-01T00:00:00Z"
              }
            ]
          })
        );
        return;
      }

      if (url.pathname === "/repos/alice/sub-one") {
        if (req.headers["if-none-match"] === '"repo-v1"') {
          res.writeHead(304, {
            etag: '"repo-v1"',
            "x-ratelimit-remaining": "29",
            "x-ratelimit-reset": "1800000000"
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          etag: '"repo-v1"',
          "x-ratelimit-remaining": "998",
          "x-ratelimit-reset": "1800000000"
        });
        res.end(
          JSON.stringify({
            full_name: "alice/sub-one",
            archived: false,
            disabled: false,
            default_branch: "main",
            stargazers_count: 42,
            size: 120
          })
        );
        return;
      }

      if (url.pathname === "/repos/alice/sub-one/contents/dist") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              name: "gkd.json5",
              path: "dist/gkd.json5",
              type: "file",
              size: 1024,
              download_url: "https://raw.githubusercontent.com/alice/sub-one/main/dist/gkd.json5"
            }
          ])
        );
        return;
      }

      if (url.pathname === "/repos/alice/sub-one/contents/missing") {
        res.writeHead(404);
        res.end();
        return;
      }

      if (url.pathname === "/repos/alice/sub-one/releases/latest") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            assets: [
              {
                name: "sub.json5",
                size: 2048,
                browser_download_url:
                  "https://github.com/alice/sub-one/releases/download/v1/sub.json5"
              }
            ]
          })
        );
        return;
      }

      if (url.pathname === "/repos/alice/redirect-external") {
        res.writeHead(302, {
          location: `http://127.0.0.1:${externalPort}/repos/a/b`
        });
        res.end();
        return;
      }

      if (url.pathname === "/repos/alice/rate-limited-403") {
        res.writeHead(403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1800000100"
        });
        res.end(JSON.stringify({ message: "API rate limit exceeded" }));
        return;
      }

      if (url.pathname === "/repos/alice/rate-limited-429") {
        res.writeHead(429, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1800000200"
        });
        res.end(JSON.stringify({ message: "Secondary rate limit" }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    const apiPort = (apiServer.address() as net.AddressInfo).port;

    const adapter = new GitHubRestAdapter({
      token: "ghp_secret_token_never_leak",
      apiBaseUrl: `http://127.0.0.1:${apiPort}`
    });

    try {
      expect(adapter.hasToken()).toBe(true);
      expect(adapter.getRateLimit()).toBeNull();

      const searchRes = await adapter.searchRepositories({
        query: "topic:gkd-subscription",
        sort: "stars",
        perPage: 10
      });
      expect(searchRes).toHaveLength(1);
      expect(searchRes[0]?.fullName).toBe("alice/sub-one");
      expect(adapter.getRateLimit()).toEqual({ remaining: 29, resetAtEpochSec: 1800000000 });

      const repoSlug = RepoSlugSchema.parse("alice/sub-one");
      const meta200 = await adapter.getRepoMeta(repoSlug);
      expect(meta200.notModified).toBe(false);
      if (!meta200.notModified) {
        expect(meta200.meta.etag).toBe('"repo-v1"');
      }
      expect(adapter.getRateLimit()?.remaining).toBe(998);

      const meta304 = await adapter.getRepoMeta(repoSlug, '"repo-v1"');
      expect(meta304).toEqual({ notModified: true, etag: '"repo-v1"' });

      const contents = await adapter.listContents(repoSlug, "dist");
      expect(contents).toHaveLength(1);
      expect(contents[0]?.name).toBe("gkd.json5");

      const missingContents = await adapter.listContents(repoSlug, "missing");
      expect(missingContents).toEqual([]);

      const assets = await adapter.getLatestReleaseAssets(repoSlug);
      expect(assets).toHaveLength(1);
      expect(assets[0]?.name).toBe("sub.json5");

      // Redirect to a different origin strips Authorization header!
      await adapter.getRepoMeta(RepoSlugSchema.parse("alice/redirect-external"));
      expect(externalAuthHeaders[0]).toBeUndefined();
      expect(authHeadersReceived.every((h) => h === "Bearer ghp_secret_token_never_leak")).toBe(
        true
      );

      // 403 and 429 trigger ERR_RATE_LIMITED
      await expect(
        adapter.getRepoMeta(RepoSlugSchema.parse("alice/rate-limited-403"))
      ).rejects.toMatchObject({ code: ErrorCode.ERR_RATE_LIMITED });
      expect(adapter.getRateLimit()?.remaining).toBe(0);

      await expect(
        adapter.getRepoMeta(RepoSlugSchema.parse("alice/rate-limited-429"))
      ).rejects.toMatchObject({ code: ErrorCode.ERR_RATE_LIMITED });
    } finally {
      await adapter.close();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
      await new Promise<void>((resolve) => externalServer.close(() => resolve()));
    }
  });

  it("never sends Authorization header when token is absent", async () => {
    let seenAuth: string | undefined;
    const server = http.createServer((req, res) => {
      seenAuth = req.headers.authorization;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    const adapter = new GitHubRestAdapter({ apiBaseUrl: `http://127.0.0.1:${port}` });
    try {
      expect(adapter.hasToken()).toBe(false);
      await adapter.searchRepositories({ query: "gkd", sort: "updated", perPage: 5 });
      expect(seenAuth).toBeUndefined();
    } finally {
      await adapter.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
