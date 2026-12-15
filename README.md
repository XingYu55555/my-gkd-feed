# GKD Personal Feed

用你自己的 GitHub 仓库，全自动发现、安全筛查并按需聚合专属的 [GKD](https://github.com/gkd-kit/gkd) 个人订阅。

> [!NOTE]
> **规则中立声明**：本仓库仅提供自动化流水线与个人模板，不内置、不托管、不直接分发任何商业 App 广告规则，也不包含任何第三方商业包名。最终订阅完全由你在自己的仓库中按个人配置实时生成。

[核心特性](#核心特性) · [工作原理](#工作原理) · [5 分钟快速开始](#5-分钟快速开始) · [完整文档](#完整文档) · [免责声明](#免责声明)

---

## 为什么需要它

- **订阅源经常失联**：社区大订阅库时常归档或停更，失效后只能反复重找链接。
- **陌生源不敢直接用**：网上搜到的第三方规则质量参差不齐，直接导入担心误触支付、账号或系统权限界面。
- **只想订自己装的 App**：大订阅动辄覆盖几百个 App，你其实只需要自己常用的那十几个，顺便叠加几条自己写的规则。

Fork 本模板到你自己的 GitHub 仓库，由 GitHub Actions 每天定时完成 **找活源 -> 静态安全审核 -> 按 App 裁剪打包**，手机 GKD 直接订阅你自己的仓库即可。

---

## 核心特性

- **零服务器自动更新**：运行在 GitHub Actions 上，规则无实质变化时不产生空提交，也不空刷版本号。
- **安全默认兜底，人类掌握终审权**：只读拉取静态订阅文件，绝不执行陌生仓库脚本；高危规则自动拦截，存疑规则挂起待你确认。
- **无需 AI API Key**：核心筛查 100% 确定性离线运行；待审规则可导出脱敏清单交给网页版 AI 辅助分析，即使接入 AI 也永不越权自动放行。
- **按 App 精准裁剪 + 私人规则优先**：只保留你名单里的 App，多源自动去重互补；`custom/` 私有规则永远享有最高优先级。
- **公有 / 私有仓库皆可用**：不向公网上传任何个人手机快照；不想公开订阅清单可直接建 Private 仓库。

---

## 工作原理

```mermaid
flowchart LR
  S["公开订阅源 / 固定信任源"] --> D["Step 1: discover\n发现与验活"]
  D --> A["Step 2: audit\n静态安全筛查"]
  A -->|"通过 (PASS)"| P["安全规则池"]
  A -->|"高危 (REJECT)"| X["拦截并记报告"]
  A -->|"存疑 (REVIEW)"| R["待审清单 .audit/"]
  R -->|"人工终审"| DEC["config/audit-decisions.json"]
  DEC --> A
  P --> G["Step 3: aggregate\n离线按 App 聚合"]
  C["config/subscribe.json\n+ custom/"] --> G
  G --> O["dist/gkd.json5\n+ dist/audit-report.md"]
  O --> M["手机 GKD 导入订阅"]
```

---

## 5 分钟快速开始

无需本地环境，全程在 GitHub 网页端即可完成：

1. **创建仓库**：点击右上角 **Use this template**（或 **Fork**）。想直接在线自动更新选 Public；注重隐私请看 [公有与私有仓库指南](docs/private-repo.md)。
2. **开启写入权限**：进入 `Settings -> Actions -> General -> Workflow permissions`，勾选 **Read and write permissions** 并保存。
3. **初始化配置**：将 `config/*.example.json` 复制为去掉 `.example` 的同名文件，在 `config/subscribe.json` 的 `apps.allowlist` 填入你想订阅的包名（完整示例与查包名技巧见 [配置与日常使用指南](docs/guide.md)）。
4. **首次运行**：进入 `Actions -> Personal GKD Feed Pipeline -> Run workflow` 触发首轮构建（之后每日定时自动运行）。
5. **手机导入**：打开生成的 `dist/audit-report.md`，复制订阅链接并在手机 GKD 中导入即可。

---

## 完整文档

| 文档 | 内容 |
|---|---|
| [配置与日常使用指南](docs/guide.md) | 4 份配置速查、`subscribe.json` 示例、查包名技巧、人工审核流程、`custom/` 私有规则与 GitHub Pages 开启 |
| [公有与私有仓库指南](docs/private-repo.md) | Public vs Private 对比、关闭联邦声明、离线导入与私有静态托管（R2 / WebDAV / 自建站） |
| [本地运行与 CLI 参考](docs/cli.md) | Node.js 本地安装运行、交互式选 App / 终审与完整 CLI 命令表 |
| [常见问题（FAQ）](docs/faq.md) | 规则中立原因、免 AI API Key 用法、安全性、防空刷版本号与单条规则屏蔽 |

想了解底层五层架构、安全红线或 Open Spec v1 联邦规范，可进一步查阅设计文档：[项目构想](_shared/vision-and-framing.md) · [工程架构](_shared/implementation-plan.md) · [Step 1 设计](stages/01_discover/output/design.md) · [Step 2 设计](stages/02_audit/output/design.md) · [Step 3 设计](stages/03_aggregate-distribute/output/design.md)。

---

## 免责声明

- 本项目按“现状”提供，仅用于个人学习与构建个人 GKD 订阅聚合工作流，不内置也不分发任何商业 App 规则。
- 用户自行配置的外部源、个人自定义规则与审核决断由用户自行负责；默认配置下不向第三方上传任何个人手机快照或隐私数据。
