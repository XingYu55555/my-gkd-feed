import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const files = ["dist/audit-report.md"];
if (existsSync("dist/gkd.json5")) {
  files.push("dist/gkd.json5", "dist/gkd.version.json5");
}
if (existsSync("feed.meta.json")) {
  files.push("feed.meta.json");
} else {
  execFileSync("git", ["rm", "--cached", "--ignore-unmatch", "--", "feed.meta.json"]);
}
execFileSync("git", ["add", "-f", "--", ...files], { stdio: "inherit" });
