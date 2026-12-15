# 01_discover - 公开订阅源发现与验活详细设计

> 阶段契约：[CONTEXT.md](../CONTEXT.md)  
> 流水线总览：[流水线总览](../../../CONTEXT.md)  
> 上游基线：[vision-and-framing.md](../../../_shared/vision-and-framing.md)  
> 状态：已定稿（通过 `01_discover` `## Check` 门禁放行，暂不编写实现代码）

---

## 1. 文档定位、职责边界与架构决策记录（ADR）

### 1.1 单一职责与边界

`01_discover` 负责回答流水线入口的三个核心问题：**从哪里找到公开订阅源**、**如何安全定位其静态产物**、**如何验证其真实可用并与已有源去重**。

| 维度 | 本阶段职责（In Scope） | 明确非目标（Out of Scope） |
|---|---|---|
| 源发现 | 读取 `pinned`、`seeds` 清单、活跃续活池与 GitHub Search 自动发现候选仓 | 不做社区运营或人工维护中心化导航站 |
| 产物定位 | 按 4 级定位协议解析静态 `gkd.json5` / `.json` 与 `feed.meta.json` | 绝不 `git clone` 后执行 `pnpm`/`npm`/shell 构建脚本 |
| 验活与去重 | 四维验活、规则展平、语义指纹计算、同源镜像归组与防联邦套娃 | 不做 `@gkd-kit/selector` AST 安全审核与误触审查（属于 `02_audit`） |
| 产物交付 | 输出确定性本地快照 blob、外置指纹索引、`verified-sources.json`、`candidates.json` 与 `discover-state.json` | 不做多源按 `appId` 合并裁剪与个人分发发布（属于 `03_aggregate-distribute`） |

### 1.2 架构决策记录（ADR）

本阶段在进入详细设计前已对齐并拍板 4 项核心取舍：

| 编号 | 决策主题 | 最终结论 | 决策理由 |
|---|---|---|---|
| **ADR-01** | 新发现活源准入模式 | 支持 `auto` / `manual_approve` 双模式，默认 `auto` | 默认全自动按边际增益取 Top N 进入 `02_audit`（配合黑名单与配额兜底），保证零手工介入；保守用户可通过开关切到 `manual_approve` 先落入 `candidates.json` 待批。 |
| **ADR-02** | 废弃纯时间阈值判 `STALE` / `DEAD` | 将可用性状态 `LivenessStatus` 与变化信号 `ChangeSignal` 彻底解耦 | **关键修正**：App 广告形态未变化时，规则本就无需改动；长期稳定不改且合法可达的源属于稳定活源而非死源。因此不设 30/60/90 天淘汰阈值，`lastSubstantiveChangeAt` 仅用于增量排序加权，**绝不作为淘汰门槛**。 |
| **ADR-03** | 第三方联邦聚合节点（`kind: "aggregator"`）治理 | 允许发现与拉取 `hop <= 1` 的一跳聚合源，排在原生源之后，拒绝 `hop > maxAggregatorHop` 与纯转发节点 | 既保留去中心化联邦互助价值，又通过原生优先认领 + 全局指纹去重 + 允许 `hop = 1` 拒绝 `hop >= 2` 防止无限套娃和纯转发节点空转。 |
| **ADR-04** | 运行时与生态数据口径 | Node.js >= 20 LTS + TypeScript (ESM) + `undici` + `json5` 解析 + 对齐 `@gkd-kit/api` `RawSubscription` | 与下游 `02_audit`（依赖 `@gkd-kit/selector`）保持同栈；兼容真实生态中 `IArray<string \| RawRule>` 简写与组级属性继承，并通过 `undici` 自定义建连钩子根除 SSRF。 |

> 对 [vision-and-framing.md](../../../_shared/vision-and-framing.md) 的演进说明：原第 4 节 Step 1 第 3 维曾设想用天数阈值判定 `STALE`。按 **ADR-02**，本设计将该维度演进为“识别 `EMPTY_BUMP`（空刷版本号）与内容变化信号，但不以未更新天数淘汰合法可达源”。本演进结论已同步回写至 [vision-and-framing.md](../../../_shared/vision-and-framing.md)。

---

## 2. 安全红线与网络防护设计

本模块直接面对公网陌生仓库与第三方直链，实现时必须强制执行以下 6 条不可绕过的硬约束：

1. **零代码执行红线**
   - 仅使用 HTTPS `GET` 请求与 GitHub REST API 读取静态文本或 JSON 元数据。
   - 严禁调用子进程执行 `git clone` 后的任何包管理或构建命令（`pnpm`、`npm`、`yarn`、`bun`、`sh`、自定义脚本），严禁对远端内容执行 `eval`、`new Function` 或动态 `import()`。

2. **SSRF、URL 规范化与重定向防护（根除 DNS Rebinding）**
   - **URL 白名单强校验**：仅允许 `https:` 协议（拒绝 `http://`、`file://`、`data://`）；仅允许 `443` 端口（未显式指定端口或显式为 `:443`）；**拒绝含 `userinfo`（如 `https://user:pass@host`）的 URL**。
   - **裸 IP 字面量前置拦截（防 Node.js `net.connect` 跳过 `lookup`）**：由于当目标主机本身是 IP 字面量（如 `https://127.0.0.1/...`、`https://[::1]/...` 或十进制/八进制 IP 经 `new URL()` 归一化后的点分 IPv4）时，Node.js 底层检测到 `net.isIP(host) !== 0` 会**直接跳过 `connect.lookup`** 建连；因此在进入 `undici` 请求前，必须先剥离 `url.hostname` 外层 IPv6 方括号 `[]` 并执行 `net.isIP(host)` 检测。若 `net.isIP(host) !== 0`，直接对该 IP 执行下方全套禁止网段校验（命中即抛 `ERR_SSRF_BLOCKED`，同时支持配置策略默认或按需拒绝一切裸 IP 直连）；仅域名主机才进入 `connect.lookup`。
   - **解析与建连合一（防 `TTL=0` DNS Rebinding，兼容 Happy Eyeballs）**：严禁使用“先调 `node:dns/promises` 校验 IP、再裸调全局 `fetch()`”的两步走做法（全局 `fetch` 会触发第二次独立 DNS 解析）。必须使用 `undici` 自定义 `Agent`，在 `connect.lookup(hostname, options, cb)` 钩子内执行一次 DNS 解析并兼容 `options?.all === true`（返回 `{ address, family }[]` 数组）与单地址回调签名，校验返回的**全部** A/AAAA IP 地址；若任一 IP 命中非公网/保留段立即中止并记录 `ERR_SSRF_BLOCKED`，仅将校验通过的字面量 IP 直接交由底层 socket 建连。
   - **禁止网段全集**：
     - IPv4：`0.0.0.0/8`（当前网络）、`10.0.0.0/8`（私网）、`100.64.0.0/10`（CGNAT）、`127.0.0.0/8`（环回）、`169.254.0.0/16`（链路本地与云元数据）、`172.16.0.0/12`（私网）、`192.168.0.0/16`（私网）、`224.0.0.0/4`（组播）、`240.0.0.0/4`（保留与广播）。
     - IPv6：`::/128`（未指定）、`::1/128`（环回）、`::ffff:0:0/96`（IPv4 映射地址，必须解包出 IPv4 后按上方 IPv4 规则二次校验）、`64:ff9b::/96` 与 `64:ff9b:1::/48`（NAT64）、`fc00::/7`（ULA）、`fe80::/10`（链路本地）、`ff00::/8`（组播）。
   - **本地代理环境变量边界**：GitHub Actions 与标准运行环境默认**不启用** `HTTPS_PROXY`，强制直连走上述 `connect.lookup` 钩子；若用户本地显式配置可信 `HTTPS_PROXY` 进行出网调试，代理隧道自身端口放行，但对目标 URL 仍强制执行 `https:`/`:443`/无 `userinfo`/黑名单校验，并在启动日志提示代理模式下出网隔离由代理端负责。
   - **手动跳转与黑名单复检**：所有请求使用 `redirect: "manual"`，最多允许 `limits.maxRedirects`（默认 `3`）跳 `301/302/307/308`。每一跳 `Location` 必须重新执行协议、端口、`userinfo`、`blacklist.urlPrefixes`、反推 `blacklist.repos` 与 `connect.lookup` IP 校验。

3. **三段式超时、体积炸弹与并发控制**
   - 不信任 `Content-Length` 响应头，必须通过 `ReadableStream` 逐块累计实际接收字节数，超过上限立即调用 `AbortController.abort()` 断流。
   - **三段独立超时**（避免大文件误杀与慢速流拖死槽位）：
     - `ttfbTimeoutMs`（默认 `15_000 ms`）：TCP/TLS 建连到收到首个响应头/首字节的超时；
     - `idleTimeoutMs`（默认 `15_000 ms`）：流式读取期间相邻两个数据块（chunk）的最大静默间隔，防止每秒吐 1 字节的慢速流耗尽并发槽位；
     - `totalTimeoutMs`（默认 `60_000 ms`）：单次请求从发起至读取完成的绝对总时长上限，兼顾 `20 MiB` 合法订阅下载。
   - 默认资源上限：订阅产物 `20 MiB`（`20 * 1024 * 1024` bytes）、`feed.meta.json` `256 KiB`、种子清单 / `README.md` `1 MiB`；全局并发上限 `5`。

4. **防 TOCTOU 与本地缓存完整性不变式**
   - 远端内容在 Step 1 验活通过后，直接将**本次校验过的原始响应字节**原子写入本地内容寻址缓存 `.cache/discover/blobs/<rawFileSha256>.json5`，并将去重规范化指纹明细写入 `.cache/discover/fingerprints/<contentHash>.json`。
   - **本地缓存前置不变式（Blob Integrity Invariant）**：仅当 `discover-state.json` 记录的 `lastCachedBlobPath` 在磁盘上真实存在、可读且内容 SHA-256 严格等于 `lastRawFileSha256`（且对应指纹索引可读或可由 blob 重新派生）时，才允许在 Level 0 携带 `If-None-Match` / `If-Modified-Since` 发起条件请求，或允许在瞬断时降级为 `DEGRADED_CACHED`。若缓存缺失或哈希失配，必须剥离条件请求头强制全量 `GET` 回填；回填失败严禁产出 `DEGRADED_CACHED`。
   - **孤儿缓存 GC**：每轮原子更新 `verified-sources.json` 与 `discover-state.json` 完成后，扫描 `.cache/discover/blobs/` 与 `.cache/discover/fingerprints/`，删除不再被当前 `verified-sources.json` 或 `discover-state.json` 任一记录引用的孤儿文件，防止磁盘或 Actions Cache 无限膨胀。

5. **原子落盘**
   - 所有持久化输出（`verified-sources.json`、`candidates.json`、`discover-state.json`、blob 文件与指纹索引文件）均先写入同目录临时文件 `.tmp-<pid>-<rand>` 并刷新落盘，再通过 `rename` 原子替换目标文件，防止半写入损坏跨轮状态。

6. **凭据与隐私隔离**
   - `GITHUB_TOKEN` 仅允许随 `Authorization` 请求头发送给 `api.github.com`，严禁发送至 `raw.githubusercontent.com` 或任何第三方镜像域名，严禁写入日志、`candidates.json`、`verified-sources.json` 或 `discover-state.json`。
   - 本模块仅处理公开仓库与公开订阅文本，不读取、不上传任何设备端个人快照或无障碍配置。

---

## 3. 三类候选源入口、标识规范与同源镜像归组

### 3.1 端到端数据流

```mermaid
flowchart TD
    P["Tier 1: pinned 手工固定源"] --> Merge["标识符小写规范化 / 跨层合并 / 黑名单过滤"]
    S["Tier 2: seeds 种子清单适配器"] --> M["同源多镜像保守归组"]
    C["Carry-over: 上轮活跃 discover 与 approvedDiscovered"] --> Merge
    D["Tier 3: discover GitHub Search 三通道轮询"] --> Merge
    M --> Merge

    Merge --> L["4 级静态产物定位 (L0 缓存与304归档感知 -> L1 Raw -> L2 API -> L3/L4)"]
    L --> V1["维度 1: 可达性 / 非归档 / 体积与 HTML 防护"]
    V1 --> V2["维度 2: json5 限深解析与 RawSubscription 展开"]
    V2 --> V3["维度 3: 规则语义指纹与 EMPTY_BUMP 识别"]
    V3 --> V4["维度 4: 联邦跳数与环检查 + 全局指纹去重"]

    V4 --> Gate{"准入模式与配额判断"}
    Gate -- "pinned / seeds / approved / auto Top N" --> Blob["原子落盘 blob + 指纹索引 + verified-sources.json"]
    Gate -- "manual_approve / 超配额 / 冗余 / 失效" --> Cand["写入 candidates.json 审计记录"]
    V4 --> State["原子更新 discover-state.json + 孤儿缓存 GC"]
```

### 3.2 标识符规范化、跨层合并与黑名单复检

- **GitHub 仓库 Slug 小写规范化**：所有来源（`self.repo`、`pinned`、`seeds` 反推、`discover`、`approvedDiscovered`、`blacklist.repos`、`excludeRepos`）的 GitHub `owner/repo` 均统一转换为全小写后再比较并生成规范标识 `sourceId = "gh:" + ownerAndRepo.toLowerCase()`。直链源采用规范化 URL（去除默认 `:443` 端口）的 SHA-256 前缀 `sourceId = "url:" + sha256(canonicalUrl).slice(0, 16)`。
- **跨层去重合并**：同一规范 `sourceId` 若同时出现在多层（如既在 `pinned` 又被 `seeds` 或 `discover` 命中），按最高优先级层级（`pinned > seeds > approvedDiscovered > discover`）保留单一逻辑条目，并将其它层级附带的备用镜像自动合并入 `mirrorUrls[]`（去重保持有序）。
- **全链路黑名单复检**：`blacklist.repos` 与 `blacklist.urlPrefixes` 不仅在入口粗筛时生效，在 Level 1–4 定位出最终产物 URL（含 `feed.meta.json` 解析出的 `feedUrl`）及 HTTP 重定向跳转每一跳时，均须再次比对黑名单并反推仓库 slug 复检。

### 3.3 Tier 1：`pinned`（手工固定）

- 支持两种声明方式：
  - **仓库模式（`type: "repo"`）**：填写 `owner/repo`，可选指定 `branch`、`artifactPath` 与备选 `mirrors[]`（方便国内网络环境镜像加速）。
  - **直链模式（`type: "url"`）**：填写已知静态规则直链 `url` 及可选 `mirrors[]`，跳过 4 级仓库定位（`locateLevel = 0`）。
- 优先级与豁免：始终排在 Batch 1，保留用户配置顺序；不受 `discover.topN` 与 `discover.mode = "manual_approve"` 限制，但仍必须通过第 2 章安全校验及第 5 章维度 1/2 合法性校验。

### 3.4 Tier 2：`seeds`（社区种子目录）

采用插件化适配器解析外部公开导航清单，内置两类适配器：

1. **`markdown_links` 适配器**（兼容社区导航如 `Adpro-Team/GKD_THS_List` 的 `importUrlsList.md` / `README.md`）
   - 仅提取 `https://` 且路径含 `.json5` 或 `.json`（排除 `*.version.json5` / `*.version.json`）的 Markdown 链接或裸 URL。
   - **同源多镜像保守归组（Canonicalization）**：社区清单常为同一订阅列出多个镜像，但也可能在同一行并列“完整版 / 精简版”两个不同订阅。为防止误吞不同规则集，仅在满足下列条件之一时才归并为同一逻辑源（`primaryUrl + mirrorUrls[]`）：
     1. **URL 反推同源键一致**：从 URL 提取出的规范仓库+路径键 `{owner}/{repo}@{ref}:{path}`（全小写）完全相同（支持 `raw.githubusercontent.com`、`cdn.jsdelivr.net/gh/...`、`fastly.jsdelivr.net/gh/...` 及已知 Raw 代理前缀）；
     2. **同行同文件名已知镜像族**：位于同一 Markdown 列表项或同一表格行内，且 URL 路径末段文件名完全一致（如同为 `gkd.json5`）且均属于已知镜像/托管域名族。
     - 其余情况（如同行出现 `full.json5` 与 `lite.json5`，或无法反推同源的独立域名如 `registry.npmmirror.com`）一律**独立建档**，交由维度 4 指纹去重自动消除真正重复的镜像。
     - **主链优选顺序**：同一逻辑源组内按 `raw.githubusercontent.com` > `*.pages.dev` / `*.github.io` > `jsdelivr` > 其他第三方镜像选取 `primaryUrl`。
2. **`json_seed` 适配器**
   - 解析结构化 JSON 数组或 `{ sources: [...] }` 清单，直接读取其 `url`、`mirrors`、`repo` 与元信息。
3. **配额与过滤**
   - 每个种子清单受 `maxEntriesPerSeed`（默认 `100`）约束；解析后立即套用 `blacklist` 与 `self` 排除，并缓存至 `seedCache` 供种子源临时故障时降级。

### 3.5 Tier 3：`discover`（跨轮续活 + GitHub Search 自动发现）

#### 1. 活跃 `discover` 源跨轮续活池（Carry-over Pool，保障 ADR-02）

GitHub `/search/repositories` 单页最多返回前 `maxProbeCandidates`（默认 `40`）个仓库。一个长期稳定未改动（例如 4 个月未更新规则但始终有效）的源会被不断产生的新仓库挤出 Search 前 40 名。

为防止“静态稳定源因分页落选而静默消失”，本模块每轮自动合并两路来源构成 Tier 3 候选池：
1. **跨轮续活源**：仅读取 `discover-state.json.lastVerifiedSourceIds` 中属于 `discover` 层的源（即上一轮真正入池的活源，不包含曾被判 `OVER_QUOTA`、`REDUNDANT` 或 `PENDING_APPROVAL` 的候选，防止续活池多轮后滚雪球膨胀），再加上配置中的 `approvedDiscovered` 仓库，直接走 **Level 0 条件请求续活**，不占用本轮 Search 新探测名额；
2. **本轮 Search 新发现源**：按下面通道发现的新仓库，按配额补充探测。

#### 2. GitHub REST API 限流约束与通道配额

根据 GitHub REST API 实际限流规则：
- `GET /search/repositories`：已认证 `30 requests/minute`，未认证 `10 requests/minute`；每次请求仅支持单一 `sort` 字段；
- `GET /search/code`：已认证 `10 requests/minute`，未认证不可用或受严格限制；
- Core REST API：GitHub Actions 内置 `GITHUB_TOKEN` 为 `1,000 requests/hour/repository`，个人 PAT 为 `5,000 requests/hour`，未认证仅 `60 requests/hour`；对 `/repos/{owner}/{repo}` 发起条件请求返回 `304 Not Modified` **不计入配额消耗**；
- `raw.githubusercontent.com` 静态文件下载**不计入** GitHub REST API 配额。

因此，`discover` 阶段**仅使用 `GET /search/repositories`**（每轮固定消耗 3 次 Search API 请求），为 3 个查询通道分配固定配额（按比例切分 `maxProbeCandidates = 40`，若某通道结果不足，剩余预算顺延补给后续通道）：

| 通道名 | 查询语句 | 单一 `sort` | 默认探测配额（占比） | 职责定位 |
|---|---|---|---|---|
| `federatedTopic` | `topic:gkd-personal-feed archived:false` | `updated` | `12`（`30%`） | 优先发现遵守本规范的互助节点 |
| `subscriptionTopic` | `topic:gkd-subscription archived:false` | `stars` | `16`（`40%`） | 发现社区沉淀的标准 Topic 订阅库 |
| `keywordQuery` | `"gkd.json5" OR "gkd subscription" in:name,description,readme archived:false` | `updated` | `12`（`30%`） | 发现未打 Topic 的新兴手写/接力仓库 |

#### 3. 生态避坑：不得一刀切排除 Fork

社区存在大量正当的接力订阅仓库（原仓库作者停更后，由社区维护者 Fork 并持续追加规则）。若在搜索查询中加入 `fork:false` 会误杀大量活跃接力源。

本设计**允许拉取 Fork 仓库**，依靠三层漏斗自动清理僵尸 Fork：
1. 搜索查询强制 `archived: false`；
2. 4 级静态产物定位筛掉没有静态 `.json5` 成品的空 Fork；
3. 维度 4 全局规则指纹去重将与上游完全重合、零新增规则的纯 Fork 标为 `REDUNDANT` 跳过，仅保留确有增量规则的接力 Fork。

#### 4. 粗筛与准入配额

- **内置排除列表（`excludeRepos`）**：全部小写匹配，默认排除 `gkd-kit/gkd`、`gkd-kit/inspect`、`gkd-kit/selector`、`gkd-kit/subscription-template`、已配置的 `seeds` 仓库及 `self.repo`。
- **仓库元信息粗筛**：`archived === true`、`disabled === true`、`size === 0` 或命中 `blacklist` 的仓库直接跳过。
- **准入控制**：
  - `discover.mode === "auto"`：按第 5.4 节边际增益排序取前 `topN`（默认 `20`）进入 `verified-sources.json`，超出部分写入 `candidates.json`（`OVER_QUOTA`）；
  - `discover.mode === "manual_approve"`：`approvedDiscovered` 中已批准的源直接参加验收并在通过后进入 `verified-sources.json`（**豁免 `topN` 截断**，但优先级仍排在 `pinned` 和 `seeds` 之后）；未在批准列表的新发现活源写入 `candidates.json`（`PENDING_APPROVAL`），且**严禁写入全局 `seenFingerprints`**，避免未批准源抢占指纹导致其他合法源误判冗余。

---

## 4. 静态产物 4 级定位协议（API 预算优化）

对需要从 GitHub 仓库定位静态订阅文件的候选源（且未在 `pinned` 显式指定 `artifactPath`），按以下顺序定位。**命中任意一级即停止向下探测**。

```text
[Level 0 仓库304归档校验 + 缓存路径] -> [Level 1 零API直探] -> [Level 2 Contents API] -> [Level 3 Releases/发布分支] -> [Level 4 README 提取]
```

### Level 0：条件归档校验、跨轮缓存命中与直链直通

1. **GitHub 仓库源归档/分支复检（`304` 零配额消耗）**：
   - 由于仓库归档后 `raw.githubusercontent.com` 仍会返回 HTTP `200`/`304`，任何关联 GitHub 仓库的源（含 Level 0 缓存源与未显式锁定 `branch` 的 `pinned` 仓库源）在复用缓存或拼接分支前，携带 `discover-state.json` 保存的 `repoMetaEtag` 发起 `GET /repos/{owner}/{repo}`（带 `If-None-Match`）：
     - 返回 `304 Not Modified`：**不扣减 GitHub Core API 配额**，直接复用 `lastRepoMeta` 确认 `archived === false` 与 `defaultBranch`；
     - 返回 `200 OK`：更新 `repoMetaEtag` 与 `lastRepoMeta`；若 `archived === true` 或 `disabled === true`，立即判 `DEAD`（`ERR_REPO_ARCHIVED` / `ERR_REPO_DISABLED`）；
     - 若本地无 `GITHUB_TOKEN` 且 `X-RateLimit-Remaining <= 5`（仅剩极低免费配额）：对已有缓存的仓库跳过本次元数据复检以保活流水线，并在 `warnings` 中记录 `REPO_ARCHIVE_CHECK_SKIPPED_NO_TOKEN`。
2. **直链源**（`pinned.url` / `seeds` 提取链接）：跳过仓库定位（`locateLevel = 0`），直接进入第 2 章安全校验与维度 1 验证。
3. **已缓存仓库定位复用**：
   - 若 `discover-state.json` 存在 `lastResolvedUrl`，且通过第 2 章**本地缓存前置不变式**（对应 blob 存在且 SHA-256 匹配），携带 `etag` / `lastModified` 向 `lastResolvedUrl` 发起条件请求；
   - 若本地 blob 缺失或校验失败，**不携带条件头**，直接全量 `GET lastResolvedUrl` 回填；
   - 仅当返回 `404` / `410` 或解析不再合法时才作废 `lastResolvedUrl` 并降级进入 Level 1 重新定位。

### Level 1：规范与官方模板标准路径（0 次 GitHub API，Raw 直探）

使用当前有效 `defaultBranch` 直接对 `raw.githubusercontent.com` 发起 `GET`：

1. **优先检查 `feed.meta.json`**：`https://raw.githubusercontent.com/{owner}/{repo}/{defaultBranch}/feed.meta.json`（上限 `256 KiB`）
   - 若 HTTP `200` 且解析为合法 `FeedMetaV1`，记录联邦元信息（`kind`、`hop`、`nodeId`、`upstreams`），并按以下严格安全优先级定位订阅文件：
     1. **同仓 `artifactPath` 绝对优先于外部 `feedUrl`**：校验 `artifactPath` 为干净相对路径——禁止前导 `/` 或 `\`、禁止包含 `..` 路径段（包括对 URL 百分号解码后的 `%2e`/`%2f`/`%5c` 复检）、禁止 `?`/`#`/控制字符、且必须以 `.json5` 或 `.json` 结尾（排除 `*.version.json*`）。校验通过后拼接为同仓 Raw URL `https://raw.githubusercontent.com/{owner}/{repo}/{defaultBranch}/{artifactPath}`。
     2. 仅当未声明 `artifactPath` 时才读取 `feedUrl`，且该 `feedUrl` 必须重新通过第 2 章完整 SSRF 与第 3.2 节黑名单二次复检。
   - **违规硬中止（防恶意绕过）**：若 `feed.meta.json` 返回 HTTP `200` 但存在任何非法情况（JSON 解析失败、必填字段缺失、`kind`/`hop` 违反第 5.4.1 节防伪造约束、或 `artifactPath` 路径穿越/扩展名不合法），立即记录 `ERR_INVALID_FEED_META`，**拒绝采纳并立即中止该源探测（严禁忽略 `feed.meta.json` 后继续回退探测 `dist/gkd.json5` 或 Level 2–4，防止恶意聚合器通过故意写坏 `feed.meta.json` 绕过 `hop` 限制）**。
   - 仅当 `feed.meta.json` 返回 `404`（该仓库未提供规范元信息）时，才继续探测下方标准模板路径及后续级别。
2. **标准模板路径兜底**：`https://raw.githubusercontent.com/{owner}/{repo}/{defaultBranch}/dist/gkd.json5`
   - 兼容 `gkd-kit/subscription-template` 标准构建产物路径。

### Level 2：`dist/` 与根目录文件枚举（1–2 次 GitHub Contents API）

当仓库采用自定义产物文件名（例如 `dist/<author>_gkd.json5`）时，依次调用：
- `GET /repos/{owner}/{repo}/contents/dist`
- 若 `dist/` 不存在或无候选文件，再调用 `GET /repos/{owner}/{repo}/contents`

**候选文件过滤规则**：
- 仅保留 `type === "file"` 且扩展名为 `.json5` 或 `.json`、`0 < size <= maxSubscriptionBytes`；
- 排除版本检查文件与工程配置文件：`*.version.json5`、`*.version.json`、`package.json`、`package-lock.json`、`tsconfig.json`、`jsconfig.json`、`feed.meta.json`、所有 `.` 开头的隐藏文件。

**候选文件优先级评分**（由高到低）：
1. `dist/gkd.json5`
2. `dist/*gkd*.json5`（如 `dist/example_gkd.json5`）
3. `dist/*.json5`
4. 根目录 `gkd.json5`
5. 根目录 `*gkd*.json5`
6. 根目录 `*.json5`
7. `dist/*gkd*.json` 或根目录 `*gkd*.json`

依次下载排名前 2 的候选文件并做维度 2 `RawSubscription` 结构初检，首个合法者采纳。

### Level 3：GitHub Releases 资产与发布分支兜底

若源码仓不在主分支提交 `dist/`，而是通过 Action 发布到 Releases 或独立分支：
1. 调用 `GET /repos/{owner}/{repo}/releases/latest`（1 次 API），按 Level 2 相同过滤与优先级规则筛查 `assets[]` 中的 `.json5`/`.json` 文件并读取 `browser_download_url`（需过 SSRF 与黑名单校验）；
2. 若无合法 Release 资产，Raw 直探常见静态发布分支（0 次 API）：
   - `gh-pages` 分支：`gkd.json5`、`dist/gkd.json5`
   - `dist` 分支：`gkd.json5`

### Level 4：`README.md` 静态直链提取

1. 通过 Raw 直探 `README.md`（大小写回退 `readme.md`，体积上限 `1 MiB`）；
2. 提取 Markdown 链接与裸 URL 中以 `https://` 开头且路径匹配 `\.json5?(?:\?.*)?$`（排除 `*.version.json*`）的链接（先过滤掉黑名单前缀）；
3. 按域名可信度排序（`raw.githubusercontent.com`、`*.github.io`、`*.pages.dev`、`cdn.jsdelivr.net`、`fastly.jsdelivr.net`、`registry.npmmirror.com` 优先于其他第三方代理），**最多探测前 3 个链接**；首个通过维度 1–2 校验的链接采纳，其余同属合法且 `rawFileSha256` 一致的链接自动并入 `mirrorUrls[]`。

---

## 5. 四维验活、语义指纹与防联邦套娃算法

### 5.1 维度 1：可达性与基础载荷校验

| 校验项 | 通过条件 | 失败处置 |
|---|---|---|
| 仓库状态 | `archived === false` 且 `disabled === false`（含 Level 0 的 `GET /repos` 条件复检） | 立即判 `DEAD`（`ERR_REPO_ARCHIVED` / `ERR_REPO_DISABLED`） |
| 协议与安全 | 通过第 2 章 `https:` + `:443` + 无 `userinfo` + `connect.lookup` 非内网 IP + 最多 3 跳 + 黑名单复检 | 拦截并记录 `ERR_SSRF_BLOCKED` / `ERR_TOO_MANY_REDIRECTS` / `BLOCKED_BLACKLIST` |
| HTTP 状态与故障转移 | 主链返回 `200` 或 `304`（`304` 仅在本地 blob 完整性校验通过时有效）；失败自动按序重试 `mirrorUrls[]` | 全部镜像失败后进入第 7 章连续失败降级状态机 |
| 字节体积与超时 | `0 < bytes <= 20 MiB`（流式截断检测），且符合 `ttfb`/`idle`/`total` 三段超时 | 中断传输并记录 `ERR_EMPTY_PAYLOAD` / `ERR_SIZE_LIMIT` / `ERR_TIMEOUT` |
| 防 HTML 误判 | 响应 `Content-Type` 不包含 `text/html`，且去除前导空白与 BOM 后首字符不为 `<` | 拒绝解析并记录 `ERR_HTML_RESPONSE` |

### 5.2 维度 2：`RawSubscription` 结构合法性与简写展开

基于 `@gkd-kit/api` 的 `RawSubscription`、`RawApp`、`RawAppGroup`、`RawGlobalGroup`、`RawRuleProps` 定义执行安全解析与规范化：

1. **安全 JSON5 解析与深度防护**：
   - 使用 `json5.parse(rawText)` 解析；
   - 解析后递归遍历清理 `__proto__`、`constructor`、`prototype` 键（防止原型污染），并强制限制最大嵌套深度 **`MAX_JSON_DEPTH = 32`**；若超过 32 层嵌套立即抛出并隔离报错 `ERR_MAX_DEPTH_EXCEEDED`。
2. **顶层字段校验**：
   - `id`：必须为安全整数（`Number.isSafeInteger(sub.id)`）；
   - `name`：必须为非空字符串；
   - `version`：必须为有限数字（`typeof sub.version === "number" && Number.isFinite(sub.version)`）；
   - `apps`（若存在）必须为数组；`globalGroups`（若存在）必须为数组；两者不可同时为空。
3. **规则简写展开与组级属性继承**：
   - `RawAppGroup.rules` 与 `RawGlobalGroup.rules` 类型为 `IArray<string | RawRule>`，即支持单个字符串、单个规则对象或混合数组；
   - **展平规则**：
     - 统一将 `IArray<T>` 包装为数组 `[x]`；
     - 字符串元素规范化为 `{ matches: [str] }`；
     - 组级属性继承合并到组内每条规则（子规则显式定义的同名字段覆盖组级字段），必须覆盖：
       - 控制开关与全局/根属性：`enable`（未显式声明时默认规范化为 `true`，**组级或规则级 `enable: false` 必须保留**）、`matchRoot`
       - 通用时序与动作属性：`fastQuery`, `action`, `position`, `actionCd`, `actionCdKey`, `actionDelay`, `actionMaximum`, `actionMaximumKey`, `matchTime`, `matchDelay`, `resetMatch`, `forcedTime`, `order`, `priorityTime`, `priorityActionMaximum`
       - 应用上下文属性：`activityIds`, `excludeActivityIds`, `versionCodes`, `excludeVersionCodes`, `versionNames`, `excludeVersionNames`, `versionCode`, `versionName`
   - **单条有效规则判定**：展开并规范化 `matches` / `anyMatches`（同为 `IArray<string>` 转字符串数组）后，至少存在一条非空选择器字符串（`matches.length > 0 || anyMatches.length > 0`）。
   - **整源准入底线**：`validRuleCount >= 1`（全局规则组 + 应用规则组有效规则总数至少 1 条），否则判为无效源（`ERR_ZERO_RULES`）。

### 5.3 维度 3：两级确定性内容指纹与假更新识别（无时间淘汰）

为实现 **ADR-02（不按天数淘汰稳定源，仅识别空跑刷版本号与内容变更提示）**，对每份通过维度 2 的订阅计算三级指纹：

#### 1. 单条规则语义指纹 `ruleFingerprint` (`sha256`)

构造规范化载荷对象 `CanonicalRulePayload`，严格区分保留字段与剥离字段：

- **必须保留（决定规则真实安全与执行行为）**：
  - `scope`: `"app"` 或 `"global"`
  - `enable`: `boolean`（显式规范化：未设置视为 `true`，若组级或规则级为 `false` 必为 `false`——防止原本休眠的高危规则被悄然启用时 `contentHash` 不变）
  - 若 `scope === "app"`：`appId`
  - 若 `scope === "global"`：`matchAnyApp`（默认 `true`）、`matchLauncher`（默认 `false`）、`matchSystemApp`（默认 `false`）、`globalApps`（由 `@gkd-kit/api` `RawGlobalGroup.apps` 映射并按 `id` 排序，每项保留 `id`, `enable`, 补全规范化后的 `activityIds`/`excludeActivityIds`, `versionCodes`/`excludeVersionCodes`, `versionNames`/`excludeVersionNames`，以及独立的 `versionCode`/`versionName` 结构化 Matcher）
  - 匹配表达式：`matches`（保持有序，末项为目标节点）、`anyMatches`、`excludeMatches`
  - 生效上下文（去重按字典序排序后写入）：
    - `activityIds`、`excludeActivityIds`：**在 `scope === "app"` 下，凡以 `.` 开头的短写 Activity（如 `.MainActivity`）必须前缀补全为 `${appId}${activityId}` 后再排序**，确保同一规则在不同源使用全名/短写时可精准跨源去重；
    - 数组型版本约束：`versionCodes`、`excludeVersionCodes`、`versionNames`、`excludeVersionNames`（均去重排序）；
    - 结构化版本 Matcher（`@gkd-kit/api` 的 `IntegerMatcher` / `StringMatcher`，可能为单值或 `{ include?, exclude?, minimum?, maximum? }` 对象）：`versionCode` 与 `versionName` 在 `CanonicalRulePayload` 中作为**独立规范化字段**保留（对象内部 `include`/`exclude` 等数组子字段去重排序），不要强行合并进 `versionCodes`/`versionNames` 数组。
  - 动作与时序控制：`action`、`position`、`matchRoot`、`fastQuery`、`actionCd`、`actionCdKey`、`actionDelay`、`actionMaximum`、`actionMaximumKey`、`matchTime`、`matchDelay`、`resetMatch`、`forcedTime`、`order`、`priorityTime`、`priorityActionMaximum`
  - **`preKeys` 拓扑摘要（带 DFS 防环）**：
    - 当规则未声明非空 `preKeys` 时，**不纳入 `key` 数字**（防止纯重排 `key` 序号引起指纹抖动）；
    - 当规则声明 `preKeys` 时，在同一规则组内执行带 `visiting: Set<number>` 与 `memo: Map<number, string>` 的 DFS 解析：
      - 若前置 `key` 在当前解析栈中（自环或互环），立即停止下钻并写入确定性环标记 `"CYCLE:" + sortedCycleKeys.join(",")`；
      - 若前置 `key` 在组内不存在（悬空引用），写入 `"MISSING:" + key`；
      - 正常情况取排序后的前置规则摘要列表作为 `preKeyDeps`，绝不发生无限递归或栈溢出。
- **必须剥离（纯展示文案/刷新干扰项）**：
  - 顶层 `version`、`name`、`author`、`updateUrl`、`checkUpdateUrl`、`supportUri`、`categories`
  - 组与规则级 `name`、`desc`、`exampleUrls`、`snapshotUrls`

将 `CanonicalRulePayload` 递归按 key 字典序序列化为无空白 JSON 字符串（检查深度 `<= MAX_JSON_DEPTH`，省略 `undefined` 与等价默认空值），计算 `sha256` Hex 摘要，得到 64 位 `ruleFingerprint`。

#### 2. 整源实质指纹 `contentHash` 与元数据指纹 `metadataHash`

- **`contentHash`**：收集该订阅内所有有效规则的 `ruleFingerprint`（区分保留 `appFingerprints` 与 `globalFingerprints`），去重并按字典序排序后用 `\n` 拼接，计算 `sha256`。
- **`metadataHash`**：单独收集订阅 `name`、`author` 及所有组/规则的 `snapshotUrls`（按规则指纹映射排序）计算 `sha256`，供下游按需感知快照补充。

#### 3. 变化信号状态机（仅作观测提示，不代替审核账本）

对比 `discover-state.json` 中记录的上一轮 `(lastRawVersion, lastContentHash)`：

| 上轮状态 | `rawVersion` 是否变化 | `contentHash` 是否变化 | `changeSignal` | `changedSinceLastDiscover` | `livenessStatus` | 说明 |
|---|---|---|---|---|---|---|
| 无上轮记录 | - | - | `FIRST_SEEN` | `true` | `ALIVE` | 首次发现的新源；`lastSubstantiveChangeAt` 置 `null` |
| 有上轮记录 | 变化或未变 | **变化** | `CONTENT_CHANGED` | `true` | `ALIVE` | 规则发生实质变动；更新 `lastSubstantiveChangeAt = now` 并清零 `emptyBumpStreak` |
| 有上轮记录 | **变化** | **未变** | `EMPTY_BUMP` | `false` | **`ALIVE`** | Action 空跑刷版本号；**不淘汰**，累加 `emptyBumpStreak` |
| 有上轮记录 | **未变** | **未变** | `UNCHANGED` | `false` | **`ALIVE`** | 长期稳定未变更；**不淘汰** |

> **关键跨阶段防绕过说明（P0-2 修复）**：`changedSinceLastDiscover` 仅表示“相较 `01_discover` 上轮记忆是否发生变更”。若上次运行 `02_audit` 崩溃或人类审核挂起在 `REVIEW` 未完成，下一轮 `01_discover` 仍会输出 `changedSinceLastDiscover: false`。因此第 8 章明确规定：**`02_audit` 必须依赖其自身持久化审核账本中的 `(sourceId, contentHash)` / `ruleFingerprint` 命中状态决定是否复用结论，严禁凭 `changedSinceLastDiscover === false` 跳过未入账版本**。

### 5.4 维度 4：防联邦套娃、全局指纹去重与边际增益 Top N 选取

#### 1. 联邦元信息校验、防环与跳数门禁

读取到 `feed.meta.json` 时，按以下顺序校验：
1. **防伪造结构校验**：
   - `kind === "original"` 时，必须满足 `hop === 0`；
   - `kind === "aggregator"` 时，`hop` 必须为安全正整数（`Number.isSafeInteger(hop) && hop >= 1`）；
   - 违反上述任一约束（例如聚合器伪造 `hop: 0`、负值或非整数）记 `ERR_INVALID_FEED_META`，直接拒绝该源进入联邦聚合。
2. **自身排除**：若候选的规范化 `repo === self.repo`、`feedUrl === self.feedUrl` 或 `nodeId === self.nodeId`，立即跳过并记录 `SKIPPED_SELF`。
3. **最大跳数门禁（P0-1 修复）**：仅当 `kind === "aggregator"` 且 **`hop > limits.maxAggregatorHop`**（默认 `maxAggregatorHop = 1`，即允许拉取 `hop = 1` 的一跳个人聚合源，拦截 `hop >= 2` 的二级及以上聚合源）时，跳过并记录 `SKIPPED_MAX_HOP`。
4. **血缘环检查**：若 `upstreams` 包含规范化后的 `self.repo`、`self.feedUrl` 或 `self.nodeId`，记录 `cycleWarning = true`（若无超过本节点的新规则，则在下方去重步骤自然判 `REDUNDANT`）。

#### 2. 优先级认领顺序、降级占位与全局去重

维护三组全局去重集合：`seenFingerprints: Set<string>`（全部规则指纹）、`seenAppIds: Set<string>`（已覆盖应用包名）与 `seenGlobalFingerprints: Set<string>`（已覆盖全局规则指纹）。

按以下严格批次顺序认领指纹：
1. **Batch 1**：`pinned`（按用户配置文件顺序）；
2. **Batch 2**：`seeds` 中的原生源（`kind === "original"`）——**内部先按 `(totalRuleCount DESC, sourceId ASC)` 确定性排序**，防止外部清单把小集子源排在大源前面而逃脱去重；
3. **Batch 3**：`seeds` 中的聚合源（`kind === "aggregator"`）——**同样先按 `(totalRuleCount DESC, sourceId ASC)` 排序**；
4. **Batch 4**：`approvedDiscovered`（先原生后聚合，各内部按 `totalRuleCount DESC, sourceId ASC`）；
5. **Batch 5**：`discover` 中的原生源（`kind === "original"`），进入边际增益选取；
6. **Batch 6**：`discover` 中的聚合源（`kind === "aggregator"`），仅当 Batch 5 选完后 `discover.topN` 仍有空余配额时才参与补足。

**重要边界约束**：
- **高优 `DEGRADED_CACHED` 源必须占位**：当高优先级源（如 `pinned` 或 `seeds`）本轮触发瞬断降级为 `DEGRADED_CACHED` 时，必须从其本地指纹索引（或由本地校验通过的 blob 重算）读取其指纹并**写入 `seenFingerprints` / `seenAppIds` / `seenGlobalFingerprints`**，防止下游纯镜像在主源短时抖动期间复活涌入 `02_audit`。
- **未批准源禁止占位**：`manual_approve` 模式下处于 `PENDING_APPROVAL` 的候选源**不得**向 `seenFingerprints` 写入任何指纹。

**冗余判定**：
- 计算 `novelRuleCount`、`novelAppCount`（该源涉及的独立 `appId` 中尚未在 `seenAppIds` 出现过的数量）、`novelGlobalRuleCount` 与 `overlapRatio = 1 - novelRuleCount / totalRuleCount`。
- 若 `novelRuleCount === 0`：
  - 非 `pinned` 源：直接标为 `REDUNDANT`，记录 `supersededBy`，写入 `candidates.json` 且不进 `verified-sources.json`；
  - `pinned` 源：默认同样跳过并在报告中输出 `redundantWarning`；仅当条目配置 `keepIfRedundant: true` 时保留。

#### 3. `discover` 超配额（Top N）的边际增益贪心选取

当通过验活的 `discover` 候选（先 Batch 5 原生层，再 Batch 6 聚合层）超出 `discover.topN`（默认 `20`）时，在当前层内按迭代边际得分选取：

```text
score = (novelAppCount * 50)
      + (novelGlobalRuleCount * 10)
      + (novelRuleCount * 1.0)
      + freshnessBonus
      + (Math.log10(stars + 1) * 3)
      - (Math.min(emptyBumpStreak, 10) * 5)
```

- **去偏置 `freshnessBonus`**：仅当跨轮观测到真实变更（`lastSubstantiveChangeAt !== null`，且距今 `<= 30 天`）时赋予微小加分 `+10`；`FIRST_SEEN` 新源因 `lastSubstantiveChangeAt === null` 不享受首轮加分，防止新发现的老仓库白拿新鲜度优势。
- **动态更新**：每轮选出得分最高且 `novelRuleCount > 0` 的源纳入 `verified-sources.json`，将其所有 `ruleFingerprints`、`appIds` 与 `globalFingerprints` 并入全局集合，重新计算层内剩余候选的实时 `novelRuleCount`、`novelAppCount` 与 `novelGlobalRuleCount`，直至满 `topN` 或无剩余增量源。

---

## 6. 输入配置与输出数据结构（TypeScript Schema）

> 说明：以下路径均为流水线运行时配置文件与产物文件名，在本设计阶段尚未创建实际代码文件。

### 6.1 输入配置 `config/sources.json`（`DiscoverConfig`）

```typescript
export type DiscoverMode = "auto" | "manual_approve";

export interface DiscoverSearchQueryConfig {
  query: string;
  sort: "updated" | "stars";
  /** 占 maxProbeCandidates 的配额比例（0..1），三项之和应 <= 1 */
  quotaRatio: number;
}

export interface DiscoverConfig {
  schemaVersion: 1;
  self: {
    /** 本节点仓库 slug（比较前统一转小写），例如 "example-user/my-gkd-feed" */
    repo: string;
    /** 本节点对外发布直链，用于防联邦回环排除 */
    feedUrl?: string;
    /** 本节点唯一标识 */
    nodeId?: string;
  };
  pinned: PinnedSourceEntry[];
  seeds: SeedSourceEntry[];
  discover: {
    enabled: boolean;
    mode: DiscoverMode;
    /** 最终准入 Step 2 的 discover 活源上限（不含 pinned/seeds/approvedDiscovered），默认 20 */
    topN: number;
    /** 每轮允许探测的新仓库上限，默认 40 */
    maxProbeCandidates: number;
    queries: {
      federatedTopic: DiscoverSearchQueryConfig;
      subscriptionTopic: DiscoverSearchQueryConfig;
      keywordQuery: DiscoverSearchQueryConfig;
    };
    /** 排除的非订阅工具仓库或导航仓（小写匹配） */
    excludeRepos: string[];
  };
  /** manual_approve 模式下由用户人工批准的发现仓库列表（"owner/repo"，豁免 topN 截断） */
  approvedDiscovered: string[];
  blacklist: {
    repos: string[];
    urlPrefixes: string[];
  };
  limits: {
    maxSubscriptionBytes: number;   // 默认 20 * 1024 * 1024 (20 MiB)
    maxMetaBytes: number;           // 默认 256 * 1024 (256 KiB)
    maxDocBytes: number;            // 默认 1024 * 1024 (1 MiB)
    maxJsonDepth: number;           // 默认 32
    ttfbTimeoutMs: number;          // 默认 15000
    idleTimeoutMs: number;          // 默认 15000
    totalTimeoutMs: number;         // 默认 60000
    maxConcurrency: number;         // 默认 5
    maxRedirects: number;           // 默认 3
    maxEntriesPerSeed: number;      // 默认 100
    maxAggregatorHop: number;       // 默认 1（允许 hop <= 1，拒绝 hop >= 2）
    maxConsecutiveFailures: number; // 默认 3
  };
}

export type PinnedSourceEntry =
  | {
      type: "repo";
      repo: string;
      branch?: string;
      artifactPath?: string;
      mirrors?: string[];
      keepIfRedundant?: boolean;
      note?: string;
    }
  | {
      type: "url";
      id: string;
      url: string;
      mirrors?: string[];
      keepIfRedundant?: boolean;
      note?: string;
    };

export interface SeedSourceEntry {
  id: string;
  adapter: "markdown_links" | "json_seed";
  url: string;
  mirrors?: string[];
  repo?: string;
}
```

### 6.2 核心输出 `verified-sources.json`（交付 `02_audit`）

```typescript
export type SourceTier = "pinned" | "seeds" | "discover";
export type SourceKind = "original" | "aggregator";
export type LivenessStatus = "ALIVE" | "DEGRADED_CACHED";
export type ChangeSignal =
  | "FIRST_SEEN"
  | "CONTENT_CHANGED"
  | "EMPTY_BUMP"
  | "UNCHANGED";

export interface VerifiedSourcesOutput {
  schemaVersion: 1;
  generatedAt: string; // ISO-8601
  discoverMode: DiscoverMode;
  partialRun: boolean;
  warnings: string[];
  stats: {
    totalProbed: number;
    verifiedCount: number;
    changedSinceLastDiscoverCount: number;
    degradedCachedCount: number;
    redundantSkippedCount: number;
    deadCount: number;
    pendingApprovalCount: number;
  };
  sources: VerifiedSource[];
}

export interface VerifiedSource {
  sourceId: string; // 规范化唯一标识，如 "gh:example-owner/example-sub" 或 "url:<sha256-16hex>"
  tier: SourceTier;
  kind: SourceKind;
  repo?: string;
  defaultBranch?: string;
  resolvedUrl: string;
  mirrorUrls: string[];
  locateLevel: 0 | 1 | 2 | 3 | 4;

  /** 防 TOCTOU：Step 2 必须从该本地路径读取，禁止再次联网下载 */
  cachedBlobPath: string;
  rawFileSha256: string;
  byteSize: number;

  subscriptionMeta: {
    id: number;
    name: string;
    version: number;
    author?: string;
    appCount: number;
    globalGroupCount: number;
    validRuleCount: number;
  };

  fingerprints: {
    contentHash: string;
    metadataHash: string;
    totalRuleCount: number;
    novelRuleCount: number;
    novelAppCount: number;
    novelGlobalRuleCount: number;
    overlapRatio: number;
    /** 外置指纹索引路径，如 ".cache/discover/fingerprints/<contentHash>.json"，避免主清单膨胀 */
    fingerprintIndexPath: string;
  };

  liveness: {
    status: LivenessStatus;
    changeSignal: ChangeSignal;
    /** 仅表示相对上次 discover 的变动提示，严禁单独作为 02_audit 跳过审核依据 */
    changedSinceLastDiscover: boolean;
    lastSubstantiveChangeAt: string | null;
    emptyBumpStreak: number;
    consecutiveFailures: number;
    lastVerifiedAt: string;
  };

  federation: {
    hasFeedMeta: boolean;
    nodeId?: string;
    hop: number;
    upstreams: string[];
    cycleWarning: boolean;
  };
}
```

#### 6.2.1 外置指纹索引 `.cache/discover/fingerprints/<contentHash>.json`（`FingerprintIndex`）

用于支撑 `DEGRADED_CACHED` 本地占位回读与 `02_audit` 消费，避免在 `verified-sources.json` 或 `discover-state.json` 内联万级指纹列表：

```typescript
export interface FingerprintIndex {
  schemaVersion: 1;
  contentHash: string;
  /** 该源覆盖的所有唯一应用包名（去重按字典序排序），用于 DEGRADED_CACHED 占位与 seenAppIds 维护 */
  appIds: string[];
  /** 该源全部有效规则语义指纹（去重按字典序排序） */
  ruleFingerprints: string[];
  /** 该源有效全局规则语义指纹（去重按字典序排序），用于 seenGlobalFingerprints 维护 */
  globalFingerprints: string[];
}
```

### 6.3 候选与审计清单 `candidates.json`

记录所有候选源处理结论、未入池原因与待批项，供用户审阅或排障。

```typescript
export type CandidateDisposition =
  | "INCLUDED"          // 已进入 verified-sources.json
  | "PENDING_APPROVAL"  // manual_approve 模式下等待用户移入 approvedDiscovered
  | "OVER_QUOTA"        // 验活通过但超出 discover.topN 配额
  | "REDUNDANT"         // 100% 规则被更高优先级源覆盖（纯镜像或无新增纯转发聚合器）
  | "DEAD"              // 仓库归档/失效或连续失败达到上限
  | "SKIPPED_SELF"      // 排除自身
  | "SKIPPED_MAX_HOP"   // 联邦跳数超过 maxAggregatorHop（hop > 1）
  | "BLOCKED_BLACKLIST" // 命中用户黑名单
  | "PROBE_ERROR";      // 单次探测报错（尚未达到 DEAD 阈值，或配置/元数据校验失败）

export interface CandidatesReport {
  schemaVersion: 1;
  generatedAt: string;
  items: Array<{
    sourceId: string;
    tier: SourceTier;
    kind?: SourceKind;
    repo?: string;
    primaryUrl?: string;
    disposition: CandidateDisposition;
    reasonCode: string; // 如 "ERR_ZERO_RULES", "ERR_SSRF_BLOCKED", "ERR_INVALID_FEED_META"
    reasonDetail: string;
    supersededBy?: string[];
    metrics?: {
      stars?: number;
      validRuleCount?: number;
      novelRuleCount?: number;
      novelAppCount?: number;
      overlapRatio?: number;
      lastSubstantiveChangeAt?: string | null;
    };
  }>;
}
```

### 6.4 跨轮持久化状态 `discover-state.json`（轻量无指纹膨胀）

`discover-state.json` 仅保存轻量元信息与摘要字段，**绝不内联全量 `ruleFingerprints[]`**，可安全提交版本库或跨轮持久化。

```typescript
export interface LastVerifiedSummary {
  tier: SourceTier;
  kind: SourceKind;
  repo?: string;
  defaultBranch?: string;
  resolvedUrl: string;
  mirrorUrls: string[];
  locateLevel: 0 | 1 | 2 | 3 | 4;
  byteSize: number;
  subscriptionMeta: VerifiedSource["subscriptionMeta"];
  contentHash: string;
  metadataHash: string;
  totalRuleCount: number;
  federation: VerifiedSource["federation"];
}

export interface DiscoverState {
  schemaVersion: 1;
  lastSuccessfulRunAt?: string;
  lastVerifiedSourceIds: string[];
  seedCache: Record<
    string,
    {
      fetchedAt: string;
      entries: Array<{ primaryUrl: string; mirrorUrls: string[]; repo?: string }>;
    }
  >;
  sources: Record<
    string,
    {
      sourceId: string;
      tier: SourceTier;
      repo?: string;
      /** 用于 GET /repos/{owner}/{repo} 304 零配额检查 archived 与 defaultBranch */
      repoMetaEtag?: string;
      lastRepoMeta?: {
        archived: boolean;
        disabled: boolean;
        defaultBranch: string;
        stars: number;
        pushedAt?: string;
      };
      lastResolvedUrl?: string;
      locateLevel?: 0 | 1 | 2 | 3 | 4;
      etag?: string;
      lastModified?: string;
      lastRawVersion?: number;
      lastContentHash?: string;
      lastMetadataHash?: string;
      lastSubstantiveChangeAt: string | null;
      emptyBumpStreak: number;
      consecutiveFailures: number;
      lastLivenessStatus?: LivenessStatus;
      lastCachedBlobPath?: string;
      lastRawFileSha256?: string;
      lastFingerprintIndexPath?: string;
      lastVerifiedSummary?: LastVerifiedSummary;
    }
  >;
}
```

### 6.5 `feed.meta.json` 最小读取契约（`FeedMetaV1`）

> 说明：`feed.meta.json` 的完整生成与发布规范将在 `03_aggregate-distribute` 阶段正式定稿，此处仅约定 `01_discover` 读取远端联邦节点时依赖的最小稳定子集。

```typescript
export interface FeedMetaV1 {
  schemaVersion: 1;
  nodeId: string;
  kind: "original" | "aggregator";
  /** 原生源必须为 0；聚合源必须为安全正整数 >= 1 */
  hop: number;
  /** 优先使用：同仓干净相对路径（禁止 ..、前导 /、\、?、#），例如 "dist/gkd.json5" */
  artifactPath?: string;
  /** 兜底使用（仅当未提供 artifactPath 时采纳，需过完整 SSRF 与黑名单校验） */
  feedUrl?: string;
  /** 所聚合的上游源标识列表（repo 或 feedUrl） */
  upstreams?: string[];
}
```

### 6.6 `verified-sources.json` 最小输出示例（中立占位符）

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-11T14:30:00.000Z",
  "discoverMode": "auto",
  "partialRun": false,
  "warnings": [],
  "stats": {
    "totalProbed": 18,
    "verifiedCount": 1,
    "changedSinceLastDiscoverCount": 0,
    "degradedCachedCount": 0,
    "redundantSkippedCount": 2,
    "deadCount": 1,
    "pendingApprovalCount": 0
  },
  "sources": [
    {
      "sourceId": "gh:example-owner/example-gkd-sub",
      "tier": "pinned",
      "kind": "original",
      "repo": "example-owner/example-gkd-sub",
      "defaultBranch": "main",
      "resolvedUrl": "https://raw.githubusercontent.com/example-owner/example-gkd-sub/main/dist/gkd.json5",
      "mirrorUrls": [
        "https://cdn.jsdelivr.net/gh/example-owner/example-gkd-sub@main/dist/gkd.json5"
      ],
      "locateLevel": 1,
      "cachedBlobPath": ".cache/discover/blobs/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08.json5",
      "rawFileSha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "byteSize": 48210,
      "subscriptionMeta": {
        "id": 1001,
        "name": "Example Subscription",
        "version": 42,
        "author": "example-owner",
        "appCount": 12,
        "globalGroupCount": 1,
        "validRuleCount": 25
      },
      "fingerprints": {
        "contentHash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "metadataHash": "4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a",
        "totalRuleCount": 25,
        "novelRuleCount": 25,
        "novelAppCount": 12,
        "novelGlobalRuleCount": 2,
        "overlapRatio": 0,
        "fingerprintIndexPath": ".cache/discover/fingerprints/e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855.json"
      },
      "liveness": {
        "status": "ALIVE",
        "changeSignal": "EMPTY_BUMP",
        "changedSinceLastDiscover": false,
        "lastSubstantiveChangeAt": "2026-10-15T08:00:00.000Z",
        "emptyBumpStreak": 3,
        "consecutiveFailures": 0,
        "lastVerifiedAt": "2026-12-11T14:30:00.000Z"
      },
      "federation": {
        "hasFeedMeta": false,
        "hop": 0,
        "upstreams": [],
        "cycleWarning": false
      }
    }
  ]
}
```

---

## 7. 失败降级、限流治理与熔断策略

| 故障场景 | 检测信号 | 降级与恢复行为 | 状态与产物影响 |
|---|---|---|---|
| **GitHub Search / Core API 限流** | HTTP `403/429` 或响应头 `X-RateLimit-Remaining <= 2` | 若距离 `X-RateLimit-Reset` <= 60s 等待重置后重试 1 次；否则停止新增 `discover` 搜索，仅处理续活池、已缓存源条件请求与 `raw.githubusercontent.com` 直探 | `verified-sources.json` 置 `partialRun: true` 并附限流警告，不清空已验活池 |
| **本地无 `GITHUB_TOKEN` 运行** | 环境变量 `GITHUB_TOKEN` 为空 | 自动切入低预算模式：并发降为 2；Search 缩减为仅执行 `federatedTopic` 与 `subscriptionTopic`；核心配额 `<= 5` 时对已有缓存仓库跳过 `GET /repos` 复检并记录 `REPO_ARCHIVE_CHECK_SKIPPED_NO_TOKEN` | 正常完成执行并输出低预算告警 |
| **`seeds` 清单源拉取失败** | 主链与 `mirrorUrls` 全部失败或超时 | 自动回退读取 `discover-state.json` 中最近一次成功的 `seedCache[seedId]` | 记入 `warnings`，不阻断 `pinned` 与 `discover` |
| **单源瞬断或产物路径迁移** | 单源 HTTP 5xx/超时/`404` | 按序故障转移 `mirrorUrls`；`404` 时作废 Level 0 缓存并重走 Level 1–4 定位；仍失败则 `consecutiveFailures += 1` | 满足**本地 blob 完整性不变式**且失败 `< 3` 时标 `DEGRADED_CACHED`（且仍参与指纹占位，置 `changedSinceLastDiscover: false`）；缓存缺失或 `>= 3` 或归档/`410` 标 `DEAD` |
| **畸形 JSON5 / SSRF / 体积炸弹 / 深度超限** | 校验模块抛出 `ERR_SSRF_BLOCKED` / `ERR_SIZE_LIMIT` / `ERR_TIMEOUT` / `ERR_INVALID_JSON5` / `ERR_MAX_DEPTH_EXCEEDED` / `ERR_ZERO_RULES` | 单源通过 `Promise.allSettled` 完全隔离，立即中断流或拒绝解析 | 写入 `candidates.json`（`PROBE_ERROR` 或 `DEAD`），不影响其余源 |
| **整轮零活源熔断** | 本轮输出 `verifiedCount === 0`，但上轮 `lastVerifiedSourceIds.length > 0` | 判定为全网断网、配置损坏或 GitHub 故障导致的异常全灭，**拒绝覆盖旧版 `verified-sources.json` 与 `discover-state.json` 并跳过孤儿 GC** | 进程返回非零退出码并输出严重告警，防止下游清空用户手机订阅 |

---

## 8. Step 1 -> Step 2 契约交接说明

`01_discover` 对下游 `02_audit` 提供以下确定性输入保证（不涉及 Step 2 内部审核逻辑）：

1. **前置过滤保证**：`verified-sources.json` 中的每一条 `VerifiedSource` 均已通过第 2 章安全下载与体积/深度防护、非归档仓库检查、合法 `RawSubscription` 解析与展开、且至少包含 1 条有效匹配规则。
2. **本地快照不可变性（防 TOCTOU）**：`02_audit` 必须直接读取 `cachedBlobPath` 指向的本地文件并核对 `rawFileSha256`，不得重新请求 `resolvedUrl`。
3. **跨阶段审核账本硬契约（防静默绕过）**：
   - `liveness.changedSinceLastDiscover` 仅说明“与上次 `01_discover` 运行相比是否发生变化”，**不是审核放行依据**；
   - **`02_audit` 是否复用历史审核结论，必须且只能由 `02_audit` 自身持久化审核账本对 `(sourceId, contentHash)` 或单条 `ruleFingerprint` 的查表命中决定**。无论 `changedSinceLastDiscover` 为 `true` 还是 `false`，只要审核账本未命中当前指纹，或该条目在上轮账本中仍处于 `REVIEW` 未终审状态，`02_audit` 都必须执行审核而不得跳过。
4. **共享规范化函数**：`fingerprints.fingerprintIndexPath` 指向本次生成的规则指纹明细；`02_audit` 与 `01_discover` 共享同一套规则展开与 `CanonicalRulePayload` 指纹计算模块，保证从 `cachedBlobPath` 派生的每条规则指纹与 Step 1 完全一致。

---

## 9. 核心验收测试用例矩阵

后续进入编码实现时，`01_discover` 模块必须通过以下 15 个核心测试场景（全部使用本地 Mock HTTP Server 与受控测试夹具，不依赖外网）：

| 用例编号 | 测试场景 | 输入条件与夹具 | 预期输出与断言 |
|---|---|---|---|
| **TC-01** | 4 级定位优先级与零 API 路径 | Mock 仓库同时提供 `feed.meta.json`（声明 `artifactPath: "dist/custom.json5"`）与 `dist/gkd.json5` | 在 Level 1 命中 `feed.meta.json`，0 次 GitHub Contents API 调用，最终 `resolvedUrl` 指向同仓 `dist/custom.json5` |
| **TC-02** | Level 2/3/4 逐级回退 | 夹具 A 仅在 `dist/author_gkd.json5`；夹具 B 仅在 Release asset；夹具 C 仅在 `README.md` 挂直链 | 分别在 `locateLevel = 2, 3, 4` 成功定位；自动跳过 `*.version.json5` 与 `package.json` |
| **TC-03** | SSRF（含裸 IP 与 DNS Rebinding）、端口/`userinfo` 与三段超时拦截 | 分别测试 `http://`、`:8443`、`user:pass@host`、裸 IP 字面量（`https://127.0.0.1/...`、`https://[::1]/...`、`https://2130706433/...`）、第一次返回公网 IP 第二次返回 `127.0.0.1` 的 `connect.lookup`（含 `options.all === true`）、302 跳往 `169.254.169.254`、慢速流触发 `idleTimeoutMs`、超 `20 MiB` 响应、HTML 页 | 裸 IP 在建连前被前置 `net.isIP()` 拦截；其余全部在传输前或流中即刻断流拦截；分别记录 `ERR_SSRF_BLOCKED` / `ERR_TIMEOUT` / `ERR_SIZE_LIMIT` / `ERR_HTML_RESPONSE` |
| **TC-04** | GKD 规则简写展开、组级继承与深度限制 | 订阅含 `rules: '[text="跳过"]'`、混合数组、组级 `activityIds`/`actionCd`/`enable: false`；另测 40 层嵌套畸形 JSON5 | 正确展开继承且保留 `enable: false`；40 层嵌套触发 `ERR_MAX_DEPTH_EXCEEDED` 且单源隔离不崩溃 |
| **TC-05** | `EMPTY_BUMP` 识别与非时间淘汰 | 上轮源 120 天前变动过规则，本轮 `version` 从 `10` 升到 `11` 但规则内容不变 | `liveness.status === "ALIVE"`（**不淘汰**），`changeSignal === "EMPTY_BUMP"`，`changedSinceLastDiscover === false`，`emptyBumpStreak === 1` |
| **TC-06** | 同源多镜像保守归组 | 同一行含指向同仓同路径的 Raw/jsDelivr/代理链接；另一行并列 `full.json5` 与 `lite.json5` | 同路径 3 链归为 1 源且优先选 Raw；`full.json5` 与 `lite.json5` 保留为 2 个独立候选不被误吞 |
| **TC-07** | 纯镜像、无增量聚合器判 `REDUNDANT` 与 Batch 2 确定性顺序 | `seeds` 先列小集子源再列全集源；`discover` 原生/聚合源规则完全被覆盖 | Batch 2 按规则数降序先认领全集源，小集子源与 `discover` 无增量聚合源均判 `REDUNDANT` 不进 `verified-sources.json` |
| **TC-08** | 联邦 `hop` 门禁、防伪造与自环排除 | 候选 A 为 `self.repo`；B 声明 `kind: "aggregator", hop: 1` 且有新规则；C 声明 `kind: "aggregator", hop: 2`；D 声明 `kind: "aggregator", hop: 0`；E `upstreams` 含 `self.repo` 且有新规则 | A 标 `SKIPPED_SELF`；**B 放行入池**；C 标 `SKIPPED_MAX_HOP`；D 标 `ERR_INVALID_FEED_META` 拦截；E 标 `cycleWarning: true` 仅认领新规则 |
| **TC-09** | `auto` vs `manual_approve` 双模式与边际增益 Top N | `topN = 2`，提供 3 个 `discover` 活源（含 `FIRST_SEEN` 老仓与含独占全局规则源）；再切 `manual_approve` 测试 `approvedDiscovered` 豁免 | `auto` 正确按 `novelAppCount`/`novelGlobalRuleCount` 取互补 Top 2（`FIRST_SEEN` 不获新鲜度偏置加分）；`manual_approve` 未批源标 `PENDING_APPROVAL` 且不占位 |
| **TC-10** | 单源连续失败降级与第 3 次淘汰 | 有完整本地缓存的源第 1、2 次返回 `503`；第 3 次仍 `503`（或仓库 `archived: true`） | 第 1、2 次标 `DEGRADED_CACHED`；第 3 次或归档标 `DEAD` 并移出 `verified-sources.json` |
| **TC-11** | API 限流降级与整轮零活源熔断 | Search API 返回 `403 X-RateLimit-Remaining: 0`；另测全网断网导致活源归零 | 限流时走续活池与条件请求且 `partialRun: true`；零活源时拒绝覆盖旧产物、跳过孤儿 GC 并返回非零退出码 |
| **TC-12** | `feed.meta.json` `artifactPath` 优先级、路径穿越与违规中止不回退 | 夹具 1 同时含 `artifactPath: "dist/feed.json5"` 与外部 `feedUrl`；夹具 2 同仓存在合法 `dist/gkd.json5`，但 `feed.meta.json` 含 `artifactPath: "../other/evil.json5"` 或 `%2e%2e/` | 夹具 1 忽略外部 `feedUrl` 仅拉取同仓路径；夹具 2 拦截记 `ERR_INVALID_FEED_META` 且**立即中止该源探测，不回退拉取 `dist/gkd.json5`** |
| **TC-13** | 本地 blob 丢失/损坏时拒绝 `304` 与 `DEGRADED_CACHED` + 孤儿 GC | 手动删除或篡改磁盘 blob 后，Level 0 收到 `304` 或 `503`；另在缓存目录放置孤儿 `.json5` 与索引文件 | 触发缓存失效后剥离条件头全量 `GET` 回填；若拉取失败直接标 `PROBE_ERROR`/`DEAD` 而非 `DEGRADED_CACHED`；每轮正常结束后孤儿文件被 GC 清理 |
| **TC-14** | `enable` 变更、短写 Activity 规范化与 `preKeys` 防环 | 规则由 `enable: false` 变为 `enable: true`；源 A 用 `.MainActivity`、源 B 用 `com.example.app.MainActivity`；夹具含 `preKeys` 互环 `1 <-> 2` | `enable` 变更引起 `contentHash` 改变；短写规范化后识别两源同规则；`preKeys` 互环输出确定性 `CYCLE:` 标记而不栈溢出 |
| **TC-15** | 仓库 `304` 归档感知、跨轮续活与降级占位 | 1) 上轮 `discover` 活跃源不在本轮 Search 前 40 名；2) 缓存仓库 `archived: true` 但 Raw 仍 200；3) `pinned` 源本轮 `DEGRADED_CACHED` 且存在完全相同的下游镜像源 | 1) 活跃源通过续活池留存；2) `GET /repos` 返回 `archived: true` 判 `ERR_REPO_ARCHIVED`（未归档且 `304` 零扣配额）；3) 降级 `pinned` 源成功占位，下游镜像仍被标为 `REDUNDANT` |

---

## 10. 阶段检查门禁（Check 自检清单）

对应 [CONTEXT.md](../CONTEXT.md) 的 `## Check` 要求，本修订版已关闭全部审查提出的 P0/P1/P2 问题与 4 项复审补漏，正式定稿放行：

| 检查项 | 设计落地与修订确认 | 核对结果 |
|---|---|---|
| **源发现边界与跨轮续活** | 已明确 `pinned` > `seeds` > `approvedDiscovered` > `discover`，续活池收窄为 `lastVerifiedSourceIds` 内 `discover` 源 + `approvedDiscovered`，明确三通道配额切片、小写规范化与同源保守归组 | 已通过 |
| **安全红线与 SSRF 纵深防御** | 已落实零脚本执行、裸 IP `net.isIP()` 前置拦截、`undici` `connect.lookup` 绑定（兼容 `options.all`）防 DNS Rebinding、仅 `https:`+`:443`+无 `userinfo`、三段超时、流式 `20 MiB` 截断、`feed.meta.json` 防路径穿越与违规硬中止、本地 blob 完整性校验 | 已通过 |
| **四维验活、联邦跳数与跨阶段防绕过** | 已修正 `hop > maxAggregatorHop`（允许 `hop=1` 并防伪造 `hop`）、解耦 `changedSinceLastDiscover` 并写死 `02_audit` 账本硬契约、补全 `enable`/独立结构化 `versionCode`/`versionName`/短写 Activity/`preKeys` 防环、落实 `GET /repos` `304` 归档感知 | 已通过 |
| **输出数据结构与瘦身持久化** | 已定义外置 `FingerprintIndex`（`fingerprintIndexPath`）并移除 state 内全量快照；所有输出采用原子写与孤儿缓存 GC | 已通过 |
| **阶段隔离与禁写代码** | 未提前展开 `02_audit` / `03_aggregate-distribute` 详细设计，未编写实现代码 | 已通过 |

> 放行后动作：`01_discover` 门禁已正式通过，本设计演进结论已同步回写至 [vision-and-framing.md](../../../_shared/vision-and-framing.md)，后续可进入 `02_audit` 阶段。
