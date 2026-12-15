# GKD 个人订阅规范与流水线 - 工作区入口

本工作区用于分阶段设计与构建一套去中心化 GKD 个人订阅规范及 3 步自动化流水线（找活源 -> 审核入池 -> 按 App 聚合与个人分发）。

## 目录导航

| 路径 | 职责 |
|---|---|
| `CONTEXT.md` | 一屏总览：三阶段流水线结构与状态判定规则 |
| `_shared/` | 稳定参考（Factory）：跨阶段不变的项目定界、红线原则与共享规范 |
| `stages/` | 按顺序编号的 3 个工作阶段，每阶段自带 `CONTEXT.md` 契约与 `output/` 产物目录 |
| `_tools/` | 工作区校验脚本；`links.py` 校验所有相对链接与输入路径 |

## 按当前任务路由

| 场景 | 先读这里 | 停在何处 |
|---|---|---|
| 新会话刚进入、确认全局与进度 | [CONTEXT.md](CONTEXT.md) 与 [vision-and-framing.md](_shared/vision-and-framing.md) | 扫描各阶段 `output/` 汇报状态 |
| 细化 Step 1（找活源） | [01_discover](stages/01_discover/CONTEXT.md) | 该阶段 `## Check` |
| 细化 Step 2（审核入可选池） | [02_audit](stages/02_audit/CONTEXT.md) | 该阶段 `## Check` |
| 细化 Step 3（按 App 聚合与分发） | [03_aggregate-distribute](stages/03_aggregate-distribute/CONTEXT.md) | 该阶段 `## Check` |
| 校验工作区链接完整性 | 运行 `python -I _tools/links.py` | 确认输出 `0 broken` |

## 两条硬约束

1. **检查门禁**：上一阶段的 `## Check` 未通过前，不进入下一阶段，也不提前编写实现代码。
2. **中立与隐私红线**：本仓库不内置任何商业 App 广告规则；不向公网上传任何个人手机快照；不执行陌生仓库的构建脚本。
