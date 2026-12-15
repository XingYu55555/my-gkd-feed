# GKD 个人订阅构建与审计摘要

- 构建时间: 2026-12-15T17:17:08.769Z
- 订阅版本: v3 (ID: 882642838)
- 联邦角色: original (hop: 0)

## 手机端订阅导入地址

| 通道 | 适用场景 | 订阅链接 (`dist/gkd.json5`) | 状态 |
|---|---|---|---|
| **GitHub Raw (Public 默认主链)** | Public 仓海外/代理直连，无缓存延迟（Private 仓 GKD 不可直连） | `https://raw.githubusercontent.com/xingyu55555/my-gkd-feed/main/dist/gkd.json5` | 主更新链 |
| **jsDelivr CDN (Public 备用)** | Public 仓国内加速备选（提示：分支链接存在短时 CDN 缓存漂移） | `https://cdn.jsdelivr.net/gh/xingyu55555/my-gkd-feed@main/dist/gkd.json5` | 备用镜像 |
| **GitHub Pages (可选)** | Public 仓开启 Pages 后稳定低延迟且版本文件原子同步 | 未开启（在 `config/subscribe.json` 设 `pagesEnabled: true` 并开启仓库 Pages） | 未启用 |
| **Private 仓 / 私有托管方案** | 私有仓库用户请从 CI Artifact 下载 `dist/gkd.json5` 本地导入，或配 `primaryChannel: "custom"` | 未配置 `customBaseUrl` | 按需启用 |

## 本次聚合统计

- 纳入应用: 1 个 (`allowlist` 模式)
- 保留规则: 1 条（全局 0 条 / 应用 1 条 / 个人 `custom/` 1 条）
- 跨源精确去重剔除: 0 条（保留保护原子依赖簇: 0 组）

## 安全与人工审阅提醒

- 本轮告警: 无