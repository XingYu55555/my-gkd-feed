import {
  type ParsedSeedCandidate,
  RepoSlugSchema,
  type SeedSourceAdapter
} from "../../../contracts/index.js";
import { parseSafeJson5 } from "../../../domain/index.js";
import { canonicalizeHttpsUrl, inferRepoSlugFromUrl } from "../utils.js";

function isAllowedCandidateUrl(rawUrl: string): string | null {
  const canonical = canonicalizeHttpsUrl(rawUrl);
  if (!canonical) return null;
  try {
    const pathname = new URL(canonical).pathname.toLowerCase();
    if (/\.version\.json5?$/.test(pathname)) return null;
    return canonical;
  } catch {
    return null;
  }
}

export class JsonSeedAdapter implements SeedSourceAdapter {
  readonly kind = "json_seed" as const;

  parse(rawText: string, maxEntries: number): ParsedSeedCandidate[] {
    const parsed = parseSafeJson5<unknown>(rawText);
    const items = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { sources?: unknown }).sources)
        ? (parsed as { sources: unknown[] }).sources
        : [];

    const results: ParsedSeedCandidate[] = [];
    for (const item of items) {
      if (results.length >= maxEntries) break;

      if (typeof item === "string") {
        const primaryUrl = isAllowedCandidateUrl(item);
        if (!primaryUrl) continue;
        const repo = inferRepoSlugFromUrl(primaryUrl);
        results.push({
          primaryUrl,
          mirrorUrls: [],
          ...(repo ? { repo } : {})
        });
        continue;
      }

      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.url !== "string") continue;

      const primaryUrl = isAllowedCandidateUrl(obj.url);
      if (!primaryUrl) continue;

      const mirrorUrls: string[] = [];
      if (Array.isArray(obj.mirrors)) {
        for (const m of obj.mirrors) {
          if (typeof m === "string") {
            const cm = isAllowedCandidateUrl(m);
            if (cm && cm !== primaryUrl && !mirrorUrls.includes(cm)) {
              mirrorUrls.push(cm);
            }
          }
        }
      }

      let repo = inferRepoSlugFromUrl(primaryUrl);
      if (typeof obj.repo === "string") {
        const parsedRepo = RepoSlugSchema.safeParse(obj.repo);
        if (parsedRepo.success) {
          repo = parsedRepo.data;
        }
      }

      results.push({
        primaryUrl,
        mirrorUrls,
        ...(repo ? { repo } : {})
      });
    }

    return results;
  }
}
