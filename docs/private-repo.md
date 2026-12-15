# 公有与私有仓库指南

返回 [README](../README.md)

---

## 怎么选：Public vs Private

| 维度 | Public 仓库（默认） | Private 仓库（高隐私） |
|---|---|---|
| 订阅包名与 `custom/` 可见性 | 公开可见 | 仅你自己可见 |
| 手机端更新方式 | 直接订阅 `raw` 或 `pages` 链接自动更新 | 离线导入 Artifact，或同步到自有私有静态托管 |
| 联邦互助（`feed.meta.json`） | 默认开启，可作为他人上游源 | 建议关闭 |

---

## Private 仓库配置步骤

如果你不希望在公开仓库暴露手机上安装的 App 清单或 `custom/` 私有规则，将仓库设为 **Private** 后按以下两步配置：

### 1. 关闭联邦声明

在 `config/subscribe.json` 中关闭联邦元数据生成：

```json
"federation": {
  "enabled": false,
  "publishFeedMeta": false
}
```

### 2. 选择手机订阅导入方式

由于手机端 GKD 不支持为 GitHub Private 仓库注入 `Authorization` 请求头，不能直接订阅私有仓的 `raw` 链接，可选以下两种方式之一：

- **方式 A：离线导入（零额外成本）**
  每次 Actions 运行完成后，从运行页面底部下载 `gkd-feed-artifacts`，取出里面的 `dist/gkd.json5` 传到手机本地离线导入。
- **方式 B：私有静态托管（自动更新）**
  在 `config/subscribe.json` 中将分发通道切为 `custom`：
  ```json
  "distribution": {
    "primaryChannel": "custom",
    "customBaseUrl": "https://your-private-host.example/gkd",
    "pagesEnabled": false,
    "bumpVersionOnMetadataChange": false
  }
  ```
  然后将构建产出的 `dist/gkd.json5` 与 `dist/gkd.version.json5` 同步到你的自建静态站、Cloudflare R2 或私有 WebDAV 即可。
