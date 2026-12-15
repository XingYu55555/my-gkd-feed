import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitIdentityPort } from "../../contracts/index.js";

const execFileAsync = promisify(execFile);

export class ReadonlyGitCliAdapter implements GitIdentityPort {
  private readonly cwd: string;

  constructor(workspaceRoot: string) {
    this.cwd = workspaceRoot;
  }

  async getOriginRemoteUrl(): Promise<string | null> {
    return this.runGit(["remote", "get-url", "origin"]);
  }

  async getCurrentBranch(): Promise<string | null> {
    return this.runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  private async runGit(args: string[]): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd: this.cwd,
        timeout: 3000,
        windowsHide: true
      });
      const trimmed = stdout.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }
}
