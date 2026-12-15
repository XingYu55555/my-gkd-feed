# Vision and Framing - 项目构想与问题定界

> 记录日期：2026-12-13
> 当前状态：三阶段设计及[实施方案](implementation-plan.md)已放行，代码、测试和工作流已落地。GitHub 云端发布与 GKD 真机导入仍需单独验收。

## 1. 背景与核心问题

经过对 [gkd-kit/gkd](https://github.com/gkd-kit/gkd) 现有生态的梳理，得出以下前置判断：

1. **GKD 原生工具链已足够成熟**：按需一键快照 + `gkd-kit/inspect` 审查工具 + 本地订阅机制已构成完整闭环，不需要重复造“规则制作器”。
2. **当前真实的首要痛点是“规则难获取”——具体表现为不知道哪些公开源还活着**：主流 App 一直有人在 GitHub 维护规则，冷门 App 通常没有广告；但大而全的第三方订阅源经常归档、换人或停更，普通用户难以持续追踪活源。
3. **由痛点自然导出的安全刚需**：一旦不再只绑定一两个知名大源，而是自动从 GitHub 发现并拉取多个陌生人的公开活源，**安全审核**立刻从可选项变为刚需（防投毒、防敏感操作、防误触）。
4. **合规与抗风险底线**：吸取“李跳跳”及官方订阅归档的先例，**绝不搭建中心化的规则分发平台**。项目本身保持 100% 技术中立，不内置、不托管、不直接分发任何具体商业 App 的广告规则。

## 2. 产品定位与核心原则

- **定位**：一套**去中心化的 GKD 订阅规范 + 个人可 Fork 模板仓库 + 3 步自动化流水线**。
- **使用方式**：每个用户将模板 Fork 到自己名下的 GitHub 仓库（或本地运行），自动完成“找活源 -> 审核入池 -> 按 App 聚合 -> 个人分发”，由手机 GKD 订阅用户自己的仓库产物。
- **联邦互助效应**：因为每个人产出的仓库都遵守同一套公开规范，用户自己的订阅同样可以被他人发现并作为上游源聚合，形成去中心化的互助网络。
- **双域安全隔离**：
  - **私有域（手机本地）**：个人快照抓取、无障碍点击执行，保持完全离线、绝不联网；
  - **公域（联网审核）**：仅处理 GitHub 上公开的第三方 `gkd.json5` 规则源码及公开 `snapshotUrls`，无个人隐私暴露；以纯程序静态分析为必选底座，人工终审为默认模式，AI 仅作为可选的“辅助建议”能力（永不自动放行 `REVIEW -> PASS`）。

## 3. MVP 范围与非目标

### 明确非目标（不做）
- 不做复杂的“安全评分”体系；
- 不搭建中心化网站/后端服务统一托管商业 App 规则；
- 不在工具仓库中内置任何针对具体 App 的广告跳过规则；
- 不重写 GKD 快照抓拍与手写选择器工具。

### 三步核心主线

```text
公开订阅源发现与验活 (Step 1)
        │
        ▼
确定性静态筛查 + 终审把关入可选池 (Step 2，默认人工 / 可选 AI 辅助建议)
        │  (仅 PASS 进入池中；REVIEW 挂起待终审；REJECT 拦截)
        ▼
按 App 聚合裁剪 + 个人 GitHub 分发 (Step 3)
```

## 4. 各阶段当前共识与待定项

### Step 1：找活源（Discover & Liveness Probe）— 设计已定稿

- **三类候选源入口 + 跨轮续活池**：
  1. `pinned`：用户手工固定信任的仓库（支持备用 `mirrors`）或直链（最高优先级）；
  2. `seeds`：种子目录（如社区导航清单 `Adpro-Team/GKD_THS_List` 等），同源多镜像保守归组；
  3. `discover`：由跨轮续活池（仅读取 `discover-state.json.lastVerifiedSourceIds` 内的 `discover` 源与 `approvedDiscovered`）+ `GET /search/repositories` 三通道按配额切片自动发现两类仓库——存量活跃 GKD 订阅库（允许合法接力 Fork），以及遵守本规范、带约定 Topic 的个人互助节点。
- **产物定位与安全红线**：绝对不执行陌生仓库的任何构建脚本（防止供应链 RCE），只按 4 级协议读取静态成品 `gkd.json5`（Level 0 缓存与 `304` 归档复检 -> Level 1 `feed.meta.json`/`dist/gkd.json5` -> Level 2 `dist/` 或根目录枚举 -> Level 3 Releases/`gh-pages`/`dist` 分支 -> Level 4 `README.md` 直链）；`feed.meta.json` 同仓 `artifactPath` 绝对优先于外部 `feedUrl`，且任何非法 `feed.meta.json` 立即中止该源探测不回退；Step 1 验活通过后将原始字节原子落盘本地内容寻址 blob，防 TOCTOU。
- **四维验活与防假更新**：
  1. 仓库未归档，直链仅允许 `https:` + `:443` + 无 `userinfo` + `net.isIP()` 前置与 `undici` `connect.lookup` 防 DNS Rebinding + 三段超时 + 流式体积拦截（`< 20 MiB`）；
  2. 可解析为合法 `RawSubscription`（兼容 `IArray<string | RawRule>` 简写与组级继承、限深 `32`）且至少含 1 条有效规则；
  3. **解耦可用性与更新频率（废弃纯天数 `STALE` 阈值）**：基于规则语义指纹（纳入 `enable`、独立结构化 `versionCode`/`versionName`、短写 Activity 补全与 `preKeys` 防环）计算 `contentHash`，识别空跑刷版本号（`EMPTY_BUMP`）与相对上次 discover 的变化提示 `changedSinceLastDiscover`，**不以未更新天数淘汰合法可达的稳定源**；跨阶段审核缓存是否命中必须由 Step 2 自身审核账本决定；
  4. 按 `pinned` > `seeds` > `approvedDiscovered` > `discover` 顺序全局认领指纹，跳过 100% 重合的纯镜像与无增量纯转发源（高优 `DEGRADED_CACHED` 仍占位防镜像复活）。
- **防联邦互聚套娃**：规范产物附带 `feed.meta.json` 声明 `kind`、`hop` 与 `upstreams`；允许拉取一跳个人聚合源（`hop <= 1`）并排在原生源之后，拦截 `hop >= 2` 与非法 `hop`，排除自身并按规则语义指纹全局去重与边际增益 Top N 选取，避免循环互刷版本号。
- **Step 1 已定稿决策**（详见 [design.md](../stages/01_discover/output/design.md)）：
  1. 准入支持 `auto` / `manual_approve` 双模式，默认 `auto` 按边际增益取 Top N 进入 Step 2，并设跨轮续活池防止稳定源被 Search 分页挤出；
  2. 废弃纯天数判定 `STALE` 阈值，长期稳定合法源维持 `ALIVE`；
  3. 允许拉取 `hop <= 1` 联邦聚合节点，优先级置于原生源之后并跳过纯转发节点；
  4. 采用 Node.js `^24.16.0` + TypeScript (ESM) + `undici` + `json5` 技术口径，外置 `FingerprintIndex` 保持账本轻量。

### Step 2：审规则入可选池（Audit & Pool）— 设计已定稿

- **三态结论与职责分离**：`PASS`（入可选池）/ `REVIEW`（存疑挂起待终审）/ `REJECT`（高危或造假拦截），严格区分确定性 `staticVerdict`、纯参考 `advisory` 与经人工及状态机收敛后的 `finalVerdict`。
- **核心原则（零 AI 依赖完整运行 + 人类终审主权）**：无任何 AI API 即可完整跑通；按 **ADR-05**，即便用户主动开启 AI 插件，AI 也永远仅作纯建议型 `ai_suggest`（对静态 `REJECT` 完全不可见且严禁覆写，**永不自动将任何 `REVIEW` 放行为 `PASS`**），所有 `REVIEW -> PASS` 终审权永久保留在人类写入 `config/audit-decisions.json` 的显式决断中。
- **两层漏斗与防御机制**：
  1. **必选层（确定性静态引擎 + 组内状态机）**：防 TOCTOU 本地只读校验 `cachedBlobPath` -> 轻量展平（维持 `CanonicalRulePayload` 省略 `undefined` 并同步纳入 `swipeArg`）-> `@gkd-kit/selector` AST 反混淆（转义/`NFKC`/零宽剥离/`||` 独立求最严/切片拼合/否定谓词隔离）+ `HR-01..HR-10`（含 AOSP 与 ROM 系统安全包基线，`pinned` 不豁免）与 `MR-01..MR-08` 风险分层 -> 同组 `preKeys` 双向与 `actionCdKey`/`actionMaximumKey` 正向不动点传播；
  2. **三层缓存键隔离**：单规则纯语义（`HR-01..HR-09`、`MR-01..MR-07`）按 `(ruleFingerprint, auditPolicyVersion)` 缓存至 `.cache/audit/audit-ledger.json`（运行态缓存不进 Git）；组级 `HR-10` 与源上下文 `MR-08` 每轮独立重算；可选快照验真按 `(ruleFingerprint, snapshotUrlSha256)` 联合缓存；
  3. **默认离线与可选节点树验真**：`verifySnapshots` 默认 `false`（纯离线）；开启后复用 Step 1 SSRF 安全客户端拉取可信域 `i.gkd.li` 节点树并在独立 `worker_threads` 用 `@gkd-kit/selector` 实测匹配并反查实中节点敏感词，不轻信纯截图；
  4. **声明式终审与网页版 AI 导出**：跨源归并导出 `.audit/pending-review.json` 与分片脱敏 `.audit/review-pack[-NN].md`（全字段反注入清洗、禁外链图），由人类通过网页版 AI + `audit import-decisions`（拒自动导入特权字段）或 `audit review` 写回 `config/audit-decisions.json`。
- **Step 2 已定稿决策**（详见 [design.md](../stages/02_audit/output/design.md)）：
  1. **ADR-01**：纯规则级隔离 + 同组 `preKeys`/`actionCdKey`/`actionMaximumKey` 状态机传播，不因单条 `REJECT` 自动连坐整源，输出 `sourceRiskSummary`；
  2. **ADR-02**：风险特征分层（`HR` 硬红线 `REJECT`、`MR` 存疑 `REVIEW`、非敏清晰规则直接 `PASS`，`pinned` 不豁免）；
  3. **ADR-03**：声明式文件闭环（`pending-review.json` + `review-pack[-NN].md` -> `config/audit-decisions.json`，附本地 CLI 与可选置顶汇总 Issue）；
  4. **ADR-04**：默认离线，可选 `verifySnapshots` 节点树实测验真并反查敏感动作词；
  5. **ADR-05**：可选 AI 永远收敛为纯建议型 `ai_suggest` + `.cache/audit/advisory-cache.json` 缓存 + 四层防注入与 `redirect: "manual"` 防泄密。

### Step 3：按 App 聚合与个人分发（Aggregate, Distribute & Spec）— 设计已定稿

- **聚合顺序与引用闭合**：仅消费 `.cache/audit/audit-pool.json` 中的纯 `PASS` 规则；先在原组内执行上游 `ruleOverrides.drop` 双向不动点（正向级联 + `preKeys` 反向孤立前驱剔除，支持 `keepOrphanPrecursors`）-> 构建无向原子依赖簇 -> 整簇归入唯一 `e:1`/`e:0` 子组 -> **去重前**完成休眠与标准分类裁剪（7 项中立分类，对齐 GKD `startsWith` 归类与保头保尾 `<= 80` 码点截断）-> 按 `custom > preferredSources > pinned > seeds > discover` 确定性全序跨源去重（整簇存废保护状态机，第三方全局组受 `maxGroups` 截断）；
- **稳定编译与纵深隔离**：31 位正整数 `groupKey` 哈希防 Android `Int32` 溢出与手机开关漂移、组内紧凑 `ruleKey` 重排、严格全等非空组属性提升；第三方全局规则强制 `matchSystemApp/matchLauncher: false` 并注入 `sensitivePackagesSnapshot` 精确排除（尊重 `HR-04` 人类显式特批，不覆写回 `false`）；`globalRules.enabled: false` 与 `ruleOverrides` 均不误伤 `custom/`；输出体积硬上限 `<= 20 MiB`；
- **开放规范（Open Spec v1）与零空提交分发**：统一三阶段运行态权威物理路径（`.cache/discover/*`、`.cache/audit/*`、`.audit/*`、`.cache/aggregate/pool-catalog.json`）与三阶段共享 `NodeIdentityResolver`（模板 `self.repo` 留空，自动回退 `GITHUB_REPOSITORY`/`GITHUB_REF_NAME`）；锚定 Git 已提交产物实现防空刷版本机（协议元数据变更必升版，展示元数据默认不升版）与去时间戳报告对比实现零空提交；GitHub Actions 采用单文件双 Job（`build` + 条件 `deploy_pages`，滚动缓存键，存在性暂存与删旧 `feed.meta.json`）；明确区分 Public 仓（`raw`/可选 `pages`）与 Private 仓（离线导入/`custom` 私有托管）；
- **Step 3 已定稿决策**（详见 [design.md](../stages/03_aggregate-distribute/output/design.md)）：
  1. **ADR-01**：先建原子依赖簇、先做分类/休眠裁剪再跨源精确去重 + 保留多源互补规则组，支持单 App `preferredSources`/`exclusiveSource`；
  2. **ADR-02**：`allowlist`（默认）/ `all_except` 双模式 + 声明式 `config/subscribe.json` + `.cache/aggregate/pool-catalog.json` + 本地 CLI 勾选（MVP 不做网页 UI）；
  3. **ADR-03**：`custom/` 最高优先级叠加（支持 `replaceUpstream` 逻辑或与 `ruleOverrides` 双向级联），免人工 `REVIEW` 仅过 `HR-01/02/08/10` 防崩溃硬防线；
  4. **ADR-04**：默认提交主分支（零空提交、0 规则冷启动不写空订阅）+ `pipeline.yml` 条件 Pages 部署 Job；
  5. **ADR-05**：默认生成脱敏 `FeedMetaV1`（按实际贡献上游精确推导 `kind`/`hop`，关闭或空壳主动清理遗留 `feed.meta.json`）。

## 5. 后续分步推进建议

1. 已完成：引入 [RinDig/icm-architect](https://github.com/RinDig/icm-architect) 建立 ICM 工作区骨架并完成 Git 初始化；
2. 已完成：进入 `stages/01_discover/`，拍板 Step 1 取舍并关闭审查问题，定稿 [design.md](../stages/01_discover/output/design.md)；
3. 已完成：进入 `stages/02_audit/`，拍板 Step 2 取舍并关闭对抗性复审问题，定稿 [design.md](../stages/02_audit/output/design.md)；
4. 已完成：进入 `stages/03_aggregate-distribute/`，拍板 Step 3 5 项 ADR 并关闭复审全部 P0/P1 问题，定稿 [design.md](../stages/03_aggregate-distribute/output/design.md)；
5. 已完成：[实施方案](implementation-plan.md)中的五层架构、真实依赖探针、三阶段实现与双轨 CI/CD 工作流。下一步在个人仓库验收实际分发与手机更新。
