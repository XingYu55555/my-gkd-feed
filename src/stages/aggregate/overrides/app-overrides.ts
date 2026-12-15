import {
  type AppId,
  ErrorCode,
  ExitCode,
  FatalError,
  type SubscribeConfig
} from "../../../contracts/index.js";
import type { CustomAppData } from "../types.js";

export interface ValidatedAppOverrides {
  readonly replaceUpstreamAppIds: ReadonlySet<AppId>;
}

export function validateAppOverrides(
  subscribe: SubscribeConfig,
  customApps: ReadonlyMap<AppId, CustomAppData>
): ValidatedAppOverrides {
  const replaceUpstreamAppIds = new Set<AppId>();
  const allOverrideAppIds = new Set<string>([
    ...Object.keys(subscribe.apps.perAppOverrides),
    ...customApps.keys()
  ]);

  for (const rawAppId of allOverrideAppIds) {
    const appId = rawAppId as AppId;
    const customApp = customApps.get(appId);
    const perApp = subscribe.apps.perAppOverrides[appId];

    const effectiveReplaceUpstream = Boolean(customApp?.replaceUpstream || perApp?.replaceUpstream);

    if (effectiveReplaceUpstream) {
      const hasValidCustom =
        customApp !== undefined &&
        customApp.groups.length > 0 &&
        customApp.groups.some((g) => g.rules.length > 0);
      if (!hasValidCustom) {
        throw new FatalError(
          ErrorCode.ERR_REPLACE_UPSTREAM_WITHOUT_CUSTOM,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          `App '${appId}' sets replaceUpstream=true without valid custom/apps/${appId}.json5`
        );
      }
      if (perApp?.exclusiveSource !== undefined) {
        throw new FatalError(
          ErrorCode.ERR_CONFLICTING_APP_OVERRIDE,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          `App '${appId}' cannot combine replaceUpstream=true with exclusiveSource='${perApp.exclusiveSource}'`
        );
      }
      replaceUpstreamAppIds.add(appId);
    }
  }

  return { replaceUpstreamAppIds };
}
