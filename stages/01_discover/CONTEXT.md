# 01_discover - 公开订阅源发现与验活设计

One job: 拍板 Step 1 遗留取舍，并输出「找活源」模块的详细设计文档。

## Inputs
- Reference (every run): `../../_shared/vision-and-framing.md`

Do NOT load: 其他阶段目录的契约或产物；不在此阶段展开 Step 2 或 Step 3 的详细设计。

## Process
1. 核对参考文档中 Step 1 的已有共识与 2 项待拍板取舍（新发现活源准入方式、`STALE` 停更判定天数阈值）。
2. 与项目负责人对齐取舍后，细化候选源入口、静态产物 4 级定位、四维验活指标、防联邦互聚套娃数据结构及失败降级策略。
3. 将定稿后的 Step 1 详细设计写入 `output/design.md`，暂不编写实现代码。

## Outputs
- `design.md` -> `output/`

## Check
项目负责人审阅 `output/design.md`，确认源发现边界、安全红线（绝不执行陌生仓库构建脚本）与输出数据结构无误后放行；未确认前不进入 `02_audit`。
