import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ReadonlyGitCliAdapter } from "../../src/adapters/git/index.js";
import { InquirerPromptAdapter } from "../../src/adapters/prompt/index.js";
import { writeFileAtomic } from "../../src/adapters/storage/index.js";
import { buildCli, mapErrorToExitCode } from "../../src/composition/cli/index.js";
import {
  ErrorCode,
  ExitCode,
  type InteractivePromptPort,
  PoolCatalogOutputSchema,
  SubscribeConfigSchema
} from "../../src/contracts/index.js";
import { runAggregate } from "../../src/stages/aggregate/index.js";
import {
  MemoryDistPublishStore,
  makeCustomFile,
  makeDefaultSubscribeConfig,
  makeFakeAggregateDeps,
  makePoolFromRawSubscriptions
} from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gkd-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  let buf = "";
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return buf;
}

describe("InquirerPromptAdapter, ReadonlyGitCliAdapter, Custom Guards & CLI subscribe subcommands", () => {
  it("InquirerPromptAdapter fails closed with ERR_NON_INTERACTIVE_TTY when !isTTY", async () => {
    const adapter = new InquirerPromptAdapter({ isTTY: () => false });
    expect(adapter.isInteractive()).toBe(false);

    await expect(adapter.confirm({ message: "Continue?" })).rejects.toMatchObject({
      code: ErrorCode.ERR_NON_INTERACTIVE_TTY,
      exitCode: ExitCode.INVALID_INPUT_OR_CONTRACT
    });
    await expect(
      adapter.select({ message: "Pick", choices: [{ name: "A", value: "a" }] })
    ).rejects.toMatchObject({
      code: ErrorCode.ERR_NON_INTERACTIVE_TTY,
      exitCode: ExitCode.INVALID_INPUT_OR_CONTRACT
    });
    await expect(
      adapter.checkbox({ message: "Check", choices: [{ name: "A", value: "a" }] })
    ).rejects.toMatchObject({
      code: ErrorCode.ERR_NON_INTERACTIVE_TTY,
      exitCode: ExitCode.INVALID_INPUT_OR_CONTRACT
    });
    await expect(adapter.input({ message: "Enter" })).rejects.toMatchObject({
      code: ErrorCode.ERR_NON_INTERACTIVE_TTY,
      exitCode: ExitCode.INVALID_INPUT_OR_CONTRACT
    });
  });

  it("ReadonlyGitCliAdapter handles non-git directories gracefully and reads git metadata in repo", async () => {
    const nonGitDir = makeTempDir();
    const nonGit = new ReadonlyGitCliAdapter(nonGitDir);
    expect(await nonGit.getOriginRemoteUrl()).toBeNull();
    expect(await nonGit.getCurrentBranch()).toBeNull();

    const repoGit = new ReadonlyGitCliAdapter(process.cwd());
    const branch = await repoGit.getCurrentBranch();
    expect(branch === null || branch.length > 0).toBe(true);
  });

  it("enforces custom/ HR-01, HR-08, HR-10, ERR_CUSTOM_APPID_MISMATCH, and ERR_DUPLICATE_CUSTOM_GLOBAL", async () => {
    const pool = makePoolFromRawSubscriptions({ sources: [] });

    // ERR_CUSTOM_APPID_MISMATCH (filename vs internal id)
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(makeDefaultSubscribeConfig()),
          customApps: [
            makeCustomFile(
              "custom/apps/com.example.alpha.json5",
              "com.example.alpha",
              `{ id: "com.example.other", groups: [{ name: "X", rules: ['[text="A"]'] }] }`
            )
          ]
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.ERR_CUSTOM_APPID_MISMATCH });

    // HR-01: Invalid selector syntax in custom/
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(makeDefaultSubscribeConfig()),
          customApps: [
            makeCustomFile(
              "custom/apps/com.example.alpha.json5",
              "com.example.alpha",
              `{ groups: [{ name: "X", rules: ['[text="unclosed'] }] }`
            )
          ]
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.HR_01 });

    // HR-08: High-frequency unthrottled actionCd < 100 without actionMaximum/matchTime
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(makeDefaultSubscribeConfig()),
          customApps: [
            makeCustomFile(
              "custom/apps/com.example.alpha.json5",
              "com.example.alpha",
              `{ groups: [{ name: "X", rules: [{ matches: '[text="A"]', actionCd: 10 }] }] }`
            )
          ]
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.HR_08 });

    // HR-10: Dangling preKeys reference
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(makeDefaultSubscribeConfig()),
          customApps: [
            makeCustomFile(
              "custom/apps/com.example.alpha.json5",
              "com.example.alpha",
              `{ groups: [{ name: "X", rules: [{ key: 1, preKeys: [999], matches: '[text="A"]' }] }] }`
            )
          ]
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.HR_10 });

    // ERR_DUPLICATE_CUSTOM_GLOBAL
    await expect(
      runAggregate(
        makeFakeAggregateDeps({
          pool,
          distStore: new MemoryDistPublishStore(makeDefaultSubscribeConfig()),
          customGlobals: [
            makeCustomFile(
              "custom/global/my-g.json5",
              "my-g",
              `{ groups: [{ name: "G", rules: ['[text="G"]'] }] }`,
              ".json5"
            ),
            makeCustomFile(
              "custom/global/my-g.json",
              "my-g",
              `{ "groups": [{ "name": "G", "rules": ["[text=\\"G\\"]"] }] }`,
              ".json"
            )
          ]
        }).deps
      )
    ).rejects.toMatchObject({ code: ErrorCode.ERR_DUPLICATE_CUSTOM_GLOBAL });
  });

  it("CLI subscribe refresh-catalog, list-apps, add, remove, select, and preview work end-to-end", async () => {
    const ws = makeTempDir();
    const pool = makePoolFromRawSubscriptions({
      sources: [
        {
          sourceId: "gh:owner/alpha",
          tier: "pinned",
          kind: "original",
          subscriptionObj: {
            id: 1,
            name: "Alpha",
            version: 1,
            apps: [
              {
                id: "com.example.alpha",
                name: "Alpha Reader",
                groups: [{ key: 0, name: "开屏广告-Alpha启动", rules: '[text="Skip"]' }]
              },
              {
                id: "com.example.beta",
                name: "Beta Video",
                groups: [{ key: 0, name: "弹窗广告-Beta弹窗", rules: '[text="Close"]' }]
              }
            ]
          }
        }
      ]
    });

    await writeFileAtomic(path.join(ws, ".cache/audit/audit-pool.json"), JSON.stringify(pool));
    await writeFileAtomic(
      path.join(ws, "config/subscribe.json"),
      JSON.stringify(makeDefaultSubscribeConfig({ apps: { mode: "allowlist", allowlist: [] } }))
    );

    const nonInteractivePrompt = new InquirerPromptAdapter({ isTTY: () => false });
    const cli = buildCli(ws, { prompt: nonInteractivePrompt });

    // 1) subscribe refresh-catalog --json
    const refreshOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "subscribe", "refresh-catalog", "--json"]);
    });
    const refreshJson = JSON.parse(refreshOut) as { totalAppsCount: number };
    expect(refreshJson.totalAppsCount).toBe(2);
    const diskCatalog = PoolCatalogOutputSchema.parse(
      JSON.parse(readFileSync(path.join(ws, ".cache/aggregate/pool-catalog.json"), "utf8"))
    );
    expect(diskCatalog.totalAppsCount).toBe(2);

    // 2) subscribe list-apps with --query, --category, --source, --json
    const listOut = await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "subscribe",
        "list-apps",
        "--query",
        "alpha",
        "--category",
        "0",
        "--source",
        "gh:owner/alpha",
        "--json"
      ]);
    });
    const listJson = JSON.parse(listOut) as {
      matchedCount: number;
      apps: Array<{ appId: string }>;
    };
    expect(listJson.matchedCount).toBe(1);
    expect(listJson.apps[0]?.appId).toBe("com.example.alpha");

    // 3) subscribe add & remove
    await captureStdout(async () => {
      await cli.parseAsync([
        "node",
        "gkd-feed",
        "subscribe",
        "add",
        "com.example.alpha",
        "com.example.beta"
      ]);
    });
    let subCfg = SubscribeConfigSchema.parse(
      JSON.parse(readFileSync(path.join(ws, "config/subscribe.json"), "utf8"))
    );
    expect(subCfg.apps.allowlist).toEqual(["com.example.alpha", "com.example.beta"]);

    await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "subscribe", "remove", "com.example.beta"]);
    });
    subCfg = SubscribeConfigSchema.parse(
      JSON.parse(readFileSync(path.join(ws, "config/subscribe.json"), "utf8"))
    );
    expect(subCfg.apps.allowlist).toEqual(["com.example.alpha"]);

    // 4) subscribe preview --json (read-only: dist/ must NOT be created!)
    const previewOut = await captureStdout(async () => {
      await cli.parseAsync(["node", "gkd-feed", "subscribe", "preview", "--json"]);
    });
    const previewJson = JSON.parse(previewOut) as {
      dryRun: boolean;
      subscribedApps: number;
      totalRules: number;
    };
    expect(previewJson.dryRun).toBe(true);
    expect(previewJson.subscribedApps).toBe(1);
    expect(previewJson.totalRules).toBe(1);
    expect(existsSync(path.join(ws, "dist/gkd.json5"))).toBe(false);
    expect(existsSync(path.join(ws, "feed.meta.json"))).toBe(false);

    // 5) subscribe select fails fast when non-TTY
    let selectErr: unknown;
    try {
      await cli.parseAsync(["node", "gkd-feed", "subscribe", "select"]);
    } catch (err) {
      selectErr = err;
    }
    expect(selectErr).toMatchObject({ code: ErrorCode.ERR_NON_INTERACTIVE_TTY });
    expect(mapErrorToExitCode(selectErr)).toBe(ExitCode.INVALID_INPUT_OR_CONTRACT);

    // 6) subscribe select succeeds with interactive mock prompt
    const interactivePrompt: InteractivePromptPort = {
      isInteractive: () => true,
      input: async () => "",
      select: async (o) => o.choices[0]?.value as never,
      checkbox: async () => ["com.example.beta"] as never,
      confirm: async () => true
    };
    const interactiveCli = buildCli(ws, { prompt: interactivePrompt });
    await captureStdout(async () => {
      await interactiveCli.parseAsync(["node", "gkd-feed", "subscribe", "select"]);
    });
    subCfg = SubscribeConfigSchema.parse(
      JSON.parse(readFileSync(path.join(ws, "config/subscribe.json"), "utf8"))
    );
    expect(subCfg.apps.allowlist).toEqual(["com.example.beta"]);
  });
});
