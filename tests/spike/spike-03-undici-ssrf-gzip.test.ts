import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { Agent, request } from "undici";
import { describe, expect, it } from "vitest";

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return isBlockedIpv4(ip);
  if (ver === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice("::ffff:".length);
      if (net.isIP(mapped) === 4) return isBlockedIpv4(mapped);
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
      if (hexMatch) {
        const hi = Number.parseInt(hexMatch[1] ?? "0", 16);
        const lo = Number.parseInt(hexMatch[2] ?? "0", 16);
        const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isBlockedIpv4(v4);
      }
      return true;
    }
    if (
      ip.startsWith("fe80:") ||
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("ff")
    ) {
      return true;
    }
    if (ip.startsWith("64:ff9b:")) return true;
    return false;
  }
  return true;
}

describe("Spike 03: undici.request() SSRF lookup, IP literal pre-check, and gzip bomb protection", () => {
  it("blocks IP literals (127.0.0.1, [::1], decimal 2130706433, [::ffff:127.0.0.1]) before connect", () => {
    const urls = [
      "https://127.0.0.1/gkd.json5",
      "https://[::1]/gkd.json5",
      "https://2130706433/gkd.json5",
      "https://[::ffff:127.0.0.1]/gkd.json5",
      "https://169.254.169.254/latest/meta-data"
    ];

    for (const rawUrl of urls) {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      const ipVersion = net.isIP(host);
      expect(ipVersion).not.toBe(0);
      expect(isBlockedIp(host)).toBe(true);
    }
  });

  it("invokes Agent connect.lookup (supporting options.all === true & single-cb) and blocks DNS rebinding immediately", async () => {
    const observedOptionsAll: Array<boolean | undefined> = [];
    let resolveCount = 0;

    const ssrfAgent = new Agent({
      connect: {
        timeout: 200,
        lookup: (_hostname, options, cb) => {
          resolveCount += 1;
          const isAll = Boolean(
            options && typeof options === "object" && "all" in options && options.all === true
          );
          observedOptionsAll.push(isAll);

          // Simulate DNS rebinding: 1st call returns TEST-NET-1 (not blocked), 2nd call includes 127.0.0.1 (blocked)
          const results =
            resolveCount === 1
              ? [{ address: "192.0.2.1", family: 4 as const }]
              : [
                  { address: "192.0.2.1", family: 4 as const },
                  { address: "127.0.0.1", family: 4 as const }
                ];

          for (const entry of results) {
            if (isBlockedIp(entry.address)) {
              cb(new Error(`ERR_SSRF_BLOCKED: ${entry.address}`), "", 4);
              return;
            }
          }

          if (isAll) {
            (
              cb as (
                err: NodeJS.ErrnoException | null,
                addresses: Array<{ address: string; family: number }>
              ) => void
            )(null, results);
          } else {
            const first = results[0];
            if (first) {
              cb(null, first.address, first.family);
            }
          }
        }
      }
    });

    try {
      // 1st call: lookup passes (192.0.2.1), connect times out quickly in 200ms (no real network)
      await expect(
        request("http://rebind.example.test/gkd.json5", {
          dispatcher: ssrfAgent,
          maxRedirections: 0
        })
      ).rejects.toThrow();

      // 2nd call: DNS rebinding returns 127.0.0.1 -> immediately rejected by lookup hook with ERR_SSRF_BLOCKED
      const t0 = performance.now();
      await expect(
        request("http://rebind.example.test/gkd.json5", {
          dispatcher: ssrfAgent,
          maxRedirections: 0
        })
      ).rejects.toThrow(/ERR_SSRF_BLOCKED/);
      const dt = performance.now() - t0;

      console.info(
        "[Spike 03] observed options.all values from undici connect.lookup:",
        observedOptionsAll
      );
      expect(resolveCount).toBe(2);
      expect(dt).toBeLessThan(150);
    } finally {
      await ssrfAgent.close();
    }
  });

  it("enforces Accept-Encoding: identity and caps gzipped response decompression on loopback", async () => {
    const bigPayload = Buffer.alloc(512 * 1024, "a");
    const gzipped = zlib.gzipSync(bigPayload);

    let lastAcceptEncoding: string | undefined;
    const server = http.createServer((req, res) => {
      lastAcceptEncoding = req.headers["accept-encoding"];
      if (req.url === "/identity") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip"
      });
      res.end(gzipped);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const res1 = await request(`${baseUrl}/identity`, {
        headers: { "accept-encoding": "identity" },
        maxRedirections: 0
      });
      expect(lastAcceptEncoding).toBe("identity");
      expect(await res1.body.text()).toBe('{"ok":true}');

      const res2 = await request(`${baseUrl}/bomb`, {
        headers: { "accept-encoding": "identity" },
        maxRedirections: 0
      });
      const contentEncoding = String(res2.headers["content-encoding"] ?? "").toLowerCase();
      expect(contentEncoding).toBe("gzip");

      const maxDecompressedBytes = 64 * 1024;
      let totalDecompressed = 0;

      const gunzip = zlib.createGunzip();
      const abortErr = await new Promise<Error | null>((resolve) => {
        gunzip.on("data", (chunk: Buffer) => {
          totalDecompressed += chunk.length;
          if (totalDecompressed > maxDecompressedBytes) {
            const err = new Error("ERR_SIZE_LIMIT: decompressed gzip bomb exceeded cap");
            res2.body.destroy();
            gunzip.destroy();
            resolve(err);
          }
        });
        gunzip.on("error", (err) => resolve(err));
        gunzip.on("end", () => resolve(null));
        res2.body.pipe(gunzip);
      });

      expect(abortErr).not.toBeNull();
      expect(abortErr?.message).toContain("ERR_SIZE_LIMIT");
    } finally {
      server.close();
    }
  });
});
