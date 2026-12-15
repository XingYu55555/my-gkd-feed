# Phase 1: 共享底座 (`src/shared/`) 与真实 `@gkd-kit` 冒烟探针 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 搭建 Node.js >= 20 LTS + TypeScript (ESM) 工程骨架，通过真实 `@gkd-kit/api` 与 `@gkd-kit/selector` 冒烟探针固化运行期 AST 接口契约，并以 TDD 完成全三阶段共用的 5 个共享底座模块（`src/shared/`）。

**Architecture:** 先安装真实依赖并运行探针测试，实测 `@gkd-kit/selector` Kotlin/JS 产物在 Node ESM 与 `node:worker_threads` 中的导出形态、AST 属性字段和语法异常语义，据此固化 `selector-ast-adapter.ts`；随后自底向上构建零循环依赖的 5 个共享核心模块（`atomic-fs` + `markdown-sanitizer` -> `node-identity` -> `rule-normalizer` -> `ssrf-http-client` -> `selector-static-guard`），全套测试完全离线、基于本地受控夹具与本地 Mock HTTP Server。

**Tech Stack:** Node.js >= 20 LTS（本机 `v24.16.0`）、npm（随 Node 内置，降低 Fork 上手门槛）、TypeScript 5 (`"type": "module"`, `"module": "NodeNext"`, `"strict": true`)、`vitest`、`@gkd-kit/api`、`@gkd-kit/selector`、`json5`、`undici`、`redos-detector`。

**Spec:**
- [01_discover/output/design.md](../../../stages/01_discover/output/design.md)
- [02_audit/output/design.md](../../../stages/02_audit/output/design.md)
- [03_aggregate-distribute/output/design.md](../../../stages/03_aggregate-distribute/output/design.md)

### 全工程分阶段实施路线图

| 阶段 | 范围与核心交付 | 验收门槛 |
|---|---|---|
| **Phase 1（本计划）** | 工程脚手架 + 真实 `@gkd-kit` 冒烟探针 + `src/shared/` 5 大共享底座 | `npm run typecheck` 通过 + 全套共享模块与探针单测全绿 |
| **Phase 2** | `01_discover`（4 级定位、四维验活、跨轮续活、`discover-state`） | 本地 Mock Server 100% 通过 `01_discover` `TC-01 ~ TC-15` |
| **Phase 3** | `02_audit`（静态风控、`preKeys` 状态机、账本/Diff、审核包与可选快照/AI 建议） | 全本地夹具 + Mock 100% 通过 `02_audit` `TC-01 ~ TC-17` |
| **Phase 4** | `03_aggregate-distribute` + 统一 CLI + 模板配置骨架 + `.github/workflows/pipeline.yml` | 100% 通过 `03` `TC-01 ~ TC-18` + 三阶段离线/Mock 端到端冒烟 |

## Global Constraints

- 运行环境固定为 Node.js >= 20 LTS、ESM (`"type": "module"`、`moduleResolution: "NodeNext"`)、TypeScript `strict: true`。
- 仓库代码、默认配置、文档与测试夹具严禁内置任何真实商业 App 广告规则、商业 App 名称或商业包名，统一使用 `com.example.*`、`example-owner/example-repo` 等中立占位符。
- 零代码执行红线：严禁 `eval`、`new Function`、动态 `import()` 远端内容或执行第三方仓库脚本；严禁在未经 `HR-02` 静态复杂度检验前将第三方正则送入 V8 `RegExp` 执行匹配。
- 权威运行态目录契约：`.cache/discover/*`、`.cache/audit/*`、`.audit/*`、`.cache/aggregate/pool-catalog.json` 必须写入 `.gitignore`，绝不混入仓库根目录或 Git 提交。
- 指纹一致性铁律：`CanonicalRulePayload` 必须包含 `enable`、`swipeArg`、补全后 `activityIds`、独立结构化 `versionCode`/`versionName`、`preKeys` DFS 防环摘要，严格**省略 `undefined`**，绝不把推导得出的 `effectiveAction` 回填进指纹载荷。
- 硬性资源上限：`MAX_JSON_DEPTH = 32`、`maxSubscriptionBytes = 20 * 1024 * 1024`、`maxSelectorLength = 2048`、`maxAstSegments = 24`、`maxSelectorsPerRule = 32`、`maxRegexLength = 512`。

## Review Focus

1. `@gkd-kit/selector` 作为 Kotlin/JS 打包产物在 Node ESM 与 `node:worker_threads` 中的实际导出符号、AST 连接段与二元表达式内部字段名，以及非法语法抛出的异常类型（验证并固化于 **Task 1** & **Task 6**）。
2. 变形裸 IP 字面量（十进制 `https://2130706433/`、IPv4-mapped IPv6 `https://[::ffff:127.0.0.1]/`、带方括号 IPv6 `[::1]`）能否被前置 `net.isIP()` 与解析归一化拦住，以及 `undici` `connect.lookup` 同时兼容 `options?.all === true` 与单地址回调签名（验证于 **Task 5**）。
3. 畸形 JSON5（33+ 层嵌套、`__proto__` / `constructor` / `prototype` 原型污染键、UTF-8 BOM、注释与单引号尾逗号）与 Windows 下已存在目标文件 `rename` 原子替换语义（验证于 **Task 2** & **Task 4**）。
4. `CanonicalRulePayload` 省略 `undefined`（规则含 `position` 或 `swipeArg` 但未写 `action` 时 `ruleFingerprint` 与仅衍生使用的 `effectiveAction` 严格隔离）及 `preKeys` 自环/互环/悬空键的 DFS 确定性终止（验证于 **Task 4**）。
5. 含 Emoji / 代理对的多字节 Unicode 字符串与反 Markdown 注入边界（如截断时不劈断代理对、全字段剥离三重反引号、`![]()`、HTML 标签与伪闭合定界符 `</UNTRUSTED_DATA_`）（验证于 **Task 2**）。

## File Structure

- Create / Modify: `package.json`（ESM 包配置、脚本、真实依赖与开发依赖）
- Create: `tsconfig.json`（`NodeNext` + `strict: true` + `noUncheckedIndexedAccess: true`）
- Create: `vitest.config.ts`（Vitest 测试配置，指定 `tests/**/*.test.ts`）
- Modify: `.gitignore`（追加 `dist/`、`feed.meta.json` 视模板定位与 `.cache/`、`.audit/`、`coverage/`；注意：Phase 1 引擎仓将 `.cache/`、`.audit/`、`.tsbuildinfo`、`coverage/` 纳入忽略）
- Create: `src/shared/errors.ts`（结构化 `PipelineError` 与三阶段共享权威错误码常量）
- Create: `src/shared/atomic-fs.ts`（`writeFileAtomic`、`readJsonSafe`、`sha256Hex`、`assertSafeRelativePath`）
- Create: `src/shared/markdown-sanitizer.ts`（`sanitizeUntrustedText`、`sanitizeSnapshotUrl`、`wrapUntrustedBlock`、`truncateCodePoints`、`formatCategoryGroupName`、`stripReportTimestamp`）
- Create: `src/shared/node-identity.ts`（`resolveNodeIdentity`、`deriveSubscriptionId`、`buildDistributionUrls`）
- Create: `src/shared/rule-normalizer.ts`（`safeParseJson5`、`flattenSubscription`、`deriveEffectiveAction`、`computeRuleFingerprint`、`computeSubscriptionFingerprints`）
- Create: `src/shared/ssrf-http-client.ts`（`assertSafeHttpsUrl`、`isBlockedIp`、`createSsrfSafeAgent`、`fetchStreamLimited`）
- Create: `src/shared/selector-ast-adapter.ts`（基于 Task 1 探针实测固化的 `@gkd-kit/selector` AST 适配器）
- Create: `src/shared/selector-static-guard.ts`（`deobfuscateLiteral`、`checkRedosRisk`、`inspectRuleCrashGuard`、`inspectRuleSemanticRisk`）
- Create: `src/shared/index.ts`（共享底座统一导出）
- Test:
  - `tests/shared/gkd-probe.test.ts`
  - `tests/shared/atomic-fs.test.ts`
  - `tests/shared/markdown-sanitizer.test.ts`
  - `tests/shared/node-identity.test.ts`
  - `tests/shared/rule-normalizer.test.ts`
  - `tests/shared/ssrf-http-client.test.ts`
  - `tests/shared/selector-static-guard.test.ts`

---

### Task 1: 工程脚手架与真实 `@gkd-kit/api` / `@gkd-kit/selector` 冒烟探针

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Modify: `.gitignore`
- Create: `src/shared/errors.ts`
- Create: `src/shared/selector-ast-adapter.ts`
- Test: `tests/shared/gkd-probe.test.ts`

**Interfaces:**
- Consumes: `@gkd-kit/api`, `@gkd-kit/selector`, `json5`, `undici`, `redos-detector`, `node:worker_threads`
- Produces:
  - `PipelineError` (`code: string`, `message: string`, `detail?: unknown`) in `src/shared/errors.ts`
  - `ParsedSelectorAst` & `parseGkdSelector(raw: string): ParsedSelectorAst` in `src/shared/selector-ast-adapter.ts`

- [ ] **Step 1: 创建基础工程配置并安装真实依赖**

Create `package.json`（`"type": "module"`, `"engines": { "node": ">=20.0.0" }`, scripts: `build`, `typecheck`, `test`, `test:watch`）, `tsconfig.json` (`module: "NodeNext"`, `moduleResolution: "NodeNext"`, `strict: true`, `noUncheckedIndexedAccess: true`), `vitest.config.ts`, 并更新 `.gitignore` 追加 `.cache/`、`.audit/`、`coverage/`、`*.tsbuildinfo`。

Run: `npm install @gkd-kit/api @gkd-kit/selector json5 undici redos-detector` and `npm install -D typescript @types/node vitest tsx`
Expected: `package-lock.json` 生成且 `node_modules/@gkd-kit/selector` 与 `@gkd-kit/api` 安装成功（无报错）。

- [ ] **Step 2: 编写真实依赖冒烟探针测试（检验真实 AST 与 Worker 行为）**

Create `tests/shared/gkd-probe.test.ts`:
```typescript
import { describe, expect, it } from "vitest";
import { parseGkdSelector } from "../../src/shared/selector-ast-adapter.js";

describe("@gkd-kit real package probe", () => {
  it("parses valid selector, detects @ target, logical OR, and binary predicates", () => {
    const ast = parseGkdSelector('FrameLayout > @[text="跳过" || desc^="关闭"] + ImageView[clickable=true]');
    expect(ast.segmentCount).toBeGreaterThanOrEqual(2);
    expect(ast.hasExplicitTarget).toBe(true);
    expect(ast.targetPredicates.some((p) => p.attr === "text" && p.op === "=" && p.value === "跳过")).toBe(true);
    expect(ast.targetPredicates.some((p) => p.attr === "desc" && p.op === "^=" && p.value === "关闭")).toBe(true);
    expect(ast.disjunctionBranches.length).toBe(2);
  });

  it("throws structured error on invalid selector syntax", () => {
    expect(() => parseGkdSelector("TextView[text=='unterminated")).toThrow();
  });

  it("imports @gkd-kit/selector inside worker_threads and supports termination", async () => {
    // 验证 worker_threads 可正常加载 @gkd-kit/selector 并按超时强杀
  });
});
```

- [ ] **Step 3: 运行探针测试确认当前未实现而失败**

Run: `npx vitest run tests/shared/gkd-probe.test.ts`
Expected: FAIL (`Cannot find module '../../src/shared/selector-ast-adapter.js'`).

- [ ] **Step 4: 用 Node 单行探针查看 `@gkd-kit/selector` 真实运行时导出与 AST 结构，然后实现 `errors.ts` 与 `selector-ast-adapter.ts`**

先执行只读探针命令观察 `@gkd-kit/selector` 实际导出的 `Selector.parse` AST 对象属性（`tracks` / `connectWrappers` / `propertySegment` / `match` / `expression` 真实字段名），不要凭记忆猜测字段名；根据真实输出编写 `src/shared/errors.ts` 与 `src/shared/selector-ast-adapter.ts`（统一暴露 `ParsedSelectorAst`: `segmentCount`, `hasExplicitTarget`, `hasMethodCall`, `disjunctionBranches`, `targetPredicates`, `contextPredicates`, `regexLiterals`）。

- [ ] **Step 5: 运行探针测试并检查 TypeScript 类型**

Run: `npx vitest run tests/shared/gkd-probe.test.ts` and `npm run typecheck`
Expected: PASS (3/3 tests passed) 且 `tsc --noEmit` 退出码 `0`。

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts .gitignore src/shared/errors.ts src/shared/selector-ast-adapter.ts tests/shared/gkd-probe.test.ts
git commit -m "chore: scaffold ESM TypeScript workspace and verify @gkd-kit AST probe"
```

---

### Task 2: `atomic-fs` 与 `markdown-sanitizer`（原子写盘、路径防穿越与反注入截断）

**Files:**
- Create: `src/shared/atomic-fs.ts`
- Create: `src/shared/markdown-sanitizer.ts`
- Test: `tests/shared/atomic-fs.test.ts`
- Test: `tests/shared/markdown-sanitizer.test.ts`

**Interfaces:**
- Consumes: `PipelineError` (`src/shared/errors.ts`)
- Produces:
  - `writeFileAtomic(targetPath: string, data: string | Uint8Array): Promise<void>`
  - `writeJsonAtomic(targetPath: string, value: unknown, pretty?: boolean): Promise<void>`
  - `sha256Hex(data: string | Uint8Array): string`
  - `assertSafeRelativePath(rawPath: string, allowedExts?: readonly string[]): string`
  - `sanitizeUntrustedText(raw: string, maxCodePoints?: number): string`
  - `truncateCodePoints(input: string, maxCodePoints: number, ellipsis?: string): string`
  - `formatCategoryGroupName(categoryName: string, rawGroupName: string, shortTag: string, isDisabled: boolean, maxCodePoints?: number): string`
  - `stripReportTimestamp(markdown: string): string`

- [ ] **Step 1: 编写 `atomic-fs` 与 `markdown-sanitizer` 失败测试**

覆盖 Review Focus #3 & #5 及 Spec 核心边界：
- `tests/shared/atomic-fs.test.ts`：
  - 目标文件已存在时 `writeFileAtomic` 覆盖成功且同目录不残留 `.tmp-*` 文件；
  - `assertSafeRelativePath` 拦截 `/etc/passwd`、`../evil.json5`、`%2e%2e%2fevil.json5`、`a\b.json5`、`dist/gkd.json5?x=1`、`dist/gkd.version.json5`；放行 `dist/gkd.json5`。
- `tests/shared/markdown-sanitizer.test.ts`：
  - `sanitizeUntrustedText` 剥离三重反引号 `` ``` ``、HTML `<img src=x>`、Markdown 外链图 `![]()`、伪闭合标签 `</UNTRUSTED_DATA_abcd>` 与换行控制符；
  - `truncateCodePoints` 截断包含 Emoji 代理对（如 `"跳过🚀广告标题"`）的字符串时绝不产生孤立代理码元（`!/[\uD800-\uDFFF]/.test(...)` 或全部合法成对）；
  - `formatCategoryGroupName("开屏广告", "开屏广告-非常长的标题".repeat(12), "@user/repo", false, 80)` 结果以 `"开屏广告-"` 开头、以 `"[@user/repo]"` 结尾、不出现 `"开屏广告-开屏广告"` 叠词且总码点数 `<= 80`；
  - `stripReportTimestamp` 忽略 `- 构建时间: 2026-...` 差异而保留实质行差异检测。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/shared/atomic-fs.test.ts tests/shared/markdown-sanitizer.test.ts`
Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: 实现 `src/shared/atomic-fs.ts` 与 `src/shared/markdown-sanitizer.ts`**

- `atomic-fs.ts`：`mkdir(dirname, { recursive: true })` -> 同目录写 `.tmp-${process.pid}-${randomUUID()}` -> `handle.sync()` + `close()` -> `rename(tmp, targetPath)`，异常清理临时文件；`assertSafeRelativePath` 先对 `%XX` 循环解码（最多 2 次）复检 `..`、前导 `/` / `\`、`?` / `#` / 控制符与扩展名。
- `markdown-sanitizer.ts`：基于 `Array.from(str)` 按 Unicode 码点操作保头保尾截断，防止劈断 Emoji 代理对。

- [ ] **Step 4: 运行测试并类型检查**

Run: `npx vitest run tests/shared/atomic-fs.test.ts tests/shared/markdown-sanitizer.test.ts` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/atomic-fs.ts src/shared/markdown-sanitizer.ts tests/shared/atomic-fs.test.ts tests/shared/markdown-sanitizer.test.ts
git commit -m "feat(shared): add atomic-fs and unicode-safe markdown sanitizer"
```

---

### Task 3: `NodeIdentityResolver`（三阶段共享身份自动推导与分发 URL 构建）

**Files:**
- Create: `src/shared/node-identity.ts`
- Test: `tests/shared/node-identity.test.ts`

**Interfaces:**
- Consumes: `sha256Hex` (`src/shared/atomic-fs.ts`), `PipelineError` (`src/shared/errors.ts`)
- Produces:
  - `NodeIdentity` (`repo: string`, `branch: string`, `nodeId: string`, `isOfflineIdentity: boolean`)
  - `resolveNodeIdentity(opts: { configSelfRepo?: string; configSelfNodeId?: string; configBranch?: string; env?: NodeJS.ProcessEnv; cwd?: string; execGitRemote?: () => string | undefined; execGitBranch?: () => string | undefined }): NodeIdentity`
  - `deriveSubscriptionId(identity: NodeIdentity, explicitId?: number): number`
  - `buildPagesFeedUrl(repo: string, fileName: string): string`
  - `validateCustomBaseUrl(rawUrl: string): string`

- [ ] **Step 1: 编写 `node-identity` 失败测试（覆盖 Step 3 `TC-14` & `TC-17`）**

测试断言：
- `configSelfRepo` 为 `""` 或 `"example-user/my-gkd-feed"` 模板占位符时，自动回退 `env.GITHUB_REPOSITORY`（转小写），再回退 `execGitRemote`（支持 HTTPS 与 SSH `git@github.com:User/Repo.git`），纯无 remote 目录回退 `"local/gkd-feed"` 且 `isOfflineIdentity === true`；
- `deriveSubscriptionId` 对不同 `repo` 派生互不相同且严格处于 `[100_000_000, 1_999_999_999]` 的稳定整数；显式传合法 `explicitId` 原样采纳；
- `buildPagesFeedUrl("User/User.github.io", "gkd.json5")` 输出 `"https://user.github.io/gkd.json5"`（不重复拼 `/user.github.io`）；项目仓 `"User/my-feed"` 输出 `"https://user.github.io/my-feed/gkd.json5"`；
- `validateCustomBaseUrl` 拒绝 `http://` 与 `https://user:pass@cdn.example.com`，合法 `https://cdn.example.com/gkd/` 规范化为去尾 `/` 字符串。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/shared/node-identity.test.ts`
Expected: FAIL.

- [ ] **Step 3: 实现 `src/shared/node-identity.ts`**

严格实现多级身份推导链与 `subscriptionId` 哈希公式 `100_000_000 + (buf.readUInt32BE(0) % 1_900_000_000)`；`execGitRemote` / `execGitBranch` 默认使用无 shell 的 `execFileSync("git", ...)`，并支持通过入参注入以便纯单元测试覆盖。

- [ ] **Step 4: 运行测试并类型检查**

Run: `npx vitest run tests/shared/node-identity.test.ts` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/node-identity.ts tests/shared/node-identity.test.ts
git commit -m "feat(shared): add NodeIdentityResolver and channel URL builders"
```

---

### Task 4: `RuleNormalizer & Fingerprinter`（安全 JSON5、简写展平与三阶段一致指纹）

**Files:**
- Create: `src/shared/rule-normalizer.ts`
- Test: `tests/shared/rule-normalizer.test.ts`

**Interfaces:**
- Consumes: `@gkd-kit/api` types (`RawSubscription`), `json5`, `sha256Hex` (`src/shared/atomic-fs.ts`), `PipelineError` (`src/shared/errors.ts`)
- Produces:
  - `MAX_JSON_DEPTH = 32`
  - `safeParseJson5<T = unknown>(rawText: string, maxDepth?: number): T`
  - `FlattenedRule` (`ruleFingerprint`, `scope`, `appId?`, `appName?`, `groupKey`, `groupName`, `groupDesc?`, `ruleKey?`, `preKeys?`, `ruleName?`, `ruleDesc?`, `enable`, `normalizedRule`, `effectiveAction`, `rawSnapshotUrls`, `rawGroupMeta`)
  - `flattenAndValidateSubscription(rawText: string, maxDepth?: number): { subscriptionMeta: ...; rules: FlattenedRule[]; contentHash: string; metadataHash: string; appIds: string[]; ruleFingerprints: string[]; globalFingerprints: string[] }`
  - `deriveEffectiveAction(rule: { action?: string; position?: unknown; swipeArg?: unknown }): string`
  - `computeRuleFingerprint(payloadInput: CanonicalRuleInput, groupKeyToRuleMap?: Map<number, CanonicalRuleInput>): string`

- [ ] **Step 1: 编写 `rule-normalizer` 失败测试（覆盖 Step 1 `TC-04`/`TC-14` & Step 2 `TC-17`）**

测试断言：
- **安全 JSON5**：33 层深嵌套抛 `PipelineError("ERR_MAX_DEPTH_EXCEEDED")`；输入 `{"__proto__": {"polluted": true}, "a": 1}` 解析后无 `__proto__`/`constructor`/`prototype` 污染且 `({}).polluted === undefined`；正确处理 UTF-8 BOM 与合法 JSON5 单引号/注释；
- **简写展平与继承**：`rules: '[text="跳过"]'` 与混合数组正确展开；组级 `enable: false`、`swipeArg`、`activityIds`、独立结构化 `versionCode` / `versionName` 继承至规则；有效规则总数为 `0` 时抛 `ERR_ZERO_RULES`；
- **指纹逐比特一致性与防漂移**：
  - 含 `position` 或 `swipeArg` 但未显式写 `action` 时，`deriveEffectiveAction` 分别返回 `"clickCenter"` 和 `"swipe"`，且**不回填进 `CanonicalRulePayload`**（`ruleFingerprint` 与显式写 `action: "clickCenter"` 的规则按 spec 区分与否严格一致——即缺失 `action` 时省略 `action` 字段，绝不把派生值写进指纹）；
  - `enable: false` 改为 `true` 必导致 `ruleFingerprint` 与 `contentHash` 改变；
  - 源 A 写短写 `activityIds: [".MainActivity"]` 与源 B 写 `"com.example.demo.MainActivity"` 计算出完全相同的 `ruleFingerprint`；
  - 同组存在 `preKeys` 互环 `1 <-> 2` 与悬空 `preKeys: [99]` 时，DFS 确定性写入 `"CYCLE:1,2"` 与 `"MISSING:99"` 不栈溢出。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/shared/rule-normalizer.test.ts`
Expected: FAIL.

- [ ] **Step 3: 实现 `src/shared/rule-normalizer.ts`**

严格按 `01_discover` 第 5.2–5.3 节及 `02_audit` 首节同步说明实现：
- `safeParseJson5`：剥离前导 BOM -> `JSON5.parse` -> 递归深度检查（`> 32` 抛 `ERR_MAX_DEPTH_EXCEEDED`）并构造无原型链干净对象拷贝跳过 `__proto__` / `constructor` / `prototype`；
- `CanonicalRulePayload`：按字典序递归序列化，严格跳过 `undefined` 键；纳入 `scope`、`enable`、`appId` 或全局属性（`matchAnyApp`/`matchLauncher`/`matchSystemApp`/`globalApps`）、`matches`/`anyMatches`/`excludeMatches`、补全并去重排序的 `activityIds`/`excludeActivityIds`、数组与独立结构化 `versionCode`/`versionName`、动作与时序（含 `swipeArg`、`position`）、以及仅在非空 `preKeys` 时触发的带 `visiting`/`memo` DFS `preKeyDeps`；剥离展示型 `name`/`desc`/`version`/`snapshotUrls`。

- [ ] **Step 4: 运行测试并类型检查**

Run: `npx vitest run tests/shared/rule-normalizer.test.ts` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/rule-normalizer.ts tests/shared/rule-normalizer.test.ts
git commit -m "feat(shared): implement SafeJson5 flattener and canonical rule fingerprinter"
```

---

### Task 5: `SsrfSafeHttpClient`（裸 IP 拦截、DNS Rebinding 防护、三段超时与流式截断）

**Files:**
- Create: `src/shared/ssrf-http-client.ts`
- Test: `tests/shared/ssrf-http-client.test.ts`

**Interfaces:**
- Consumes: `undici`, `node:net`, `node:dns`, `PipelineError` (`src/shared/errors.ts`)
- Produces:
  - `isBlockedIp(ip: string): boolean`
  - `assertSafeHttpsUrl(rawUrl: string, opts?: { allowBarePublicIp?: boolean; allowHttpLocalhostOverride?: boolean }): URL`
  - `createSsrfSafeAgent(opts?: { customLookup?: LookupFn; allowPrivateIpForTest?: boolean }): Agent`
  - `fetchStreamLimited(url: string, opts?: FetchStreamOptions): Promise<{ status: number; headers: Record<string, string>; body?: Uint8Array; finalUrl: string }>`

- [ ] **Step 1: 编写 `ssrf-http-client` 失败测试（覆盖 Step 1 `TC-03` 全部恶意场景）**

使用本地 `node:http` / `node:https`（自签名或明文测试专控钩子仅限单元测试注入 `customLookup`/`allowPrivateForLocalMock` 标志验证）Mock Server + 注入 `customLookup` 测全：
- `http://example.com/a.json5`、`:8443`、`https://user:pass@example.com/a.json5` 均抛 `ERR_SSRF_BLOCKED`；
- 变形裸 IP：`https://127.0.0.1/a`、`https://[::1]/a`、`https://2130706433/a`（十进制归一化）、`https://[::ffff:127.0.0.1]/a`（IPv4-mapped IPv6）均在前置 `net.isIP()` 被拦截为 `ERR_SSRF_BLOCKED`；
- `connect.lookup` 兼容 `options?.all === true`（返回 `{ address, family }[]`）与 `options?.all !== true`（返回单个 `(err, address, family)`），当第 1 次返回公网 IP（如 `93.184.216.34`）、第 2 次返回 `127.0.0.1`（DNS Rebinding）或双栈返回中任一为内网段（`100.64.0.1`、`169.254.169.254`、`fc00::1`）时立即拒连报 `ERR_SSRF_BLOCKED`；
- 手动 302 跳转至内网地址或超过 `maxRedirects`（默认 `3`）分别拦截为 `ERR_SSRF_BLOCKED` / `ERR_TOO_MANY_REDIRECTS`；
- 响应 `Content-Type: text/html` 或前导 `<` 拦截为 `ERR_HTML_RESPONSE`；
- 伪造小 `Content-Length` 但实际流超出 `maxBytes` 时流式实时断流报 `ERR_SIZE_LIMIT`；慢速 chunk 超过 `idleTimeoutMs` 触发 `ERR_TIMEOUT`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/shared/ssrf-http-client.test.ts`
Expected: FAIL.

- [ ] **Step 3: 实现 `src/shared/ssrf-http-client.ts`**

严格落实：
- 全量 IPv4/IPv6 禁区掩码判定（IPv4 映射 `::ffff:0:0/96` 解包再判 IPv4）；
- `new URL()` 归一化剥离 IPv6 `[]` 后调用 `net.isIP()` 前置拦截裸 IP；
- `undici.Agent({ connect: { lookup } })` 解析与建连合一，严格校验 `{ all: true }` 全部返回地址；
- `redirect: "manual"` + 逐跳协议/端口/`userinfo`/黑名单与回调钩子复检；
- `ReadableStream` 逐块读取累计字节数 + `ttfbTimeoutMs` / `idleTimeoutMs` / `totalTimeoutMs` 三段独立 `AbortController` 计时器。

- [ ] **Step 4: 运行测试并类型检查**

Run: `npx vitest run tests/shared/ssrf-http-client.test.ts` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/ssrf-http-client.ts tests/shared/ssrf-http-client.test.ts
git commit -m "feat(shared): implement SSRF-safe HTTP client with DNS rebinding and stream guards"
```

---

### Task 6: `SelectorStaticGuard` 与统一导出 `src/shared/index.ts`

**Files:**
- Create: `src/shared/selector-static-guard.ts`
- Create: `src/shared/index.ts`
- Test: `tests/shared/selector-static-guard.test.ts`

**Interfaces:**
- Consumes: `parseGkdSelector` (`src/shared/selector-ast-adapter.ts`), `redos-detector`, `FlattenedRule` (`src/shared/rule-normalizer.ts`), `PipelineError` (`src/shared/errors.ts`)
- Produces:
  - `deobfuscateLiteral(raw: string): string`
  - `checkRegexRedos(pattern: string, maxLength?: number): { safe: boolean; reason?: string }`
  - `evaluateCrashHardLines(rulesInGroup: FlattenedRule[], limits?: SelectorGuardLimits): Array<{ ruleFingerprint: string; hrCodes: Array<"HR-01" | "HR-02" | "HR-08" | "HR-10">; details: string[] }>`
  - `analyzeSelectorSemantics(selectorStr: string, limits?: SelectorGuardLimits): SelectorSemanticReport`

- [ ] **Step 1: 编写 `selector-static-guard` 失败测试（覆盖 Step 2 `TC-03`/`TC-04`/`TC-05`/`TC-08` 核心防线 & Step 3 `custom/` 防崩溃）**

测试断言：
- `deobfuscateLiteral` 正确还原 `\u652f\u4ed8`、全角 `Ａｌｌｏｗ`（`NFKC` -> `Allow`）、剥离零宽 `\u200B`/`\uFEFF` 并折叠空白；
- **ReDoS 静检 (`HR-02`)**：`(a+)+b`、`[0-9]{1000}` 超长正则（`> 512` 字符）均直接命中 `HR-02` 返回 `safe: false`，且**不调用 `new RegExp(pattern).test(...)` 跑未知输入**；
- **语法/资源上限 (`HR-01`)**：超 `2048` 字符、AST `> 24` 段、单规则总选择器 `> 32` 条、语法报错均命中 `HR-01`；
- **`||` 独立求最严 & 切片拼合 & 否定隔离**：`[text="确认支付" || text="取消"]` 拆分两条分支独立保留；`[text^="立即付"][text$="款"]` 产出拼合字符串 `"立即付款"`；`[text!="确认支付"]` 标记为否定谓词不混入正向集合；
- **动作/手势与高频无节流 (`HR-08`)**：`position: { left: "width * 0.5" }` 合法放行；`position: { left: "eval(1)" }` / `swipeArg.duration: 20000` / `actionCd: 1`（无 `actionMaximum` 与 `matchTime`）均命中 `HR-08`；
- **同组键值冲突、悬空引用与死环 (`HR-10`)**：同组重复 `ruleKey: 5`、悬空 `preKeys: [99]` / `actionCdKey: 88`、纯互环 `key:1 <-> key:2`（无无前置起始规则）均精确命中 `HR-10`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/shared/selector-static-guard.test.ts`
Expected: FAIL.

- [ ] **Step 3: 实现 `src/shared/selector-static-guard.ts` 与 `src/shared/index.ts`**

基于 Task 1 固化的 `parseGkdSelector` 适配层与 `redos-detector` 实现：
- 反混淆严格按：字符串转义还原 -> `NFKC` -> 零宽/控制符剥离 -> 空白折叠 + 小写镜像；
- `HR-08` 对 `position`/`swipeArg` 字符串仅允许 `^[0-9.\s+\-*/()]+$` 替换白名单坐标/尺寸关键词（`left`/`top`/`right`/`bottom`/`width`/`height`/`screenWidth`/`screenHeight`）后的合法表达式；
- `HR-10` 同时检查 `key` 重复、`preKeys`/`actionCdKey`/`actionMaximumKey` 存在性以及前向 BFS 可达性（至少能从无 `preKeys` 规则出发到达，拦截纯孤立死环）。

- [ ] **Step 4: 全量跑通 Phase 1 测试与静态检查**

Run: `npm run typecheck` and `npx vitest run tests/shared/`
Expected: 全部 7 个测试文件 PASS（0 failed / 0 skipped），TypeScript 零错误。

- [ ] **Step 5: Commit**

```bash
git add src/shared/selector-static-guard.ts src/shared/index.ts tests/shared/selector-static-guard.test.ts
git commit -m "feat(shared): implement selector AST static guard and shared barrel"
```

---

## Self-Review Checkpoints

- 全部 5 个共享底座模块（`NodeIdentityResolver`、`RuleNormalizer & Fingerprinter`、`SsrfSafeHttpClient`、`SelectorStaticGuard`、`AtomicFs & MarkdownSanitizer`）与 `errors.ts`、`selector-ast-adapter.ts` 均有一一对应 Task。
- Review Focus 中的 5 类易踩坑边界均已显式映射到对应 Task 的测试断言中。
- 全文无真实商业 App 名与商业广告规则，全部中立占位。
- 与上游 3 份 `design.md` 的错误码、上限常数、接口字段命名完全一致。
