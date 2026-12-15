import type {
  EnvPort,
  IssueNotifierPort,
  LoggerPort,
  SanitizedText
} from "../../contracts/index.js";

const ISSUE_TITLE = "[gkd-feed] Pending Audit Review";
const MAX_LISTED_REVIEW_PACKS = 20;
const MAX_ISSUE_BODY_CHARS = 60_000;

export interface GitHubIssueNotifierOptions {
  readonly env: EnvPort;
  readonly logger?: LoggerPort;
  readonly repoSlug?: string;
  readonly apiBaseUrl?: string;
}

export class GitHubIssueNotifierAdapter implements IssueNotifierPort {
  constructor(private readonly options: GitHubIssueNotifierOptions) {}

  async syncPendingReviewIssue(summary: {
    pendingCount: number;
    reviewPackFiles: readonly string[];
    summaryMarkdown: SanitizedText;
  }): Promise<void> {
    const token = this.options.env.get("GITHUB_TOKEN") ?? "";
    const repo = (this.options.repoSlug ?? this.options.env.get("GITHUB_REPOSITORY") ?? "").trim();

    if (token.length === 0 || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo)) {
      this.options.logger?.debug(
        "Skipping GitHub pending review issue sync: missing token or repo slug"
      );
      return;
    }

    const baseUrl = (this.options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "gkd-personal-feed-pipeline",
      "x-github-api-version": "2022-11-28"
    };

    try {
      const listRes = await fetch(`${baseUrl}/repos/${repo}/issues?state=open&per_page=50`, {
        method: "GET",
        headers,
        redirect: "manual"
      });
      if (!listRes.ok) {
        this.options.logger?.warn(`GitHub issue list failed with HTTP ${listRes.status}`);
        return;
      }
      const issues = (await listRes.json()) as Array<{
        number?: number;
        title?: string;
      }>;
      const existing = Array.isArray(issues)
        ? issues.find((iss) => iss.title === ISSUE_TITLE && typeof iss.number === "number")
        : undefined;

      const listedPacks = summary.reviewPackFiles.slice(0, MAX_LISTED_REVIEW_PACKS);
      const omittedPackCount = summary.reviewPackFiles.length - listedPacks.length;
      const bodyLines = [
        `Pending rules requiring human decision: **${summary.pendingCount}**`,
        "",
        ...(listedPacks.length > 0
          ? [
              "Review pack files:",
              ...listedPacks.map((f) => `- \`${f}\``),
              ...(omittedPackCount > 0
                ? [`- ... and ${omittedPackCount} more file(s) (download gkd-feed-artifacts)`]
                : []),
              ""
            ]
          : []),
        summary.summaryMarkdown
      ];
      const rawBody = bodyLines.join("\n");
      const body =
        rawBody.length > MAX_ISSUE_BODY_CHARS
          ? `${rawBody.slice(0, MAX_ISSUE_BODY_CHARS - 32)}\n\n...(truncated for GitHub limit)`
          : rawBody;

      if (summary.pendingCount === 0) {
        if (existing?.number !== undefined) {
          const closeRes = await fetch(`${baseUrl}/repos/${repo}/issues/${existing.number}`, {
            method: "PATCH",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
              state: "closed",
              body: "All pending audit items have been resolved."
            }),
            redirect: "manual"
          });
          if (!closeRes.ok) {
            this.options.logger?.warn(
              `GitHub issue close failed with HTTP ${closeRes.status} (check issues: write permission)`
            );
          }
        }
        return;
      }

      if (existing?.number !== undefined) {
        const patchRes = await fetch(`${baseUrl}/repos/${repo}/issues/${existing.number}`, {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ title: ISSUE_TITLE, body }),
          redirect: "manual"
        });
        if (!patchRes.ok) {
          this.options.logger?.warn(
            `GitHub issue update failed with HTTP ${patchRes.status} (check issues: write permission)`
          );
        }
      } else {
        const createRes = await fetch(`${baseUrl}/repos/${repo}/issues`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ title: ISSUE_TITLE, body }),
          redirect: "manual"
        });
        if (!createRes.ok) {
          this.options.logger?.warn(
            `GitHub issue create failed with HTTP ${createRes.status} (check issues: write permission)`
          );
        }
      }
    } catch (err) {
      this.options.logger?.warn("GitHub issue notifier failed cleanly", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
}
