# 本地运行与 CLI 参考

返回 [README](../README.md)

---

## 环境准备

- Node.js `24.x`（最低 `24.16.0`，与 CI 基线一致）
- `pnpm@12.15.0`、Git

```bash
# 1. 安装依赖并编译
pnpm install
pnpm build

# 2. 从 config/*.example.json 初始化缺失的活跃配置
node build/composition/cli/index.js init

# 3. 串联运行完整三阶段流水线（discover -> audit -> aggregate）
node build/composition/cli/index.js run
```

纯本地使用无需提交任何文件。`config/*.json` 的活跃配置、个人规则和发布产物默认被 Git 忽略。若要让个人仓库的 Actions 接管，先确认仓库可见性，再显式选择要同步的文件：

```bash
git add -f -- config/subscribe.json
git diff --cached
```

检查后再提交并推送。首次同步其他配置或 `custom/` 规则也要逐个指定文件；公开仓库会公开这些内容。未同步的配置在 Actions 中使用示例默认值。不要强制添加整个目录。发布工作流只暂存订阅、版本、报告和联邦声明。

`--allow-empty-output` 仅用于确认清空已有订阅，恢复规则会延续版本号。如果历史产物损坏，请从同一正常提交恢复 `dist/gkd.json5` 和 `dist/gkd.version.json5`，不要删除历史来重置版本。

---

## 完整命令列表

所有命令均通过 `node build/composition/cli/index.js <command>` 调用：

| 命令 | 说明 |
|---|---|
| `init` | 从 `config/*.example.json` 初始化缺失的 `config/*.json` |
| `run [--force-bump] [--allow-empty-output] [--json]` | 一键串联运行 `discover -> audit -> aggregate` |
| `discover [--json]` | Step 1：探测公开订阅源、静态定位与验活，写入 `.cache/discover/` |
| `audit [--json]` | Step 2：运行确定性静态筛查与账本增量复用，产出 `.cache/audit/audit-pool.json` 与 `.audit/` |
| `audit review [--json]` | 终端交互式（TTY）逐条终审 `.audit/pending-review.json` 并写回 `config/audit-decisions.json` |
| `audit import-decisions <file> [--json]` | 导入人工或网页版 AI 产出的决断 JSON（自动剥离高危特权字段） |
| `audit prune-decisions [--older-than-days <days>] [--json]` | 清理 `config/audit-decisions.json` 中已失效或过期的决断记录 |
| `subscribe refresh-catalog [--json]` | 基于 `audit-pool.json` 与 `custom/` 重建 `.cache/aggregate/pool-catalog.json` |
| `subscribe list-apps [--query <kw>] [--category <key>] [--source <id>] [--json]` | 搜索可用 App 与当前订阅状态 |
| `subscribe add <appId...>` / `subscribe remove <appId...>` | 增删 `config/subscribe.json` 中的订阅包名 |
| `subscribe select` | 终端交互式多选要订阅的 App（需在 TTY 环境运行） |
| `subscribe preview [--json]` | 只读干跑聚合预览，不改写 `dist/` 或 `feed.meta.json` |
| `aggregate [--force-bump] [--allow-empty-output] [--strict-custom] [--json]` | Step 3：100% 离线按 App 聚合编译并生成 `dist/` 与 `feed.meta.json` |
| `print-policy-hash` | 输出 `auditPolicyVersion` 确定性指纹，用于 CI 滚动缓存隔离 |

---

## 开发与校验命令

本地修改代码或文档后，提交前请运行：

```bash
pnpm run verify
python -I _tools/links.py
```
