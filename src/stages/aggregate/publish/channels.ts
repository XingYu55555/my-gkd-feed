import { ErrorCode, ExitCode, FatalError, type SubscribeConfig } from "../../../contracts/index.js";
import type { ResolvedNodeIdentity } from "../../../domain/index.js";

export interface ChannelPair {
  readonly feedUrl: string;
  readonly versionUrl: string;
}

export interface DistributionUrls {
  readonly raw?: ChannelPair;
  readonly jsdelivr?: ChannelPair;
  readonly pages?: ChannelPair;
  readonly custom?: ChannelPair;
  readonly primaryFeedUrl?: string;
  readonly primaryVersionUrl?: string;
}

export function validateAndNormalizeCustomBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CUSTOM_BASE_URL,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `Invalid customBaseUrl: '${rawUrl}'`
    );
  }
  if (parsed.protocol !== "https:") {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CUSTOM_BASE_URL,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `customBaseUrl must use https:// protocol: '${rawUrl}'`
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CUSTOM_BASE_URL,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `customBaseUrl must not contain userinfo: '${rawUrl}'`
    );
  }
  if (parsed.hostname.length === 0) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CUSTOM_BASE_URL,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      `customBaseUrl missing hostname: '${rawUrl}'`
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export function resolveDistributionUrls(
  identity: ResolvedNodeIdentity,
  distribution: SubscribeConfig["distribution"]
): DistributionUrls {
  let custom: ChannelPair | undefined;
  if (distribution.customBaseUrl !== undefined) {
    const cleanBase = validateAndNormalizeCustomBaseUrl(distribution.customBaseUrl);
    custom = {
      feedUrl: `${cleanBase}/gkd.json5`,
      versionUrl: `${cleanBase}/gkd.version.json5`
    };
  }

  if (distribution.primaryChannel === "custom" && !custom) {
    throw new FatalError(
      ErrorCode.ERR_INVALID_CUSTOM_BASE_URL,
      ExitCode.INVALID_INPUT_OR_CONTRACT,
      "distribution.primaryChannel='custom' requires distribution.customBaseUrl"
    );
  }

  let raw: ChannelPair | undefined;
  let jsdelivr: ChannelPair | undefined;
  let pages: ChannelPair | undefined;

  if (!identity.isOfflineIdentity) {
    const [user = "", repo = ""] = identity.resolvedRepo.toLowerCase().split("/");
    const branch = identity.resolvedBranch;

    raw = {
      feedUrl: `https://raw.githubusercontent.com/${user}/${repo}/${branch}/dist/gkd.json5`,
      versionUrl: `https://raw.githubusercontent.com/${user}/${repo}/${branch}/dist/gkd.version.json5`
    };

    jsdelivr = {
      feedUrl: `https://cdn.jsdelivr.net/gh/${user}/${repo}@${branch}/dist/gkd.json5`,
      versionUrl: `https://cdn.jsdelivr.net/gh/${user}/${repo}@${branch}/dist/gkd.version.json5`
    };

    const isRootUserSite = repo === `${user}.github.io`;
    const pagesBase = isRootUserSite
      ? `https://${user}.github.io`
      : `https://${user}.github.io/${repo}`;

    pages = {
      feedUrl: `${pagesBase}/gkd.json5`,
      versionUrl: `${pagesBase}/gkd.version.json5`
    };
  }

  let primary: ChannelPair | undefined;
  switch (distribution.primaryChannel) {
    case "custom":
      primary = custom;
      break;
    case "pages":
      primary = pages;
      break;
    case "jsdelivr":
      primary = jsdelivr;
      break;
    default:
      primary = raw;
      break;
  }

  return {
    ...(raw ? { raw } : {}),
    ...(jsdelivr ? { jsdelivr } : {}),
    ...(pages ? { pages } : {}),
    ...(custom ? { custom } : {}),
    ...(primary ? { primaryFeedUrl: primary.feedUrl, primaryVersionUrl: primary.versionUrl } : {})
  };
}
