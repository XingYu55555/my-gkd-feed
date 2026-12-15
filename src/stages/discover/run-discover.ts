import type {
  CandidatesReport,
  DiscoverDeps,
  DiscoverState,
  VerifiedSourcesOutput
} from "../../contracts/index.js";
import { resolveNodeIdentity } from "../../domain/index.js";
import { type LocateOutcome, locateAndFetchSource } from "./locate/locate-source.js";
import { collectCandidates } from "./sources/collect-candidates.js";
import { mapWithConcurrency } from "./utils.js";
import { verifyAndRankOutcomes } from "./verify/verify-and-rank.js";

export interface RunDiscoverResult {
  readonly output: VerifiedSourcesOutput;
  readonly candidates: CandidatesReport;
  readonly state: DiscoverState;
}

export async function runDiscover(deps: DiscoverDeps): Promise<RunDiscoverResult> {
  const config = await deps.stateStore.loadConfig();
  const prevState = await deps.stateStore.loadState();
  const nowDate = deps.clock.now();
  const nowIso = deps.clock.nowIso();

  const state: DiscoverState = prevState
    ? structuredClone(prevState)
    : {
        schemaVersion: 1,
        lastVerifiedSourceIds: [],
        seedCache: {},
        sources: {}
      };

  const selfIdentity = await resolveNodeIdentity({
    sourcesConfig: config,
    env: deps.env,
    gitIdentity: deps.gitIdentity
  });

  const collected = await collectCandidates({
    config,
    state,
    prevState,
    deps,
    selfIdentity,
    nowIso
  });

  const settled = await mapWithConcurrency(
    collected.candidates,
    collected.effectiveConcurrency,
    (candidate) =>
      locateAndFetchSource({
        candidate,
        prevSource: state.sources[candidate.sourceId],
        config,
        deps,
        selfIdentity
      })
  );

  const outcomes: LocateOutcome[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const res = settled[i];
    const candidate = collected.candidates[i];
    if (!res || !candidate) continue;
    if (res.status === "fulfilled") {
      outcomes.push(res.value);
    } else {
      throw res.reason;
    }
  }

  return verifyAndRankOutcomes({
    outcomes,
    preSkippedItems: collected.preSkippedItems,
    config,
    state,
    prevState,
    deps,
    nowIso,
    nowMs: nowDate.getTime(),
    initialPartialRun: collected.partialRun,
    initialWarnings: collected.warnings
  });
}
