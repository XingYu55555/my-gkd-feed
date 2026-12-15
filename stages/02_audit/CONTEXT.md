# 02_audit - 规则审核入可选池设计

One job: 在 Step 1 输出基础上，细化「确定性静态筛查 + 默认人工终审 / 可选 AI 替人审核」的详细设计。

## Inputs
- Working (this run): `../01_discover/output/design.md`
- Reference (every run): `../../_shared/vision-and-framing.md`

Do NOT load: `03_aggregate-distribute` 的内容；不得偏离“零 AI 依赖即可完整运行”原则。

## Process
1. 若 `../01_discover/output/design.md` 不存在或为空，先停止并提醒完成 Step 1。
2. 与项目负责人逐项敲定：三态流转（`PASS` / `REVIEW` / `REJECT`）、确定性静态检测清单、版本语义 Diff 与缓存机制、默认人工终审及网页版 AI 导出格式、可选“替人审核”插件接口与防注入/防假快照策略。
3. 将定稿后的 Step 2 详细设计写入 `output/design.md`，暂不编写实现代码。

## Outputs
- `design.md` -> `output/`

## Check
项目负责人审阅 `output/design.md`，确认无需 AI API 即可完整跑通、且可选替审协议不越权覆盖硬红线后放行；未确认前不进入 `03_aggregate-distribute`。
