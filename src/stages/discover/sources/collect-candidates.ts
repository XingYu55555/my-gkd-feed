import {
  type CandidatesReport,
  type DiscoverConfig,
  type DiscoverDeps,
  type DiscoverState,
  ErrorCode,
  IsolatedError,
  type ParsedSeedCandidate,
  type RepoSlug,
  RepoSlugSchema,
  type SafeRelPath,
  type SeedSourceAdapter,
  type SourceId,
  type SourceTier
} from "../../../contracts/index.js";
import {
  canonicalizeHttpsUrl,
  isRepoBlacklisted,
  isSelfTarget,
  isUrlBlacklisted,
  makeRepoSourceId,
  makeUrlSourceId
} from "../utils.js";
import { JsonSeedAdapter } from "./json-seed-adapter.js";
import { MarkdownLinksSeedAdapter } from "./markdown-links-adapter.js";

export const BUILTIN_EXCLUDE_REPOS = [
  "gkd-kit/gkd",
  "gkd-kit/inspect",
  "gkd-kit/selector",
  "gkd-kit/subscription-template"
] as const;

export interface CandidateSpec {
  readonly sourceId: SourceId;
  readonly tier: SourceTier;
  readonly mode: "repo" | "url";
  readonly repo?: RepoSlug;
  readonly primaryUrl?: string;
  readonly mirrorUrls: string[];
  readonly explicitBranch?: string;
  readonly explicitArtifactPath?: SafeRelPath;
  readonly keepIfRedundant: boolean;
  readonly isApprovedDiscovered: boolean;
  readonly isCarryOver: boolean;
  readonly starsFromSearch?: number;
  readonly defaultBranchFromSearch?: string;
  readonly pinnedOrder?: number;
}

export interface CollectCandidatesResult {
  readonly candidates: CandidateSpec[];
  readonly preSkippedItems: CandidatesReport["items"];
  readonly partialRun: boolean;
  readonly warnings: string[];
  readonly lowBudgetMode: boolean;
  readonly effectiveConcurrency: number;
}

function tierPriority(spec: CandidateSpec): number {
  if (spec.tier === "pinned") return 0;
  if (spec.tier === "seeds") return 1;
  if (spec.isApprovedDiscovered) return 2;
  return 3;
}

function mergeMirrors(
  primaryUrl: string | undefined,
  existing: string[],
  incoming: string[]
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  if (primaryUrl) seen.add(primaryUrl);
  for (const u of [...existing, ...incoming]) {
    const c = canonicalizeHttpsUrl(u);
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function collectCandidates(params: {
  readonly config: DiscoverConfig;
  readonly state: DiscoverState;
  readonly prevState: DiscoverState | null;
  readonly deps: DiscoverDeps;
  readonly selfIdentity: {
    readonly resolvedRepo: string;
    readonly isOfflineIdentity: boolean;
    readonly resolvedNodeId: string;
  };
  readonly nowIso: string;
}): Promise<CollectCandidatesResult> {
  const { config, state, prevState, deps, selfIdentity, nowIso } = params;

  const bySourceId = new Map<SourceId, CandidateSpec>();
  const orderedIds: SourceId[] = [];
  const preSkippedItems: CandidatesReport["items"] = [];
  const warnings: string[] = [];
  let partialRun = false;

  const hasToken = deps.githubApi.hasToken();
  const lowBudgetMode = !hasToken;
  const effectiveConcurrency = lowBudgetMode
    ? Math.min(config.limits.maxConcurrency, 2)
    : config.limits.maxConcurrency;

  const approvedSet = new Set<RepoSlug>(config.approvedDiscovered);
  const excludeRepoSet = new Set<string>([
    ...BUILTIN_EXCLUDE_REPOS,
    ...config.discover.excludeRepos.map((r) => r.toLowerCase())
  ]);
  for (const seed of config.seeds) {
    if (seed.repo) {
      excludeRepoSet.add(seed.repo.toLowerCase());
    }
  }
  if (config.self.repo.trim().length > 0) {
    excludeRepoSet.add(config.self.repo.trim().toLowerCase());
  } else if (!selfIdentity.isOfflineIdentity) {
    excludeRepoSet.add(selfIdentity.resolvedRepo.toLowerCase());
  }

  function addOrMerge(spec: CandidateSpec): void {
    const existing = bySourceId.get(spec.sourceId);
    if (!existing) {
      bySourceId.set(spec.sourceId, {
        ...spec,
        mirrorUrls: mergeMirrors(spec.primaryUrl, [], spec.mirrorUrls)
      });
      orderedIds.push(spec.sourceId);
      return;
    }

    const existingPrio = tierPriority(existing);
    const incomingPrio = tierPriority(spec);
    const winner = incomingPrio < existingPrio ? spec : existing;
    const loser = incomingPrio < existingPrio ? existing : spec;
    const mergedMirrors = mergeMirrors(winner.primaryUrl, winner.mirrorUrls, [
      ...(loser.primaryUrl ? [loser.primaryUrl] : []),
      ...loser.mirrorUrls
    ]);
    bySourceId.set(spec.sourceId, {
      ...winner,
      mirrorUrls: mergedMirrors,
      isApprovedDiscovered: existing.isApprovedDiscovered || spec.isApprovedDiscovered,
      isCarryOver: existing.isCarryOver || spec.isCarryOver,
      keepIfRedundant: existing.keepIfRedundant || spec.keepIfRedundant,
      ...(winner.pinnedOrder !== undefined
        ? { pinnedOrder: winner.pinnedOrder }
        : loser.pinnedOrder !== undefined
          ? { pinnedOrder: loser.pinnedOrder }
          : {}),
      ...(winner.starsFromSearch !== undefined
        ? { starsFromSearch: winner.starsFromSearch }
        : loser.starsFromSearch !== undefined
          ? { starsFromSearch: loser.starsFromSearch }
          : {}),
      ...(winner.defaultBranchFromSearch !== undefined
        ? { defaultBranchFromSearch: winner.defaultBranchFromSearch }
        : loser.defaultBranchFromSearch !== undefined
          ? { defaultBranchFromSearch: loser.defaultBranchFromSearch }
          : {})
    });
  }

  // 1. Tier 1: pinned
  for (let idx = 0; idx < config.pinned.length; idx += 1) {
    const entry = config.pinned[idx];
    if (!entry) continue;

    if (entry.type === "repo") {
      const repo = entry.repo;
      const sourceId = makeRepoSourceId(repo);
      if (isSelfTarget({ repo }, config, selfIdentity)) {
        preSkippedItems.push({
          sourceId,
          tier: "pinned",
          repo,
          disposition: "SKIPPED_SELF",
          reasonCode: "SKIPPED_SELF",
          reasonDetail: "Matches self repository identity"
        });
        continue;
      }
      if (isRepoBlacklisted(repo, config)) {
        preSkippedItems.push({
          sourceId,
          tier: "pinned",
          repo,
          disposition: "BLOCKED_BLACKLIST",
          reasonCode: ErrorCode.BLOCKED_BLACKLIST,
          reasonDetail: "Repository is in blacklist.repos"
        });
        continue;
      }
      addOrMerge({
        sourceId,
        tier: "pinned",
        mode: "repo",
        repo,
        mirrorUrls: entry.mirrors ?? [],
        ...(entry.branch ? { explicitBranch: entry.branch } : {}),
        ...(entry.artifactPath ? { explicitArtifactPath: entry.artifactPath } : {}),
        keepIfRedundant: Boolean(entry.keepIfRedundant),
        isApprovedDiscovered: false,
        isCarryOver: false,
        pinnedOrder: idx
      });
    } else {
      const canonical = canonicalizeHttpsUrl(entry.url) ?? entry.url;
      const sourceId = makeUrlSourceId(canonical);
      if (isSelfTarget({ url: canonical }, config, selfIdentity)) {
        preSkippedItems.push({
          sourceId,
          tier: "pinned",
          primaryUrl: canonical,
          disposition: "SKIPPED_SELF",
          reasonCode: "SKIPPED_SELF",
          reasonDetail: "Matches self feedUrl"
        });
        continue;
      }
      if (isUrlBlacklisted(canonical, config)) {
        preSkippedItems.push({
          sourceId,
          tier: "pinned",
          primaryUrl: canonical,
          disposition: "BLOCKED_BLACKLIST",
          reasonCode: ErrorCode.BLOCKED_BLACKLIST,
          reasonDetail: "URL matched blacklist"
        });
        continue;
      }
      addOrMerge({
        sourceId,
        tier: "pinned",
        mode: "url",
        primaryUrl: canonical,
        mirrorUrls: entry.mirrors ?? [],
        keepIfRedundant: Boolean(entry.keepIfRedundant),
        isApprovedDiscovered: false,
        isCarryOver: false,
        pinnedOrder: idx
      });
    }
  }

  // 2. Tier 2: seeds
  const builtinAdapters: SeedSourceAdapter[] = [
    new MarkdownLinksSeedAdapter(),
    new JsonSeedAdapter()
  ];
  const allAdapters = [...(deps.seedAdapters ?? []), ...builtinAdapters];

  for (const seed of config.seeds) {
    const adapter = allAdapters.find((a) => a.kind === seed.adapter);
    if (!adapter) {
      warnings.push(`SEED_ADAPTER_MISSING:${seed.id}:${seed.adapter}`);
      continue;
    }

    const seedUrls = [seed.url, ...(seed.mirrors ?? [])];
    let parsedEntries: ParsedSeedCandidate[] | null = null;

    for (const seedUrl of seedUrls) {
      if (isUrlBlacklisted(seedUrl, config)) {
        continue;
      }
      try {
        const res = await deps.ssrfHttp.fetch(seedUrl, {
          maxBytes: config.limits.maxDocBytes,
          ttfbTimeoutMs: config.limits.ttfbTimeoutMs,
          idleTimeoutMs: config.limits.idleTimeoutMs,
          totalTimeoutMs: config.limits.totalTimeoutMs,
          maxRedirects: config.limits.maxRedirects,
          blacklistUrlPrefixes: config.blacklist.urlPrefixes,
          blacklistRepos: config.blacklist.repos
        });
        if (res.status === 200) {
          const text = new TextDecoder("utf-8").decode(res.body);
          parsedEntries = adapter.parse(text, config.limits.maxEntriesPerSeed);
          state.seedCache[seed.id] = {
            fetchedAt: nowIso,
            entries: parsedEntries.map((e) => ({
              primaryUrl: e.primaryUrl,
              mirrorUrls: [...e.mirrorUrls],
              ...(e.repo ? { repo: e.repo } : {})
            }))
          };
          break;
        }
      } catch (err) {
        deps.logger.warn(
          `Seed fetch attempt failed for ${seed.id} (${seedUrl}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (parsedEntries === null) {
      const cached = state.seedCache[seed.id];
      if (cached) {
        parsedEntries = cached.entries.slice(0, config.limits.maxEntriesPerSeed).map((e) => ({
          primaryUrl: e.primaryUrl,
          mirrorUrls: [...e.mirrorUrls],
          ...(e.repo ? { repo: e.repo } : {})
        }));
        warnings.push(`SEED_CACHE_FALLBACK:${seed.id}`);
      } else {
        warnings.push(`SEED_FETCH_FAILED:${seed.id}`);
        continue;
      }
    }

    for (const entry of parsedEntries) {
      const canonicalPrimary = canonicalizeHttpsUrl(entry.primaryUrl) ?? entry.primaryUrl;
      const sourceId = makeUrlSourceId(canonicalPrimary);

      if (
        isSelfTarget(
          { ...(entry.repo ? { repo: entry.repo } : {}), url: canonicalPrimary },
          config,
          selfIdentity
        )
      ) {
        preSkippedItems.push({
          sourceId,
          tier: "seeds",
          ...(entry.repo ? { repo: entry.repo } : {}),
          primaryUrl: canonicalPrimary,
          disposition: "SKIPPED_SELF",
          reasonCode: "SKIPPED_SELF",
          reasonDetail: "Seed entry matches self identity"
        });
        continue;
      }

      if (
        (entry.repo && isRepoBlacklisted(entry.repo, config)) ||
        isUrlBlacklisted(canonicalPrimary, config)
      ) {
        preSkippedItems.push({
          sourceId,
          tier: "seeds",
          ...(entry.repo ? { repo: entry.repo } : {}),
          primaryUrl: canonicalPrimary,
          disposition: "BLOCKED_BLACKLIST",
          reasonCode: ErrorCode.BLOCKED_BLACKLIST,
          reasonDetail: "Seed entry matched blacklist"
        });
        continue;
      }

      const filteredMirrors = entry.mirrorUrls.filter((m) => !isUrlBlacklisted(m, config));
      addOrMerge({
        sourceId,
        tier: "seeds",
        mode: "url",
        ...(entry.repo ? { repo: entry.repo } : {}),
        primaryUrl: canonicalPrimary,
        mirrorUrls: filteredMirrors,
        keepIfRedundant: false,
        isApprovedDiscovered: false,
        isCarryOver: false
      });
    }
  }

  // 3. Tier 3 Carry-over Pool (only previous verified `discover` sources) + approvedDiscovered
  if (prevState) {
    for (const sid of prevState.lastVerifiedSourceIds) {
      const prevEntry = prevState.sources[sid];
      if (prevEntry?.tier !== "discover" || !prevEntry.repo) {
        continue;
      }
      const repo = prevEntry.repo;
      if (isSelfTarget({ repo }, config, selfIdentity)) continue;
      if (isRepoBlacklisted(repo, config)) continue;
      if (excludeRepoSet.has(repo.toLowerCase())) continue;

      addOrMerge({
        sourceId: sid,
        tier: "discover",
        mode: "repo",
        repo,
        mirrorUrls: [],
        keepIfRedundant: false,
        isApprovedDiscovered: approvedSet.has(repo),
        isCarryOver: true
      });
    }
  }

  for (const approvedRepo of config.approvedDiscovered) {
    if (isSelfTarget({ repo: approvedRepo }, config, selfIdentity)) {
      preSkippedItems.push({
        sourceId: makeRepoSourceId(approvedRepo),
        tier: "discover",
        repo: approvedRepo,
        disposition: "SKIPPED_SELF",
        reasonCode: "SKIPPED_SELF",
        reasonDetail: "Approved repo matches self"
      });
      continue;
    }
    if (isRepoBlacklisted(approvedRepo, config)) {
      preSkippedItems.push({
        sourceId: makeRepoSourceId(approvedRepo),
        tier: "discover",
        repo: approvedRepo,
        disposition: "BLOCKED_BLACKLIST",
        reasonCode: ErrorCode.BLOCKED_BLACKLIST,
        reasonDetail: "Approved repo is blacklisted"
      });
      continue;
    }
    if (excludeRepoSet.has(approvedRepo.toLowerCase())) continue;

    addOrMerge({
      sourceId: makeRepoSourceId(approvedRepo),
      tier: "discover",
      mode: "repo",
      repo: approvedRepo,
      mirrorUrls: [],
      keepIfRedundant: false,
      isApprovedDiscovered: true,
      isCarryOver: false
    });
  }

  // 4. Tier 3 GitHub Search channels
  if (config.discover.enabled && config.discover.maxProbeCandidates > 0) {
    const channels = lowBudgetMode
      ? [config.discover.queries.federatedTopic, config.discover.queries.subscriptionTopic]
      : [
          config.discover.queries.federatedTopic,
          config.discover.queries.subscriptionTopic,
          config.discover.queries.keywordQuery
        ];

    if (lowBudgetMode) {
      warnings.push("LOW_BUDGET_NO_TOKEN_MODE");
    }

    const totalBudget = config.discover.maxProbeCandidates;
    let allocatedSoFar = 0;
    const baseQuotas = channels.map((ch, idx) => {
      if (idx === channels.length - 1 && !lowBudgetMode) {
        return Math.max(0, totalBudget - allocatedSoFar);
      }
      const q = Math.min(Math.floor(totalBudget * ch.quotaRatio), totalBudget - allocatedSoFar);
      allocatedSoFar += q;
      return q;
    });

    let rollover = 0;
    let totalNewDiscovered = 0;
    let retriedRateLimit = false;

    for (let cIdx = 0; cIdx < channels.length; cIdx += 1) {
      const ch = channels[cIdx];
      const baseQuota = baseQuotas[cIdx] ?? 0;
      if (!ch) continue;
      const channelQuota = Math.min(totalBudget - totalNewDiscovered, baseQuota + rollover);
      if (channelQuota <= 0) continue;

      const rateInfo = deps.githubApi.getRateLimit();
      if (rateInfo && rateInfo.remaining <= 2) {
        const waitMs = rateInfo.resetAtEpochSec * 1000 - deps.clock.now().getTime();
        if (!retriedRateLimit && waitMs > 0 && waitMs <= 60_000) {
          retriedRateLimit = true;
          await sleep(waitMs);
        } else {
          partialRun = true;
          warnings.push("GITHUB_SEARCH_RATE_LIMITED");
          break;
        }
      }

      let items: Awaited<ReturnType<DiscoverDeps["githubApi"]["searchRepositories"]>>;
      try {
        items = await deps.githubApi.searchRepositories({
          query: ch.query,
          sort: ch.sort,
          perPage: Math.min(100, Math.max(channelQuota, 10))
        });
      } catch (err) {
        if (err instanceof IsolatedError && err.code === ErrorCode.ERR_RATE_LIMITED) {
          const rl = deps.githubApi.getRateLimit();
          const waitMs = rl ? rl.resetAtEpochSec * 1000 - deps.clock.now().getTime() : -1;
          if (!retriedRateLimit && waitMs > 0 && waitMs <= 60_000) {
            retriedRateLimit = true;
            await sleep(waitMs);
            try {
              items = await deps.githubApi.searchRepositories({
                query: ch.query,
                sort: ch.sort,
                perPage: Math.min(100, Math.max(channelQuota, 10))
              });
            } catch {
              partialRun = true;
              warnings.push("GITHUB_SEARCH_RATE_LIMITED");
              break;
            }
          } else {
            partialRun = true;
            warnings.push("GITHUB_SEARCH_RATE_LIMITED");
            break;
          }
        } else {
          partialRun = true;
          warnings.push(`GITHUB_SEARCH_ERROR:${err instanceof Error ? err.message : String(err)}`);
          break;
        }
      }

      let takenInChannel = 0;
      for (const item of items) {
        if (takenInChannel >= channelQuota) break;
        const parsedSlug = RepoSlugSchema.safeParse(item.fullName);
        if (!parsedSlug.success) continue;
        const repo = parsedSlug.data;
        const sourceId = makeRepoSourceId(repo);

        if (isSelfTarget({ repo }, config, selfIdentity)) {
          preSkippedItems.push({
            sourceId,
            tier: "discover",
            repo,
            disposition: "SKIPPED_SELF",
            reasonCode: "SKIPPED_SELF",
            reasonDetail: "Search result matches self repository"
          });
          continue;
        }

        if (excludeRepoSet.has(repo.toLowerCase())) {
          continue;
        }

        if (isRepoBlacklisted(repo, config)) {
          preSkippedItems.push({
            sourceId,
            tier: "discover",
            repo,
            disposition: "BLOCKED_BLACKLIST",
            reasonCode: ErrorCode.BLOCKED_BLACKLIST,
            reasonDetail: "Search result is in blacklist.repos"
          });
          continue;
        }

        if (item.archived || item.disabled || item.size === 0) {
          if (item.archived || item.disabled) {
            preSkippedItems.push({
              sourceId,
              tier: "discover",
              repo,
              disposition: "DEAD",
              reasonCode: item.archived ? ErrorCode.ERR_REPO_ARCHIVED : ErrorCode.ERR_REPO_DISABLED,
              reasonDetail: "Search result repository is archived or disabled"
            });
          }
          continue;
        }

        // If already queued from pinned / seeds / carry-over, do not burn new-probe quota
        if (bySourceId.has(sourceId)) {
          addOrMerge({
            sourceId,
            tier: "discover",
            mode: "repo",
            repo,
            mirrorUrls: [],
            keepIfRedundant: false,
            isApprovedDiscovered: approvedSet.has(repo),
            isCarryOver: false,
            starsFromSearch: item.stars,
            defaultBranchFromSearch: item.defaultBranch
          });
          continue;
        }

        addOrMerge({
          sourceId,
          tier: "discover",
          mode: "repo",
          repo,
          mirrorUrls: [],
          keepIfRedundant: false,
          isApprovedDiscovered: approvedSet.has(repo),
          isCarryOver: false,
          starsFromSearch: item.stars,
          defaultBranchFromSearch: item.defaultBranch
        });
        takenInChannel += 1;
        totalNewDiscovered += 1;
      }

      rollover = Math.max(0, channelQuota - takenInChannel);
    }
  }

  const candidates: CandidateSpec[] = [];
  for (const sid of orderedIds) {
    const spec = bySourceId.get(sid);
    if (spec) candidates.push(spec);
  }

  return {
    candidates,
    preSkippedItems,
    partialRun,
    warnings,
    lowBudgetMode,
    effectiveConcurrency
  };
}
