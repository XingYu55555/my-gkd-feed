import { describe, expect, it } from "vitest";
import {
  ErrorCode,
  IsolatedError,
  RepoSlugSchema,
  type SsrfHttpPort
} from "../../../src/contracts/index.js";

export interface SsrfHttpHarness {
  readonly client: SsrfHttpPort;
  readonly baseOrigin: string; // e.g. "https://feed.example.test"
  readonly cleanup?: () => Promise<void>;
}

const DEFAULT_OPTS = {
  maxBytes: 1024 * 1024,
  ttfbTimeoutMs: 5000,
  idleTimeoutMs: 5000,
  totalTimeoutMs: 10_000,
  maxRedirects: 3
} as const;

async function expectIsolatedError(
  promise: Promise<unknown>,
  expectedCode: ErrorCode
): Promise<IsolatedError> {
  try {
    await promise;
    expect.unreachable(`Expected IsolatedError(${expectedCode}) but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(IsolatedError);
    const iso = err as IsolatedError;
    expect(iso.code).toBe(expectedCode);
    return iso;
  }
}

export function runSsrfHttpPortContractTests(
  label: string,
  createHarness: () => Promise<SsrfHttpHarness>
): void {
  describe(`SsrfHttpPort Contract Tests (${label})`, () => {
    it("fetches valid HTTPS JSON5 payload and supports conditional 304", async () => {
      const harness = await createHarness();
      try {
        const res1 = await harness.client.fetch(`${harness.baseOrigin}/ok.json5`, DEFAULT_OPTS);
        expect(res1.status).toBe(200);
        if (res1.status === 200) {
          expect(new TextDecoder().decode(res1.body)).toContain("com.example.demo");
          expect(res1.etag).toBe('"v1"');
          expect(res1.lastModified).toBeDefined();
        }

        const res304 = await harness.client.fetch(`${harness.baseOrigin}/ok.json5`, {
          ...DEFAULT_OPTS,
          etag: '"v1"'
        });
        expect(res304.status).toBe(304);

        const res304Lm = await harness.client.fetch(`${harness.baseOrigin}/ok.json5`, {
          ...DEFAULT_OPTS,
          lastModified: "Wed, 01 Jan 2026 00:00:00 GMT"
        });
        expect(res304Lm.status).toBe(304);
      } finally {
        await harness.cleanup?.();
      }
    });

    it("blocks non-HTTPS, non-443 ports, userinfo, and private/reserved bare IP literals", async () => {
      const harness = await createHarness();
      try {
        const badUrls = [
          "http://feed.example.test/ok.json5",
          "https://feed.example.test:8443/ok.json5",
          "https://user:pass@feed.example.test/ok.json5",
          "https://127.0.0.1/ok.json5",
          "https://[::1]/ok.json5",
          "https://2130706433/ok.json5",
          "https://[::ffff:127.0.0.1]/ok.json5",
          "https://169.254.169.254/latest/meta-data",
          "https://10.0.0.1/ok.json5",
          "https://172.16.0.1/ok.json5",
          "https://192.168.1.1/ok.json5",
          "https://100.64.0.1/ok.json5",
          "https://[fc00::1]/ok.json5",
          "https://[fe80::1]/ok.json5",
          "https://[64:ff9b::1]/ok.json5",
          "https://[ff02::1]/ok.json5"
        ];
        for (const u of badUrls) {
          await expectIsolatedError(
            harness.client.fetch(u, DEFAULT_OPTS),
            ErrorCode.ERR_SSRF_BLOCKED
          );
        }
      } finally {
        await harness.cleanup?.();
      }
    });

    it("enforces allowedHosts, blacklistUrlPrefixes, and blacklistRepos", async () => {
      const harness = await createHarness();
      try {
        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/ok.json5`, {
            ...DEFAULT_OPTS,
            allowedHosts: ["other.example.test"]
          }),
          ErrorCode.ERR_SSRF_BLOCKED
        );

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/evil/gkd.json5`, {
            ...DEFAULT_OPTS,
            blacklistUrlPrefixes: [`${harness.baseOrigin}/evil/`]
          }),
          ErrorCode.BLOCKED_BLACKLIST
        );

        await expectIsolatedError(
          harness.client.fetch(
            "https://raw.githubusercontent.com/evil-owner/evil-repo/main/gkd.json5",
            {
              ...DEFAULT_OPTS,
              blacklistRepos: [RepoSlugSchema.parse("evil-owner/evil-repo")]
            }
          ),
          ErrorCode.BLOCKED_BLACKLIST
        );
      } finally {
        await harness.cleanup?.();
      }
    });

    it("handles manual redirects with per-hop SSRF/blacklist validation and maxRedirects limit", async () => {
      const harness = await createHarness();
      try {
        const okRedirect = await harness.client.fetch(
          `${harness.baseOrigin}/redirect-ok`,
          DEFAULT_OPTS
        );
        expect(okRedirect.status).toBe(200);
        expect(okRedirect.finalUrl).toBe(`${harness.baseOrigin}/ok.json5`);

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/redirect-ssrf`, DEFAULT_OPTS),
          ErrorCode.ERR_SSRF_BLOCKED
        );

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/redirect-blacklist`, {
            ...DEFAULT_OPTS,
            blacklistUrlPrefixes: [`${harness.baseOrigin}/evil/`]
          }),
          ErrorCode.BLOCKED_BLACKLIST
        );

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/redirect-loop`, {
            ...DEFAULT_OPTS,
            maxRedirects: 2
          }),
          ErrorCode.ERR_TOO_MANY_REDIRECTS
        );
      } finally {
        await harness.cleanup?.();
      }
    });

    it("enforces streaming byte limit, HTML guard, and empty payload guard", async () => {
      const harness = await createHarness();
      try {
        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/oversize`, {
            ...DEFAULT_OPTS,
            maxBytes: 1024
          }),
          ErrorCode.ERR_SIZE_LIMIT
        );

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/html-header`, DEFAULT_OPTS),
          ErrorCode.ERR_HTML_RESPONSE
        );

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/html-bom`, DEFAULT_OPTS),
          ErrorCode.ERR_HTML_RESPONSE
        );

        await expectIsolatedError(
          harness.client.fetch(`${harness.baseOrigin}/empty`, DEFAULT_OPTS),
          ErrorCode.ERR_EMPTY_PAYLOAD
        );
      } finally {
        await harness.cleanup?.();
      }
    });
  });
}
