import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { DiskDistPublishStoreAdapter } from "../../adapters/storage/index.js";
import {
  type AggregateDeps,
  type AppId,
  AppIdSchema,
  type DistPublishStorePort,
  ErrorCode,
  ExitCode,
  FatalError,
  type InteractivePromptPort,
  type PoolCatalogOutput,
  PoolCatalogOutputSchema,
  resolveWorkspacePaths,
  type SubscribeConfig
} from "../../contracts/index.js";
import { refreshPoolCatalog, runAggregate } from "../../stages/aggregate/index.js";
import { createAggregateDeps } from "../container.js";

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function readPoolCatalogOrFail(workspaceRoot: string): Promise<PoolCatalogOutput> {
  const paths = resolveWorkspacePaths(workspaceRoot);
  let raw: string;
  try {
    raw = await readFile(paths.aggregate.poolCatalog, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new FatalError(
        ErrorCode.ERR_RUNTIME_ARTIFACT_MISSING,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Missing ${paths.aggregate.poolCatalog}; run 'gkd-feed subscribe refresh-catalog' or 'gkd-feed aggregate' first`
      );
    }
    throw new FatalError(
      ErrorCode.ERR_IO_FAILURE,
      ExitCode.ENVIRONMENT_FAILURE,
      `Failed to read ${paths.aggregate.poolCatalog}`,
      err
    );
  }

  try {
    return PoolCatalogOutputSchema.parse(JSON.parse(raw));
  } catch (err) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CONFIG,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Invalid pool-catalog.json: ${err instanceof Error ? err.message : String(err)}`,
      err
    );
  }
}

function parseAppIdsOrFail(rawIds: string[]): AppId[] {
  const out: AppId[] = [];
  for (const raw of rawIds) {
    const parsed = AppIdSchema.safeParse(raw);
    if (!parsed.success) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CONFIG,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Invalid appId '${raw}': expected valid Android package name`
      );
    }
    out.push(parsed.data);
  }
  return out;
}

function makeReadonlyDistStore(inner: DistPublishStorePort): DistPublishStorePort {
  return {
    loadSubscribeConfig: () => inner.loadSubscribeConfig(),
    saveSubscribeConfig: async () => {
      throw new FatalError(
        ErrorCode.ERR_IO_FAILURE,
        ExitCode.ENVIRONMENT_FAILURE,
        "Preview mode is read-only"
      );
    },
    loadSourcesConfigIfPresent: () => inner.loadSourcesConfigIfPresent(),
    readPreviousDist: () => inner.readPreviousDist(),
    writePoolCatalog: async () => {},
    writeDistArtifacts: async () => ({
      wroteDist: false,
      wroteReport: false,
      wroteFeedMeta: false,
      removedFeedMeta: false
    })
  };
}

export function registerSubscribeCommands(
  program: Command,
  workspaceRoot: string,
  prompt: InteractivePromptPort
): void {
  const subscribeCmd = program
    .command("subscribe")
    .description("Manage app subscriptions and preview compiled output");

  subscribeCmd
    .command("refresh-catalog")
    .description("Rebuild .cache/aggregate/pool-catalog.json from audit-pool.json and custom/")
    .option("--json", "Output JSON summary")
    .action(async (opts: { json?: boolean }) => {
      const catalog = await refreshPoolCatalog(
        createAggregateDeps(workspaceRoot, { silentLogger: Boolean(opts.json) })
      );
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({
            totalAppsCount: catalog.totalAppsCount,
            globalGroupCandidatesCount: catalog.globalGroupCandidatesCount,
            filterMode: catalog.filterMode
          })}\n`
        );
      } else {
        process.stdout.write(
          `Refreshed pool catalog: ${catalog.totalAppsCount} apps, ${catalog.globalGroupCandidatesCount} global groups.\n`
        );
      }
    });

  subscribeCmd
    .command("list-apps")
    .description("List available apps from .cache/aggregate/pool-catalog.json")
    .option("--query <kw>", "Filter by appId or appName keyword")
    .option("--category <key>", "Filter by category key")
    .option("--source <id>", "Filter by sourceId")
    .option("--json", "Output JSON")
    .action(
      async (opts: { query?: string; category?: string; source?: string; json?: boolean }) => {
        const catalog = await readPoolCatalogOrFail(workspaceRoot);
        let apps = [...catalog.apps];

        if (opts.query !== undefined && opts.query.trim().length > 0) {
          const kw = opts.query.trim().toLowerCase();
          apps = apps.filter(
            (a) =>
              a.appId.toLowerCase().includes(kw) || (a.appName ?? "").toLowerCase().includes(kw)
          );
        }

        if (opts.category !== undefined) {
          const catNum = Number.parseInt(opts.category, 10);
          if (!Number.isSafeInteger(catNum)) {
            throw new FatalError(
              ErrorCode.ERR_INVALID_CONFIG,
              ExitCode.INVALID_INPUT_OR_CONTRACT,
              `Invalid --category value '${opts.category}': expected integer key`
            );
          }
          apps = apps.filter((a) => a.categoryKeys.includes(catNum));
        }

        if (opts.source !== undefined && opts.source.trim().length > 0) {
          const srcId = opts.source.trim();
          apps = apps.filter((a) => a.sources.some((s) => s.sourceId === srcId));
        }

        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify({
              filterMode: catalog.filterMode,
              totalAppsCount: catalog.totalAppsCount,
              matchedCount: apps.length,
              apps
            })}\n`
          );
          return;
        }

        if (apps.length === 0) {
          process.stdout.write("No matching apps in pool catalog.\n");
          return;
        }
        for (const a of apps) {
          const subFlag = a.isSubscribed ? "[subscribed]" : "[          ]";
          const customFlag = a.hasCustomRules ? "[custom]" : "";
          const namePart = a.appName ? ` (${a.appName})` : "";
          process.stdout.write(
            `${subFlag} ${a.appId}${namePart} rules=${a.totalPassedRules} cats=[${a.categoryKeys.join(",")}] ${customFlag}\n`.trimEnd() +
              "\n"
          );
        }
      }
    );

  subscribeCmd
    .command("add")
    .description("Subscribe to one or more appIds in config/subscribe.json")
    .argument("<appId...>", "Android package name(s) to subscribe")
    .option("--json", "Output JSON")
    .action(async (rawIds: string[], opts: { json?: boolean }) => {
      const appIds = parseAppIdsOrFail(rawIds);
      const store = new DiskDistPublishStoreAdapter(workspaceRoot);
      const config = await store.loadSubscribeConfig();

      let nextConfig: SubscribeConfig;
      if (config.apps.mode === "allowlist") {
        const merged = [...new Set([...config.apps.allowlist, ...appIds])].sort(compareAscii);
        nextConfig = {
          ...config,
          apps: {
            ...config.apps,
            allowlist: merged
          }
        };
      } else {
        const toUnblock = new Set<string>(appIds);
        const filteredBlock = config.apps.blocklist.filter((id) => !toUnblock.has(id));
        nextConfig = {
          ...config,
          apps: {
            ...config.apps,
            blocklist: filteredBlock
          }
        };
      }

      await store.saveSubscribeConfig(nextConfig);
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({
            mode: nextConfig.apps.mode,
            added: appIds,
            allowlistCount: nextConfig.apps.allowlist.length,
            blocklistCount: nextConfig.apps.blocklist.length
          })}\n`
        );
      } else {
        process.stdout.write(`Updated subscription for: ${appIds.join(", ")}\n`);
      }
    });

  subscribeCmd
    .command("remove")
    .description("Unsubscribe one or more appIds in config/subscribe.json")
    .argument("<appId...>", "Android package name(s) to unsubscribe")
    .option("--json", "Output JSON")
    .action(async (rawIds: string[], opts: { json?: boolean }) => {
      const appIds = parseAppIdsOrFail(rawIds);
      const store = new DiskDistPublishStoreAdapter(workspaceRoot);
      const config = await store.loadSubscribeConfig();

      let nextConfig: SubscribeConfig;
      if (config.apps.mode === "allowlist") {
        const toRemove = new Set<string>(appIds);
        const filteredAllow = config.apps.allowlist.filter((id) => !toRemove.has(id));
        nextConfig = {
          ...config,
          apps: {
            ...config.apps,
            allowlist: filteredAllow
          }
        };
      } else {
        const mergedBlock = [...new Set([...config.apps.blocklist, ...appIds])].sort(compareAscii);
        nextConfig = {
          ...config,
          apps: {
            ...config.apps,
            blocklist: mergedBlock
          }
        };
      }

      await store.saveSubscribeConfig(nextConfig);
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify({
            mode: nextConfig.apps.mode,
            removed: appIds,
            allowlistCount: nextConfig.apps.allowlist.length,
            blocklistCount: nextConfig.apps.blocklist.length
          })}\n`
        );
      } else {
        process.stdout.write(`Removed subscription for: ${appIds.join(", ")}\n`);
      }
    });

  subscribeCmd
    .command("select")
    .description("Interactive multi-select app subscription editor")
    .action(async () => {
      if (!prompt.isInteractive()) {
        throw new FatalError(
          ErrorCode.ERR_NON_INTERACTIVE_TTY,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          "Interactive 'subscribe select' requires a TTY terminal (process.stdin.isTTY is false)"
        );
      }

      const catalog = await readPoolCatalogOrFail(workspaceRoot);
      const store = new DiskDistPublishStoreAdapter(workspaceRoot);
      const config = await store.loadSubscribeConfig();

      const keyword = (
        await prompt.input({
          message: "Filter apps by keyword (leave empty for all):",
          default: ""
        })
      )
        .trim()
        .toLowerCase();

      const filtered =
        keyword.length > 0
          ? catalog.apps.filter(
              (a) =>
                a.appId.toLowerCase().includes(keyword) ||
                (a.appName ?? "").toLowerCase().includes(keyword)
            )
          : catalog.apps;

      if (filtered.length === 0) {
        process.stdout.write("No matching apps found for the given filter.\n");
        return;
      }

      const allowSet = new Set<string>(config.apps.allowlist);
      const blockSet = new Set<string>(config.apps.blocklist);

      const selected = await prompt.checkbox<AppId>({
        message: "Select apps to subscribe:",
        choices: filtered.map((a) => {
          const isChecked =
            config.apps.mode === "allowlist"
              ? allowSet.has(a.appId) || a.hasCustomRules
              : !blockSet.has(a.appId);
          return {
            name: `${a.appId}${a.appName ? ` (${a.appName})` : ""} [rules:${a.totalPassedRules} cats:${a.categoryKeys.join(",")}]`,
            value: a.appId,
            checked: isChecked
          };
        })
      });

      const confirmed = await prompt.confirm({
        message: `Save ${selected.length} selected app(s) to config/subscribe.json?`,
        default: true
      });
      if (!confirmed) {
        process.stdout.write("Selection cancelled without modifying config/subscribe.json.\n");
        return;
      }

      const shownSet = new Set<string>(filtered.map((a) => a.appId));
      const selectedSet = new Set<string>(selected);

      let nextConfig: SubscribeConfig;
      if (config.apps.mode === "allowlist") {
        const preserved = config.apps.allowlist.filter((id) => !shownSet.has(id));
        const merged = [...new Set([...preserved, ...selected])].sort(compareAscii);
        nextConfig = {
          ...config,
          apps: {
            ...config.apps,
            allowlist: merged
          }
        };
      } else {
        const unselectedShown = filtered.map((a) => a.appId).filter((id) => !selectedSet.has(id));
        const preservedBlock = config.apps.blocklist.filter((id) => !selectedSet.has(id));
        const mergedBlock = [...new Set([...preservedBlock, ...unselectedShown])].sort(
          compareAscii
        );
        nextConfig = {
          ...config,
          apps: {
            ...config.apps,
            blocklist: mergedBlock
          }
        };
      }

      await store.saveSubscribeConfig(nextConfig);
      process.stdout.write("Saved updated subscription to config/subscribe.json.\n");
    });

  subscribeCmd
    .command("preview")
    .description(
      "Run a read-only dry-run aggregation preview without writing dist/ or feed.meta.json"
    )
    .option("--json", "Output JSON")
    .action(async (opts: { json?: boolean }) => {
      const realDeps = createAggregateDeps(workspaceRoot, { silentLogger: true });
      const dryRunDeps: AggregateDeps = {
        ...realDeps,
        distStore: makeReadonlyDistStore(realDeps.distStore)
      };

      const res = await runAggregate(dryRunDeps, { allowEmptyOutput: true });
      const subscribedApps = res.catalog.apps.filter((a) => a.isSubscribed).length;
      const summary = {
        dryRun: true,
        filterMode: res.catalog.filterMode,
        subscribedApps,
        totalAppsInPool: res.catalog.totalAppsCount,
        totalRules: res.totalRules,
        dedupEliminatedRuleCount: res.dedupEliminatedRuleCount ?? 0,
        partialOverlapPreservedCount: res.partialOverlapPreservedCount ?? 0,
        kind: res.kind ?? "original",
        hop: res.hop ?? 0,
        changed: res.changed,
        targetVersion: res.version
      };

      if (opts.json) {
        process.stdout.write(`${JSON.stringify(summary)}\n`);
      } else {
        process.stdout.write(
          `${[
            `Dry-run preview (${summary.filterMode}):`,
            `- Subscribed apps: ${summary.subscribedApps} / ${summary.totalAppsInPool}`,
            `- Compiled rules: ${summary.totalRules} (dedup eliminated: ${summary.dedupEliminatedRuleCount}, protected clusters: ${summary.partialOverlapPreservedCount})`,
            `- Federation: kind=${summary.kind}, hop=${summary.hop}`,
            `- Version change: ${summary.changed ? `yes -> v${summary.targetVersion}` : `no (stays v${summary.targetVersion})`}`
          ].join("\n")}\n`
        );
      }
    });
}
