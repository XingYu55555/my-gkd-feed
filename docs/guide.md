# 配置与日常使用指南

返回 [README](../README.md)

---

## 1. 配置文件速查

仓库自带 4 份 `.example.json` 样板，复制为去掉 `.example` 的同名文件并提交到 `config/` 目录后即可运行：

| 活跃配置 | 样板文件 | 用途 | 常见改动项 |
|---|---|---|---|
| `config/sources.json` | [sources.example.json](../config/sources.example.json) | 控制上游源从哪里找、信任谁、拉黑谁 | `pinned`（固定信任源）、`seeds`（种子清单）、`discover`、`blacklist` |
| `config/subscribe.json` | [subscribe.example.json](../config/subscribe.example.json) | 控制要订阅哪些 App、去重裁剪和分发通道 | `apps.allowlist`、`apps.mode`、`filters.categories`、`ruleOverrides`、`distribution`、`federation` |
| `config/audit-policy.json` | [audit-policy.example.json](../config/audit-policy.example.json) | 控制安全审核边界、敏感包名与可选功能 | `sensitivePackages`、`snapshots.verifySnapshots`（默认关闭，仅支持直链 `.zip`/`.json` 快照端点）、`aiSuggest` |
| `config/audit-decisions.json` | [audit-decisions.example.json](../config/audit-decisions.example.json) | 记录你对 `REVIEW` 规则的人工终审决断 | 手动维护，或通过 `audit review` / `audit import-decisions` 写入 |

其中 `sources.json`、`audit-policy.json`、`audit-decisions.json` 保持默认即可开始工作（`sources.json` 中的 `self.repo` 留空即可，流水线会自动识别当前仓库）。

### 最小可用 `config/subscribe.json` 示例

把想订阅的 Android 包名填入 `apps.allowlist`：

```json
{
  "schemaVersion": 1,
  "subscription": {
    "name": "My Personal GKD Feed"
  },
  "apps": {
    "mode": "allowlist",
    "allowlist": [
      "com.example.demo",
      "com.example.reader"
    ],
    "blocklist": [],
    "perAppOverrides": {}
  },
  "globalRules": {
    "enabled": true,
    "blockSources": [],
    "maxGroups": 20,
    "applySensitiveExclusionsToCustom": false
  },
  "filters": {
    "includeDisabledGroups": false,
    "categories": {
      "include": [],
      "exclude": []
    }
  },
  "ruleOverrides": {
    "byFingerprint": {},
    "bySourceGroup": {}
  },
  "distribution": {
    "primaryChannel": "raw",
    "pagesEnabled": false,
    "bumpVersionOnMetadataChange": false
  },
  "federation": {
    "enabled": true,
    "publishFeedMeta": true
  }
}
```

> [!TIP]
> **不知道某个 App 的包名，或想看上游池里有哪些可用 App？**
> 可以先保持 `allowlist: []` 运行一次工作流，完成后在 Actions 页面底部的 `Artifacts` 下载 `gkd-feed-artifacts`，解压查看其中的 `pool-catalog.json`，里面列出了所有已通过静态安全筛查的 App 包名与规则组。

---

## 2. 增删想订阅的 App

- **网页端**：直接编辑 `config/subscribe.json` 中的 `apps.allowlist` 并提交，Actions 会自动重新聚合。
- **本地终端**：参考 [本地运行与 CLI 参考](cli.md)，使用 `subscribe list-apps` 搜索、`subscribe select` 交互式多选，或 `subscribe add` / `subscribe remove` 增删。
- **反选模式**：如果你希望订阅池内全部 App、仅排除少数几个，把 `apps.mode` 改为 `"all_except"` 并填写 `apps.blocklist`。

---

## 3. 处理待人工审核的可疑规则

静态安全筛查会将命中可疑特征的规则放入待审清单，而不会直接合入你的订阅。每次运行后，待审文件会随 `gkd-feed-artifacts` 上传：

- **免 API Key 的网页版 AI 辅助（推荐）**：
  1. 从 Actions 本次运行页下载 `gkd-feed-artifacts`，打开脱敏后的 `.audit/review-pack-01.md`（已做防提示注入处理、屏蔽外链图）。
  2. 将内容发给你常用的网页版 AI 协助分析风险并产出决断 JSON。
  3. 人工复核后写入 `config/audit-decisions.json`（本地可执行 `audit import-decisions <file>` 导入，会自动剥离非法特权字段），提交仓库即可生效。
- **本地终端交互式审核**：运行 `audit review` 逐条通过或拒绝。

> [!TIP]
> 如果想在仓库里自动维护一条置顶的待审汇总 Issue，可取消 `.github/workflows/pipeline.yml` 中 `issues: write` 权限的注释。

---

## 4. 添加自己的私有规则（`custom/`）

自己用 GKD 抓写的规则放在 `custom/` 目录中，优先级永远高于第三方来源：

- **单 App 规则**：`custom/apps/<包名>.json5`（或 `.json`），文件名必须与包名一致。
- **全局规则**：`custom/global/<名称>.json5`（或 `.json`）。

示例：`custom/apps/com.example.demo.json5`

```json5
{
  id: "com.example.demo",
  name: "示例应用",
  groups: [
    {
      key: 1,
      name: "弹窗关闭示例",
      rules: [
        {
          activityIds: "com.example.demo.MainActivity",
          matches: "[text='暂不更新']",
        },
      ],
    },
  ],
}
```

如果某个 App 只想完全使用自己的 `custom/apps/<包名>.json5`、屏蔽所有上游规则，可在 `config/subscribe.json` 的 `apps.perAppOverrides` 中为该包名设置 `"replaceUpstream": true`。

---

## 5. 开启 GitHub Pages 订阅通道（可选）

如果希望使用 GitHub Pages 域名替代 `raw.githubusercontent.com`：

1. 进入仓库 `Settings -> Pages -> Build and deployment -> Source`，选择 **GitHub Actions**。
2. 在 `config/subscribe.json` 中启用 `pages` 通道：
   ```json
   "distribution": {
     "primaryChannel": "pages",
     "pagesEnabled": true,
     "bumpVersionOnMetadataChange": false
   }
   ```
3. 提交后，工作流会自动部署 Pages，并在 `dist/audit-report.md` 中输出对应的订阅链接。
