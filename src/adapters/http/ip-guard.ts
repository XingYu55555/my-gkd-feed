import net from "node:net";

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;

  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/4 & 240.0.0.0/4

  return false;
}

export function parseIpv6Hextets(rawIp: string): number[] | null {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  if (ip.includes("%")) {
    return null;
  }

  let working = ip;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    if (net.isIPv4(v4Part) === false) {
      return null;
    }
    const octets = v4Part.split(".").map((n) => Number.parseInt(n, 10));
    const h6 = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const h7 = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    working = `${working.slice(0, lastColon + 1)}${h6.toString(16)}:${h7.toString(16)}`;
  }

  const doubleColonSplit = working.split("::");
  if (doubleColonSplit.length > 2) {
    return null;
  }

  const left = doubleColonSplit[0]
    ? doubleColonSplit[0].split(":").filter((s) => s.length > 0)
    : [];
  const right =
    doubleColonSplit.length === 2 && doubleColonSplit[1]
      ? doubleColonSplit[1].split(":").filter((s) => s.length > 0)
      : [];

  if (doubleColonSplit.length === 1 && left.length !== 8) {
    return null;
  }
  if (doubleColonSplit.length === 2 && left.length + right.length >= 8) {
    return null;
  }

  const zerosNeeded = doubleColonSplit.length === 2 ? 8 - (left.length + right.length) : 0;
  const fullTokens = [...left, ...Array<string>(zerosNeeded).fill("0"), ...right];
  if (fullTokens.length !== 8) {
    return null;
  }

  const hextets: number[] = [];
  for (const token of fullTokens) {
    if (!/^[0-9a-f]{1,4}$/.test(token)) {
      return null;
    }
    hextets.push(Number.parseInt(token, 16));
  }
  return hextets;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp
    .replace(/^\[|\]$/g, "")
    .trim()
    .toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) {
    return isBlockedIpv4(ip);
  }
  if (ver === 6) {
    const h = parseIpv6Hextets(ip);
    if (!h) {
      return true;
    }
    const h0 = h[0] ?? 0;
    const h1 = h[1] ?? 0;
    const h2 = h[2] ?? 0;
    const h3 = h[3] ?? 0;
    const h4 = h[4] ?? 0;
    const h5 = h[5] ?? 0;
    const h6 = h[6] ?? 0;
    const h7 = h[7] ?? 0;

    // ::/128 (unspecified)
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      h6 === 0 &&
      h7 === 0
    ) {
      return true;
    }
    // ::1/128 (loopback)
    if (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      h6 === 0 &&
      h7 === 1
    ) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      const v4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
      return isBlockedIpv4(v4);
    }
    // 64:ff9b::/96 (NAT64)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return true;
    }
    // 64:ff9b:1::/48 (NAT64 local-use)
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0x0001) {
      return true;
    }
    // fc00::/7 (ULA)
    if ((h0 & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 (link-local)
    if ((h0 & 0xffc0) === 0xfe80) {
      return true;
    }
    // ff00::/8 (multicast)
    if ((h0 & 0xff00) === 0xff00) {
      return true;
    }
    return false;
  }

  return true;
}
