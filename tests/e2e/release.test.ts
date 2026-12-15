import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("stages only release files on cold start, first publish, repeat and metadata removal", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "gkd-release-"));
  const entry = path.resolve("src/composition/cli/index.ts");
  const loader = import.meta.resolve("tsx");
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, ["--import", loader, entry, ...args], {
      cwd,
      env: {
        ...process.env,
        GITHUB_TOKEN: "",
        GITHUB_REPOSITORY: "example/feed",
        GITHUB_REF_NAME: "main"
      },
      encoding: "utf8"
    });
  const run = (...args: string[]) => JSON.parse(cli("run", "--json", ...args));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const stage = () => {
    execFileSync(process.execPath, [path.resolve("_tools/stage-release.mjs")], { cwd });
    return git("ls-files").split("\n");
  };
  try {
    git("init", "-q");
    copyFileSync(".gitignore", path.join(cwd, ".gitignore"));
    copyFileSync(".gitattributes", path.join(cwd, ".gitattributes"));
    mkdirSync(path.join(cwd, "config"));
    for (const file of readdirSync("config").filter((name) => name.endsWith(".example.json"))) {
      copyFileSync(path.join("config", file), path.join(cwd, "config", file));
    }
    cli("init");
    const sourcesPath = path.join(cwd, "config/sources.json");
    const sources = JSON.parse(readFileSync(sourcesPath, "utf8"));
    sources.discover.enabled = false;
    writeFileSync(sourcesPath, JSON.stringify(sources));
    expect(run()).toMatchObject({ version: 0, totalRules: 0 });
    expect(existsSync(path.join(cwd, ".audit/pending-review.json"))).toBe(true);
    expect(existsSync(path.join(cwd, ".cache/aggregate/pool-catalog.json"))).toBe(true);
    writeFileSync(path.join(cwd, "dist/private.txt"), "private");
    expect(stage()).toEqual(["dist/audit-report.md"]);
    mkdirSync(path.join(cwd, "custom/apps"), { recursive: true });
    const appPath = path.join(cwd, "custom/apps/com.example.demo.json5");
    const app = JSON.stringify({
      id: "com.example.demo",
      groups: [{ key: 1, name: "Demo", rules: '[text="Close"]' }]
    });
    writeFileSync(appPath, app);
    expect(run()).toMatchObject({ version: 1, totalRules: 1 });
    const release = ["dist/audit-report.md", "dist/gkd.json5", "dist/gkd.version.json5"];
    expect(stage()).toEqual([...release, "feed.meta.json"]);
    const tree = git("write-tree");
    expect(run()).toMatchObject({ version: 1, changed: false });
    stage();
    expect(git("write-tree")).toBe(tree);
    unlinkSync(appPath);
    expect(run("--allow-empty-output")).toMatchObject({ version: 2, totalRules: 0 });
    expect(stage()).toEqual(release);
    writeFileSync(appPath, app);
    expect(run()).toMatchObject({ version: 3, totalRules: 1 });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
