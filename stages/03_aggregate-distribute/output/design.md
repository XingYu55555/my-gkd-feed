# 03_aggregate-distribute - 按 App 聚合、开放规范与个人分发详细设计

> 阶段契约：[CONTEXT.md](../CONTEXT.md)  
> 流水线总览：[流水线总览](../../../CONTEXT.md)  
> 上游基线：[vision-and-framing.md](../../../_shared/vision-and-framing.md)  
> 上游设计：[01_discover/output/design.md](../../01_discover/output/design.md) / [02_audit/output/design.md](../../02_audit/output/design.md)  
> 状态：已定稿（通过 `03_aggregate-distribute` `## Check` 门禁放行，三阶段设计全部定稿，准备进入编码实施）

---

## 1. 文档定位、职责边界与架构决策记录（ADR）

### 1.1 单一职责与边界

`03_aggregate-distribute` 承接 [02_audit/output/design.md](../../02_audit/output/design.md) 产出的纯 `PASS` 可选池 `.cache/audit/audit-pool.json` 与用户本地声明配置，回答流水线末端三个核心问题：**如何安全无断链地按 App 聚合多源规则并叠加个人规则**、**如何制定极简可互操作的去中心化个人订阅开放规范**、**如何让普通用户零门槛 Fork 并自动化分发给手机 GKD 使用**。

| 维度 | 本阶段职责（In Scope） | 明确非目标（Out of Scope） |
|---|---|---|
| 上游消费与裁剪 | 读取 `.cache/audit/audit-pool.json`、`.cache/discover/verified-sources.json`、`config/sources.json`、`config/subscribe.json` 与 `custom/`，按 App 与标准分类先裁剪再聚合 | 不直接联网抓取第三方仓库（属于 `01_discover`）；不放行 `REVIEW`/`REJECT` 规则（属于 `02_audit`） |
| 聚合去重与编译 | 先在原组内完成原子依赖簇与 `ruleOverrides` 级联收敛，先做休眠与分类裁剪再跨源精确去重、稳定 `groupKey`/紧凑 `ruleKey` 映射、第三方全局敏感包隔离、`custom/` 叠加与产物体积上限校验 | 不做多源高风险静态规则重审；不内置任何商业 App 广告规则或商业包名 |
| 开放规范与防空刷 | 定义 GKD 个人订阅开放规范（Open Spec v1）、三阶段运行态文件路径权威契约、根目录 `feed.meta.json` 精确 `kind`/`hop` 推导、基于 Git 已提交基线的防空刷版本号状态机 | 不搭建任何中心化规则分发网站或后台托管服务 |
| 个人分发与交互 | 提供 `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md`、`feed.meta.json`、`.cache/aggregate/pool-catalog.json`、本地 CLI 勾选命令、滚动缓存与条件 Pages 部署工作流 | MVP 不提供前端网页勾选 UI；不向公共仓库提交用户隐私配置 |

### 1.2 架构决策记录（ADR）

本阶段在进入详细设计前已由项目负责人正式拍板以下 5 项核心取舍：

| 编号 | 决策主题 | 最终结论 | 决策理由 |
|---|---|---|---|
| **ADR-01** | 多源规则冲突与合并策略 | **指纹精确去重（先建原子依赖簇、先做分类/休眠裁剪再去重）+ 保留多源互补规则组**，按确定性源优先级排序并重映射 `groupKey`/`ruleKey`，支持单 App 指定 `preferredSources` 或 `exclusiveSource` 覆盖 | 同一 App 下不同上游常分别维护“开屏”“弹窗”“功能类”等互补规则组，单源胜出会丢失覆盖面，而强行跨源按组名拼组会破坏 `preKeys`/`actionCdKey`/`actionMaximumKey` 引用。先建簇再裁剪再去重，可同时避免拆断依赖链与高优弃用分类误杀低优同指纹规则。 |
| **ADR-02** | App 筛选模式与交互形态 | **双模式过滤（默认 `allowlist` 按需订阅，可切 `all_except`）+ 声明式 `config/subscribe.json` + 本地 CLI 勾选**（MVP 不做网页 UI） | 默认 `allowlist` 避免新 Fork 用户手机端一次性导入成百上千个无关 App，同时满足重度用户切 `all_except`；本地 CLI 直接消费 `.cache/aggregate/pool-catalog.json` 完成搜索、增删与预览，零前端构建与维护负担。 |
| **ADR-03** | 个人自建规则（`custom/`）叠加与校验 | **最高优先级叠加**（默认 `append` 排在上游前，支持按 `appId` 通过逻辑或合并 `replaceUpstream: true` 覆盖上游，及 `ruleOverrides` 精确禁用/双向级联剔除上游规则）；**免人工 `REVIEW` 队列，仅过防崩溃硬防线** | 用户自己写的规则若被 `MR-01..MR-08` 挡在个人审批队列中会导致体验割裂；但仍强制通过 JSON5 限深、语法/资源限额（`HR-01`）、ReDoS（`HR-02`）、动作/高频防死循环（`HR-08`）与组内键值闭环（`HR-10`），保证不会编坏个人订阅或卡死手机无障碍。 |
| **ADR-04** | GitHub Actions 个人分发与落盘 | **默认提交至主分支**（`dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md`、`feed.meta.json`），**规则与报告去时间戳正文均无实质变化时零覆写零提交**；可选 Pages 通过 `pipeline.yml` 内条件 Job（`actions/deploy-pages`）无 PAT 部署；Private 仓明确指引离线导入或 `custom` 私有托管 | 主分支落盘与 `01_discover` Level 1 零 API Raw 直探原生对齐；条件 Pages Job 绕开 `GITHUB_TOKEN` + `[skip ci]` 无法触发独立 Workflow 的限制；如实告知 Private 仓不支持 GKD 无鉴权 Raw 拉取，避免用户盲目踩坑。 |
| **ADR-05** | 联邦开放规范与隐私边界 | **默认生成标准脱敏 `feed.meta.json`（严格按实际贡献上游推导 `kind`/`hop`，剥离 `sensitivePackages` 等敏感配置）**，支持 `federation.enabled: false` 一键关闭（关闭或空壳时主动删除遗留 `feed.meta.json`） | 让公开仓库无需复杂配置即可形成去中心化联邦互助网络；同时通过严格脱敏、清理遗留文件与一键开关保障私有自用用户不暴露任何敏感包名或继续对外广播。 |

### 1.3 上游文件输入、身份自动推导与共享模块对齐

1. **上游输入文件（均使用全三阶段统一权威物理路径）**：
   - `.cache/audit/audit-pool.json`（必需）：来自 `02_audit` 的纯 `PASS` 规则可选池，读取 `sources[]`（`AuditedRuleEntry` 列表）与 `sensitivePackagesSnapshot`。
   - `.cache/discover/verified-sources.json`（只读辅助）：来自 `01_discover`，用于查询每个参与贡献的上游源精确 `federation.hop`、`federation.nodeId`、`repo` 与 `resolvedUrl`。若该文件缺失或缺失某源记录，保守按 `kind === "aggregator" ? 1 : 0` 推导上游 `hop` 并记入告警，**绝不低估 `hop`**。
   - `config/sources.json`（只读配置）：读取用户自定义配置及可选 `self` 声明，通过下方 **节点身份自动推导链** 统一解析身份真源。
   - `config/subscribe.json`（必需，缺失时使用安全默认 `allowlist: []` 模板并在日志提示）：用户订阅筛选、分类映射、精准覆盖、分发通道与联邦开关声明。
   - `custom/` 目录（可选）：包含 `custom/apps/*.json5`（或 `.json`）与 `custom/global/*.json5`（或 `.json`）；目录不存在或为空时按零个人规则处理。
   - 磁盘已有 `dist/gkd.json5`、`dist/gkd.version.json5` 与 `dist/audit-report.md`（可选基线）：已提交至 Git 的上一版产物，用于计算 `prevDistContentHash`、`prevVersion` 与去时间戳报告摘要，确保即便 GitHub Actions Cache 被清空也能维持单调版本号与零空提交。
2. **三阶段共享节点身份自动推导链（`NodeIdentityResolver`）**：
   模板仓库 `config/sources.json` 中的 `self.repo` 与 `self.nodeId` **默认留空 `""`**（绝不预填模板作者仓库名），确保新手 Fork 后不改身份配置即可直接使用：
   - **`resolvedRepo`（全小写 GitHub slug 或离线标识）**：
     1. 若 `config/sources.json` 中 `self.repo` 非空、符合 `^[a-z0-9_.-]+/[a-z0-9_.-]+$`（不区分大小写）且非模板占位符（如 `"example-owner/..."` / `"example-user/..."`），取 `self.repo.toLowerCase()`；
     2. 否则读取环境变量 `process.env.GITHUB_REPOSITORY`（GitHub Actions 自动注入，转小写）；
     3. 否则执行本地只读 Git 探测 `git remote get-url origin`（支持 `https://github.com/owner/repo(.git)` 与 `git@github.com:owner/repo(.git)`），解析并转小写；
     4. 若处于纯本地离线且无 `origin` 远端目录，回退为 `"local/gkd-feed"`（同时标记 `isOfflineIdentity = true`，不在 `dist/gkd.json5` 写入不可达公网 `github.com` 链接）。
   - **`resolvedBranch`**：`config/subscribe.json.distribution.branch`（非空） -> `process.env.GITHUB_REF_NAME` -> 本地 `git rev-parse --abbrev-ref HEAD`（非 `HEAD`） -> `"main"`。
   - **`resolvedNodeId`**：`config/sources.json.self.nodeId`（非空） -> 若非离线模式取 `"gh:" + resolvedRepo`；若离线模式取 `"local:" + sha256(process.cwd()).slice(0, 12)`。
3. **跨阶段共享核心模块对齐**：
   - 直接复用 `01_discover` / `02_audit` 共享的 `CanonicalRulePayload` 语义指纹计算模块（同步包含 `swipeArg`，保持“省略 `undefined`”与短写 `activityIds` 补全规则），保证 `ruleFingerprint` 与 `newDistContentHash` 在全流水线三阶段逐比特一致。
   - 直接复用 `01_discover` / `02_audit` 的 `SafeJson5`（限深 `MAX_JSON_DEPTH = 32`、清理 `__proto__`/`constructor`/`prototype`）与 `02_audit` 的 `HR-01`/`HR-02`/`HR-08`/`HR-10` 静态检测器校验 `custom/`。

---

## 2. 安全、隐私与合规不变量（7 条不可绕过红线）

实现与编译阶段必须强制遵守以下 7 条不变量，违背任一条立即 Fail-Closed 中止落盘：

1. **纯 `PASS` 池只读消费**：
   - 载入 `.cache/audit/audit-pool.json` 时，逐条校验 `auditProof.finalVerdict === "PASS"`。一旦发现任何非 `"PASS"` 条目（或文件损坏/缺失），立即报错 `ERR_INVALID_AUDIT_POOL` 并中止构建，绝不放行未过审规则。
   - `03_aggregate-distribute` 运行过程保持 **100% 离线**（本地编译与 CLI 操作绝不向第三方订阅源发起任何网络请求）。
2. **原子依赖簇顺序与 `ruleOverrides.drop` 双向级联闭环**：
   - 必须**先在原组内执行 `ruleOverrides.drop` 级联剔除、再基于原组构建无向原子依赖簇、最后按整簇归入启用或休眠子组**（严禁先按 `enable` 拆子组再建簇，避免拆断 `enable: false` 前置规则与 `enable: true` 后继规则之间的引用链）。
   - `ruleOverrides.drop` 必须执行交替不动点：**正向级联剔除**（连带移除通过 `preKeys`/`actionCdKey`/`actionMaximumKey` 引用被删规则的后继规则 `CASCADE_DROPPED`）+ **`preKeys` 反向孤立前驱剔除**（仅作用于 `preKeys` 前驱，不连坐 `actionCdKey`/`actionMaximumKey`：若某前置规则失去全部后继，默认一并级联剔除 `CASCADE_DROPPED_ORPHAN_PRECURSOR` 并在报告列出，仅当该条配置显式指定 `keepOrphanPrecursors: true` 时保留），确保输出组内部引用 100% 闭合无悬空键且无孤立误点前驱。
3. **休眠规则零静默激活**：
   - 严禁把 `.cache/audit/audit-pool.json` 或 `custom/` 中 `enable: false` 的规则静默改写为 `true`，也不得与 `enable: true` 的规则混编在同一启用组内。
   - 当任一原组内的依赖簇包含 `enable === false` 或命中 `ruleOverrides` `disable` 的规则时，**整簇**归入该原组唯一的 `e:0` 休眠子组。`filters.includeDisabledGroups === false`（默认）时在去重前直接裁剪全部 `e:0` 休眠组；开启保留时，整簇作为唯一 `e:0` 子组显式输出 `group.enable = false`。
4. **第三方全局规则纵深隔离与 `HR-04` 特批尊重（承接 `HR-04` 与 `HR-05`）**：
   - **作用范围界定**：强注入排除默认**仅作用于第三方上游全局规则组**（`origin !== "custom"`）；用户自建的 `custom/global/*.json5` 默认尊重用户自主配置，仅当用户在 `config/subscribe.json` 显式开启 `globalRules.applySensitiveExclusionsToCustom: true` 时才同步注入。
   - **常规与 `HR-04` 特批优先级**：编译第三方 `matchAnyApp !== false` 的全局规则组时，防御性强制输出 `matchSystemApp: false` 与 `matchLauncher: false`，并读取 `.cache/audit/audit-pool.json.sensitivePackagesSnapshot`：
     - 对普通上游全局规则（`auditProof.decisionSource !== "HUMAN_OVERRIDDEN_HARD_REJECT"`）：无条件向 `apps[]` 注入或覆写 `{ id: pkg, enable: false }`；
     - 对经人类在 `config/audit-decisions.json` 显式特批进入池中的规则（`auditProof.decisionSource === "HUMAN_OVERRIDDEN_HARD_REJECT"`）：若原规则的 `apps[]` 已显式包含某敏感包且 `enable !== false`（即用户明确授权特批该敏感包），**尊重人类显式特批保持原状不覆写回 `false`**，并在 `dist/audit-report.md` 醒目标注 `HUMAN_OVERRIDDEN_SENSITIVE_GLOBAL_APP`；其余未在原规则显式启用的敏感包仍注入 `{ id: pkg, enable: false }`。
     - **前缀通配模式**（含 `*` 如 `com.example.pay.*`）：从本次池、`config/subscribe.json` 与 `custom/apps/` 中提取全部匹配该前缀的已知包名注入排除，同时输出 `GLOBAL_SENSITIVE_WILDCARD_UNEXPANDED` 告警提醒用户：**GKD 客户端全局规则的 `apps[]` 仅支持精确包名匹配，建议将高敏应用填写为精确包名**。
5. **`custom/` 防崩溃硬防线与 Fail-Closed**：
   - `custom/` 免除人工 `REVIEW` 队列，但强制通过 `SafeJson5` + `HR-01`（选择器语法与资源限额）+ `HR-02`（ReDoS 静检）+ `HR-08`（手势/表达式合法性与高频无节流防卡死）+ `HR-10`（组内重复 `key`/悬空引用/死环）。
   - 任一 `custom/` 文件报错（含同名 `.json5`/`.json` 冲突或文件名与 `id` 不符）即刻终止进程返回非零退出码，绝不跳过坏文件写出残缺订阅。
6. **隐私防泄露与报告反注入**：
   - `feed.meta.json` 与 `dist/audit-report.md` 严禁包含 `sensitivePackages` 列表、人工审批 `ackReason`/`note`、未订阅 App 偏好、本地文件路径或任何环境变量/Token；
   - `.cache/aggregate/pool-catalog.json` 归类为运行态文件（不进 Git），防止未订阅全量清单造成噪声或暴露仓库全池缓存；
   - `dist/audit-report.md` 对所有来自上游的展示字段（源 `name`、`author`、`groupName`、告警文本）执行反 Markdown 注入清洗（剥离反引号、HTML 标签、控制符与 `![]()` 外链图）；
   - **配置透明性提示**：由于 GKD 客户端执行全局规则排除必须在 `dist/gkd.json5` 的 `globalGroups[].apps[]` 写出被排除包名，若用户既填写了高度私密的 `sensitivePackages` 又启用了第三方全局规则，文档与 `audit-report.md` 必须明确提示：**`dist/gkd.json5` 中将包含精确排除包名；若介意公网可见，请改用 Private 仓库（配合本地/Artifact 离线文件导入或 `custom` 私有托管通道，因手机端 GKD 不支持 GitHub Private 仓 Raw 鉴权头）或关闭第三方全局规则 `globalRules.enabled: false`（不连带关掉用户自建 `custom/global/`）**。
7. **中立底线与防空壳污染联邦**：
   - 模板仓库绝不内置任何商业 App 广告规则或商业包名；模板默认不预打 `gkd-personal-feed` Topic；
   - 当编译结果总有效规则数 `=== 0`（如新 Fork 尚未配置 `allowlist` 与 `custom/`）或 `federation.enabled === false` / `publishFeedMeta === false` 时，不生成对外有效 `feed.meta.json`，并**主动删除仓库根目录遗留的旧 `feed.meta.json`**，防止空壳或已关闭联邦的仓库继续对外广播。

---

## 3. 端到端聚合编译管线与多源冲突仲裁（ADR-01）

### 3.1 端到端编译数据流

```mermaid
flowchart TD
    In["读取 .cache/audit/audit-pool.json + .cache/discover/verified-sources.json + config/sources.json + config/subscribe.json + NodeIdentityResolver"] --> Custom["加载并校验 custom/apps 与 custom/global (HR-01/02/08/10)"]
    Custom --> Catalog["生成运行态目录索引 .cache/aggregate/pool-catalog.json"]
    Catalog --> AppFilter["按 allowlist / all_except + replaceUpstream / exclusiveSource + 第三方 globalRules 筛选"]

    AppFilter --> ClusterAndOverride["原组内先跑 ruleOverrides.drop 双向级联 -> 构建无向原子依赖簇 -> 整簇归入唯一 e:1 或 e:0 子组"]
    ClusterAndOverride --> PreDedupPrune["去重前裁剪: 丢弃 e:0 休眠组 + 标准分类映射 + filters.categories / disabledCategories 裁剪"]
    PreDedupPrune --> Sort["按确定性源优先级全序排序 (custom > preferredSources > pinned > seeds > discover > original > sourceId > groupKey)"]

    Sort --> Dedup["基于 ruleFingerprint 跨源精确去重 (依赖簇整存整弃; 第三方全局组按 maxGroups 截断)"]
    Dedup --> KeyMap["生成稳定 31 位 Int32 groupKey + 紧凑 ruleKey 重排 + 严格全等组属性提升 + 第三方全局敏感包注入"]

    KeyMap --> SizeCheck{"输出体积 <= 20 MiB?"}
    SizeCheck -- "超限" --> SizeAbort["Fail-Closed 报 ERR_OUTPUT_SIZE_LIMIT"]
    SizeCheck -- "通过" --> Fuse{"零规则熔断与防空刷版本状态机"}

    Fuse -- "0规则冷启动" --> ColdStart["清理遗留 feed.meta.json，不写 gkd.json5/version，仅按需写引导报告"]
    Fuse -- "线上突变0规则且未允许空输出" --> Abort["Fail-Closed 中止，保留旧版 dist/"]
    Fuse -- "语义与协议元数据未变 (changed=false)" --> SkipWrite["不写 gkd.json5/version；去时间戳对比报告无变化则零覆写零提交"]
    Fuse -- "语义/协议变更或首次非空构建" --> Emit["version = prev + 1，原子写 dist/gkd.json5 + gkd.version.json5 + audit-report.md + feed.meta.json (或删旧)"]
```

### 3.2 确定性源优先级全序（ADR-01）

在执行 App 过滤、单 App 覆写（`replaceUpstream` / `exclusiveSource`）与分类裁剪之后，所有进入去重阶段的逻辑规则组按以下**完全确定性全序**排列（无随机性、不依赖文件系统枚举顺序）：

1. **来源层级**：
   - Rank 0：`origin === "custom"`（用户自建规则，恒定最高优先级）；
   - Rank 1：若当前 `appId` 配置了 `perAppOverrides[appId].preferredSources`，按该数组内下标升序；
   - Rank 2：`tier === "pinned"`，按 `config/sources.json` 中 `pinned[]` 声明顺序；
   - Rank 3：`tier === "seeds"`；
   - Rank 4：`tier === "discover"`。
2. **同一 `tier` 内次级排序**：
   - 原生源优先于聚合源：`kind === "original"`（0） < `kind === "aggregator"`（1）；
   - `sourceId` 字典序升序（全小写 ASCII 比较）；
   - `originalGroupKey` 整数升序（`custom` 按文件名字典序 + 组下标升序）；
   - 同一原组存在启用与休眠两个子组时：`enable === true`（`e:1`）先于 `enable === false`（`e:0`）。

若某 App 配置了 `perAppOverrides[appId].exclusiveSource`（且未触发 `replaceUpstream: true`），则仅保留 `sourceId === exclusiveSource`（及未设 `replaceUpstream` 时的 `custom` 追加规则）参与聚合，其余上游源对该 App 直接剔除。

### 3.3 原子依赖簇构建、前置裁剪与跨源去重算法

为根除“先拆 `enable` 导致跨子组断链”、“同组多次 `disable` 导致 `groupIdentity` 撞键”以及“高优弃用分类抢占低优正常分类指纹”三个隐患，本阶段严格按以下 **5 步顺序** 执行：

1. **步骤 1（原组内先跑 `ruleOverrides.drop` 双向不动点）**：
   - 对每组上游规则（**`ruleOverrides` 仅作用于上游源，绝不误伤 `custom/`**），应用命中的 `bySourceGroup` 或 `byFingerprint` `drop` 指令；
   - 立即在原组内执行正向级联剔除（`CASCADE_DROPPED`）与 `preKeys` 反向孤立前驱剔除（`CASCADE_DROPPED_ORPHAN_PRECURSOR`，见第 5.3 节）的交替不动点迭代，直至无新增剔除规则。
2. **步骤 2（在原组内构建原子依赖簇）**：
   - 在经历步骤 1 后剩余的原组规则集合上，将每条规则视为节点；若规则 `v` 通过 `preKeys`、`actionCdKey` 或 `actionMaximumKey` 引用规则 `u`，则在 `u` 与 `v` 之间连一条**无向边**；
   - 通过 BFS/DFS 将原组划分为若干互不相交的原子依赖簇 `C_1, C_2, ..., C_k`。
3. **步骤 3（按簇整体归入原组唯一 `e:1` 或 `e:0` 子组）**：
   - 对每个原子依赖簇 `C_i` 检查：只要簇内**任意一条**规则自身 `enable === false`、或命中 `ruleOverrides` `action: "disable"`（含 `bySourceGroup` 或 `byFingerprint`），则**整簇 `C_i`** 统一判定为休眠并归入该原组唯一的 **`e:0` 子组**（其余全启用簇归入该原组唯一的 **`e:1` 子组**）。
   - **设计保证**：每条原组最多只产生 `e:1` 与 `e:0` 两个逻辑子组，同簇内相互引用规则永远处于同一子组内（绝不拆链），且用户多次 `disable` 同组不同独立规则时均合并进同一个 `e:0` 子组，彻底消除 `groupIdentity` 撞键。
4. **步骤 4（去重前执行休眠与分类裁剪）**：
   - **休眠裁剪**：若 `filters.includeDisabledGroups === false`（默认），立即丢弃全部 `e:0` 子组；
   - **分类映射与裁剪**：对剩余逻辑子组执行第 4.2 节标准分类归类，并按 `filters.categories.include`、`filters.categories.exclude` 与 `perAppOverrides[appId].disabledCategories` 执行裁剪；
   - **前置裁剪铁律**：被休眠过滤或分类过滤裁掉的规则组**必须在第 5 步之前丢弃**，绝不允许写入全局 `emittedFingerprints`，避免高优源不要的分类规则把低优源留在正常分类下的同一规则提前去重杀掉。
5. **步骤 5（按全序执行跨源精确去重与第三方全局配额截断）**：
   - 按第 3.2 节确定性全序遍历通过步骤 4 的所有保留逻辑子组（维护全局 `emittedFingerprints: Set<string>`，以及第三方全局组计数器 `emittedThirdPartyGlobalGroups`）：
   - **第三方全局配额**：对 `scope === "global" && origin !== "custom"` 的组，若 `emittedThirdPartyGlobalGroups >= config.globalRules.maxGroups`，直接跳过不再处理（**超配额组不得写入 `emittedFingerprints`**）；
   - 对当前组内每个原子依赖簇 `C`：
     - 若 `|C| === 1`：单规则指纹已在 `emittedFingerprints` 中则剔除，否则保留并写入 `emittedFingerprints`；
     - 若 `|C| >= 2`：仅当簇内**全部**规则指纹均在 `emittedFingerprints` 中才整簇剔除；只要至少有 `1` 条未覆盖规则，**整簇保留**并将簇内全部指纹并入 `emittedFingerprints`，累加 `partialOverlapPreservedCount`；
   - 若去重后某逻辑子组剩余规则数为 `0`，立即丢弃不计入 `emittedThirdPartyGlobalGroups`、不输出空组。

### 3.4 稳定 `groupKey` 映射与组内紧凑 `ruleKey` 重排

#### 1. 稳定 31 位正整数 `groupKey`（防 Android `Int32` 溢出与 GKD 开关漂移）

手机端 GKD 按三元组 `(subscriptionId, appId, group.key)` 持久化用户的单组启用/禁用状态；Android 客户端使用有符号 32 位 `Int`（上限 `2,147,483,647`）。因此采用确定性作用域哈希映射：
1. 对每个待输出逻辑子组构建不可变语义锚点（因每原组至多只有唯一的 `e:1` 与 `e:0` 两个子组，天然互异）：
   ```text
   groupIdentity = "${origin}::${sourceId}::${scope === 'global' ? '*' : appId}::g:${originalGroupAnchor}::e:${enable ? 1 : 0}"
   ```
   （其中上游规则的 `originalGroupAnchor` 为 `originalGroupKey`；`custom` 规则组若显式声明整数 `key` 则用 `key`，否则使用稳定组顺序索引）。
2. 计算 SHA-256 前 4 字节大端无符号整数 `rawU32 = sha256(groupIdentity).readUInt32BE(0)`，映射至 `[1, 2_147_483_646]` 安全正整数区间：
   ```text
   candidateKey = (rawU32 % 2_147_483_646) + 1
   ```
3. **同作用域碰撞消解**：在每个独立的 `appId`（以及 `globalGroups` 作用域）内维护 `usedGroupKeys: Set<number>`。由于逻辑组已按第 3.2 节确定性全序排列，若极小概率发生 `usedGroupKeys.has(candidateKey)`，执行确定性线性探测：`candidateKey = (candidateKey % 2_147_483_646) + 1` 直至命中未使用键值，加入 `usedGroupKeys`。

#### 2. 组内紧凑 `ruleKey` 重排与引用重写

对每个保留逻辑子组内的规则列表（保持其在源组内的相对顺序）：
1. 判断组内是否包含任意显式 `ruleKey` 或引用属性（`preKeys`、`actionCdKey`、`actionMaximumKey`）：
   - 若整组全部为无引用简单规则，可从 `0` 紧凑编号或省略 `rule.key`；
   - 若组内存在任意引用或显式 `ruleKey`，按保留规则在组内的顺序依次分配新整数键 `0, 1, ..., m - 1`，建立映射表 `oldKeyToNewKey: Map<number, number>`；
2. 同步重写每条规则的 `key`、`preKeys`（映射后保留有序）、`actionCdKey` 与 `actionMaximumKey`；
3. 断言校验：重写后所有引用目标必须全部存在于本组新键集合内，否则立即抛出内部不变式错误 `ERR_BROKEN_GROUP_KEY_REF`。

### 3.5 组属性还原、休眠组隔离与全局敏感包隔离

1. **组级与规则级还原（严格相等非空提升规则）**：
   - 将 `AuditedRuleEntry.normalizedRule` 映射为标准 `@gkd-kit/api` `RawRule`（保留完整 `matches`、`anyMatches`、`excludeMatches`、`action`、`position`、`swipeArg`、`fastQuery`、`matchRoot`、`activityIds`、`excludeActivityIds`、`versionCodes`、`excludeVersionCodes`、`versionNames`、`excludeVersionNames`、`versionCode`、`versionName`、`actionCd`、`actionCdKey`、`actionDelay`、`actionMaximum`、`actionMaximumKey`、`matchTime`、`matchDelay`、`resetMatch`、`forcedTime`、`order`、`priorityTime`、`priorityActionMaximum`）；
   - **安全提升规则（严禁误提 `undefined` 兄弟规则）**：将公共上下文提升至组级以压缩 `dist/gkd.json5` 体积时，必须严格遵守 **全组严格相等** 原则——将 `undefined`、空数组 `[]` 与非空数组视为完全不同值；**只有当组内全部保留规则在该字段上均非 `undefined`、且具有逐元素完全相等的规范值（如全组所有规则都显式带有相同非空 `activityIds`）时**，才允许把该字段提升至 `RawAppGroup` 顶层并从子规则中剥离；只要组内存在任一条 `activityIds === undefined`（全页面匹配）的兄弟规则，严禁把其他规则的 `activityIds` 提升至组级。
2. **休眠组隔离**：
   - 仅当 `filters.includeDisabledGroups === true` 时保留 `e:0` 子组，显式输出 `group.enable = false`，并在组名末尾追加 ` [已禁用]`。
3. **全局规则组编译与敏感包纵深隔离**：
   - **`globalRules.enabled` / `allowSources` / `blockSources` / `maxGroups` 仅作用于第三方上游全局规则组**（绝不因 `globalRules.enabled: false` 而连带关掉用户自己的 `custom/global/*.json5`）；
   - 对每条第三方上游全局规则组：
     - 防御性强制覆写组级属性 `matchSystemApp: false` 与 `matchLauncher: false`；
     - 保留原有 `matchAnyApp`（默认 `true`）及原有 `apps[]` 白黑名单条目；
     - 若 `matchAnyApp !== false`，读取 `.cache/audit/audit-pool.json.sensitivePackagesSnapshot`：
       - **常规全局规则（`auditProof.decisionSource !== "HUMAN_OVERRIDDEN_HARD_REJECT"`）**：精确包名强制向 `apps[]` 注入或覆写 `{ id: pkg, enable: false }`；
       - **`HR-04` 人工显式特批规则（`auditProof.decisionSource === "HUMAN_OVERRIDDEN_HARD_REJECT"`）**：若原全局规则 `apps[]` 中已经显式声明了某敏感包 `{ id: pkg, enable: true }`（或省略 `enable` 即 `enable !== false`），**尊重人类在 `config/audit-decisions.json` 的显式特批，保持其启用状态不覆写回 `false`**，同时在 `dist/audit-report.md` 醒目标注 `HUMAN_OVERRIDDEN_SENSITIVE_GLOBAL_APP`；其余未显式声明在原 `apps[]` 中的敏感包仍按防误触原则注入 `{ id: pkg, enable: false }`；
       - **前缀通配模式**（含 `*` 如 `com.example.pay.*`）：从本次池、`config/subscribe.json` 与 `custom/apps/` 中提取全部匹配该前缀的已知包名注入排除，同时记录结构化告警 `GLOBAL_SENSITIVE_WILDCARD_UNEXPANDED` 提醒用户 GKD 客户端仅支持精确包名。
   - 用户自建的 `custom/global/*.json5` 默认跳过上述强制注入，仅当显式开启 `globalRules.applySensitiveExclusionsToCustom: true` 时才向其中 `matchAnyApp !== false` 的组注入精确排除。

---

## 4. 用户筛选、标准分类映射与本地 CLI 交互（ADR-02）

### 4.1 双模式 App 过滤与单 App 细粒度覆盖

1. **`apps.mode: "allowlist"`（默认，推荐普通用户）**：
   - 目标集合 = `Set(config.apps.allowlist)` ∪ `Set(custom/apps/ 中的所有 appId)`；
   - 仅保留属于目标集合的 App 规则（新 Fork 尚未填写 `allowlist` 且无 `custom/` 时进入 0 规则冷启动引导，绝不向手机推送未订阅的陌生 App）。
2. **`apps.mode: "all_except"`（全量排除模式）**：
   - 目标集合 = `(池中全部 appId ∪ custom/apps/ 中的所有 appId) \ Set(config.apps.blocklist)`；
   - 适合习惯“全开再手动删少数不想要 App”的进阶用户。
3. **单 App 细粒度覆盖（`apps.perAppOverrides[appId]`）与双入口冲突校验**：
   - `preferredSources?: string[]`：将该 App 下指定 `sourceId` 的顺序提升到其余上游源之前；
   - `exclusiveSource?: string`：仅使用该单一 `sourceId` 提供的该 App 规则；
   - `replaceUpstream?: boolean`：双入口合并取逻辑或 **`effectiveReplaceUpstream = Boolean(customApp?.replaceUpstream || perAppOverrides[appId]?.replaceUpstream)`**；若为 `true` 则丢弃一切上游源关于该 `appId` 的规则，仅保留 `custom/apps/<appId>`；
   - **显式配置冲突拦截**：
     - 若 `effectiveReplaceUpstream === true` 但磁盘不存在有效 `custom/apps/<appId>` 文件（含 0 组），立即 Fail-Closed 报 `ERR_REPLACE_UPSTREAM_WITHOUT_CUSTOM`（防止误删某 App 全部规则无声变空）；
     - 若同一 `appId` 同时设置 `effectiveReplaceUpstream === true` 与 `exclusiveSource`，立即 Fail-Closed 报 `ERR_CONFLICTING_APP_OVERRIDE`；
   - `disabledCategories?: number[]`：仅针对该单一 App 屏蔽指定分类键。

### 4.2 标准中立分类体系与 GKD 原生前缀契约

根据 GKD 官方订阅格式规范，手机端 GKD 客户端**按 `group.name.startsWith(category.name)` 将规则组归入订阅顶层 `categories[]`**。为此，本规范统一采用如下确定性分类协议：

1. **7 项内置中立分类（不含任何商业 App 名称）**：

| `key` | 标准 `name` | 默认中性识别关键词（按从严顺序匹配组名/规则名，支持配置覆写） | 默认策略 |
|---|---|---|---|
| `0` | `开屏广告` | `开屏`、`启动页`、`splash`、`launch`、`跳过广告`、`skip` | 默认启用（`enable: true`） |
| `1` | `弹窗广告` | `弹窗`、`浮窗`、`悬浮`、`插屏`、`广告弹窗`、`popup`、`dialog`、`close_ad`、`关闭广告` | 默认启用（`enable: true`） |
| `2` | `更新提示` | `更新`、`升级`、`新版`、`update`、`upgrade`、`new version` | 默认启用（`enable: true`） |
| `3` | `青少年模式` | `青少年`、`未成年`、`儿童模式`、`teen`、`youth`、`minor` | 默认启用（`enable: true`） |
| `4` | `通知提示` | `通知`、`开启推送`、`消息提醒`、`notification`、`push` | 默认启用（`enable: true`） |
| `5` | `功能类` | `自动`、`原图`、`签到`、`赞`、`展开`、`切换`、`功能`、`auto`、`full_image` | 默认启用（`enable: true`） |
| `99` | `其他` | 兜底分类（未命中以上关键词或来源显式归为其他） | 默认启用（`enable: true`） |

2. **自定义分类映射冲突校验**：
   - 支持在 `filters.categories.customMappings` 覆写/新增分类；合并默认表后校验：**严禁出现重复 `key`**、**严禁出现重复或空字符串 `name`**、**严禁任两个分类的 `name` 互为前缀**（如同时存在 `"广告"` 与 `"广告弹窗"` 会导致 GKD `startsWith` 归类歧义）。违反任一项立即 Fail-Closed 报 `ERR_INVALID_CATEGORY_MAPPING`。
3. **归类判定、前缀规范与安全截断（去重前执行）**：
   - 若规则来源（`custom/` 显式指定 `categoryKey` 或上游原组名已带标准分类前缀）可精确识别，直接取对应 `categoryKey`；否则在组名与规则名小写串联文本上按表顺序做关键词匹配，未命中归入 `99`（`其他`）。
   - **过滤裁剪**：若 `filters.categories.include` 非空，仅保留在 `include` 内的组；剔除在 `filters.categories.exclude` 或 `perAppOverrides[appId].disabledCategories` 内的组。
   - **输出名称生成与安全截断（`<= 80` 码点，保头保尾只截中间）**：
     - 头部固定为 `prefix = "${category.name}-"`（若 `cleanGroupName` 已以 `category.name` 开头，先剥离原前缀与紧随分隔符 `-`/`:`/空白 得到真实 `restBody`，避免 `"开屏广告-开屏广告-..."` 叠词；若剥离后 `restBody` 为空则采用默认描述 `"规则"`）；
     - 尾部固定为 `suffix = " [${shortTag}]" + (isDisabled ? " [已禁用]" : "")`（若因分类名与后缀极长导致总预算不足，至少保留完整 `category.name` 与后缀不破坏归类与状态标记）；
     - 仅对中间正文 `restBody` 按剩馀码点预算执行截断（超限以 `"…"` 收尾），确保总长度 `<= 80` 个 Unicode 码点且 **100% 满足 `group.name.startsWith(category.name)`**；
     - 顶层 `categories[]` 仅输出本次编译产物中**实际至少有 1 个规则组归属**的分类条目，避免手机端展示大量空分类。

### 4.3 运行态全池目录 `.cache/aggregate/pool-catalog.json` 与本地 CLI

每次执行聚合前（或运行 `gkd-feed subscribe refresh-catalog`），基于 `.cache/audit/audit-pool.json` 与 `custom/` 自动生成运行态索引 `.cache/aggregate/pool-catalog.json`（不进 Git，GitHub Actions 作为 Artifact 供用户下载查阅）：
- 记录池内当前全部可用 `appId`、`appName`、总规则数、涉及分类 `categoryKeys[]` 及提供方 `sources[]`；
- 记录本节点第三方与自建全局规则来源列表与总组数。

本地 CLI 子命令体系（复用同一套原子读写与 Schema 校验引擎）：

| 命令 | 职责 | 读写行为 |
|---|---|---|
| `gkd-feed subscribe list-apps [--query <kw>] [--category <key>] [--source <id>] [--json]` | 查询当前 `.cache/aggregate/pool-catalog.json` 中可用 App 列表与规则分布 | 只读 |
| `gkd-feed subscribe add <appId...>` | 将一个或多个 `appId` 写入 `config/subscribe.json` 的 `apps.allowlist`（或从 `blocklist` 移除） | 原子写入 `config/subscribe.json` |
| `gkd-feed subscribe remove <appId...>` | 从 `allowlist` 移除（或在 `all_except` 模式下加入 `blocklist`） | 原子写入 `config/subscribe.json` |
| `gkd-feed subscribe select` | 终端交互式多选器（支持关键词过滤、查看当前已选状态与所属分类预览，按确认后一次性保存） | 读写 `config/subscribe.json` |
| `gkd-feed subscribe preview` | 运行完整聚合预演（Dry-Run），在终端输出将入选的 App 数、规则组数、去重数、`hop` 值与变化情况 | 只读（不修改 `dist/` 与 `feed.meta.json`） |

---

## 5. 个人自建规则（`custom/`）与精细覆盖协议（ADR-03）

### 5.1 `custom/` 目录结构与文件契约

用户个人维护的独立规则统一存放于仓库根目录下的 `custom/` 目录（随用户的个人仓库提交 Git，且完全隔离在模板源码目录之外）：

1. **应用级个人规则 `custom/apps/<appId>.json5`（或 `.json`）**：
   - 文件名去除 `.json5` / `.json` 后缀即为目标 `appId`；
   - **同名多扩展冲突防线**：若同一 `appId` 同时存在 `<appId>.json5` 与 `<appId>.json`，立即 Fail-Closed 报 `ERR_DUPLICATE_CUSTOM_APP`；
   - 必须校验符合包名字符规则（`^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$`）；若文件内部同时写了 `id` 字段，必须严格等于文件名中的 `appId`，不一致立即报错 `ERR_CUSTOM_APPID_MISMATCH`（防止复制粘贴漏改文件名导致覆盖错 App）。
   - 文件顶层结构（兼容标准 GKD `RawApp` 子集并新增两项可选控制字段）：
     - `id?: string`（可选，需与文件名一致）
     - `name?: string`（可选应用显示名）
     - `replaceUpstream?: boolean`（可选，默认 `false`：仅追加在高优先级前沿；与 `perAppOverrides[appId].replaceUpstream` 取逻辑或，设为 `true` 时彻底替换所有上游源针对该 `appId` 的规则组）
     - `groups: Array<CustomAppGroup>`：兼容标准 GKD `RawAppGroup` 与 `IArray<string | RawRule>` 简写，额外允许可选 `categoryKey?: number` 显式指定所属标准分类（绕过关键词自动猜测）。
2. **全局级个人规则 `custom/global/<name>.json5`（或 `.json`）**：
   - 允许存放一个或多个全局规则组文件（同基名不可同时存在 `.json5` 与 `.json`，否则报 `ERR_DUPLICATE_CUSTOM_GLOBAL`），顶层为 `{ groups: RawGlobalGroup[] }`（同样支持 `IArray<string | RawRule>` 简写与可选 `categoryKey`）；
   - 按文件名 ASCII 字典序升序依次加载并排在全局规则最前列；**不受 `globalRules.enabled: false` 控制**；默认尊重用户自身配置，仅在 `globalRules.applySensitiveExclusionsToCustom === true` 时才向 `matchAnyApp !== false` 的自定义全局组追加敏感包排除。

### 5.2 轻量防崩溃静检（免人工 `REVIEW`）

所有加载自 `custom/` 的规则均执行以下确定性检验管线：
1. **安全解析与展平**：与 `01_discover` / `02_audit` 共用同一份 `SafeJson5`（深度 `<= 32`、清理原型污染键）及组级继承展平函数；校验合法 `groups` 非空数组，每条规则至少有非空 `matches` 或 `anyMatches`；
2. **防崩溃硬防线四项必检（复用 `02_audit` `SelectorStaticGuard`）**：
   - `HR-01`：选择器长度/段数/总条数上限与 `@gkd-kit/selector` `Selector.parse()` 语法合法性；
   - `HR-02`：正则表达式长度与 ReDoS 静态复杂度分析（防写错正则卡死手机无障碍）；
   - `HR-08`：合法 `effectiveAction`、合法 `position`/`swipeArg` 变量字符与 `duration` 范围、禁止 `actionCd < 100` 且无 `actionMaximum`/`matchTime` 造成死循环连点；
   - `HR-10`：同组重复显式 `rule.key`、悬空 `preKeys`/`actionCdKey`/`actionMaximumKey`、纯不可达环。
3. **免 `MR` 挂起与可选严格自查**：
   - 不跑 `MR-01..MR-08` 拦截，不经 `.audit/pending-review.json` 审批队列，直接进入个人聚合编译流（`origin: "custom"`, `sourceId: "custom:<relPath>"`）；
   - 若用户主动执行 `gkd-feed aggregate --strict-custom`，对 `custom/` 额外按 `02_audit` 完整清单打印自查提示（仅告警不阻断）；
   - 若上述 1–2 步任一校验失败，立即报错并精确输出问题文件路径、组键/规则索引与原因码，**Fail-Closed 中止构建**。

### 5.3 精细覆盖 `ruleOverrides`

当上游某个 App 的 10 条规则中 9 条都很好用、唯独 1 条偶尔误触或不需要时，用户可在 `config/subscribe.json` 中通过 `ruleOverrides` 精确干预（**仅作用于上游可选池规则，不误伤用户自建 `custom/`**）：

1. **支持两级定位键**：
   - `ruleOverrides.byFingerprint[ruleFingerprint]`：精确绑定 64 位规则指纹（上游仅改注释文案不影响覆盖；若规则逻辑发生实质变化则会解除绑定避免盲切新规则）；
   - `ruleOverrides.bySourceGroup["<sourceId>::<appId|*>::<originalGroupKey>"]`：绑定某个源的整个原生规则组（`scope === "global"` 时中间段为 `*`）。
2. **两种动作及双向级联闭环（与第 3.3 节顺序耦合）**：
   - **`action: "drop"`（先于原子依赖簇构建执行，交替不动点迭代）**：
     1. 彻底移除命中的目标规则；
     2. **正向级联剔除**：在同一原组内，凡通过 `preKeys`、`actionCdKey` 或 `actionMaximumKey` 直接或间接引用已移除规则的后继规则一并剔除（`CASCADE_DROPPED`）；
     3. **`preKeys` 反向孤立前驱剔除**（与 Step 2 `ADR-01` Rule B 保持同一安全逻辑，**仅作用于 `preKeys` 前驱，不连坐 `actionCdKey`/`actionMaximumKey`**）：检查同组中存在有效 `key` 且曾被本次或现存其他规则列在 `preKeys` 中的前置规则 `u`——若剔除后 `u` 在组内已失去**全部**以它为前置的后继规则（否则只留打开子菜单/前置入口却没有关闭动作会造成手机端反复误点），默认一并剔除并记为 `CASCADE_DROPPED_ORPHAN_PRECURSOR`（在 `dist/audit-report.md` 列明）；仅当用户显式在对应的 `RuleOverrideAction` 上配置 `keepOrphanPrecursors: true` 时保留该前置规则。
     4. 反复执行第 2–3 步直至本轮无新增剔除规则。
   - **`action: "disable"`（在构建原子依赖簇后执行整簇归组）**：
     - 对 `bySourceGroup` 或 `byFingerprint` 命中：在原组原子依赖簇级别将该规则所在的整个依赖簇（单规则或整条关联链）整簇标记为休眠，并归入该原组唯一的 **`e:0` 休眠子组**（不把多条单独拆成多个 `e:0` 子组，既不撕裂链条也不撞 `groupIdentity`）。若 `filters.includeDisabledGroups === false`（默认），该 `e:0` 子组在去重前即被裁剪移除。

---

## 6. 去中心化个人订阅开放规范（GKD Personal Feed Open Spec v1，ADR-05）

本节定义 **GKD Personal Feed Open Spec v1**（完全技术中立、语言与平台无关）。无论用户使用本仓库默认 TypeScript 流水线，还是自行用 Python / Go / Rust 编写个人构建器，只要产出文件满足本节契约，即可被任何遵守本规范的上游/下游个人节点安全发现、校验与一跳互助聚合。

### 6.1 标准仓库目录分层与权威三阶段运行态文件路径契约

#### 1. 仓库根目录与 Git 边界分层矩阵

| 目录 / 文件路径 | 归属域 | 是否提交 Git | 上游模板升级策略 | 职责与说明 |
|---|---|---|---|---|
| `src/`、`package.json`、`tsconfig.json`、`scripts/` | 流水线引擎区 | **是** | 可安全随上游模板 `Sync Fork` 合并升级 | 流水线核心代码与单元测试（零商业规则、零用户数据） |
| `.github/workflows/pipeline.yml` | 自动化编排区 | **是** | 可随上游模板合并升级 | 定时与触发构建分发的工作流（含条件 Pages 部署 Job） |
| `config/sources.json`、`config/audit-policy.json`、`config/audit-decisions.json`、`config/subscribe.json` | 用户声明式配置区 | **是**（保持最小体量） | **用户独享**：模板仅提供 `.example` 或默认空骨架，永不覆盖用户已改配置 | 用户信任源、审核策略、人工终审决断与 App 订阅裁剪配置（`self.repo` 默认留空） |
| `custom/apps/*.json5`、`custom/global/*.json5` | 用户个人规则区 | **是** | **用户独享**：模板仓库仅含 `.gitkeep` | 用户自建 GKD 个人规则 |
| `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md` | 个人分发产物区 | **是**（按语义或报告实质变更提交） | 用户私有产物，不回流上游模板 | 手机 GKD 直接导入与检查更新的成品订阅文件及透明报告 |
| `feed.meta.json` | 联邦发现元信息区 | **是**（仅在启用且非空壳时生成；禁用或空壳时删旧） | 用户私有产物，不回流上游模板 | 声明本节点 `kind`、`hop`、`artifactPath` 与 `upstreams` 血缘 |
| `.cache/discover/`、`.cache/audit/`、`.cache/aggregate/`、`.audit/` | 运行态缓存与中间审阅区 | **否**（`.gitignore` 忽略；`.cache/discover` 与 `.cache/audit` 走 `actions/cache`，`.audit/` 与 `pool-catalog.json` 走 CI Artifact） | 无 | 各阶段运行态中间文件、缓存与人工导出包 |

#### 2. 权威三阶段运行态文件路径契约表（统一落地映射）

> 统一口径说明：上游 [01_discover/output/design.md](../../01_discover/output/design.md) 与 [02_audit/output/design.md](../../02_audit/output/design.md) 正文中提及的逻辑产物文件名，进入实现与跨阶段交接时一律按本表固定落位于对应目录，绝不散落至仓库根目录（既防止污染主干又确保 `actions/cache` 完整覆盖）：

| 阶段归属 | 权威物理路径 | 持久化策略 | 消费者 |
|---|---|---|---|
| `01_discover` | `.cache/discover/discover-state.json` | 不进 Git，纳入 `actions/cache` | `01_discover` 跨轮续活与增量识别 |
| `01_discover` | `.cache/discover/verified-sources.json` | 不进 Git，纳入 `actions/cache` | `02_audit` 主输入、`03_aggregate` 查 `hop` |
| `01_discover` | `.cache/discover/candidates.json` | 不进 Git，可选入 CI Artifact | 用户排障审计 |
| `01_discover` | `.cache/discover/blobs/<rawFileSha256>.json5` | 不进 Git，纳入 `actions/cache` | `02_audit` 防 TOCTOU 只读校验 |
| `01_discover` | `.cache/discover/fingerprints/<contentHash>.json` | 不进 Git，纳入 `actions/cache` | `01_discover` 降级占位 |
| `02_audit` | `.cache/audit/audit-pool.json` | 不进 Git，纳入 `actions/cache` | `03_aggregate` 纯 `PASS` 主输入 |
| `02_audit` | `.cache/audit/audit-ledger.json` | 不进 Git，纳入 `actions/cache` | `02_audit` 语义与槽位增量账本 |
| `02_audit` | `.cache/audit/advisory-cache.json` | 不进 Git，纳入 `actions/cache` | `02_audit` 可选 AI 建议缓存 |
| `02_audit` | `.cache/audit/snapshots/<ruleFingerprint>-<urlSha256>.json` | 不进 Git，纳入 `actions/cache` | `02_audit` 可选节点树验真缓存 |
| `02_audit` | `.audit/pending-review.json`、`.audit/review-pack[-NN].md`、`.audit/audit-report.json` | 不进 Git，上传 CI Artifact | 人类终端 CLI / 网页版 AI 终审 |
| `03_aggregate` | `.cache/aggregate/pool-catalog.json` | 不进 Git，上传 CI Artifact | 本地 CLI 与用户查可用 App |

### 6.2 根目录 `feed.meta.json`（`FeedMetaV1` 完整发布规范）

1. **契约兼容**：严格兼容 `01_discover` 第 6.5 节最小读取子集（`schemaVersion: 1`、`nodeId`、`kind`、`hop`、`artifactPath`、`upstreams`），并增加发布侧描述字段（`specVersion: "1.0"`、`generatedAt`、`subscriptionId`、`version`、`contentHash`、`stats`、`description?`）。
2. **`kind` 与 `hop` 精确推导算法**：
   - 计算实际贡献集合 `contributingUpstreams`：筛选出本次最终至少有 **1 条规则成功进入 `dist/gkd.json5`** 的所有上游源（不包含完全被去重、被分类/休眠/App 裁剪、或被 `replaceUpstream`/`drop` 掉的源，只计真正贡献了有效输出规则的上游）。
   - **情况 1（纯原创源）**：`contributingUpstreams.length === 0` 且输出总有效规则数 `totalRules > 0`（即全部规则来自用户自己的 `custom/`）：
     - `kind = "original"`、`hop = 0`、`upstreams = []`
   - **情况 2（个人聚合源）**：`contributingUpstreams.length > 0`：
     - `kind = "aggregator"`
     - 对每个贡献源 `u`，从 `.cache/discover/verified-sources.json` 查询其 `u.federation.hop`（若缺失该条记录则保守兜底：若 `audit-pool` 标为 `kind === "aggregator"` 取 `1`，`kind === "original"` 取 `0`）；
     - 令 `hop = Math.max(...contributingUpstreams.map(u => u.hop)) + 1`；
     - `upstreams`：取贡献源规范标识（GitHub 仓库源优先写全小写 `owner/repo`，直链源写规范化无 `userinfo` URL），去重并按字典序升序排列。
   - **发布前硬自检与关闭清理（违反即报 `ERR_INVALID_SELF_FEED_META`）**：
     - `kind === "original"` 必须 `hop === 0`；`kind === "aggregator"` 必须为安全正整数 `hop >= 1`；`artifactPath` 固定为 `"dist/gkd.json5"`（无前导 `/`、无 `..`）；
     - 若总有效规则数 `totalRules === 0`（空壳）、或 `federation.enabled === false`、或 `federation.publishFeedMeta === false`、或处于无公网身份的纯离线状态（除非显式配了 `customBaseUrl`），**禁止生成新的 `feed.meta.json`，并主动检查并删除仓库根目录遗留的旧 `feed.meta.json`**（防止原本公开的仓库切为关闭/空壳后旧文件继续留在根目录对外广播；若本次确实删掉了旧文件，标记 `feedMetaChanged = true` 供 Git 暂存同步清理）。
3. **隐私剥离铁律**：`feed.meta.json` 绝对禁止出现 `sensitivePackages`、本地磁盘路径、人工审阅 `note`/`ackReason` 或未勾选 App 信息。

### 6.3 订阅 ID 派生、产物体积硬上限与防空刷版本号状态机

1. **确定性 `subscription.id` 派生**：
   - 若用户在 `config/subscribe.json` 显式配置了安全正整数 `subscription.id`（`100 <= id <= 2_147_483_647`），直接采用；
   - 否则由 `NodeIdentityResolver` 推导的稳定标识 `seed = (resolvedRepo !== "local/gkd-feed" ? resolvedRepo : resolvedNodeId).toLowerCase()` 确定性计算：
     ```text
     subscriptionId = 100_000_000 + (sha256(seed).readUInt32BE(0) % 1_900_000_000)
     ```
     落入 `[100_000_000, 1_999_999_999]`（避开常见小号冲突且严格不溢出 `Int32`），保证任意两人 Fork 同名模板零改配置即可自动获得互不冲突且跨轮稳定不变的订阅 ID。
2. **输出产物格式与 `20 MiB` 硬上限校验**：
   - `dist/gkd.json5`：输出确定性键序的规范 JSON（合法 JSON5 子集），当仅在有效非空且非纯离线渠道时写入 `updateUrl` 与 `checkUpdateUrl`；
   - **产物体积硬上限**：序列化后的 `dist/gkd.json5` UTF-8 字节数必须严格 `<= distribution.maxOutputBytes`（默认且上限 `20 * 1024 * 1024 = 20 MiB`，与 `01_discover` `maxSubscriptionBytes` 对齐）。超过上限立即 Fail-Closed 报 **`ERR_OUTPUT_SIZE_LIMIT`** 并中止落盘（提示改用 `allowlist`、裁剪分类或删减过大上游源），绝不写出会被手机端或下游联邦节点拒收的畸大文件。
   - `dist/gkd.version.json5`：仅输出最小元信息对象 `{ id, version, name, author }`（`< 512 bytes`）。
3. **防空刷版本号与零空提交状态机（锚定已提交产物，免疫 Actions Cache 清空）**：
   - 直接锚定磁盘上已有（已提交至 Git）的 `dist/gkd.json5`、`dist/gkd.version.json5` 与 `dist/audit-report.md`：
     - 计算新编译全部输出规则的 `newDistContentHash`；若磁盘存在旧版 `dist/gkd.json5`（合法且含至少 1 条规则），读取其 `prevRuleCount > 0`、`prevDistContentHash`、`prevVersion` 与协议字段（`prevId`、`prevUpdateUrl`、`prevCheckUpdateUrl`）、展示字段（`prevName`、`prevAuthor`、`prevSupportUri`、`prevDisplayDigest`）；
   - 按以下 **4 个严格互斥分支** 处理（彻底消除空提交与冷启动写空文件隐患）：
     1. **分支 1：0 规则冷启动**（无旧有效产物 `prevRuleCount === 0` **且** 本次 `totalRules === 0`）：
        - **不生成**空的 `dist/gkd.json5` 与 `dist/gkd.version.json5`，并主动删除遗留 `feed.meta.json`；
        - 按下方去时间戳比对规则决定是否更新引导版 `dist/audit-report.md`；返回 `changed: false`、退出码 `0`。
     2. **分支 2：线上零规则熔断**（旧有效产物 `prevRuleCount > 0` **且** 本次 `totalRules === 0`，且未传 `--allow-empty-output`）：
        - **Fail-Closed 熔断**：拒绝覆写任何已有 `dist/` 文件与 `feed.meta.json`，返回非零退出码并输出严重告警；若用户显式传入 `--allow-empty-output`，则清零或写入受控空文件并同步删 `feed.meta.json`。
     3. **分支 3：首次非空构建**（无旧有效产物 `prevRuleCount === 0` **且** 本次 `totalRules > 0`）：
        - 置 `version = Math.max(prevVersion, 0) + 1`（首次即为 `1`），原子写出 `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md` 及合规 `feed.meta.json`（若启用），返回 `changed: true`。
     4. **分支 4：增量非空对比**（存在旧有效产物 `prevRuleCount > 0` **且** 本次 `totalRules > 0`）：
        - **必须升版条件**：`newDistContentHash !== prevDistContentHash`（任意规则增删改或开关态翻转），或 **分发协议元数据变更**（`id`、`updateUrl`、`checkUpdateUrl` 任一变化，否则手机端永远无法自动迁往新更新链），或显式传入 `--force-bump` -> 令 `version = prevVersion + 1`，原子写入 `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md` 与 `feed.meta.json`（若启用/或删旧），返回 `changed: true`；
        - **仅展示元数据变更**（规则语义与协议元数据均完全一致，仅 `name`、`author`、`supportUri`、`categories[].name`、`app.name`、`group.name`、`desc` 等展示文本变化）：仅当 `distribution.bumpVersionOnMetadataChange === true` 时升版写入并置 `changed: true`；默认 `false` 时归入下方无变更处理；
        - **实质无变更（`changed === false`）**：**保持 `version = prevVersion`，拒绝覆写 `dist/gkd.json5` 与 `dist/gkd.version.json5`**；对 `feed.meta.json` 同样忽略仅时间戳变动（仅在需新建、删除、或 `hop`/`upstreams`/`version`/`contentHash`/`stats` 等实质字段变动时写入/删除）；对 `dist/audit-report.md`，**剥离构建时间戳行后对比磁盘已有报告去时间戳正文**：正文完全一致则**不覆写 `dist/audit-report.md`**，确保定时任务零实质改动时在工作区零字节变动、零空提交！

---

## 7. 输入配置与输出数据结构（TypeScript Schema 与中立示例）

> 说明：以下路径均为流水线运行时配置文件与产物文件名，在本设计阶段尚未创建实际代码文件。

### 7.1 输入配置 `config/subscribe.json`（`SubscribeConfig`）

```typescript
export type AppFilterMode = "allowlist" | "all_except";
export type DistributionChannel = "raw" | "jsdelivr" | "pages" | "custom";

export interface CategoryMappingEntry {
  key: number;
  name: string;
  keywords: string[];
}

export interface PerAppOverrideConfig {
  /** 优先使用的上游 sourceId 列表（按数组顺序排列） */
  preferredSources?: string[];
  /** 独占指定单一上游 sourceId（不可与 replaceUpstream: true 同时启用） */
  exclusiveSource?: string;
  /** 若为 true，彻底丢弃上游该 App 规则，仅使用 custom/apps/<appId>（需存在有效 custom 文件） */
  replaceUpstream?: boolean;
  /** 针对此 App 单独禁用的分类 key 列表 */
  disabledCategories?: number[];
}

export interface RuleOverrideAction {
  action: "disable" | "drop";
  /** 仅 action === "drop" 生效：若失去全部后继，默认级联剔除孤立 preKeys 前驱；设为 true 显式保留 */
  keepOrphanPrecursors?: boolean;
  reason?: string;
}

export interface SubscribeConfig {
  schemaVersion: 1;
  subscription: {
    /** 留空则由 NodeIdentityResolver 在 [100_000_000, 1_999_999_999] 确定性派生 */
    id?: number;
    name?: string;
    author?: string;
    supportUri?: string;
  };
  apps: {
    /** 默认 "allowlist"（按需订阅）；可选 "all_except" */
    mode: AppFilterMode;
    /** allowlist 模式下订阅的包名列表；custom/apps/ 下的包名自动并入 */
    allowlist: string[];
    /** all_except 模式下排除的包名列表 */
    blocklist: string[];
    perAppOverrides: Record<string, PerAppOverrideConfig>;
  };
  globalRules: {
    /** 仅控制第三方上游全局规则是否纳入；不影响用户自建 custom/global/ */
    enabled: boolean;
    allowSources?: string[];
    blockSources: string[];
    maxGroups: number;                      // 默认 20
    /** 默认 false；设为 true 时同样向 custom/global/ 注入 sensitivePackages 排除 */
    applySensitiveExclusionsToCustom?: boolean;
  };
  filters: {
    /** 是否保留 enable: false 的休眠规则组（独立成组保持 enable: false），默认 false 裁剪 */
    includeDisabledGroups: boolean;
    categories: {
      /** 仅保留的分类 key（空数组表示不限制） */
      include: number[];
      /** 排除的分类 key */
      exclude: number[];
      /** 可选自定义/覆写分类名称与匹配词（禁重 key/重名/前缀冲突） */
      customMappings?: CategoryMappingEntry[];
    };
  };
  ruleOverrides: {
    /** 仅作用于上游规则：按 64 位 ruleFingerprint 精确禁用或双向级联剔除 */
    byFingerprint: Record<string, RuleOverrideAction>;
    /** 仅作用于上游规则：按 "<sourceId>::<appId|*>::<originalGroupKey>" 整组禁用或剔除 */
    bySourceGroup: Record<string, RuleOverrideAction>;
  };
  distribution: {
    /** 主分发通道，Public 仓默认 "raw"；Private 仓建议 "custom" 或离线导入 */
    primaryChannel: DistributionChannel;
    /** 留空则由 NodeIdentityResolver 自动回退 GITHUB_REF_NAME / 当前分支 / "main" */
    branch?: string;
    /** primaryChannel === "custom" 时填写 https:// 基础 URL 前缀（无 userinfo，自动去尾 /） */
    customBaseUrl?: string;
    /** 是否启用 pipeline.yml 内的条件 Pages 部署，默认 false */
    pagesEnabled: boolean;
    /** 仅展示元数据变更但规则语义与协议元数据均未变时是否升版，默认 false */
    bumpVersionOnMetadataChange: boolean;
    /** 产物最大字节上限，默认且最高上限 20 * 1024 * 1024 (20 MiB) */
    maxOutputBytes?: number;
  };
  federation: {
    /** 默认 true；Private 仓库纯自用可设为 false 并清理遗留 feed.meta.json */
    enabled: boolean;
    publishFeedMeta: boolean;
    description?: string;
  };
}
```

### 7.2 根目录 `feed.meta.json`（`FeedMetaV1` 完整发布接口）

```typescript
export interface FeedMetaV1 {
  schemaVersion: 1;
  specVersion: "1.0";
  nodeId: string;
  kind: "original" | "aggregator";
  /** original 必为 0；aggregator 必为 Math.max(...contributingUpstreams.hop) + 1 (>= 1) */
  hop: number;
  /** 固定为同仓干净相对路径，与 Step 1 Level 1 绝对优先契约对齐 */
  artifactPath: "dist/gkd.json5";
  /** 可选：对外可直达的公开主通道地址 */
  feedUrl?: string;
  versionUrl?: string;
  /** 实际至少贡献了 1 条输出规则的上游源标识（全小写 owner/repo 或规范直链） */
  upstreams: string[];
  subscriptionId: number;
  version: number;
  contentHash: string;
  generatedAt: string; // ISO-8601
  description?: string;
  stats: {
    appCount: number;
    globalGroupCount: number;
    ruleCount: number;
    customRuleCount: number;
    upstreamCount: number;
  };
}
```

### 7.3 运行态目录索引 `.cache/aggregate/pool-catalog.json`（`PoolCatalogOutput`）

```typescript
export interface PoolCatalogAppEntry {
  appId: string;
  appName?: string;
  totalPassedRules: number;
  categoryKeys: number[];
  sources: Array<{
    sourceId: string;
    tier: "pinned" | "seeds" | "discover";
    kind: "original" | "aggregator";
    ruleCount: number;
  }>;
  hasCustomRules: boolean;
  isSubscribed: boolean;
}

export interface PoolCatalogOutput {
  schemaVersion: 1;
  generatedAt: string;
  filterMode: AppFilterMode;
  globalGroupCandidatesCount: number;
  totalAppsCount: number;
  apps: PoolCatalogAppEntry[];
}
```

### 7.4 最小中立示例

#### 1. `config/subscribe.json` 示例

```json
{
  "schemaVersion": 1,
  "subscription": {
    "name": "My Personal GKD Feed",
    "author": "example-user"
  },
  "apps": {
    "mode": "allowlist",
    "allowlist": ["com.example.demo"],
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
    "publishFeedMeta": true,
    "description": "Personal audited GKD subscription built by decentralized pipeline"
  }
}
```

#### 2. `dist/gkd.version.json5` 与 `dist/gkd.json5` 最小输出示例

`dist/gkd.version.json5`：

```json
{
  "id": 1482930172,
  "version": 1,
  "name": "My Personal GKD Feed",
  "author": "example-user"
}
```

`dist/gkd.json5`：

```json
{
  "id": 1482930172,
  "name": "My Personal GKD Feed",
  "version": 1,
  "author": "example-user",
  "updateUrl": "https://raw.githubusercontent.com/example-user/my-gkd-feed/main/dist/gkd.json5",
  "checkUpdateUrl": "https://raw.githubusercontent.com/example-user/my-gkd-feed/main/dist/gkd.version.json5",
  "categories": [
    {
      "key": 0,
      "name": "开屏广告",
      "enable": true
    }
  ],
  "globalGroups": [
    {
      "key": 918273645,
      "name": "开屏广告-通用开屏跳过 [@example-owner/example-gkd-sub]",
      "enable": true,
      "matchAnyApp": true,
      "matchSystemApp": false,
      "matchLauncher": false,
      "matchTime": 10000,
      "apps": [
        {
          "id": "com.example.sensitive.wallet",
          "enable": false
        }
      ],
      "rules": [
        {
          "key": 0,
          "matches": ["[text=\"跳过\"][clickable=true]"],
          "action": "click",
          "fastQuery": true
        }
      ]
    }
  ],
  "apps": [
    {
      "id": "com.example.demo",
      "name": "Example App",
      "groups": [
        {
          "key": 1368429011,
          "name": "开屏广告-启动页跳过 [@example-owner/example-gkd-sub]",
          "enable": true,
          "activityIds": ["com.example.demo.MainActivity"],
          "rules": [
            {
              "key": 0,
              "matches": ["[text=\"跳过\"][clickable=true]"],
              "action": "click",
              "fastQuery": true
            }
          ]
        }
      ]
    }
  ]
}
```

#### 3. `feed.meta.json` 最小示例

```json
{
  "schemaVersion": 1,
  "specVersion": "1.0",
  "nodeId": "gh:example-user/my-gkd-feed",
  "kind": "aggregator",
  "hop": 1,
  "artifactPath": "dist/gkd.json5",
  "feedUrl": "https://raw.githubusercontent.com/example-user/my-gkd-feed/main/dist/gkd.json5",
  "versionUrl": "https://raw.githubusercontent.com/example-user/my-gkd-feed/main/dist/gkd.version.json5",
  "upstreams": ["example-owner/example-gkd-sub"],
  "subscriptionId": 1482930172,
  "version": 1,
  "contentHash": "7a9b1e2c4d8f0123456789abcdef0123456789abcdef0123456789abcdef0123",
  "generatedAt": "2026-12-11T15:30:00.000Z",
  "description": "Personal audited GKD subscription built by decentralized pipeline",
  "stats": {
    "appCount": 1,
    "globalGroupCount": 1,
    "ruleCount": 2,
    "customRuleCount": 0,
    "upstreamCount": 1
  }
}
```

#### 4. `dist/audit-report.md` 脱敏结构模板

> 说明：比较报告变动时自动忽略顶行 `构建时间:`；仅当下方正文（版本、通道链接、统计、级联记录、待审数或告警）发生实质变化时才覆写文件并更新构建时间，杜绝定时任务刷空提交。

```markdown
# GKD 个人订阅构建与审计摘要

- 构建时间: 2026-12-11T15:30:00.000Z
- 订阅版本: v1 (ID: 1482930172)
- 联邦角色: aggregator (hop: 1)

## 手机端订阅导入地址

| 通道 | 适用场景 | 订阅链接 (`dist/gkd.json5`) | 状态 |
|---|---|---|---|
| **GitHub Raw (Public 默认主链)** | Public 仓海外/代理直连，无缓存延迟（Private 仓 GKD 不可直连） | `https://raw.githubusercontent.com/example-user/my-gkd-feed/main/dist/gkd.json5` | 主更新链 |
| **jsDelivr CDN (Public 备用)** | Public 仓国内加速备选（提示：分支链接存在短时 CDN 缓存漂移） | `https://cdn.jsdelivr.net/gh/example-user/my-gkd-feed@main/dist/gkd.json5` | 备用镜像 |
| **GitHub Pages (可选)** | Public 仓开启 Pages 后稳定低延迟且版本文件原子同步 | 未开启（在 `config/subscribe.json` 设 `pagesEnabled: true` 并开启仓库 Pages） | 未启用 |
| **Private 仓 / 私有托管方案** | 私有仓库用户请从 CI Artifact 下载 `dist/gkd.json5` 本地导入，或配 `primaryChannel: "custom"` | 未配置 `customBaseUrl` | 按需启用 |

## 本次聚合统计

- 纳入应用: 1 个 (`allowlist` 模式)
- 保留规则: 2 条（全局 1 条 / 应用 1 条 / 个人 `custom/` 0 条）
- 跨源精确去重剔除: 0 条（保留保护原子依赖簇: 0 组）

## 安全与人工审阅提醒

- 待人工终审 `REVIEW` 项: 0 条（请从当次 CI Artifact 下载 `review-pack-*.md` 审阅并更新 `config/audit-decisions.json`）
- 本轮告警: 无
```

---

## 8. GitHub Actions 个人分发流程与零门槛 Fork 落地（ADR-04）

### 8.1 普通用户从 Fork 到手机导入 5 步闭环

1. **Fork 模板仓库（按隐私诉求选择可见性）**：
   - **Public 仓库（推荐大多数用户）**：Actions 免费不限时，自动暴露 `raw` / 可选 `pages` 链接供手机 GKD 定时自动更新，并可自愿加入联邦互助；
   - **Private 仓库（适合不愿公开敏感包名或个人规则的用户）**：建为私有仓并在 `config/subscribe.json` 关闭 `federation.enabled: false`；注意手机端 GKD 不支持私有仓 Raw 鉴权头，私有仓请采用 **CI Artifact/本地文件离线导入**，或配置 `distribution.primaryChannel: "custom"` 推送至自己的私有静态托管（如自建 WebDAV、Cloudflare R2 或 Secret Gist）。
2. **开启 Actions 写权限**：在仓库 `Settings -> Actions -> General -> Workflow permissions` 选择 `Read and write permissions`（若启用 Pages，同时在 `Settings -> Pages -> Build and deployment -> Source` 选择 `GitHub Actions`）。
3. **零改身份直接起步配置**：`config/sources.json` 中 `self.repo` 与 `self.nodeId` 默认留空，流水线会自动读取 `GITHUB_REPOSITORY` 与 `GITHUB_REF_NAME` 派生唯一订阅 ID 与更新地址；用户只需在 `config/subscribe.json` 的 `apps.allowlist` 填入自己常用包名（不知道包名时可先直接运行一次流水线，从 CI Artifact 下载 `pool-catalog.json` 查看可用包名后再补填，或本地执行 `gkd-feed subscribe select`）。
4. **手动触发首轮构建**：进入仓库 `Actions -> Personal GKD Feed Pipeline -> Run workflow`，等待 1 分钟左右跑完。
5. **手机 GKD 导入订阅**：Public 仓打开自己仓库 `dist/audit-report.md` 复制订阅链接在手机 GKD 选择“导入订阅”；Private 仓从本次运行 Artifacts 下载 `dist/gkd.json5` 进行本地离线导入（或填写 `customBaseUrl`）。后续如 Public 仓产出稳定有效规则且愿意互助，可自愿在仓库 About 添加 `gkd-personal-feed` Topic。

### 8.2 主流水线 Workflow（`.github/workflows/pipeline.yml`）设计规格

> 说明：以下为后续实施阶段编写 Workflow 的规范契约，本阶段不实际创建 `.yml` 文件。采用**单文件双 Job 架构**，彻底根除 `GITHUB_TOKEN` + `[skip ci]` 无法链式触发独立 Workflow、固定缓存键不可更新以及无条件 `git add` 失败三大问题。

#### Job 1：`build`（发现 -> 审核 -> 聚合 -> 条件提交）

1. **安全触发器与并发锁**：
   - `schedule`：非整点错峰 Cron（如 `17 3,15 * * *`）；
   - `workflow_dispatch`：提供 `force_bump`（boolean，默认 `false`）与 `allow_empty_output`（boolean，默认 `false`）；
   - `push`：仅监听 `config/**` 与 `custom/**`（且 `if: github.actor != 'github-actions[bot]'`）；
   - 严禁使用 `pull_request_target`；
   - `concurrency: { group: "gkd-personal-feed-pipeline-${{ github.ref }}", cancel-in-progress: false }`。
2. **最小权限与 Job Outputs**：
   - `permissions: { contents: write, issues: write }`；
   - 暴露输出 `changed` 与 `should_deploy_pages`（当且仅当 `distribution.pagesEnabled === true && totalRules > 0 && (changed === true || github.event_name == 'workflow_dispatch')` 且非私有仓库无 Pages 权限限制时置 `"true"`）。
3. **`actions/cache` 滚动写入键（解决固定键缓存永远不更新问题）**：
   - `path`：`.cache/discover` 与 `.cache/audit`（均使用第 6.1.2 节权威物理路径）；
   - `key: gkd-cache-${{ steps.policy.outputs.hash }}-${{ github.run_id }}`（每次运行写入新可更新缓存项，同时受 `auditPolicyVersion` 隔离，改审核策略自动切新缓存前缀）；
   - `restore-keys: gkd-cache-${{ steps.policy.outputs.hash }}-`。
4. **串联执行与 Artifact 交付**：
   - 环境变量注入内置 `GITHUB_TOKEN` 与可选 `AUDIT_AI_API_KEY`；
   - 串联运行 `discover -> audit -> aggregate`；
   - 上传 `.audit/pending-review.json`、`.audit/review-pack-*.md`、`.cache/aggregate/pool-catalog.json` 以及 `dist/gkd.json5`（便于 Private 仓用户下载离线导入）为 CI Artifact（保留 `7` 天）。
5. **安全暂存、删除清理与零空提交**：
   ```bash
   git add -A -- dist/
   if [ -f feed.meta.json ]; then
     git add -- feed.meta.json
   else
     git rm --ignore-unmatch -- feed.meta.json
   fi
   if ! git diff --cached --quiet; then
     git commit -m "chore(feed): update subscription v${NEW_VERSION} [skip ci]"
     git pull --rebase origin "${GITHUB_REF_NAME}"
     git push
   fi
   ```
   - 若关闭联邦或处于 0 规则冷启动且删除了遗留 `feed.meta.json`，`git rm --ignore-unmatch` 安全暂存删除操作并在没有该文件时绝不触发 Exit 128；
   - 规则与去时间戳报告均未变化时工作区无任何变更，`git diff --cached --quiet` 返回 `0`，**严格零空提交**。

#### Job 2：`deploy_pages`（条件执行，替代独立 `pages.yml`）

- `needs: build`
- `if: ${{ needs.build.outputs.should_deploy_pages == 'true' }}`
- 独立最小权限：`permissions: { pages: write, id-token: write }`，声明 `environment: { name: github-pages, url: ${{ steps.deployment.outputs.page_url }} }`
- **零 PAT 原子部署**：将 `dist/` 内文件与（若存在时）根目录 `feed.meta.json` 复制到临时静态打包目录 `_site/`，调用官方 `actions/upload-pages-artifact` 与 `actions/deploy-pages` 发布；完全绕开 `GITHUB_TOKEN` + `[skip ci]` 不触发后续 `push` 工作流的限制，且保证页面与主分支同步更新。

### 8.3 分发通道对比与 URL 规范

| 分发通道 | 主链接形式与边界 | 延迟与一致性 | 适用仓库与场景 |
|---|---|---|---|
| **`raw`（Public 仓默认主链）** | `https://raw.githubusercontent.com/<user>/<repo>/<branch>/dist/gkd.json5` | 提交即生效，`version.json5` 与 `gkd.json5` 零 CDN 漂移 | **仅适用 Public 仓库**（手机 GKD 不支持自定义 `Authorization` 头，Private 仓临时 `?token=` 7 天失效） |
| **`pages`（Public 仓可选增强）** | 普通项目站：`https://<user>.github.io/<repo>/gkd.json5`；<br>用户根站（当 `<repo>` 全小写等于 `<user>.github.io` 时）：**`https://<user>.github.io/gkd.json5`**（不重复拼接 `/<repo>`） | 由 `pipeline.yml` Job 2 同轮原子部署，无 `@branch` 缓存分裂 | 国内直连体验好；GitHub Free 仅支持 Public 仓 |
| **`jsdelivr`（Public 仓备用镜像）** | `https://cdn.jsdelivr.net/gh/<user>/<repo>@<branch>/dist/gkd.json5` | **注意**：`@branch` 存在较长缓存 TTL，可能导致 `version.json5` 已刷新而 `gkd.json5` 仍命旧缓存 | 仅在 Public 仓 `dist/audit-report.md` 作备用展示（附缓存延迟提示），不建议作默认 `checkUpdateUrl` |
| **`custom` / 离线导入（Private 仓推荐）** | `<customBaseUrl>/gkd.json5` 与 `<customBaseUrl>/gkd.version.json5`（`customBaseUrl` 必须为 `https://`、无 `userinfo`、自动剥离尾部 `/`；否则报 `ERR_INVALID_CUSTOM_BASE_URL`） | 取决于个人静态托管服务或本地离线导入 | **Private 仓库唯一推荐方案**：下载 Artifact/本地 `dist/gkd.json5` 手机端离线导入，或同步到自建站点/Cloudflare R2/私有 WebDAV/Secret Gist |

### 8.4 上游模板升级与 Fork Hygiene

通过第 6.1 节严格的文件目录隔离：
- 模板仓库仅在 `config/*.example.json` 提供初始化参考或在初始化脚手架中生成默认空骨架配置（且 `self.repo` 留空），用户自己仓库内的 `config/*.json` 与 `custom/` 永不被模板仓库反向覆盖；
- `src/`、`.github/workflows/pipeline.yml` 与用户配置零耦合，后续模板升级优化了反混淆规则或新特性时，用户只需点击 GitHub 页面 **Sync fork** 即可无缝获得最新引擎能力。

---

## 9. 失败降级、零规则熔断与边界故障治理

| 故障场景 | 检测信号 | 降级与恢复行为 | 产物与安全影响 |
|---|---|---|---|
| **首次冷启动 `allowlist` 为空（且无 `custom/`）** | 磁盘无旧有效 `dist/gkd.json5`（`prevRuleCount === 0`）且本次输出规则数 `=== 0` | 正常退出（退出码 `0`）；**不写入空的 `dist/gkd.json5` 与 `dist/gkd.version.json5`**；删除遗留 `feed.meta.json`；仅在实质变动时写入引导版 `dist/audit-report.md` | 防止新手尚未配置 App 时报错劝退，杜绝空壳污染联邦与无意义空文件 |
| **线上零规则突变熔断** | 磁盘旧版 `prevRuleCount > 0` 且本次输出规则数 `=== 0`（且未传 `--allow-empty-output`） | **触发熔断**：拒绝覆写旧版 `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md` 与 `feed.meta.json`，返回非零退出码并高亮告警 | 防止上游临时异常或配置手误把手机端已订阅规则清空 |
| **输出体积超出 `20 MiB` 硬上限** | `Buffer.byteLength(serializedJson, "utf8") > maxOutputBytes`（默认 `20 MiB`） | **Fail-Closed 立即中止构建**，报 `ERR_OUTPUT_SIZE_LIMIT`，提示改用 `allowlist` 或裁剪部分分类/源，保留旧版 `dist/` 不覆盖 | 防止 `all_except` 编出超限大文件被手机 GKD 或下游联邦拒收 |
| **`custom/` 解析失败、同名冲突或触发硬防线** | JSON5 深度超限、`appId` 文件名不一致、同基名 `.json5`/`.json` 并存（`ERR_DUPLICATE_CUSTOM_APP`）、或命中 `HR-01`/`HR-02`/`HR-08`/`HR-10` | 精确打印出错文件路径、组键、规则索引与错误码，**Fail-Closed 立即中止构建**（非零退出） | 不覆写现有 `dist/`，防止非法或死循环规则编入个人订阅 |
| **配置冲突或非法元数据** | `ERR_REPLACE_UPSTREAM_WITHOUT_CUSTOM`、`ERR_CONFLICTING_APP_OVERRIDE`、`ERR_INVALID_CATEGORY_MAPPING`（重 key/重名/前缀冲突）、`ERR_INVALID_CUSTOM_BASE_URL` | **Fail-Closed 立即中止构建**，保留旧版产物不覆盖 | 防止分类归类错乱、误清空单 App 规则或非法更新链接 |
| **`.cache/audit/audit-pool.json` 缺失、损坏或含非 `PASS`** | 文件不存在、JSON 非法或任意规则 `finalVerdict !== "PASS"` | **Fail-Closed 立即中止构建**（非零退出），拒绝使用非法或未过审池 | 严守 `02_audit -> 03_aggregate` 单向安全门禁 |
| **`.cache/discover/verified-sources.json` 缺失或缺项** | 文件缺失或未命中某贡献源 `sourceId` | 按 `audit-pool.json` 内该源的 `kind` 保守兜底估算 `hop`（`original -> 0`，`aggregator -> 1`），确保本节点 `hop` 绝不被低估，并记录 `WARN_VERIFIED_SOURCES_FALLBACK` | 保障 `feed.meta.json` 联邦跳数单调性不失真 |
| **`config/subscribe.json` 损坏或非法配置** | JSON 语法错误、`apps.mode` 非法或引用未知枚举 | **Fail-Closed 立即中止构建**（非零退出），保留旧版产物不覆盖 | 防止配置写坏后误切全量或删光规则 |
| **Actions 推送竞态冲突** | `git push` 返回 non-fast-forward | 自动 `git pull --rebase` 并重试 `git push`（最多 `1` 次）；仍冲突则报错提示人工重跑 | `config/` 与已提交 `dist/` 均不丢失 |
| **半写入保护与原子落盘** | 所有本地输出文件写盘阶段 | `dist/gkd.json5`、`dist/gkd.version.json5`、`dist/audit-report.md`、`feed.meta.json`、`.cache/aggregate/pool-catalog.json` 与 `config/subscribe.json` 均先写 `.tmp-<pid>-<rand>` 刷新后再 `rename` 原子替换 | 崩溃绝不残留截断损坏的 JSON5 或配置 |

---

## 10. 三阶段全链路契约总览（衔接编码实施计划）

三阶段协同架构与共享底座如下（物理路径严格对齐第 6.1.2 节契约表）：

```mermaid
flowchart LR
    S1["01_discover: 发现 + 4级定位 + 四维验活"] -- ".cache/discover/verified-sources.json + .cache/discover/blobs/*" --> S2["02_audit: AST反混淆 + HR/MR静检 + 人工终审"]
    S2 -- ".cache/audit/audit-pool.json (仅PASS) + sensitivePackagesSnapshot" --> S3["03_aggregate-distribute: 簇去重 + 裁剪 + custom叠加 + 稳态编译"]
    S3 -- "dist/gkd.json5 + dist/gkd.version.json5 + feed.meta.json" --> Phone["手机 GKD 订阅 / 联邦一跳互助发现"]
```

后续进入工程编码阶段时，为严格杜绝重复实现与口径漂移，以下 **5 个核心模块**必须沉淀为全三阶段共享底座（`src/shared/`）：

1. **`NodeIdentityResolver`**：`config/sources.json.self` -> `GITHUB_REPOSITORY`/`GITHUB_REF_NAME` -> 本地 `git remote/branch` -> 离线兜底的多级推导器（Step 1 自身排除与 Step 3 确定性 `subscriptionId`、分发 URL、`feed.meta.json` 共用）。
2. **`RuleNormalizer & Fingerprinter`**：`SafeJson5`（限深 `32` + 原型污染清理）、`RawSubscription` 简写展开与组级继承（含 `enable`、`swipeArg`、短写 `activityIds` 补全）、`CanonicalRulePayload` 与 `ruleFingerprint`/`contentHash` 计算（全三阶段共用，保障指纹逐比特一致）。
3. **`SsrfSafeHttpClient`**：`https:` + `:443` + 无 `userinfo` + `net.isIP()` 前置拦截 + `undici` `connect.lookup` 绑定 + `redirect: "manual"` + 三段超时 + 流式字节上限截断（Step 1 源抓取与 Step 2 可选快照节点树验真共用）。
4. **`SelectorStaticGuard`**：`@gkd-kit/selector` AST 解析、反混淆、ReDoS 静态分析与 `HR-01`/`HR-02`/`HR-08`/`HR-10` 检测（Step 2 全量审核与 Step 3 `custom/` 崩溃硬防线共用）。
5. **`AtomicFs & MarkdownSanitizer`**：原子临时文件写盘与全字段反 Markdown 注入清洗器（全三阶段与 CLI 共用）。

---

## 11. 核心验收测试用例矩阵（TC-01 ~ TC-18）

后续进入编码实现时，`03_aggregate-distribute` 模块必须通过以下 18 个核心测试场景（全部使用本地受控测试夹具，零外网依赖）：

| 用例编号 | 测试场景 | 输入条件与夹具 | 预期输出与断言 |
|---|---|---|---|
| **TC-01** | 多源互补聚合与确定性源优先级 | 同一 `com.example.demo` 下包含 `custom/` 组、两套 `pinned` 源、1 套 `discover` 源各自的互补规则组；另测 `preferredSources` 与 `exclusiveSource` | 产物按 `custom > preferredSources > pinned > seeds > discover` 排序输出全部互补组；设置 `exclusiveSource` 时仅输出该单一源规则组；`replaceUpstream` 与 `exclusiveSource` 共存报 `ERR_CONFLICTING_APP_OVERRIDE` |
| **TC-02** | 原子依赖簇跨源去重保护与先裁后去 | 1) 源 A（高优）含独立规则 `R1`；源 B 组 1 含 `R1'`（同指纹）与 `R2`（`preKeys: [R1'.key]`），组 2 仅含独立 `R1''`；<br>2) 源 A 把 `R3` 归在 `5: 功能类`，源 B 把同指纹 `R3` 归在 `0: 开屏广告`，配置 `exclude: [5]` | 1) 源 B 组 2 的 `R1''` 去重剔除，组 1 因 `R2` 未覆盖而整簇 `R1'+R2` 保留；将 `R2` 也放源 A 则整簇淘汰；<br>2) 先分类裁剪再跨源去重，源 B 的开屏 `R3` 正常保留不被源 A 误杀 |
| **TC-03** | 稳定 `groupKey` 映射、`Int32` 上界与碰撞探测 | 同一逻辑组在源组序增删前后的两次编译；以及人工构造两个发生 SHA-256 mod 碰撞的 `groupIdentity` | 正常组的 `groupKey` 跨版本完全保持不变且严格处于 `[1, 2_147_483_646]`；碰撞时按确定性全序线性探测分配互异安全正整数，无 `key` 重复 |
| **TC-04** | 组内 `ruleKey` 紧凑重排与多引用同步重写 | 逻辑组内原键为 `10, 25, 40`（其中一条已被前置过滤移走），余下两规则通过 `preKeys`、`actionCdKey`、`actionMaximumKey` 互指 | 紧凑重排为 `0, 1`，且所有 `preKeys`、`actionCdKey`、`actionMaximumKey` 精准重写至新键值，无悬空引用 |
| **TC-05** | `allowlist` vs `all_except` 与 `pool-catalog.json` | 池中含 3 个 App + 1 个 `custom/` App；分别以 `allowlist: ["com.example.a"]` 与 `all_except: blocklist: ["com.example.b"]` 编译 | `allowlist` 产出 `com.example.a` + `custom/` App；`all_except` 排除 `com.example.b`；`.cache/aggregate/pool-catalog.json` 准确列出全池统计与已订阅标记 |
| **TC-06** | 标准分类映射、前缀规范与安全截断 | 规则组含超长 100 字符“开屏广告-非常长的标题…”及 `[custom]` 标签；另测 `customMappings` 含互为前缀冲突的 `"广告"` 与 `"广告弹窗"` | 仅截断中间正文加 `…`，完整保留头部 `"开屏广告-"` 与尾部 `"[custom]"` 且总码点 `<= 80`；前缀冲突报 `ERR_INVALID_CATEGORY_MAPPING` |
| **TC-07** | 混合 `enable` 依赖簇不拆链与休眠零激活 | 原组含 `R0(enable: false) -> R1(preKeys: [R0.key], enable: true)` 依赖链及多条被 `disable` 规则；分别测 `includeDisabledGroups: false` 与 `true` | 先建依赖簇再归入唯一 `e:0` 子组（不拆裂引用也不撞 `groupIdentity`）；默认裁剪整簇，开启保留时作为唯一 `enable: false` 组输出不报 `ERR_BROKEN_GROUP_KEY_REF` |
| **TC-08** | 全局规则 `sensitivePackagesSnapshot` 注入与 `HR-04` 特批尊重 | 池透传 `sensitivePackagesSnapshot: ["com.example.bank", "com.example.vip", "com.example.pay.*"]`：1) 常规上游全局规则对 `bank` 写 `enable: true` 且 `matchSystemApp: true`；2) `HUMAN_OVERRIDDEN_HARD_REJECT` 特批上游全局规则对 `vip` 显式写 `enable: true` | 1) 常规组强制 `matchSystemApp/matchLauncher=false`，`bank` 被覆写为 `enable: false`，`pay.*` 展开已知包并告警；<br>2) `HR-04` 特批组尊重人类放行保留 `vip` 不覆写回 `false`（仅其余未特批敏感包写 `false`）并在报告标注；`globalRules.enabled: false` 不关停 `custom/global/` |
| **TC-09** | `custom/` 追加、`replaceUpstream`、同名冲突与硬防线 | 夹具 1：合法 `custom/apps/com.example.demo.json5`（双入口 `replaceUpstream` 逻辑或）；夹具 2：同时存在 `com.example.a.json5` 与 `.json`；夹具 3：`custom` 含 `(a+)+` ReDoS 或无有效 `custom` 却设 `replaceUpstream: true` | 夹具 1 免 `REVIEW` 最高优编译；夹具 2 报 `ERR_DUPLICATE_CUSTOM_APP`；夹具 3 分别报 `HR-02` / `ERR_REPLACE_UPSTREAM_WITHOUT_CUSTOM` 立即 Fail-Closed |
| **TC-10** | `ruleOverrides` `disable` 与 `drop` 双向级联闭合 | 上游组 `R0(precursor) -> R1(key:1, preKeys:[0]) -> R2(key:2, actionCdKey:1)`；1) `drop` `R1`（先默认不配、再在 `R1` 的 `drop` 配置中设 `keepOrphanPrecursors: true`）；2) `byFingerprint` 对同组 2 条独立规则分别 `disable` | 1) 默认同时正向级联删 `R2` 且反向孤立删 `R0`（`CASCADE_DROPPED_ORPHAN_PRECURSOR`）；设 `keepOrphanPrecursors: true` 时保留 `R0`；<br>2) 2 条 `disable` 合并进唯一 `e:0` 子组不撞 `groupIdentity` |
| **TC-11** | `feed.meta.json` `kind`/`hop` 推导、关闭清理与兜底 | 场景 A：纯 `custom/`；场景 B：仅 `hop=0` 上游；场景 C：含 `hop=1` 上游；场景 D：缺 `.cache/discover/verified-sources.json` 时含 `aggregator` 上游；场景 E：根目录已有旧 `feed.meta.json`，本次关闭 `federation.enabled` 或输出 `0` 规则 | 场景 A~D 精确产出 `0/1/2/2`；场景 E 主动删除遗留 `feed.meta.json` 并标记变更同步提交清理 |
| **TC-12** | 防空刷版本号与去时间戳零空提交 | 旧版 `dist/gkd.json5` `version: 5`；删 `.cache/` 后：1) 仅改源备注且时间推移重编译；2) 仅改 `subscription.name`（`bumpVersionOnMetadataChange: false`）；3) 更改 `updateUrl` 通道或增删一条规则 | 1) 与 2) 均输出 `changed: false`，保持 `version: 5`，去时间戳正文一致时不覆写 `dist/audit-report.md`（零工作区改动）；3) 协议元数据或规则变更严格递增至 `version: 6` |
| **TC-13** | 冷启动 0 规则零垃圾文件与线上零规则熔断 | 场景 A：无旧 `dist/` 且 `allowlist: []`；场景 B：旧版有 10 条规则，本次输入为空致 0 条规则（未传 `--allow-empty-output`） | 场景 A 退出码 `0`，**不写入 `dist/gkd.json5`/`gkd.version.json5`** 且删遗留 `feed.meta.json`；场景 B 熔断报错非零退出保留旧版 `dist/` |
| **TC-14** | 订阅 ID 跨仓库确定性派生 | 不同 `resolvedRepo`（如 `user-a/feed` 与 `user-b/feed`）跑多轮构建 | 各自派生互不相同的整数 ID 且稳定落入 `[100_000_000, 1_999_999_999]`，多轮构建 ID 保持不变 |
| **TC-15** | `dist/audit-report.md` 反注入与隐私零泄露 | 恶意上游在规则组名注入 `` ``` ``、`<img>`、`![]()` 外链图，同时配置敏感包名 `com.example.secret.pay` | `dist/audit-report.md` 危险标记全部清洗且无 `![]()` 外链图；`feed.meta.json` 与 `audit-report.md` 零出现 `com.example.secret.pay` |
| **TC-16** | 非法输入 Fail-Closed 拒收 | 1) `.cache/audit/audit-pool.json` 混入 `finalVerdict: "REVIEW"`；2) `config/subscribe.json` JSON 损坏 | 立即报错并非零退出中止，旧版 `dist/` 与 `feed.meta.json` 完好未受破坏 |
| **TC-17** | `NodeIdentityResolver`、Pages 根站与 `customBaseUrl` | 1) `config/sources.json.self.repo` 留空，设环境变量 `GITHUB_REPOSITORY=User/User.github.io` 与 `pagesEnabled: true`；2) `customBaseUrl` 传入 `http://...` 或带 `user:pass@` 或带尾 `/` | 1) 自动派生唯一 ID，Pages URL 为 `https://user.github.io/gkd.json5`（不重复拼仓名）；2) 非 `https` 或含 `userinfo` 报错 `ERR_INVALID_CUSTOM_BASE_URL`，合法地址自动剥离尾 `/` |
| **TC-18** | 20 MiB 体积上限与组级属性严格全等提升 | 1) 构造编码后 `> 20 MiB` 夹具（或小阈值覆盖测试）；2) 组内规则 A 带 `activityIds: [".A"]`、规则 B 未声明 `activityIds` (`undefined`) | 1) 触发 `ERR_OUTPUT_SIZE_LIMIT` Fail-Closed 不覆盖旧 `dist/`；2) 禁止将规则 A 的 `activityIds` 提升至组级，规则 B 保持无界面限制不变 |

---

## 12. 阶段检查门禁（Check 自检清单）

对应 [CONTEXT.md](../CONTEXT.md) 的 `## Check` 要求，首轮复审提出的所有 **7 项 P0**、**4 项 P1** 问题及封板前 2 处微调均已全部关闭，正式定稿放行：

| 检查项 | 修订落地确认 | 核对状态 |
|---|---|---|
| **GitHub Actions 真实可行性** | 已落地去时间戳报告对比实现零空提交、`pipeline.yml` 双 Job 条件 `actions/deploy-pages` 零 PAT 部署、`gkd-cache-<policyHash>-${{ github.run_id }}` 滚动缓存键、安全暂存与删旧 `feed.meta.json` 防 Exit 128，以及 `NodeIdentityResolver` 零改身份自动推导 | 已通过 |
| **多源聚合顺序与引用完全闭合** | 已修正为“先 `ruleOverrides.drop` 双向级联 -> 原组建无向原子依赖簇 -> 归入唯一 `e:1`/`e:0` 子组 -> 休眠与分类裁剪 -> 确定性排序 -> 跨源精确去重 -> 稳定 `groupKey`/紧凑 `ruleKey` -> 严格全等组属性提升” | 已通过 |
| **三阶段物理路径与产物体积约束** | 已补全权威三阶段运行态文件路径契约表（`.cache/discover/*`、`.cache/audit/*`、`.audit/*`、`.cache/aggregate/*`）；新增 `<= 20 MiB` 硬上限校验；厘清协议元数据必升版与展示元数据按需升版边界 | 已通过 |
| **隐私、Private 仓与 `HR-04` 边界清晰** | 已如实给出 Private 仓离线导入与 `custom` 私有托管方案；统一 `custom/global/` 豁免开关并保证 `globalRules.enabled: false` 不误关个人全局组；明确 `HR-04` 人工显式特批尊重不覆写回 `false`；修正 0 规则冷启动不写空文件 | 已通过 |
| **阶段隔离与禁写代码** | 仅产出本阶段修订设计文档 `design.md`，未提前修改基线文档或编写业务实现代码与 CI 脚本 | 已通过 |

> 放行后动作：`03_aggregate-distribute` 门禁已正式通过，本设计结论已同步回写至 [vision-and-framing.md](../../../_shared/vision-and-framing.md)；三阶段详细设计已全部封板，后续转入编码实施计划（优先落 `src/shared/` 5 个共享底座与真实 `@gkd-kit` 冒烟探针）。

---

## 13. Branch 0 探针实测增量 ADR（`ADR-06`）

| 编号 | 触发探针 | 关联设计 | 增量工程决策 |
|---|---|---|---|
| **ADR-06** | Spike 01/02/04/07 | 第 5.2 节 `SelectorStaticGuard`（`custom/` 必检 `HR-01`/`HR-02`/`HR-08`/`HR-10`） | 同步继承 [02_audit/output/design.md](../../02_audit/output/design.md) 第 13 节 `ADR-06` ~ `ADR-08`：经由 `SelectorParserPort` 封装的 `adapters/gkd-selector/` 统一基于 `@gkd-kit/selector` 公开 `positions`+`tokens` 构造 `DomainSelectorAst`，并在 `HR-02` 阶段执行 Kotlin 内联标志方言预处理与全串锚定 `^(?:...)$` 检验，保障用户自建 `custom/` 含 `(?i)` 等常规正则时不发生误杀。 |
