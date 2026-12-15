# Implementation, Technical & CI/CD Plan - 契约先行、依赖注入架构与实施交付方案

> 工作区入口：[AGENTS.md](../AGENTS.md)  
> 流水线总览：[CONTEXT.md](../CONTEXT.md)  
> 项目定界基线：[vision-and-framing.md](vision-and-framing.md)  
> 上游设计基线：[01_discover/output/design.md](../stages/01_discover/output/design.md) / [02_audit/output/design.md](../stages/02_audit/output/design.md) / [03_aggregate-distribute/output/design.md](../stages/03_aggregate-distribute/output/design.md)  
> 状态：v2 方案已进入实现阶段，业务源码、测试及工作流已落地。下文分支步骤为原实施计划，不代表当前进度。

---

## 0. 文档目的与核心工程方法

前三阶段详细设计已全部定稿并回写至 [vision-and-framing.md](vision-and-framing.md)。本文档作为从“设计文档”迈向“可长期维护、可安全 Fork、支持多 Agent 并行协作的工程仓库”的统一实施契约，以五项基本软件工程方法为支柱：

1. **契约先行（Contract-First）**：所有跨阶段数据结构、配置边界、错误码与退出码、领域原语均先在零 I/O 的 `src/contracts/` 中以 `zod` Schema 作为单一真相源（SSOT）冻结，再展开任何业务实现。
2. **依赖注入与接口隔离（Manual DI + ISP）**：不引入重型 IoC 框架，通过纯 TypeScript 函数/构造参数注入与单一组合根（`src/composition/container.ts`）按阶段分配最小权限窄端口，将“Step 3 100% 离线”“Step 2 防 TOCTOU”“默认零外网”等红线转化为编译期静态保证。
3. **防腐层隔离（Anti-Corruption Layer, ACL）**：将 `@gkd-kit/selector` 内部 AST、`undici` 建连钩子、`fflate` 流式解包、`worker_threads` 强杀等不稳定或高危外部依赖封锁在 `src/adapters/`，核心领域逻辑零感知第三方实现细节。
4. **架构适应度函数（Architecture Fitness Function）**：在测试套件中内置静态依赖方向检查，CI 自动拦截越层 import 与高危调用（`unzipSync`、`eval`、`new Function`）。
5. **探针早证伪 + 走路骨架先行 + 契约解锁并行**：Branch 0 先过 7 项外部库探针并冻结契约，Branch 1 立即打通三阶段 Walking Skeleton E2E；契约冻结后，Step 1 / Step 2 / Step 3 天然解耦，既可串行推进也可按契约边界安全并行交付。

---

## 1. 技术选型方案与依赖卫生规范

遵循“零前端构建负担、零原生 C++ 编译依赖、零强制付费 API、跨 Windows 开发机与 Linux GitHub Actions 一致运行”原则，技术栈选型如下：

| 层次 | 选定方案与基线版本 | 核心职责 | 取舍与关键工程约束 |
|---|---|---|---|
| **运行时与语言** | Node.js `^24.16.0` + TypeScript `5.x`（ESM） | 统一执行与强类型编译底座 | `package.json` 固定 `"type": "module"`；`tsconfig.json` 开启 `"module": "NodeNext"`、`"moduleResolution": "NodeNext"`、`"strict": true`、`"noUncheckedIndexedAccess": true`、`"noImplicitOverride": true`、`"exactOptionalPropertyTypes": true`。 |
| **包管理器** | `pnpm`（`packageManager` 锁版本 + `corepack` + 提交 `pnpm-lock.yaml`） | 依赖隔离与确定性安装 | 杜绝幽灵依赖，CI 严格执行 `pnpm install --frozen-lockfile`，配合 `actions/setup-node` 原生 `cache: "pnpm"` 加速。 |
| **契约运行时校验** | `zod` | 契约单一真相源（SSOT）与边界防护 | 所有 DTO 类型由 `z.infer<>` 派生，禁止手写平行 interface；按信任域严格区分用户配置 `.strict()`、远端输入向前兼容与万级规则大文件分层流式校验（详见第 3.1 节）。 |
| **GKD 与网络解析** | `@gkd-kit/api`、`@gkd-kit/selector`（精确锁版本）、`undici`、`json5` | GKD 数据口径、选择器 AST、防 SSRF 请求与 JSON5 解析 | `@gkd-kit/selector` 内部 AST 属非稳定公开面，**精确锁版本（不用 `^`）**且仅允许在 `src/adapters/gkd-selector/` 内 import；网络客户端明确采用 `undici.request()`（优于 `fetch()`）原生接管 `headersTimeout` / `bodyTimeout` / `maxRedirections: 0` / `Agent({ connect: { lookup } })`，并默认防 HTTP `gzip` 压缩炸弹。 |
| **安全与归档防护** | `redos-detector` + `fflate`（仅流式 `Unzip`） | 静态 ReDoS 检测（`HR-02`）与快照 Zip 解包（`verifySnapshots`） | `redos-detector` 在分支 0 专项探针中验证 GKD/Kotlin 正则内联标志（如 `(?i)`）兼容预处理；`fflate` 通过架构测试全局禁止 `unzipSync`，只暴露流式分块限额解压适配器。 |
| **CLI 与交互界面** | `commander` + `@inquirer/prompts` | 统一命令行子命令与终端交互审批 | 所有非交互子命令提供 `--json` 机器输出与稳定退出码；交互子命令（`audit review`、`subscribe select` 等）通过 `InteractivePromptPort` 注入，检测到 `!process.stdin.isTTY` 时立即 Fail-Fast 报错而非在 CI 挂起。 |
| **质量与测试工具链** | `vitest` + `@vitest/coverage-v8` + `@biomejs/biome` + `tsx` + `tsc` + `lefthook`（可选） | 单测、契约测试、静态 Lint、构建与架构守护 | `@biomejs/biome` 单文件替代 ESLint + Prettier；生产与分发运行统一执行 `tsc` 编译产物 `build/`；`worker_threads` 强杀测试固定跑在编译产物态，彻底消除源码/编译双态 Hack；本地默认 `pnpm run verify` 保持 100% 纯 Node.js，不强依赖 Python。 |

### 1.1 依赖卫生与可移植性规则

1. **零原生二进制（No Native Addons）**：不引入需要 `node-gyp` 编译的 C/C++ 原生扩展，保障 Windows 与 Linux 开箱即用。
2. **精确锁内部面依赖**：对深度依赖内部结构的 `@gkd-kit/selector` 在 `package.json` 固定精确版本号（无 `^`/`~`），升级必须经过 Spike 契约回归。
3. **零遥测与锁文件卫生**：禁止含遥测上报依赖；必须提交 `pnpm-lock.yaml`。
4. **漏洞检查独立化**：CI 中运行 `pnpm audit --audit-level=high` 作为独立安全检查 Job（按定时与显式审计运行，避免 npm Advisory 服务端偶发 503 阻塞日常离线 PR）。

---

## 2. 五层单向依赖架构（Contract-First + Ports & Adapters）

### 2.1 分层拓扑与刚性依赖禁令

用严格的五层单向依赖替代平铺式 `src/shared/`，防止契约层、纯领域层与重 I/O 基础设施层混杂：

```mermaid
flowchart TB
    Comp["5. src/composition/ (组合根 + CLI) - 唯一允许装配真实 Adapter 与运行态配置的入口"]
    Adap["4. src/adapters/ (外部库防腐层 ACL + I/O 实现) - undici / gkd-selector / fflate / worker_threads / fs / git / ai"]
    Stages["3. src/stages/ (discover / audit / aggregate 用例编排) - 只依赖 contracts + domain，各阶段仅接收最小权限窄端口"]
    Domain["2. src/domain/ (跨阶段纯领域内核) - SafeJson5 / RuleNormalizer / NodeIdentity / Sanitizer / DomainSelectorAst"]
    Contracts["1. src/contracts/ (纯契约层，仅依赖 zod) - Branded Types / Schemas / Narrow Ports / Error & ExitCode Registry"]

    Comp --> Stages
    Comp --> Adap
    Adap --> Contracts
    Adap --> Domain
    Stages --> Contracts
    Stages --> Domain
    Domain --> Contracts
```

各层依赖规则由 `tests/architecture.test.ts`（架构适应度函数）在每次 `pnpm test` 与 `ci.yml` 中静态强制断言：

| 层级 | 允许 import 范围 | 强制禁止项（CI 静态阻断） |
|---|---|---|
| **`src/contracts/`** | 仅自身目录与 `zod` | 禁止 import `domain/`、`stages/`、`adapters/`、`composition/` 及任何 `node:*` I/O 模块或外部网络/解析库 |
| **`src/domain/`** | `contracts/` 与 `json5`、`node:crypto`（仅纯哈希）、`node:path/posix` | 禁止 import `node:fs`、`node:child_process`、`undici`、`worker_threads`、`adapters/`、`@gkd-kit/selector` |
| **`src/stages/`** | `contracts/`、`domain/` 与同阶段内部纯子模块 | 禁止跨阶段直接 import 另一阶段实现；禁止 import `adapters/`、`node:fs`、`undici`、`@gkd-kit/selector`、`fflate`、`worker_threads` |
| **`src/adapters/`** | `contracts/`、`domain/` 及各自负责的单一外部依赖 | 禁止反向 import `stages/` 或 `composition/`；全局代码库静态禁止出现 `unzipSync`、`eval(`、`new Function` |
| **`src/composition/`** | `contracts/`、`domain/`、`stages/`、`adapters/`、`commander` | 不得包含核心业务规则与静态安全判别逻辑，仅做参数解析、依赖装配与进程退出码映射 |

### 2.2 目标仓库目录规划

> 说明：以下源码与工作流路径自 `feat/00-spikes-and-contracts` 起分阶段落盘，当前规划阶段不提前生成空源码文件；模板配置区仅提供 `.example.json` 样板与 `.gitkeep` 占位。

```text
.
├── .github/
│   └── workflows/
│       ├── ci.yml                     # 轨道 A：研发质量门禁 CI（路径过滤 + 模板中立守卫）
│       └── pipeline.yml               # 轨道 B：Fork 用户个人分发 CD（双 Job + 模板防自燃）
├── .gitattributes                     # 强制文本统一 LF（.ps1 如存在按 CRLF），消除跨平台哈希漂移
├── .gitignore                         # 忽略 node_modules/、build/、.cache/、.audit/
├── biome.json                         # Biome Lint + 格式化统一配置
├── lefthook.yml                       # 可选本地 pre-commit（biome check + tsc --noEmit）
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── vitest.config.ts                   # 划分 unit / contracts / adapters(build态) / e2e 项目
├── README.md                          # 普通用户 5 步 Fork 上手、Private 仓指南与 Open Spec v1
├── config/
│   ├── sources.example.json           # self.repo 默认留空 "" 的中立样板
│   ├── audit-policy.example.json      # 含 AOSP/ROM 基线占位与空 sensitivePackages
│   ├── audit-decisions.example.json
│   └── subscribe.example.json         # 默认 allowlist: []
├── custom/
│   ├── apps/.gitkeep
│   └── global/.gitkeep
├── src/
│   ├── contracts/                     # 【第 1 层】纯契约（仅依赖 zod）
│   │   ├── primitives.ts              # Branded Types: RuleFingerprint, Sha256Hex, SourceId, AppId, SlotKey, SanitizedText, SafeRelPath
│   │   ├── errors.ts                  # 全量 ErrorCode 字典、IsolatedError / FatalError 与 ExitCode 契约
│   │   ├── paths.ts                   # 三阶段权威运行态物理路径纯计算器（接收 workspaceRoot）
│   │   ├── schemas/                   # 单一真相源 Zod Schema（按信任域配置 .strict / 向前兼容）
│   │   │   ├── config.ts              # DiscoverConfig / AuditPolicyConfig / AuditDecisionsConfig / SubscribeConfig
│   │   │   ├── discover.ts            # VerifiedSourcesOutput / CandidatesReport / DiscoverState / FingerprintIndex
│   │   │   ├── audit.ts               # AuditPoolOutput / PendingReviewOutput / AuditLedger / AdvisoryCache
│   │   │   ├── aggregate.ts           # FeedMetaV1 / PoolCatalogOutput
│   │   │   └── index.ts
│   │   └── ports/                     # ISP 最小权限窄端口接口
│   │       ├── common.ts              # ClockPort, EntropyPort, EnvPort, LoggerPort, InteractivePromptPort
│   │       ├── discover.ts            # SsrfHttpPort, GitHubApiPort, DiscoverStateStorePort, BlobStorePort, SeedSourceAdapter
│   │       ├── audit.ts               # SelectorParserPort, SelectorMatcherPort, ReadonlyBlobStorePort, SnapshotVerifierPort, AiSuggestPluginPort, AuditLedgerStorePort, IssueNotifierPort
│   │       └── aggregate.ts           # GitIdentityPort, ReadonlyAuditPoolPort, CustomRuleStorePort, CustomSelectorGuardPort, DistPublishStorePort
│   ├── domain/                        # 【第 2 层】跨阶段纯领域内核（零 I/O）
│   │   ├── json5-safe.ts              # SafeJson5（限深 32 + 清理原型污染键）
│   │   ├── rule-normalizer.ts         # 规则简写展开、组级继承（含 swipeArg、省略 undefined）与三级指纹计算
│   │   ├── identity.ts                # NodeIdentityResolver 纯决策逻辑（依赖 EnvPort + GitIdentityPort）
│   │   ├── markdown-sanitize.ts       # 全字段反注入清洗器（唯一产出 Branded SanitizedText）
│   │   └── selector-ast.ts            # 本项目自有稳定 DomainSelectorAst + HR-01/02/08/10 共享静态判别器
│   ├── stages/                        # 【第 3 层】三阶段用例编排（零直接 I/O）
│   │   ├── discover/                  # 仅接收 DiscoverDeps
│   │   │   ├── sources/               # pinned / seeds（markdown_links, json_seed）/ discover 三通道 + 跨轮续活池
│   │   │   ├── locate/                # Level 0..4 静态定位与 304 归档感知
│   │   │   ├── verify/                # 四维验活、联邦防环与边际增益 Top N
│   │   │   └── run-discover.ts
│   │   ├── audit/                     # 仅接收 AuditDeps（无 GitHubApiPort，无上游下载权限）
│   │   │   ├── static/                # HR-01..10 / MR-01..08 评估、|| 析取拆分、切片拼合与词根分词
│   │   │   ├── dep-graph/             # 同组 preKeys / actionCdKey / actionMaximumKey 不动点传播
│   │   │   ├── ledger/                # 三层缓存键隔离、两步防撞槽位 Diff 与 90/30 天 GC
│   │   │   ├── review/                # 跨源归并 pending-review、分片 review-pack 与 import-decisions
│   │   │   └── run-audit.ts
│   │   └── aggregate/                 # 仅接收 AggregateDeps（编译期零网络端口，100% 离线）
│   │       ├── custom/                # custom/apps 与 custom/global 校验与逻辑或合并
│   │       ├── overrides/             # ruleOverrides 双向级联不动点
│   │       ├── compile/               # 原子簇归组、前置裁剪、全序去重、31 位 groupKey/ruleKey 重排、全局敏感隔离
│   │       ├── publish/               # 20 MiB 上限、Git 基线防空刷版本机、feed.meta.json、pool-catalog 与去时间戳报告
│   │       └── run-aggregate.ts
│   ├── adapters/                      # 【第 4 层】基础设施实现与第三方库防腐层（ACL）
│   │   ├── gkd-selector/              # 唯一封装 @gkd-kit/selector + Kotlin 正则方言预处理 + redos-detector
│   │   ├── http/                      # UndiciSsrfHttpAdapter（undici.request + net.isIP + connect.lookup + 防 gzip 炸弹）
│   │   ├── github/                    # GitHubRestAdapter（仅对 api.github.com 注入 GITHUB_TOKEN + 304 限流治理）
│   │   ├── storage/                   # AtomicFs（.tmp-<pid>-<rand> + rename）与各领域 StorePort 磁盘实现
│   │   ├── archive/                   # FflateStreamUnzipAdapter（仅流式 Unzip，限 20 MiB 与 100:1 压缩比）
│   │   ├── worker/                    # WorkerThreadMatcherAdapter + snapshot-matcher-worker.ts（仅面向 build/ 运行）
│   │   ├── ai/                        # OpenAiCompatibleSuggestAdapter（redirect: "manual" + Nonce + 后置证据自检）
│   │   ├── git/                       # ReadonlyGitCliAdapter（只读 git remote / rev-parse）
│   │   ├── github-issue/              # 可选待审汇总 Issue 适配器（实现 IssueNotifierPort）
│   │   ├── prompt/                    # InquirerPromptAdapter（TTY 检测 + 非 TTY Fail-Fast）
│   │   └── system/                    # SystemClockAdapter, CryptoEntropyAdapter, ProcessEnvAdapter, ConsoleLoggerAdapter
│   └── composition/                   # 【第 5 层】组合根与 CLI 入口
│       ├── container.ts               # 按配置与运行模式装配三阶段窄依赖（离线模式不实例化网络适配器）
│       └── cli/                       # commander 子命令（discover/audit/subscribe/aggregate/run/init/print-policy-hash）
└── tests/
    ├── architecture.test.ts           # 架构适应度函数：校验五层依赖方向与高危调用禁令
    ├── spike/                         # 分支 0 的 7 项外部库真实行为探针（仅手动/专项回归，CI 主流程走离线夹具）
    ├── contracts/                     # Zod Schema 边界测试、Port Contract Tests 与跨阶段 Golden Handoff（含 TC-17）
    ├── fixtures/                      # 全中立测试夹具（畸形 JSON5、ReDoS、Kotlin 正则、ZipBomb、gzip 炸弹、注入样本等）
    ├── domain/
    ├── adapters/                      # 真实适配器测试（含编译态 Worker 500ms 强杀与本地回环 Mock HTTP 测试）
    ├── discover/                      # Step 1 TC-01 ~ TC-15
    ├── audit/                         # Step 2 TC-01 ~ TC-17
    ├── aggregate/                     # Step 3 TC-01 ~ TC-18
    └── e2e/                           # Walking Skeleton -> 全链路离线端到端回归
```

### 2.3 三阶段逻辑共享底座到五层模块的精确映射

完全承接 [03_aggregate-distribute 第 10 节](../stages/03_aggregate-distribute/output/design.md#L862-L868) 规定的 5 个共享底座，按“契约 / 纯领域 / 基础设施适配”拆清归属，消除耦合：

| 设计文档逻辑底座 | 五层物理落位 | 消费阶段 | 核心不变式 |
|---|---|---|---|
| **`NodeIdentityResolver`** | `contracts/ports/aggregate.ts`（`GitIdentityPort`） + `domain/identity.ts` + `adapters/git/` | Step 1、Step 3 | `config/sources.json.self`（非占位符）-> `GITHUB_REPOSITORY`/`GITHUB_REF_NAME` -> 只读 `GitIdentityPort` -> `"local/gkd-feed"`；模板 `self.repo` 默认留空 `""`。 |
| **`RuleNormalizer & Fingerprinter`** | `domain/json5-safe.ts` + `domain/rule-normalizer.ts` | 全三阶段 | 限深 `32` + 清理原型污染键；纳入 `swipeArg`、短写 `activityIds` 补全；**严格维持省略 `undefined` `action`**（`effectiveAction` 仅作衍生只读字段），保障三阶段指纹逐比特一致。 |
| **`SsrfSafeHttpClient`** | `contracts/ports/discover.ts`（`SsrfHttpPort`） + `adapters/http/` | Step 1、Step 2（仅 `verifySnapshots` 开启时） | `https:` + `:443` + 无 `userinfo` + `net.isIP()` 裸 IP 前置拦截 + `undici.request` `connect.lookup`（兼容 `options.all === true`）+ `redirect: "manual"`（<= 3 跳复检）+ 三段超时 + 流式解压后字节上限拦截。 |
| **`SelectorStaticGuard`** | `contracts/ports/audit.ts`（`SelectorParserPort`） + `domain/selector-ast.ts` + `adapters/gkd-selector/` | Step 2、Step 3（`custom/`） | 防腐层将 `@gkd-kit/selector` 内部结构映射为自有 `DomainSelectorAst`，经转义/`NFKC`/零宽剥离反混淆与正则方言预处理后执行 `redos-detector`，统一实现 `HR-01`/`HR-02`/`HR-08`/`HR-10`。 |
| **`AtomicFs & MarkdownSanitizer`** | `domain/markdown-sanitize.ts` + `adapters/storage/` | 全三阶段 + CLI | 清洗器输出 Branded `SanitizedText`；所有持久写盘经 `AtomicFs` 写 `.tmp-<pid>-<rand>` 刷新后 `rename` 原子替换；领域逻辑通过高内聚 StorePort 访问磁盘。 |

---

## 3. 契约先行与依赖注入详细工程规范

### 3.1 单一真相源（SSOT）与 `zod` 信任域分治

所有配置、跨阶段产物与外部响应均在 `src/contracts/schemas/` 以 `zod` 定义，TypeScript 类型一律由 `z.infer<typeof Schema>` 导出。按数据来源信任度强制分治：

| 信任域 | 涉及对象 | `zod` 校验策略 | 工程意图 |
|---|---|---|---|
| **用户声明式配置** | `config/sources.json`、`config/audit-policy.json`、`config/audit-decisions.json`、`config/subscribe.json` | 强制 **`.strict()`** + **`.superRefine()`** 跨字段语义校验 | 拼错配置字段（如把 `allowlist` 写成 `allowList`）立即 Fail-Closed 报错，防止静默退回默认值触发冷启动或安全降级；同时在入口拦截互斥配置（如 `replaceUpstream` 与 `exclusiveSource` 并存、`quotaRatio` 之和超 `1`、`overrideHardReject` 缺 `ackReason`）。 |
| **跨阶段内部产物** | `verified-sources.json`、`audit-pool.json`、`discover-state.json`、`audit-ledger.json`、`pool-catalog.json` | 外层信封带 `schemaVersion: z.literal(1)` 全量校验；对可能达 `20 MiB`、万级条目的规则数组采用**信封全量校验 + 规则体单遍轻量校验** | 兼顾边界 Fail-Closed（如 Step 3 逐条断言 `auditProof.finalVerdict === "PASS"`）与内存性能，避免对数万条规则做“先 `zod` 深拷贝、再展平拷贝”的双倍堆分配。 |
| **远端不可信输入** | `feed.meta.json`、远端 `gkd.json5` | 允许非关键扩展字段以保持 Open Spec 向前兼容；核心安全字段用 **`.superRefine()`** 强约束 | `feed.meta.json` 必须满足 `kind === "original" => hop === 0`、`kind === "aggregator" => SafeInt >= 1` 与 `artifactPath` 防穿越；任何违规立即 `ERR_INVALID_FEED_META` 中止不回退。 |
| **AI 插件输出** | `AiAdvisoryItem[]` | 强制 **`.strict()`** + 后置证据一致性校验 | 禁止模型附带额外字段或伪造指纹；任意字段非法或缺失对触发 `MR-xx` 的解释即刻 Fail-Closed 降级 `UNSURE`。 |

### 3.2 领域原语 Branded Types（防参数串用与防注入编译期门禁）

在 `src/contracts/primitives.ts` 中通过 `zod` `.transform(...).brand<"...">()` 定义不可互换的强类型原语，在边界完成规范化并赋予静态类型证明：

- `RuleFingerprint` / `Sha256Hex`：严格区分 64 位规则语义指纹与文件/URL SHA-256，防止传参互换；
- `SourceId`：保证已小写规范化并带 `gh:` 或 `url:` 前缀；
- `AppId`：保证符合 Android 包名正则；
- `SlotKey`：严格区分显式 `::key:<n>` 与省略 `::idx:<n>` 防撞槽位键；
- `SafeRelPath`：已拦截前导 `/`、`\`、`..` 及百分号编码穿越的干净相对路径；
- `SanitizedText`：仅允许由 `domain/markdown-sanitize.ts` 构造，`.audit/review-pack[-NN].md` 与 `dist/audit-report.md` 渲染函数仅接收 `SanitizedText`，在编译期杜绝漏清洗第三方字段。

### 3.3 集中式错误码与退出码契约（`src/contracts/errors.ts`）

将三份 `design.md` 约定的全部 30+ 错误码收口为集中式只读注册表，杜绝散落硬编码字符串与误捕获：

- **两类领域异常基类**：
  - `IsolatedError`（单源/单规则可隔离异常，如 `ERR_SSRF_BLOCKED`、`ERR_INVALID_FEED_META`、`ERR_ZERO_RULES`、`ERR_BLOB_INTEGRITY_MISMATCH`、`HR-01..HR-10`）：由所在阶段边界精确捕获并写入报告/候选清单，继续处理其余健康源或独立规则；
  - `FatalError`（全局不可继续或触发熔断，如损坏的 `config/audit-decisions.json` / `config/subscribe.json`、非法 `audit-pool.json`、`custom/` 防崩溃失败、`ERR_OUTPUT_SIZE_LIMIT`、三道零结果熔断）：立即 Fail-Closed 向上冒泡终止进程，**严禁覆写磁盘旧产物**。
- **确定性进程退出码契约（`ExitCode`）**：
  - `0`：正常完成（含 0 规则首次冷启动）；
  - `1`：用户输入配置、CLI 参数或跨阶段输入契约校验失败；
  - `2`：触发安全红线或三道熔断保护（零活源熔断、零 `PASS` 熔断、线上零规则突变熔断、输出超 `20 MiB`、`custom/` 硬防线失败）；
  - `3`：不可恢复的环境/系统故障（磁盘 I/O 失败、缺失运行态构建产物等）。

### 3.4 依赖注入：ISP 窄端口矩阵与单一组合根

废除大而全的单一 `RuntimePorts`，每个阶段只声明自己所需的最小端口集合，由 `src/composition/container.ts` 作为唯一组合根完成装配：

| 阶段 / 入口 | 注入窄依赖接口 | 包含端口 | 编译期强制安全保证 |
|---|---|---|---|
| **Step 1 (`discover`)** | `DiscoverDeps` | `clock`、`logger`、`env`、`gitIdentity`、`ssrfHttp`、`githubApi`、`stateStore`、`blobStore` | `GITHUB_TOKEN` 被封锁在 `GitHubApiPort` 内部，无法泄漏至 `SsrfHttpPort` 第三方请求或落盘产物。 |
| **Step 2 (`audit`)** | `AuditDeps` | `clock`、`entropy`、`logger`、`selectorParser`、`blobReader`（只读且强验 SHA-256）、`ledgerStore`、可选 `snapshotVerifier?`、可选 `aiSuggestPlugins?`、可选 `issueNotifier?` | **无 `GitHubApiPort`、无泛用下载端口**，编译期锁死防 TOCTOU；默认离线模式下组合根不实例化网络适配器（直接传 `undefined`）；`entropy` 注入使随机 Nonce 单测 100% 确定性。 |
| **Step 3 (`aggregate`)** | `AggregateDeps` | `clock`、`logger`、`env`、`gitIdentity`、`poolReader`、`customRuleStore`、`selectorGuard`（仅 `HR-01/02/08/10`）、`distStore` | **零网络端口**，Step 3 100% 离线成为编译期硬约束；无审批放行接口，单向只读消费纯 `PASS` 池。 |
| **交互 CLI** | `CliDeps` | 三阶段入口 + `prompt`（`InteractivePromptPort`） + 对应 Store | `audit review`、`audit import-decisions`（拒导特权字段）与 `subscribe select` 全流程可离线自动化测试。 |

**存储端口粒度取舍**：
- 业务用例层注入高内聚的领域 Store 端口（`BlobStorePort`、`DiscoverStateStorePort`、`AuditLedgerStorePort`、`DistPublishStorePort`），而非底层通用 `FsPort`（`readFile`/`rename`）；
- 理由：业务单测用 20 行内存 `Map` 假 Store 即可覆盖全部状态机与 GC 逻辑，零文件系统模拟成本；真实的 `AtomicFs` 与磁盘 Store 适配器则在 `tests/adapters/` 中使用真实 `os.tmpdir()` 跑完跨平台原子替换测试。

### 3.5 双层契约测试、编译态 Worker 与跨平台一致性

1. **端口契约测试（Port Contract Tests，消除 Mock Drift）**：在 `tests/contracts/ports/` 为 `SsrfHttpPort`、`SelectorParserPort`、`SelectorMatcherPort`、`SnapshotArchivePort`、`BlobStorePort` 编写抽象测试套件 `runXxxPortContractTests(factory)`，同时驱动内存 Fake 与真实 Adapter（针对本地回环 Mock Server / 受控夹具），确保测试替身与真实实现语义严格一致。
2. **跨阶段 Golden Handoff 测试**：在 `tests/contracts/handoff.test.ts` 验证 Step 1 产出直接通过 Step 2 入参 Schema、Step 2 产出直接通过 Step 3 入参 Schema、Step 3 产出反向通过 Step 1 的 `FeedMetaV1` 与 `RawSubscription` 校验，并固化三阶段指纹逐比特一致性测试（`TC-17`）。
3. **彻底消除 `worker_threads` 双态加载 Hack**：
   - 业务单测通过 `SelectorMatcherPort` 注入同进程同步匹配器（毫秒级执行、零线程句柄泄漏）；
   - `WorkerThreadMatcherAdapter` 仅指向 `tsc` 编译后的标准 `.js` Worker（`build/adapters/worker/snapshot-matcher-worker.js`），其 500ms 强杀用例（`TC-13 C`）归入 `pnpm build` 之后的 `test:adapters` 在编译态实测，绝不在源码里写 `.ts`/`.js` 后缀猜测或动态注入 `tsx` loader。
4. **跨平台确定性约束**：`.gitattributes` 强制文本 LF；所有规范化键（`sourceId`、`artifactPath`、`cachedBlobPath`、`slotKey`）一律使用 `node:path/posix` 正斜杠。

---

## 4. 6 阶段实施路线与契约解锁并行策略

### 4.1 串行契约冻结 + 契约解锁并行规则

1. **基线冻结标签**：启动编码前在设计定稿提交打标 `git tag design-v1`。
2. **Branch 0 与 Branch 1 严格串行**：在 `src/contracts/`、`src/domain/` 与 Walking Skeleton 稳定合回 `main` 前，严禁多分支并行修改契约，避免接口高频返工。
3. **Branch 2 / 3 / 4 解锁并行能力**：一旦 Branch 1 合入 `main`（打标 `v0.1.0-alpha`），三个阶段仅依赖已冻结的 `src/contracts/` 与 `src/domain/`，**既可按单人串行短分支推进，也可在独立隔离工作区（或 Swarm 多 Worker）下安全并行开发三个阶段与各自适配器**，最后汇合于 Walking Skeleton E2E 逐段替换 Stub。
4. **提交与版本里程碑**：采用 Conventional Commits；标签节奏为 `design-v1` -> `v0.1.0-alpha`（契约 + 领域 + 走路骨架 E2E 绿灯）-> `v0.2.0`（三阶段全量单测 + 真实适配器 + 无 Stub E2E 全绿）-> `v1.0.0`（真实 Fork 仓库 1–2 周 Dogfooding 稳定）。

```mermaid
flowchart LR
    Tag0["design-v1"] --> B0["Branch 0: feat/00-spikes-and-contracts (工程骨架 + ci.yml + 7项Spike + contracts/ + 架构守护)"]
    B0 --> B1["Branch 1: feat/01-domain-and-skeleton (domain/纯内核 + storage/ + Walking Skeleton E2E, v0.1.0-alpha)"]
    B1 --> B2["Branch 2: feat/02-discover (Step 1 + http/github, TC-01..15)"]
    B1 --> B3["Branch 3: feat/03-audit (Step 2 + selector/archive/worker/ai, TC-01..17)"]
    B1 --> B4["Branch 4: feat/04-aggregate (Step 3 + git/prompt CLI, TC-01..18)"]
    B2 --> B5["Branch 5: feat/05-cd-and-dogfooding (无Stub全链路E2E + pipeline.yml + README, v0.2.0 -> v1.0.0)"]
    B3 --> B5
    B4 --> B5
```

### 4.2 六个实施阶段详细拆分与 7 项 Spike 清单

#### Branch 0：`feat/00-spikes-and-contracts`（工程骨架 + 7 项真实依赖探针 + 纯契约层）

- **交付物**：
  - 工程配置：`package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`vitest.config.ts`、`biome.json`、`.gitignore`、`.gitattributes`、`lefthook.yml`（可选）、`config/*.example.json`、`custom/{apps,global}/.gitkeep`；
  - 研发门禁 `.github/workflows/ci.yml`；
  - 完整 `src/contracts/`（`primitives.ts`、`errors.ts`、`paths.ts`、`schemas/*`、`ports/*`）与 `tests/architecture.test.ts`、`tests/contracts/schemas.test.ts`。
- **必须通过的 7 项真实依赖冒烟探针（`tests/spike/`）**：
  1. **`@gkd-kit/api` 导出探针**：确认其为纯 TS 类型包还是含运行时符号，固定 `contracts/schemas/` 不依赖不存在的运行时导出；
  2. **`@gkd-kit/selector` AST 结构探针**：实测 `Selector.parse()` 提取属性名、操作符（`=`/`!=`/`~=`/`^=`/`$=`/`*=`）、`||`/`&&`、`@`、`<<n`/`<-n` 及方法属性（如 `.get(...)`）的准确内部结构，定稿 `DomainSelectorAst` 映射边界；
  3. **`undici.request()` SSRF 与防压缩炸弹探针**：在 Node 20 与 Node 22 下实测自定义 `Agent({ connect: { lookup } })`（兼容 `options?.all === true`）结合 `net.isIP()` 对 DNS Rebinding、裸 IP、十进制 IP、`[::ffff:127.0.0.1]` 的拦截；同时验证 `Accept-Encoding: identity` 或流式解压限流对 HTTP `gzip` 压缩炸弹的拦截；
  4. **`redos-detector` 校准探针**：实测合法复杂社区广告正则的误报率，并验证 `(a+)+b`、`(a|a)+` 等病态正则在毫秒级被准确拦截；
  5. **`fflate.Unzip` 流式解包探针**：对构造的 150:1 Zip Bomb 夹具验证流式分块累计解压字节与压缩比超限瞬间中止释放内存，无 OOM；
  6. **编译态 `worker_threads` 强杀探针**：对 `tsc` 编译后的纯 JS Worker 验证慢匹配超 `500 ms` 时主线程调用 `worker.terminate()` 在 Linux 与 Windows 上均可干净退出无句柄残留；
  7. **GKD/Kotlin 正则方言兼容探针（新增高优）**：实测含 `(?i)`、`(?s)`、`(?m)` 等 JVM/Kotlin 内联标志的 `~=` 选择器在 `@gkd-kit/selector` 与 `redos-detector` 中的真实行为；若 `redos-detector` 因非标准 ECMAScript 标志报语法错误，立即在 `adapters/gkd-selector/` 设计安全方言预处理策略并补记增量 ADR，杜绝大规模误杀合法规则。
- **出口门禁**：7 项探针全过（有假设偏差先在同一分支修订对应 `design.md` 增量 ADR 与 `contracts/`）；`pnpm run verify` 全绿；合并 `main`。

#### Branch 1：`feat/01-domain-and-skeleton`（纯领域内核 + 原子存储 + Walking Skeleton E2E）

- **交付物**：
  - 完整 `src/domain/`（`json5-safe.ts`、`rule-normalizer.ts`、`identity.ts`、`markdown-sanitize.ts`、`selector-ast.ts`）；
  - `src/adapters/storage/`（`AtomicFs` 与领域 Store 实现）与 `src/adapters/system/`；
  - `src/composition/container.ts`、最小 `src/composition/cli/` 及三阶段极薄 Stub，跑通一条最小离线夹具的 `discover -> audit -> aggregate -> dist/gkd.json5 + feed.meta.json` 完整管道；
  - `tests/contracts/handoff.test.ts`（固化三阶段指纹逐比特一致 **`TC-17`** 与跨阶段 Golden Handoff 校验）。
- **出口门禁**：纯领域单测、磁盘存储适配测试、架构测试与 Walking Skeleton E2E 全绿；合并 `main` 并打标 `v0.1.0-alpha`。

#### Branch 2：`feat/02-discover`（公开订阅源发现与验活）

- **交付物**：`src/stages/discover/`、`src/adapters/http/`、`src/adapters/github/`、对应 `Port Contract Tests`，替换 Walking Skeleton 中的 Step 1 Stub。
- **关键落实点**：源标 `DEAD` 同步清空 `lastCachedBlobPath`/`lastFingerprintIndexPath` 触发孤儿 GC；重定向逐跳复用 `net.isIP()` + 黑名单校验；`hasFeedMeta: true` 缓存源带 `If-None-Match` 复检 `feed.meta.json`；`GITHUB_TOKEN` 严格隔离于 `GitHubRestAdapter`。
- **出口门禁**：跑绿 [01_discover/output/design.md](../stages/01_discover/output/design.md) 全部 **`TC-01` ~ `TC-15`** + 端口契约测试 + 更新后的 E2E。

#### Branch 3：`feat/03-audit`（确定性静态筛查、账本与人工终审闭环）

- **交付物**：`src/stages/audit/`、`src/adapters/gkd-selector/`、`src/adapters/archive/`、`src/adapters/worker/`、`src/adapters/ai/`、`src/adapters/github-issue/`，替换 Step 2 Stub。
- **关键落实点**：只读 `ReadonlyBlobStorePort` 强验 SHA-256；单规则纯语义与组级 `HR-10`/源级 `MR-08` 三层缓存键隔离；两步防撞槽位 Diff；同组 `preKeys`/`actionCdKey`/`actionMaximumKey` 不动点传播；`SanitizedText` 全字段清洗与防自动导入特权字段；`redirect: "manual"` 防 AI Key 泄露。
- **出口门禁**：跑绿 [02_audit/output/design.md](../stages/02_audit/output/design.md) 全部 **`TC-01` ~ `TC-17`**（含 `pnpm build` 后的编译态 Worker 500ms 强杀测试）+ 端口契约测试 + 更新后的 E2E。

#### Branch 4：`feat/04-aggregate`（按 App 聚合、开放规范与个人分发核心）

- **交付物**：`src/stages/aggregate/`、`src/adapters/git/`、`src/adapters/prompt/`、完整 `subscribe` / `init` / `print-policy-hash` CLI 子命令，替换 Step 3 Stub。
- **关键落实点**：编译期零网络端口；原组先 `ruleOverrides.drop` 双向不动点 -> 无向原子依赖簇 -> 唯一 `e:1`/`e:0` 子组 -> 前置分类/休眠裁剪 -> 全序去重 -> 31 位 `groupKey` + 紧凑 `ruleKey` 重排 -> 严格全等非空属性提升；第三方全局敏感包注入且尊重 `HR-04` 人类特批；`20 MiB` 上限；Git 基线防空刷版本机与去时间戳零覆写报告；`feed.meta.json` 精确推导与遗留清理。
- **出口门禁**：跑绿 [03_aggregate-distribute/output/design.md](../stages/03_aggregate-distribute/output/design.md) 全部 **`TC-01` ~ `TC-18`** + 无 Stub 全链路离线 E2E 全绿（打标 `v0.2.0`）。

#### Branch 5：`feat/05-cd-and-dogfooding`（分发工作流、文档收口与真仓狗粮验证）

- **交付物**：
  - `.github/workflows/pipeline.yml`（双 Job 规格见第 5.2 节）与模板默认安全配置样板 `config/*.example.json`；
  - 强化 `tests/e2e/`：补全“无实质变化重跑零覆写、去时间戳报告零变动”及“网页 AI JSON -> `audit import-decisions` -> 重跑入池”完整闭环；
  - 面向用户的 `README.md`（Public 仓 5 步开箱、Private 仓离线/私有托管通道、Pages 引导与 Open Spec v1 摘要）。
- **出口门禁**：全量验证通过后，建立真实个人 Fork 仓库进行 **1–2 周 Dogfooding**（验证真实活源抓取、滚动缓存命中、零空提交与手机 GKD 真机订阅更新），稳定后发布 `v1.0.0`。

---

## 5. 双轨 CI/CD 架构设计（研发 CI vs Fork 用户分发 CD）

模板仓库同时服务于“引擎持续迭代”和“Fork 用户每日个人分发”，必须双轨严格隔离且互相零误伤：

| 维度 | 轨道 A：研发质量门禁 CI（`ci.yml`） | 轨道 B：用户生产分发 CD（`pipeline.yml`） |
|---|---|---|
| **目标受众** | 模板仓库维护者与代码贡献者 | Fork 仓库后的每一位普通个人用户 |
| **触发条件** | `push`（限定引擎源码/工具路径）、`pull_request` | `schedule`（错峰 Cron）、`workflow_dispatch`、`push`（仅 `config/**`、`custom/**`） |
| **Token 权限** | 最小只读：`contents: read` | `build`：默认仅 `contents: write`（`issues: write` 按需开启）；`deploy_pages`：`contents: read`, `pages: write`, `id-token: write` |
| **并发策略** | `cancel-in-progress: true` | `cancel-in-progress: false`（禁止打断进行中的状态与提交） |
| **双边互防机制** | 路径过滤避免 Fork 用户改配置触发研发矩阵；模板中立守卫仅在 `is_template == true` 激活 | 顶层条件 `github.event.repository.is_template == false` 阻断模板仓启动定时 Runner；缺活跃 `config/subscribe.json` 时安全跳过 |

### 5.1 轨道 A：研发质量门禁（`.github/workflows/ci.yml`）

1. **安全与路径防误伤基线**：
   - 严禁 `pull_request_target`；全局 `permissions: { contents: read }`；
   - `push` 触发强制配置 `paths: ['src/**', 'tests/**', 'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'biome.json', 'vitest.config.ts', '.github/workflows/ci.yml']`，普通 Fork 用户仅修改 `config/**`、`custom/**` 或产生 `dist/` 时绝不触发开发测试矩阵。
2. **Job 拆分**：
   - **主检查 Job（`ubuntu-latest`，`node-version: [20, 22]`）**：
     1. `pnpm/action-setup` + `actions/setup-node`（`cache: "pnpm"`）+ `pnpm install --frozen-lockfile`；
     2. `pnpm run verify`（串联 `biome check .` -> `tsc --noEmit` -> `pnpm build` -> 架构/契约/单测/覆盖率 -> 编译态适配器测试 -> 离线 E2E，全程零外网、零 Python 依赖）；
     3. **模板中立性守卫（`if: github.event.repository.is_template == true`）**：校验模板源仓库不得提交 `dist/gkd.json5`、`dist/gkd.version.json5`、`.cache/`、`.audit/` 或活跃 `config/*.json`（仅允许 `config/*.example.json`）。
   - **跨平台兼容性 Job（`windows-latest`，`node-version: 22`）**：运行 `pnpm build` 与 `pnpm test`（含编译态 `worker_threads` 强杀与 `AtomicFs` 真实磁盘测试），验证 Windows 路径与句柄行为不退化。
   - **文档链接校验 Job（`docs-check`，仅当 `.md` 或 `_tools/**` 变更时触发）**：运行 `python -I _tools/links.py` 断言 `0 broken`。
   - **依赖漏洞审计 Job（`security-audit`，`schedule` 与手动触发 / 非阻塞 PR 提示）**：运行 `pnpm audit --audit-level=high`，隔离 npm Advisory 接口偶发抖动对正常 PR 的影响。
3. **分支保护**：`main` 开启 Require status checks（主检查 Job + Windows 兼容性 Job）并禁止 force-push。

### 5.2 轨道 B：Fork 用户个人分发（`.github/workflows/pipeline.yml`）

严格对齐 [03_aggregate-distribute 第 8.2 节](../stages/03_aggregate-distribute/output/design.md#L770-L815) 的单文件双 Job 架构，并修复构建前置与缓存键漂移问题：

1. **模板仓防自燃守卫（零 Runner 浪费）**：
   - `build` Job 顶层设置 `if: ${{ github.event.repository.is_template == false }}`，模板源仓库直接跳过不拉起定时 Runner；
   - Job 内首步检查活跃配置文件 `config/subscribe.json` 是否存在，缺失（仅有 `.example.json` 样板）时输出新手初始化提示并正常退出（`0`），绝不往未初始化仓提交 `dist/`。
2. **Job 1：`build`（构建 -> 滚动缓存 -> 三阶段运行 -> 安全提交）**：
   - 触发器：`schedule`（非整点如 `17 3,15 * * *`）、`workflow_dispatch`（`force_bump`、`allow_empty_output`）、`push`（仅监听 `config/**` 与 `custom/**` 且 `github.actor != 'github-actions[bot]'`）；严禁 `pull_request_target`；
   - `concurrency: { group: "gkd-personal-feed-pipeline-${{ github.ref }}", cancel-in-progress: false }`；
   - 默认最小权限 `permissions: { contents: write }`（如需开启可选待审汇总 Issue，按注释指引补加 `issues: write`）；
   - **显式安装与编译前置步骤**（因为 `build/` 在 `.gitignore` 中，不提交 Git）：
     - `pnpm/action-setup` + `actions/setup-node`（`cache: "pnpm"`）+ `pnpm install --frozen-lockfile` + `pnpm build`；
   - **计算权威策略指纹并恢复滚动缓存**（与 [03_aggregate-distribute L785-L788](../stages/03_aggregate-distribute/output/design.md#L785-L788) 严格对齐）：
     - 前置步骤执行 `node build/cli/index.js print-policy-hash` 输出真实 `auditPolicyVersion`（天然纳入 `engineAuditVersion` 与默认/自定义 `config/audit-policy.json`，解决文件不存在或 `Sync Fork` 升级引擎后缓存键不刷新的隐患）至 `steps.policy.outputs.hash`；
     - 滚动缓存配置：
       ```yaml
       path: |
         .cache/discover
         .cache/audit
       key: gkd-cache-${{ steps.policy.outputs.hash }}-${{ github.run_id }}
       restore-keys: |
         gkd-cache-${{ steps.policy.outputs.hash }}-
       ```
   - 串联运行 `node build/cli/index.js run`（仅注入 `GITHUB_TOKEN` 与可选 `AUDIT_AI_API_KEY`）；
   - 上传 `.audit/pending-review.json`、`.audit/review-pack-*.md`、`.cache/aggregate/pool-catalog.json` 与 `dist/gkd.json5` 为 CI Artifact（保留 `7` 天）；
   - **安全暂存与正确提交推送顺序**（先 `commit` 再 `pull --rebase`，并兼容删旧 `feed.meta.json`）：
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
3. **Job 2：`deploy_pages`（条件执行，免 PAT 原子部署）**：
   - `needs: build`
   - `if: ${{ needs.build.outputs.should_deploy_pages == 'true' }}`
   - 显式补齐最小权限：`permissions: { contents: read, pages: write, id-token: write }`，声明 `environment: { name: github-pages, url: ${{ steps.deployment.outputs.page_url }} }`；
   - 将 `dist/` 与存在时的 `feed.meta.json` 打包至 `_site/`，调用 `actions/upload-pages-artifact` 与 `actions/deploy-pages`。

### 5.3 本地纯 Node 一键校验脚本

在 `package.json` 统一提供纯 Node.js 脚本（彻底解耦 Python 环境，确保 Windows 与 Linux 行为一致）：
- `pnpm run verify`：串联 `biome check .` -> `tsc --noEmit` -> `pnpm build` -> `vitest run`（覆盖 `architecture`、`contracts`、`domain`、`stages`、`adapters(build态)`、`e2e`）；
- `pnpm run verify:docs`（可选独立命令）：调用 `python -I _tools/links.py` 检查工作区文档相对链接；
- 可选 `lefthook.yml` 在 `pre-commit` 运行 `biome check --staged` 与 `tsc --noEmit`。

---

## 6. 风险矩阵与设计缺陷补救治理协议

### 6.1 已知高风险点与 Spike 缓解矩阵

| 风险编号 | 潜在技术风险 | 影响阶段 | 分支 0 探针与工程缓解措施 |
|---|---|---|---|
| **RISK-01** | `@gkd-kit/selector` 内部 AST 节点类名/字段名与设计预期有细节差异，或随上游小版本变动 | Step 2 / Step 3 | Branch 0 探针 2 实测全语法样本；通过 `adapters/gkd-selector/` 防腐层映射为自有 `DomainSelectorAst`，并在 `package.json` 精确锁版本。 |
| **RISK-02** | `undici` `connect.lookup` 在 Node `20`/`22` 受 Happy Eyeballs（`options.all === true`）与裸 IP 直连绕过影响 | Step 1 / Step 2 | 改用 `undici.request()` + 前置 `net.isIP()` + 兼容双回调签名，并在 Branch 0 探针 3 跨 Node 20/22 实测验证。 |
| **RISK-03** | GKD/Kotlin 正则内联标志（如 `(?i)`、`(?s)`）导致基于 ECMAScript 语法的 `redos-detector` 误报 `HR-02` 大面积误杀合法源 | Step 2 / Step 3 | Branch 0 探针 4 + 探针 7 专项实测；在 `adapters/gkd-selector/` 补齐安全方言预处理（剥离合法内联标志后再检 ReDoS）并记录增量 ADR。 |
| **RISK-04** | `fflate` 误调同步 `unzipSync` 导致恶意 Zip Bomb OOM | Step 2（`verifySnapshots`） | 仅封装流式 `Unzip` 适配器，`tests/architecture.test.ts` 全局静态禁止出现 `unzipSync`，Branch 0 探针 5 实测 150:1 Zip Bomb 瞬时截断。 |
| **RISK-05** | `worker_threads` 在 Vitest 源码态（`.ts`）与 Windows 下加载失败或依赖脆弱的 `tsx` loader Hack | Step 2 | 通过 `SelectorMatcherPort` 测试分层彻底消除双态 Hack：业务单测注入同进程同步匹配器，真实 `WorkerThreadMatcherAdapter` 仅指向 `build/` 编译态 `.js` 并在 `test:adapters` 跨双平台验证 500ms 强杀。 |
| **RISK-06** | `i.gkd.li` 公开快照真实跳转域名与返回格式（JSON vs ZIP）与预想存在差异 | Step 2（`verifySnapshots`） | 保持默认 `verifySnapshots: false` 纯离线；在 Branch 3/5 专项实测真实公开快照 URL（不进离线 CI），按需校准 `trustedDomains` 默认白名单。 |
| **RISK-07** | 恶意源返回 HTTP `Content-Encoding: gzip` 压缩炸弹绕过传输层字节统计撑爆内存 | Step 1 / Step 2 | `UndiciSsrfHttpAdapter` 默认发送 `Accept-Encoding: identity`（或对显式解压流按**解压后字节数**流式截断），Branch 0 探针 3 固化回归。 |
| **RISK-08** | 依赖注入引入 Fake 适配器后，Fake 行为与真实 Adapter 逐渐漂移（Mock Drift） | 全三阶段 | 为全部核心 I/O 与外部库 Port 编写共享 `Port Contract Tests`，强制 Fake 与真实 Adapter 通过同一套契约断言。 |

### 6.2 设计偏差与缺陷补救治理协议（5 步闭环）

1. **探针与走路骨架早证伪**：所有外部库不确定性在 Branch 0 暴露，所有跨阶段契约摩擦在 Branch 1 Walking Skeleton 暴露，绝不拖到项目尾声。
2. **变更先定级，杜绝代码文档两张皮**：
   - **局部实现缺陷**（局部边界条件、误报词典微调、提示文案优化）：在当前特性分支直接修复并补单测；
   - **契约、安全边界或共享架构变更**（`src/contracts/` 破坏性字段调整、正则方言预处理策略、白名单变更）：**先在同一分支更新对应 `design.md` 增量 ADR 与 Golden Contract Fixtures，再修改实现代码**。
3. **先红后绿回归固化**：每个漏洞修复先写可离线稳定复现的失败用例（先红），修复通过（变绿），并在架构测试或契约层锁死防退化。
4. **三道熔断 + Dogfooding 兜底**：依赖零活源熔断、零 `PASS` 熔断、线上零规则突变熔断与原子落盘，先以个人小范围 `allowlist` 试跑 1–2 周验证真实公网表现。
5. **经验沉淀进门禁**：同类工程缺陷直接转化为 `tests/architecture.test.ts` 或 `ci.yml` 自动规则，一次解决永久免疫。

---

## 7. 审阅检查门禁（Plan Review Checklist）

| 检查项 | 核对重点 | 核对状态 |
|---|---|---|
| **契约先行与单一真相源** | `src/contracts/` 零 I/O 依赖，Zod SSOT 按信任域分治（配置 `.strict()`、大文件单遍流式校验、远端向前兼容），补齐 Branded Types（含 `SanitizedText`）与集中式 Error/ExitCode 契约 | 已定稿 |
| **依赖注入与最小权限隔离** | 拆分 `DiscoverDeps` / `AuditDeps` / `AggregateDeps` 窄端口，补齐 `GitIdentityPort`/`EntropyPort`/`SelectorMatcherPort`/`InteractivePromptPort`/`IssueNotifierPort`，Step 3 编译期零网络，配 `tests/architecture.test.ts` 自动守护 | 已定稿 |
| **技术栈、防腐层与 7 项 Spike** | `@gkd-kit/selector` 精确锁版本并收口至 ACL；新增 Spike #7（GKD/Kotlin 正则方言兼容）与防 HTTP gzip 炸弹；通过测试分层根除 `worker_threads` 双态 Hack | 已定稿 |
| **6 阶段路线与契约解锁并行** | Branch 0（探针 + 契约）与 Branch 1（纯领域 + Walking Skeleton）串行冻结，Branch 2/3/4 契约解耦可串行或并行交付 | 已定稿 |
| **双轨 CI/CD 严谨无脱节** | `ci.yml` 含 `paths` 过滤、精确 `is_template` 守卫与纯 Node `verify`；`pipeline.yml` 补全 `pnpm build`、对齐 `print-policy-hash` 滚动缓存键、顶层 `is_template == false` 防空跑与最小权限双 Job `deploy_pages` | 已定稿 |
| **阶段边界、合规与链接卫生** | 仅产出规划文档未提前编写源码；全篇无 emoji、无商业 App 规则、无 `## Inputs` 误触发、全部相对链接有效 | 已定稿 |
