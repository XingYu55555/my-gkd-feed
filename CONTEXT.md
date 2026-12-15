# GKD 个人订阅规范与流水线 - 流水线总览

核心主线：从 GitHub 发现并验活公开订阅源 -> 确定性静态筛查与终审把关入可选池 -> 按 App 聚合裁剪并分发至个人 GitHub 仓库。

| 阶段 | 单一职责 | 阶段契约 |
|---|---|---|
| `01_discover` | 公开订阅源发现与四维验活 | [CONTEXT.md](stages/01_discover/CONTEXT.md) |
| `02_audit` | 静态筛查 + 人工终审（AI 仅提供可选建议）入池 | [CONTEXT.md](stages/02_audit/CONTEXT.md) |
| `03_aggregate-distribute` | 按 App 聚合、制定开放规范与个人分发 | [CONTEXT.md](stages/03_aggregate-distribute/CONTEXT.md) |

- **Factory（稳定参考）**：[vision-and-framing.md](_shared/vision-and-framing.md)
- **Product（阶段产物）**：各阶段目录内的 `output/`

状态以磁盘文件为准：当某阶段 `output/` 下出现对应产出物且通过其 `## Check` 门禁时，该阶段才视为完成。仅用于 Git 占位的 `.gitkeep` 不计作完成。
