import type {
  FeedMetaV1,
  PoolCatalogOutput,
  SanitizedText,
  SubscribeConfig
} from "../../../contracts/index.js";
import {
  type ResolvedNodeIdentity,
  sanitizeMarkdownBlock,
  sanitizeUntrustedField
} from "../../../domain/index.js";
import type { CompiledArtifacts } from "../compile/compile-groups.js";
import type { CascadeDropRecord } from "../types.js";
import type { DistributionUrls } from "./channels.js";

export function buildColdStartReport(params: {
  readonly nowIso: string;
  readonly catalog: PoolCatalogOutput;
}): SanitizedText {
  return sanitizeMarkdownBlock(
    [
      "# GKD 个人订阅构建与审计摘要",
      "",
      `- 构建时间: ${params.nowIso}`,
      "- 状态: 冷启动（尚未配置订阅 App 或 custom 规则）",
      `- 可用池应用数: ${params.catalog.totalAppsCount}`
    ].join("\n")
  );
}

export function buildAuditReportMarkdown(params: {
  readonly nowIso: string;
  readonly version: number;
  readonly identity: ResolvedNodeIdentity;
  readonly subscribe: SubscribeConfig;
  readonly channels: DistributionUrls;
  readonly kind: FeedMetaV1["kind"];
  readonly hop: number;
  readonly compiled: CompiledArtifacts;
  readonly dedupEliminatedRuleCount: number;
  readonly partialOverlapPreservedCount: number;
  readonly cascadeDrops: readonly CascadeDropRecord[];
  readonly warnings: readonly string[];
  readonly hasSensitivePackages: boolean;
}): SanitizedText {
  const {
    nowIso,
    version,
    identity,
    subscribe,
    channels,
    kind,
    hop,
    compiled,
    dedupEliminatedRuleCount,
    partialOverlapPreservedCount,
    cascadeDrops,
    warnings,
    hasSensitivePackages
  } = params;

  const rawDisplay = channels.raw
    ? `\`${channels.raw.feedUrl}\``
    : "离线本地模式（无 GitHub 仓库身份）";
  const jsdelivrDisplay = channels.jsdelivr
    ? `\`${channels.jsdelivr.feedUrl}\``
    : "离线本地模式（无 GitHub 仓库身份）";
  const pagesDisplay =
    subscribe.distribution.pagesEnabled && channels.pages
      ? `\`${channels.pages.feedUrl}\``
      : "未开启（在 `config/subscribe.json` 设 `pagesEnabled: true` 并开启仓库 Pages）";
  const customDisplay = channels.custom
    ? `\`${channels.custom.feedUrl}\``
    : "未配置 `customBaseUrl`";

  const lines: string[] = [
    "# GKD 个人订阅构建与审计摘要",
    "",
    `- 构建时间: ${nowIso}`,
    `- 订阅版本: v${version} (ID: ${identity.subscriptionId})`,
    `- 联邦角色: ${kind} (hop: ${hop})`,
    "",
    "## 手机端订阅导入地址",
    "",
    "| 通道 | 适用场景 | 订阅链接 (`dist/gkd.json5`) | 状态 |",
    "|---|---|---|---|",
    `| **GitHub Raw (Public 默认主链)** | Public 仓海外/代理直连，无缓存延迟（Private 仓 GKD 不可直连） | ${rawDisplay} | ${subscribe.distribution.primaryChannel === "raw" ? "主更新链" : "可用"} |`,
    `| **jsDelivr CDN (Public 备用)** | Public 仓国内加速备选（提示：分支链接存在短时 CDN 缓存漂移） | ${jsdelivrDisplay} | ${subscribe.distribution.primaryChannel === "jsdelivr" ? "主更新链" : "备用镜像"} |`,
    `| **GitHub Pages (可选)** | Public 仓开启 Pages 后稳定低延迟且版本文件原子同步 | ${pagesDisplay} | ${subscribe.distribution.primaryChannel === "pages" ? "主更新链" : subscribe.distribution.pagesEnabled ? "已启用" : "未启用"} |`,
    `| **Private 仓 / 私有托管方案** | 私有仓库用户请从 CI Artifact 下载 \`dist/gkd.json5\` 本地导入，或配 \`primaryChannel: "custom"\` | ${customDisplay} | ${subscribe.distribution.primaryChannel === "custom" ? "主更新链" : "按需启用"} |`,
    "",
    "## 本次聚合统计",
    "",
    `- 纳入应用: ${compiled.apps.length} 个 (\`${subscribe.apps.mode}\` 模式)`,
    `- 保留规则: ${compiled.totalRules} 条（全局 ${compiled.globalRulesCount} 条 / 应用 ${compiled.appRulesCount} 条 / 个人 \`custom/\` ${compiled.customRulesCount} 条）`,
    `- 跨源精确去重剔除: ${dedupEliminatedRuleCount} 条（保留保护原子依赖簇: ${partialOverlapPreservedCount} 组）`
  ];

  const nonDirectDrops = cascadeDrops.filter((d) => d.reason !== "DIRECT_DROP");
  if (cascadeDrops.length > 0) {
    lines.push(
      `- ruleOverrides 剔除: ${cascadeDrops.length} 条（级联/孤立前驱剔除: ${nonDirectDrops.length} 条）`
    );
    for (const d of cascadeDrops) {
      const safeSource = sanitizeUntrustedField(d.sourceId, 48);
      const safeGroup = sanitizeUntrustedField(d.groupName, 48);
      lines.push(
        `  - \`${d.reason}\`: ${safeSource} / ${safeGroup} (fp=${d.ruleFingerprint.slice(0, 12)})`
      );
    }
  }

  lines.push("", "## 安全与人工审阅提醒", "");
  if (hasSensitivePackages && compiled.globalRulesCount > 0) {
    lines.push(
      "- 隐私透明度提示: 当前产物启用了全局规则，已在 `dist/gkd.json5` 的 `globalGroups[].apps[]` 写入精确排除包名；若介意公网可见，请改用 Private 仓库（配合本地/Artifact 离线导入或 `custom` 私有托管通道）或设 `globalRules.enabled: false`（不影响 `custom/global/`）。"
    );
  }

  if (warnings.length === 0) {
    lines.push("- 本轮告警: 无");
  } else {
    lines.push(`- 本轮告警 (${warnings.length} 条):`);
    for (const w of warnings) {
      lines.push(`  - ${sanitizeUntrustedField(w, 200)}`);
    }
  }

  return sanitizeMarkdownBlock(lines.join("\n"));
}
