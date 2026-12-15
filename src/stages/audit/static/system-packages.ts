import type { NormalizedRuleInstance } from "../../../domain/index.js";

export const AOSP_SECURITY_PACKAGES: readonly string[] = [
  "com.android.settings",
  "com.android.packageinstaller",
  "com.google.android.packageinstaller",
  "com.android.permissioncontroller",
  "com.google.android.permissioncontroller",
  "com.android.systemui",
  "com.android.vpndialogs",
  "com.android.keychain",
  "com.android.certinstaller",
  "com.android.managedprovisioning"
];

export const ROM_SECURITY_PACKAGES: readonly string[] = [
  "com.miui.securitycenter",
  "com.miui.packageinstaller",
  "com.miui.permcenter",
  "com.huawei.systemmanager",
  "com.huawei.packageinstaller",
  "com.huawei.permissioncontroller",
  "com.hihonor.systemmanager",
  "com.coloros.safecenter",
  "com.oplus.safecenter",
  "com.oplus.securitypermission",
  "com.coloros.securitypermission",
  "com.vivo.permissionmanager",
  "com.iqoo.secure",
  "com.samsung.android.lool",
  "com.samsung.android.packageinstaller",
  "com.samsung.android.permissioncontroller",
  "com.flyme.systemuitools",
  "com.meizu.safe"
];

export function buildSystemSecurityPackageSet(
  extraSystemPackages: readonly string[]
): readonly string[] {
  return [
    ...new Set([...AOSP_SECURITY_PACKAGES, ...ROM_SECURITY_PACKAGES, ...extraSystemPackages])
  ];
}

export function matchesPackagePattern(packageId: string, pattern: string): boolean {
  const pkg = packageId.trim();
  const pat = pattern.trim();
  if (pat.length === 0) return false;
  if (pat.endsWith(".*")) {
    const prefix = pat.slice(0, -2);
    return pkg === prefix || pkg.startsWith(`${prefix}.`);
  }
  if (pat.endsWith("*")) {
    const prefix = pat.slice(0, -1);
    return pkg.startsWith(prefix);
  }
  return pkg === pat;
}

export function getActiveRulePackageIds(rule: NormalizedRuleInstance): string[] {
  if (rule.scope === "app") {
    return rule.appId ? [rule.appId] : [];
  }
  const apps = rule.normalizedRule.globalApps ?? [];
  const ids: string[] = [];
  for (const app of apps) {
    if (app.enable === false) continue;
    if (typeof app.id === "string" && app.id.length > 0) {
      ids.push(app.id);
    }
  }
  return ids;
}
