import type {
  AdvisoryCache,
  AuditLedger,
  RuleFingerprint,
  Sha256Hex
} from "../../../contracts/index.js";

const DAY_MS = 86_400_000;

export function pruneAuditLedger(
  ledger: AuditLedger,
  now: Date,
  maxRuleAgeDays = 90
): { prunedRulesCount: number } {
  const cutoffMs = now.getTime() - maxRuleAgeDays * DAY_MS;
  let prunedRulesCount = 0;

  for (const [fp, entry] of Object.entries(ledger.rules)) {
    const lastSeenMs = Date.parse(entry.lastSeenAt);
    if (Number.isFinite(lastSeenMs) && lastSeenMs < cutoffMs) {
      delete ledger.rules[fp as RuleFingerprint];
      prunedRulesCount += 1;
    }
  }

  return { prunedRulesCount };
}

export function pruneAdvisoryCache(
  cache: AdvisoryCache,
  now: Date,
  maxAgeDays = 30
): { prunedEntriesCount: number } {
  const cutoffMs = now.getTime() - maxAgeDays * DAY_MS;
  let prunedEntriesCount = 0;

  for (const [key, entry] of Object.entries(cache.entries)) {
    const cachedMs = Date.parse(entry.cachedAt);
    if (Number.isFinite(cachedMs) && cachedMs < cutoffMs) {
      delete cache.entries[key as Sha256Hex];
      prunedEntriesCount += 1;
    }
  }

  return { prunedEntriesCount };
}
