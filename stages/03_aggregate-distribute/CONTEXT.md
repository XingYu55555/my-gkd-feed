# 03_aggregate-distribute - 按 App 聚合、规范与个人分发设计

One job: 细化可选池按 App 聚合裁剪逻辑、个人分发机制以及去中心化开放规范。

## Inputs
- Working (this run): `../01_discover/output/design.md`
- Working (this run): `../02_audit/output/design.md`
- Reference (every run): `../../_shared/vision-and-framing.md`

Do NOT load: 未经确认的外部假设；本仓库不内置任何商业 App 广告规则。

## Process
1. 若前置阶段的 `design.md` 缺失或为空，先停止并提醒补齐。
2. 与项目负责人敲定：多源规则去重与冲突解决策略、用户配置 Schema（App 勾选与分类过滤）、个人规则叠加方式、联邦元信息与开放规范文件格式、GitHub Actions 个人分发流程。
3. 将定稿后的 Step 3 详细设计写入 `output/design.md`，暂不编写实现代码。

## Outputs
- `design.md` -> `output/`

## Check
项目负责人审阅 `output/design.md`，确认规范简洁可由普通用户 Fork 落地且符合去中心化合规底线后放行，随后再转入编码实施计划。
