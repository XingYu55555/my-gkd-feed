import { OpenAiCompatibleSuggestAdapter } from "../adapters/ai/index.js";
import { FflateStreamUnzipAdapter } from "../adapters/archive/index.js";
import { ReadonlyGitCliAdapter } from "../adapters/git/index.js";
import { GitHubRestAdapter } from "../adapters/github/index.js";
import { GitHubIssueNotifierAdapter } from "../adapters/github-issue/index.js";
import { GkdSelectorParserAdapter } from "../adapters/gkd-selector/index.js";
import { UndiciSsrfHttpAdapter } from "../adapters/http/index.js";
import {
  DiskAuditLedgerStoreAdapter,
  DiskBlobStoreAdapter,
  DiskCustomRuleStoreAdapter,
  DiskDiscoverStateStoreAdapter,
  DiskDistPublishStoreAdapter,
  DiskReadonlyAuditPoolAdapter,
  DiskReadonlyBlobReader,
  DiskReadonlyVerifiedSourcesAdapter
} from "../adapters/storage/index.js";
import {
  ConsoleLoggerAdapter,
  CryptoEntropyAdapter,
  ProcessEnvAdapter,
  SystemClockAdapter
} from "../adapters/system/index.js";
import {
  HttpSnapshotVerifierAdapter,
  WorkerThreadMatcherAdapter
} from "../adapters/worker/index.js";
import type {
  AggregateDeps,
  AiSuggestPluginPort,
  AuditDeps,
  CustomSelectorGuardPort,
  DiscoverDeps,
  GitHubApiPort,
  IssueNotifierPort,
  SelectorParserPort,
  SnapshotVerifierPort,
  SsrfHttpPort
} from "../contracts/index.js";

export interface ContainerOverrides {
  readonly silentLogger?: boolean;
  readonly ssrfHttp?: SsrfHttpPort;
  readonly githubApi?: GitHubApiPort;
  readonly selectorParser?: SelectorParserPort;
  readonly selectorGuard?: CustomSelectorGuardPort;
  readonly snapshotVerifier?: SnapshotVerifierPort;
  readonly aiSuggestPlugins?: readonly AiSuggestPluginPort[];
  readonly issueNotifier?: IssueNotifierPort;
}

export function createDiscoverDeps(
  workspaceRoot: string,
  overrides: ContainerOverrides = {}
): DiscoverDeps {
  const logger = new ConsoleLoggerAdapter({ silent: overrides.silentLogger ?? false });
  const env = new ProcessEnvAdapter();
  const token = env.get("GITHUB_TOKEN");

  return {
    clock: new SystemClockAdapter(),
    logger,
    env,
    gitIdentity: new ReadonlyGitCliAdapter(workspaceRoot),
    ssrfHttp: overrides.ssrfHttp ?? new UndiciSsrfHttpAdapter(),
    githubApi:
      overrides.githubApi ??
      new GitHubRestAdapter({
        ...(token !== undefined ? { token } : {}),
        logger
      }),
    stateStore: new DiskDiscoverStateStoreAdapter(workspaceRoot),
    blobStore: new DiskBlobStoreAdapter(workspaceRoot)
  };
}

export function createAuditDeps(
  workspaceRoot: string,
  overrides: ContainerOverrides = {}
): AuditDeps {
  const logger = new ConsoleLoggerAdapter({ silent: overrides.silentLogger ?? false });
  // Synchronous default offline mode: snapshotVerifier & aiSuggestPlugins remain undefined unless supplied
  return {
    clock: new SystemClockAdapter(),
    entropy: new CryptoEntropyAdapter(),
    logger,
    selectorParser: overrides.selectorParser ?? new GkdSelectorParserAdapter(),
    blobReader: new DiskReadonlyBlobReader(workspaceRoot),
    ledgerStore: new DiskAuditLedgerStoreAdapter(workspaceRoot),
    snapshotVerifier: overrides.snapshotVerifier,
    aiSuggestPlugins: overrides.aiSuggestPlugins,
    issueNotifier: overrides.issueNotifier
  };
}

export async function createAuditDepsFromPolicy(
  workspaceRoot: string,
  overrides: ContainerOverrides = {}
): Promise<AuditDeps> {
  const logger = new ConsoleLoggerAdapter({ silent: overrides.silentLogger ?? false });
  const env = new ProcessEnvAdapter();
  const ledgerStore = new DiskAuditLedgerStoreAdapter(workspaceRoot);
  const policy = await ledgerStore.loadPolicy();
  const selectorParser = overrides.selectorParser ?? new GkdSelectorParserAdapter();

  let snapshotVerifier: SnapshotVerifierPort | undefined = overrides.snapshotVerifier;
  if (snapshotVerifier === undefined && policy.snapshots.verifySnapshots) {
    snapshotVerifier = new HttpSnapshotVerifierAdapter({
      ssrfHttp: overrides.ssrfHttp ?? new UndiciSsrfHttpAdapter(),
      archive: new FflateStreamUnzipAdapter(),
      matcher: new WorkerThreadMatcherAdapter(),
      selectorParser,
      workspaceRoot
    });
  }

  let aiSuggestPlugins: readonly AiSuggestPluginPort[] | undefined = overrides.aiSuggestPlugins;
  if (
    aiSuggestPlugins === undefined &&
    policy.aiSuggest.enabled &&
    policy.aiSuggest.providers.length > 0
  ) {
    aiSuggestPlugins = policy.aiSuggest.providers.map(
      (provider) => new OpenAiCompatibleSuggestAdapter(provider, env, logger)
    );
  }

  let issueNotifier: IssueNotifierPort | undefined = overrides.issueNotifier;
  if (
    issueNotifier === undefined &&
    (env.get("GITHUB_TOKEN") ?? "").trim().length > 0 &&
    (env.get("GITHUB_REPOSITORY") ?? "").trim().length > 0
  ) {
    issueNotifier = new GitHubIssueNotifierAdapter({ env, logger });
  }

  return {
    clock: new SystemClockAdapter(),
    entropy: new CryptoEntropyAdapter(),
    logger,
    selectorParser,
    blobReader: new DiskReadonlyBlobReader(workspaceRoot),
    ledgerStore,
    snapshotVerifier,
    aiSuggestPlugins,
    issueNotifier
  };
}

export function createAggregateDeps(
  workspaceRoot: string,
  overrides: ContainerOverrides = {}
): AggregateDeps {
  const logger = new ConsoleLoggerAdapter({ silent: overrides.silentLogger ?? false });
  // Strictly ZERO network ports in Step 3
  return {
    clock: new SystemClockAdapter(),
    logger,
    env: new ProcessEnvAdapter(),
    gitIdentity: new ReadonlyGitCliAdapter(workspaceRoot),
    poolReader: new DiskReadonlyAuditPoolAdapter(workspaceRoot),
    verifiedSourcesReader: new DiskReadonlyVerifiedSourcesAdapter(workspaceRoot),
    customRuleStore: new DiskCustomRuleStoreAdapter(workspaceRoot),
    selectorGuard: overrides.selectorGuard ?? new GkdSelectorParserAdapter(),
    distStore: new DiskDistPublishStoreAdapter(workspaceRoot)
  };
}
