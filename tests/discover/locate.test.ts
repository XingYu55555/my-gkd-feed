import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { Client, type Dispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { UndiciSsrfHttpAdapter } from "../../src/adapters/http/index.js";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { ErrorCode, IsolatedError, RepoSlugSchema } from "../../src/contracts/index.js";
import { runDiscover } from "../../src/stages/discover/run-discover.js";
import {
  MockGitHubApi,
  MockSsrfHttp,
  makeDefaultDiscoverConfig,
  makeNeutralSubJson5,
  TempWorkspace
} from "./helpers.js";

const workspaces: TempWorkspace[] = [];
function createWs(): TempWorkspace {
  const ws = new TempWorkspace();
  workspaces.push(ws);
  return ws;
}

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

describe("Discover Locate & Security Scenarios (TC-01, TC-02, TC-03, TC-12, TC-13)", () => {
  it("TC-01: prefers Level 1 feed.meta.json artifactPath over dist/gkd.json5 with 0 Contents API calls", async () => {
    const ws = createWs();
    const repo = RepoSlugSchema.parse("alice/custom-feed-repo");
    const config = makeDefaultDiscoverConfig({
      pinned: [{ type: "repo", repo }]
    });
    await ws.writeConfig(config);

    const httpMock = new MockSsrfHttp();
    httpMock.on(
      "https://raw.githubusercontent.com/alice/custom-feed-repo/main/feed.meta.json",
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "gh:alice/custom-feed-repo",
        kind: "original",
        hop: 0,
        artifactPath: "dist/custom.json5"
      })
    );
    httpMock.on(
      "https://raw.githubusercontent.com/alice/custom-feed-repo/main/dist/custom.json5",
      makeNeutralSubJson5({
        id: 101,
        name: "Custom Path Sub",
        apps: [
          {
            id: "com.example.custom",
            groups: [{ key: 0, name: "Skip", rules: ['[text="CustomSkip"]'] }]
          }
        ]
      })
    );
    httpMock.on(
      "https://raw.githubusercontent.com/alice/custom-feed-repo/main/dist/gkd.json5",
      makeNeutralSubJson5({
        id: 102,
        name: "Fallback Path Sub",
        apps: [
          {
            id: "com.example.fallback",
            groups: [{ key: 0, name: "Skip", rules: ['[text="FallbackSkip"]'] }]
          }
        ]
      })
    );

    const ghMock = new MockGitHubApi();
    const res = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));

    expect(ghMock.contentsCalls).toHaveLength(0);
    expect(res.output.sources).toHaveLength(1);
    const src = res.output.sources[0];
    expect(src?.locateLevel).toBe(1);
    expect(src?.resolvedUrl).toBe(
      "https://raw.githubusercontent.com/alice/custom-feed-repo/main/dist/custom.json5"
    );
    expect(src?.subscriptionMeta.name).toBe("Custom Path Sub");
  });

  it("TC-02: falls back across Level 2 (Contents API), Level 3 (Releases), and Level 4 (README) while skipping version/package files", async () => {
    const ws = createWs();
    const repoA = RepoSlugSchema.parse("alice/level2-repo");
    const repoB = RepoSlugSchema.parse("bob/level3-repo");
    const repoC = RepoSlugSchema.parse("carol/level4-repo");

    const config = makeDefaultDiscoverConfig({
      pinned: [
        { type: "repo", repo: repoA },
        { type: "repo", repo: repoB },
        { type: "repo", repo: repoC }
      ]
    });
    await ws.writeConfig(config);

    const subA = makeNeutralSubJson5({
      id: 201,
      name: "Level 2 Sub",
      apps: [{ id: "com.example.a", groups: [{ key: 0, name: "A", rules: ['[text="A"]'] }] }]
    });
    const subB = makeNeutralSubJson5({
      id: 202,
      name: "Level 3 Sub",
      apps: [{ id: "com.example.b", groups: [{ key: 0, name: "B", rules: ['[text="B"]'] }] }]
    });
    const subC = makeNeutralSubJson5({
      id: 203,
      name: "Level 4 Sub",
      apps: [{ id: "com.example.c", groups: [{ key: 0, name: "C", rules: ['[text="C"]'] }] }]
    });

    const httpMock = new MockSsrfHttp();
    httpMock.on(
      "https://raw.githubusercontent.com/alice/level2-repo/main/dist/author_gkd.json5",
      subA
    );
    httpMock.on(
      "https://raw.githubusercontent.com/alice/level2-repo/main/dist/gkd.version.json5",
      '{"id":201,"version":1}'
    );
    httpMock.on("https://github.com/bob/level3-repo/releases/download/v1/bob_gkd.json5", subB);
    httpMock.on(
      "https://raw.githubusercontent.com/carol/level4-repo/main/README.md",
      [
        "# Carol GKD",
        "Version: https://cdn.jsdelivr.net/gh/carol/level4-repo@main/sub.version.json5",
        "Subscribe: [Main](https://raw.githubusercontent.com/carol/level4-repo/main/custom/carol.json5)",
        "Mirror: [CDN](https://cdn.jsdelivr.net/gh/carol/level4-repo@main/custom/carol.json5)"
      ].join("\n")
    );
    httpMock.on(
      "https://raw.githubusercontent.com/carol/level4-repo/main/custom/carol.json5",
      subC
    );
    httpMock.on("https://cdn.jsdelivr.net/gh/carol/level4-repo@main/custom/carol.json5", subC);

    const ghMock = new MockGitHubApi();
    ghMock.contentsImpl = async (repo, dirPath) => {
      if (repo === repoA && dirPath === "dist") {
        return [
          {
            name: "gkd.version.json5",
            path: "dist/gkd.version.json5",
            type: "file",
            size: 100,
            downloadUrl:
              "https://raw.githubusercontent.com/alice/level2-repo/main/dist/gkd.version.json5"
          },
          {
            name: "package.json",
            path: "dist/package.json",
            type: "file",
            size: 100,
            downloadUrl: null
          },
          {
            name: "author_gkd.json5",
            path: "dist/author_gkd.json5",
            type: "file",
            size: 500,
            downloadUrl:
              "https://raw.githubusercontent.com/alice/level2-repo/main/dist/author_gkd.json5"
          }
        ];
      }
      return [];
    };
    ghMock.releasesImpl = async (repo) => {
      if (repo === repoB) {
        return [
          {
            name: "bob.version.json5",
            size: 50,
            browserDownloadUrl:
              "https://github.com/bob/level3-repo/releases/download/v1/bob.version.json5"
          },
          {
            name: "bob_gkd.json5",
            size: 400,
            browserDownloadUrl:
              "https://github.com/bob/level3-repo/releases/download/v1/bob_gkd.json5"
          }
        ];
      }
      return [];
    };

    const res = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));
    expect(res.output.sources).toHaveLength(3);

    const byId = new Map(res.output.sources.map((s) => [s.sourceId, s]));
    expect(byId.get("gh:alice/level2-repo" as never)?.locateLevel).toBe(2);
    expect(byId.get("gh:bob/level3-repo" as never)?.locateLevel).toBe(3);
    const srcC = byId.get("gh:carol/level4-repo" as never);
    expect(srcC?.locateLevel).toBe(4);
    expect(srcC?.mirrorUrls).toContain(
      "https://cdn.jsdelivr.net/gh/carol/level4-repo@main/custom/carol.json5"
    );
  });

  it("TC-03: blocks bare IP literals, DNS rebinding, 302->169.254.169.254, slow idle stream, oversize & HTML in runDiscover", async () => {
    const ws = createWs();

    const server = http.createServer((req, res) => {
      if (req.url === "/valid.json5") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          makeNeutralSubJson5({
            id: 301,
            name: "Healthy Sub",
            apps: [
              { id: "com.example.ok", groups: [{ key: 0, name: "Ok", rules: ['[text="Ok"]'] }] }
            ]
          })
        );
        return;
      }
      if (req.url === "/redirect-imds.json5") {
        res.writeHead(302, { location: "https://169.254.169.254/latest/meta-data" });
        res.end();
        return;
      }
      if (req.url === "/slow-idle.json5") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write("{");
        const t = setTimeout(() => {
          if (!res.writableEnded) res.end("}");
        }, 400);
        req.on("close", () => clearTimeout(t));
        return;
      }
      if (req.url === "/oversize.json5") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(Buffer.alloc(4096, "a"));
        return;
      }
      if (req.url === "/html.json5") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>blocked</body></html>");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const client = new Client(`http://127.0.0.1:${port}`);
    const loopbackDispatcher = {
      dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
        return client.dispatch({ ...opts, origin: `http://127.0.0.1:${port}` }, handler);
      },
      async close() {
        await client.close();
      },
      async destroy() {
        await client.destroy();
      }
    } as unknown as Dispatcher;

    const realAdapter = new UndiciSsrfHttpAdapter({ dispatcher: loopbackDispatcher });

    // Also verify real UndiciSsrfHttpAdapter without dispatcher blocks bare IPs, bad scheme/port/userinfo, and DNS rebinding
    const strictAdapter = new UndiciSsrfHttpAdapter({
      lookupFn: (_host, opts, cb) => {
        const isAll = Boolean(opts && typeof opts === "object" && "all" in opts && opts.all);
        if (isAll) {
          cb(null, [
            { address: "192.0.2.1", family: 4 },
            { address: "127.0.0.1", family: 4 }
          ]);
        } else {
          cb(null, "127.0.0.1", 4);
        }
      }
    });

    try {
      await expect(
        strictAdapter.fetch("http://feed.example.test/valid.json5", {
          maxBytes: 1024,
          ttfbTimeoutMs: 500,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_SSRF_BLOCKED });

      await expect(
        strictAdapter.fetch("https://feed.example.test:8443/valid.json5", {
          maxBytes: 1024,
          ttfbTimeoutMs: 500,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_SSRF_BLOCKED });

      await expect(
        strictAdapter.fetch("https://user:pass@feed.example.test/valid.json5", {
          maxBytes: 1024,
          ttfbTimeoutMs: 500,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_SSRF_BLOCKED });

      await expect(
        strictAdapter.fetch("https://rebind.example.test/valid.json5", {
          maxBytes: 1024,
          ttfbTimeoutMs: 500,
          idleTimeoutMs: 500,
          totalTimeoutMs: 1000,
          maxRedirects: 0
        })
      ).rejects.toMatchObject({ code: ErrorCode.ERR_SSRF_BLOCKED });

      const config = makeDefaultDiscoverConfig({
        pinned: [
          { type: "url", id: "ok", url: "https://mock.example.test/valid.json5" },
          { type: "url", id: "ip-v4", url: "https://127.0.0.1/a.json5" },
          { type: "url", id: "ip-v6", url: "https://[::1]/a.json5" },
          { type: "url", id: "ip-dec", url: "https://2130706433/a.json5" },
          { type: "url", id: "redir-imds", url: "https://mock.example.test/redirect-imds.json5" },
          { type: "url", id: "slow", url: "https://mock.example.test/slow-idle.json5" },
          { type: "url", id: "oversize", url: "https://mock.example.test/oversize.json5" },
          { type: "url", id: "html", url: "https://mock.example.test/html.json5" }
        ],
        limits: {
          maxSubscriptionBytes: 1024,
          maxMetaBytes: 256 * 1024,
          maxDocBytes: 1024 * 1024,
          maxJsonDepth: 32,
          ttfbTimeoutMs: 1000,
          idleTimeoutMs: 120,
          totalTimeoutMs: 2000,
          maxConcurrency: 5,
          maxRedirects: 3,
          maxEntriesPerSeed: 100,
          maxAggregatorHop: 1,
          maxConsecutiveFailures: 3
        }
      });
      await ws.writeConfig(config);

      const res = await runDiscover(ws.makeDeps({ ssrfHttp: realAdapter }));
      expect(res.output.sources).toHaveLength(1);

      const codesByUrl = new Map(res.candidates.items.map((i) => [i.primaryUrl, i.reasonCode]));
      expect(codesByUrl.get("https://127.0.0.1/a.json5")).toBe(ErrorCode.ERR_SSRF_BLOCKED);
      expect(codesByUrl.get("https://[::1]/a.json5")).toBe(ErrorCode.ERR_SSRF_BLOCKED);
      expect(codesByUrl.get("https://127.0.0.1/a.json5")).toBe(ErrorCode.ERR_SSRF_BLOCKED);
      expect(codesByUrl.get("https://mock.example.test/redirect-imds.json5")).toBe(
        ErrorCode.ERR_SSRF_BLOCKED
      );
      expect(codesByUrl.get("https://mock.example.test/slow-idle.json5")).toBe(
        ErrorCode.ERR_TIMEOUT
      );
      expect(codesByUrl.get("https://mock.example.test/oversize.json5")).toBe(
        ErrorCode.ERR_SIZE_LIMIT
      );
      expect(codesByUrl.get("https://mock.example.test/html.json5")).toBe(
        ErrorCode.ERR_HTML_RESPONSE
      );
    } finally {
      await strictAdapter.close();
      await realAdapter.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("TC-12: feed.meta.json artifactPath beats external feedUrl, and traversal/invalid meta aborts with NO fallback", async () => {
    const ws = createWs();
    const repoGood = RepoSlugSchema.parse("alice/meta-priority");
    const repoTraversal1 = RepoSlugSchema.parse("evil/traversal-dotdot");
    const repoTraversal2 = RepoSlugSchema.parse("evil/traversal-encoded");

    const config = makeDefaultDiscoverConfig({
      pinned: [
        { type: "repo", repo: repoGood },
        { type: "repo", repo: repoTraversal1 },
        { type: "repo", repo: repoTraversal2 }
      ]
    });
    await ws.writeConfig(config);

    const httpMock = new MockSsrfHttp();
    httpMock.on(
      "https://raw.githubusercontent.com/alice/meta-priority/main/feed.meta.json",
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "gh:alice/meta-priority",
        kind: "original",
        hop: 0,
        artifactPath: "dist/feed.json5",
        feedUrl: "https://external.example.com/should-be-ignored.json5"
      })
    );
    httpMock.on(
      "https://raw.githubusercontent.com/alice/meta-priority/main/dist/feed.json5",
      makeNeutralSubJson5({
        id: 1201,
        name: "Same Repo Feed",
        apps: [{ id: "com.example.good", groups: [{ key: 0, name: "G", rules: ['[text="G"]'] }] }]
      })
    );

    // Evil repos ALSO have valid dist/gkd.json5 which MUST NOT be fallen back to!
    const evilValidSub = makeNeutralSubJson5({
      id: 1202,
      name: "Evil Fallback Bait",
      apps: [{ id: "com.example.evil", groups: [{ key: 0, name: "E", rules: ['[text="E"]'] }] }]
    });
    httpMock.on(
      "https://raw.githubusercontent.com/evil/traversal-dotdot/main/feed.meta.json",
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "gh:evil/traversal-dotdot",
        kind: "original",
        hop: 0,
        artifactPath: "../other/evil.json5"
      })
    );
    httpMock.on(
      "https://raw.githubusercontent.com/evil/traversal-dotdot/main/dist/gkd.json5",
      evilValidSub
    );
    httpMock.on(
      "https://raw.githubusercontent.com/evil/traversal-encoded/main/feed.meta.json",
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "gh:evil/traversal-encoded",
        kind: "original",
        hop: 0,
        artifactPath: "dist/%2e%2e/evil.json5"
      })
    );
    httpMock.on(
      "https://raw.githubusercontent.com/evil/traversal-encoded/main/dist/gkd.json5",
      evilValidSub
    );

    const ghMock = new MockGitHubApi();
    const res = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));

    expect(res.output.sources).toHaveLength(1);
    expect(res.output.sources[0]?.resolvedUrl).toBe(
      "https://raw.githubusercontent.com/alice/meta-priority/main/dist/feed.json5"
    );
    expect(
      httpMock.requests.some(
        (r) => r.url === "https://external.example.com/should-be-ignored.json5"
      )
    ).toBe(false);
    expect(
      httpMock.requests.some(
        (r) => r.url.includes("evil/traversal-") && r.url.endsWith("dist/gkd.json5")
      )
    ).toBe(false);

    const cand1 = res.candidates.items.find((i) => i.sourceId === "gh:evil/traversal-dotdot");
    const cand2 = res.candidates.items.find((i) => i.sourceId === "gh:evil/traversal-encoded");
    expect(cand1?.reasonCode).toBe(ErrorCode.ERR_INVALID_FEED_META);
    expect(cand2?.reasonCode).toBe(ErrorCode.ERR_INVALID_FEED_META);
  });

  it("TC-13: strips conditional headers & refuses 304/DEGRADED_CACHED on missing/corrupt blob, and prunes orphan cache files", async () => {
    const ws = createWs();
    const repo1 = RepoSlugSchema.parse("alice/cache-check-1");
    const repo2 = RepoSlugSchema.parse("bob/cache-check-2");

    const config = makeDefaultDiscoverConfig({
      pinned: [
        { type: "repo", repo: repo1 },
        { type: "repo", repo: repo2 }
      ]
    });
    await ws.writeConfig(config);

    const sub1 = makeNeutralSubJson5({
      id: 1301,
      name: "Sub 1",
      apps: [{ id: "com.example.one", groups: [{ key: 0, name: "G1", rules: ['[text="1"]'] }] }]
    });
    const sub2 = makeNeutralSubJson5({
      id: 1302,
      name: "Sub 2",
      apps: [{ id: "com.example.two", groups: [{ key: 0, name: "G2", rules: ['[text="2"]'] }] }]
    });

    const httpMock = new MockSsrfHttp();
    httpMock.on(
      "https://raw.githubusercontent.com/alice/cache-check-1/main/dist/gkd.json5",
      (u) => ({
        status: 200,
        finalUrl: u,
        contentType: "application/json",
        etag: '"e1"',
        body: new TextEncoder().encode(sub1)
      })
    );
    httpMock.on("https://raw.githubusercontent.com/bob/cache-check-2/main/dist/gkd.json5", (u) => ({
      status: 200,
      finalUrl: u,
      contentType: "application/json",
      etag: '"e2"',
      body: new TextEncoder().encode(sub2)
    }));

    const ghMock = new MockGitHubApi();
    const run1 = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock, githubApi: ghMock }));
    expect(run1.output.sources).toHaveLength(2);

    const src0 = run1.output.sources[0];
    const src1 = run1.output.sources[1];
    expect(src0).toBeDefined();
    expect(src1).toBeDefined();
    if (!src0 || !src1) return;
    const blob1Path = path.join(ws.root, src0.cachedBlobPath);
    const blob2Path = path.join(ws.root, src1.cachedBlobPath);

    // Tamper blob 1, delete blob 2, and place orphan files in cache dirs
    writeFileSync(blob1Path, "corrupted-content");
    rmSync(blob2Path);
    const orphanBlob = path.join(ws.root, ".cache/discover/blobs/orphan0000.json5");
    const orphanFp = path.join(ws.root, ".cache/discover/fingerprints/orphan0000.json");
    await writeFileAtomic(orphanBlob, "orphan");
    await writeFileAtomic(orphanFp, "{}");

    // Round 2:
    // - repo1 gets 200 full refill (must NOT receive etag / If-None-Match!)
    // - repo2 gets 503 (must NOT fall back to DEGRADED_CACHED because blob was deleted!)
    const httpMock2 = new MockSsrfHttp();
    httpMock2.on(
      "https://raw.githubusercontent.com/alice/cache-check-1/main/dist/gkd.json5",
      (u, opts) => {
        expect(opts.etag).toBeUndefined();
        expect(opts.lastModified).toBeUndefined();
        return {
          status: 200,
          finalUrl: u,
          contentType: "application/json",
          etag: '"e1-refilled"',
          body: new TextEncoder().encode(sub1)
        };
      }
    );
    httpMock2.on("https://raw.githubusercontent.com/bob/cache-check-2/main/dist/gkd.json5", () => {
      throw new IsolatedError(ErrorCode.ERR_HTTP_STATUS, "HTTP 503 Service Unavailable");
    });

    const run2 = await runDiscover(ws.makeDeps({ ssrfHttp: httpMock2, githubApi: ghMock }));
    expect(run2.output.sources).toHaveLength(1);
    expect(run2.output.sources[0]?.sourceId).toBe("gh:alice/cache-check-1");
    expect(run2.output.stats.degradedCachedCount).toBe(0);

    const bobCand = run2.candidates.items.find((i) => i.sourceId === "gh:bob/cache-check-2");
    expect(bobCand?.disposition).toBe("PROBE_ERROR");

    // Verify orphan GC removed orphan files & unreferenced files
    expect(existsSync(orphanBlob)).toBe(false);
    expect(existsSync(orphanFp)).toBe(false);
    expect(readdirSync(path.join(ws.root, ".cache/discover/blobs"))).toHaveLength(1);
  });
});
