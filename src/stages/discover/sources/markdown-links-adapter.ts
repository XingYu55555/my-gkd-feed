import type { ParsedSeedCandidate, RepoSlug, SeedSourceAdapter } from "../../../contracts/index.js";
import {
  canonicalizeHttpsUrl,
  extractCanonicalRepoPath,
  getUrlDomainPriorityRank,
  inferRepoSlugFromUrl,
  isKnownMirrorHost
} from "../utils.js";

const MD_LINK_RE = /\[[^\]]*\]\((https:\/\/[^)\s]+)\)/gi;
const BARE_URL_RE = /https:\/\/[^\s<>"'`)\]]+/gi;

interface UrlGroup {
  urls: string[];
  repo?: RepoSlug;
  hasMirrorHost: boolean;
}

function cleanTrailingPunctuation(raw: string): string {
  return raw.replace(/[),.;\]}>'"]+$/, "");
}

function isSubscriptionCandidateUrl(rawUrl: string): {
  canonical: string;
  hostname: string;
  filename: string;
} | null {
  const canonical = canonicalizeHttpsUrl(rawUrl);
  if (!canonical) return null;
  let parsed: URL;
  try {
    parsed = new URL(canonical);
  } catch {
    return null;
  }
  const lowerPath = parsed.pathname.toLowerCase();
  if (!(lowerPath.endsWith(".json5") || lowerPath.endsWith(".json"))) {
    return null;
  }
  if (/\.version\.json5?$/.test(lowerPath)) {
    return null;
  }
  const lastSlash = lowerPath.lastIndexOf("/");
  const filename = lastSlash === -1 ? lowerPath : lowerPath.slice(lastSlash + 1);
  if (filename.length === 0) return null;
  return {
    canonical,
    hostname: parsed.hostname.toLowerCase(),
    filename
  };
}

function extractUrlsFromLine(line: string): string[] {
  const matches: Array<{ index: number; url: string }> = [];

  MD_LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null = MD_LINK_RE.exec(line);
  while (m !== null) {
    if (m[1]) {
      matches.push({ index: m.index, url: m[1] });
    }
    m = MD_LINK_RE.exec(line);
  }

  BARE_URL_RE.lastIndex = 0;
  m = BARE_URL_RE.exec(line);
  while (m !== null) {
    const matchIndex = m.index;
    const cleaned = cleanTrailingPunctuation(m[0]);
    const alreadyCovered = matches.some(
      (existing) => existing.url === cleaned && Math.abs(existing.index - matchIndex) <= 4
    );
    if (!alreadyCovered) {
      matches.push({ index: matchIndex, url: cleaned });
    }
    m = BARE_URL_RE.exec(line);
  }

  matches.sort((a, b) => a.index - b.index);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of matches) {
    if (!seen.has(item.url)) {
      seen.add(item.url);
      deduped.push(item.url);
    }
  }
  return deduped;
}

export class MarkdownLinksSeedAdapter implements SeedSourceAdapter {
  readonly kind = "markdown_links" as const;

  parse(rawText: string, maxEntries: number): ParsedSeedCandidate[] {
    const groups: UrlGroup[] = [];
    const groupsByKey = new Map<string, UrlGroup>();
    const lines = rawText.split(/\r?\n/);

    for (const line of lines) {
      const lineGroupsByFilename = new Map<string, UrlGroup>();
      const rawUrls = extractUrlsFromLine(line);

      for (const rawUrl of rawUrls) {
        const info = isSubscriptionCandidateUrl(rawUrl);
        if (!info) continue;

        const canonicalInfo = extractCanonicalRepoPath(info.canonical);
        const inferredRepo = canonicalInfo?.repo ?? inferRepoSlugFromUrl(info.canonical);
        const mirrorHost = isKnownMirrorHost(info.hostname);

        let targetGroup: UrlGroup | undefined;
        if (canonicalInfo && groupsByKey.has(canonicalInfo.key)) {
          targetGroup = groupsByKey.get(canonicalInfo.key);
        } else if (mirrorHost && lineGroupsByFilename.has(info.filename)) {
          const sameLineGroup = lineGroupsByFilename.get(info.filename);
          if (sameLineGroup?.hasMirrorHost) {
            targetGroup = sameLineGroup;
          }
        }

        if (!targetGroup) {
          targetGroup = {
            urls: [],
            ...(inferredRepo ? { repo: inferredRepo } : {}),
            hasMirrorHost: mirrorHost
          };
          groups.push(targetGroup);
        } else {
          if (!targetGroup.repo && inferredRepo) {
            targetGroup.repo = inferredRepo;
          }
          targetGroup.hasMirrorHost = targetGroup.hasMirrorHost && mirrorHost;
        }

        if (!targetGroup.urls.includes(info.canonical)) {
          targetGroup.urls.push(info.canonical);
        }
        if (canonicalInfo && !groupsByKey.has(canonicalInfo.key)) {
          groupsByKey.set(canonicalInfo.key, targetGroup);
        }
        if (mirrorHost && !lineGroupsByFilename.has(info.filename)) {
          lineGroupsByFilename.set(info.filename, targetGroup);
        }
      }
    }

    const candidates: ParsedSeedCandidate[] = [];
    for (const group of groups) {
      if (candidates.length >= maxEntries) break;
      if (group.urls.length === 0) continue;

      const sorted = [...group.urls].sort(
        (a, b) => getUrlDomainPriorityRank(a) - getUrlDomainPriorityRank(b)
      );
      const primaryUrl = sorted[0];
      if (!primaryUrl) continue;
      const mirrorUrls = sorted.slice(1);

      candidates.push({
        primaryUrl,
        mirrorUrls,
        ...(group.repo ? { repo: group.repo } : {})
      });
    }

    return candidates;
  }
}
