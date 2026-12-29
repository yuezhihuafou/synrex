# Synrex 全工作树变更审计（2026-10-27）

**后续状态：** 本文件是最初审计快照。四个无源码修改的构建工作树
已在此前清理，gateway 的 Git 主线引用通过已有 coordinator LAN SSH 安全
快进。最新的逐项回收和保留功能矩阵请以
`WORKTREE_REGRESSION_RECONCILIATION_20261027.md` 为准。

> 快照来源：coordinator 与 gateway 的本地 Git worktree、未提交状态和相对 GitHub main 的提交关系。所有原始工作树保留；它们不是自动发布或版本覆盖的授权。

**范围：** 审计时 coordinator 为 48 个 Worktree（包含本次新增的独立集成树），gateway 为 10 个。最初的 47 + 10 统计发生在集成树新建之前。基于路径的独立提交数量不是可安全合并的功能数量。

## 审核策略

- 主线只选择在当前生产基线上能验证的功能补丁；同名旧分支、重复提交和私有配置不直接合并。
- 不把 Research Harness/机器人研究专属业务内置于 Synrex Core；只读通用观测能力可独立集成。
- gateway 是可选计算节点，项目绑定默认没有配置；不默认改变机器人硬件执行节点。

## 已选择/排除的优化

| 来源 | 评估结论 |
|---|---|
| `492e8c6` | 可靠任务结果恢复、P012、对话 handoff：选择合并 |
| `5c8ce85` | 持久任务终端输出：选择合并并限制模型输出体积 |
| `a253055` | 通用多媒体、ROS2 只读快照、跨节点证据：选择合并 |
| `ee920a2` | 旧 Dev 测量统计回归：选择合并 |
| `6fccf9f` | Agent 可验证执行证据 + 可选 MemHub：选择合并（无第二权威） |
| `0794370`, `b5c5c06`, `edb104a` | Subagent 可复用 Context Pack、Serena 缓存、Git 检索：选择合并 |
| gateway 根工作树未提交补丁 | 逐项提取项目绑定、物理根协调、补丁冲突检查、相应测试 |
| `4351ab2`, `4aabe36`, `701806c` | 旧 P012/SSE/并行测试：已在现有主线或新实现覆盖，不整分支复制 |
| `584be81`, `4daea81`, `a3333d1`, `d64d956`, `ae8947f` | 被更完整通用 CLI 或观测管线覆盖，保留原版本供比较 |
| `fae1534`, `bffd415` | 品牌/旧 systemd 名称迁移，避免无测试破坏已有 OAuth/端口兼容性 |
| Research Harness、临时 QA、节点密钥配置、早期原始数据 | 不纳入 Synrex Core，保留原位置 |

## 全部 Worktree 状态（coordinator）

| Worktree | SHA | 超前/落后 main 的提交 | tracked/untracked 未提交 | 审计分类 |
|---|---|---|---|---|
| `DevSpace` | `69f4ac981` | 0/43 | 0/0 | 无独有提交 |
| `DevSpace-0571accb` | `1abf77083` | 1/3 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-0d39e6ed` | `4f219da85` | 0/84 | 53/60 | 有独立未提交修改，保留 |
| `DevSpace-19817826` | `fe712e2b6` | 0/283 | 0/2 | 有独立未提交修改，保留 |
| `DevSpace-1f2124ce` | `0125b1a2e` | 1/27 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-2079eace` | `d510ba8ff` | 0/35 | 0/0 | 无独有提交 |
| `DevSpace-3844de94` | `fc6b0a5b5` | 0/77 | 0/1 | 有独立未提交修改，保留 |
| `DevSpace-4a45e557` | `5c8ce85be` | 1/40 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-4d9f36a1` | `542501ca0` | 0/49 | 0/3 | 有独立未提交修改，保留 |
| `DevSpace-4fe5d08e` | `e4da79749` | 0/36 | 11/1 | 有独立未提交修改，保留 |
| `DevSpace-56fdfdf6` | `721e1da4d` | 1/36 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-58538019` | `701806ce8` | 2/9 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-65ea1395` | `c148b6a33` | 0/31 | 0/0 | 无独有提交 |
| `DevSpace-6a9820b6` | `d987fc067` | 0/32 | 0/0 | 无独有提交 |
| `DevSpace-6da8535e` | `3a594ed6c` | 0/27 | 0/0 | 无独有提交 |
| `DevSpace-793f2d35` | `10e11928d` | 0/0 | 0/0 | 无独有提交 |
| `DevSpace-7b03f818` | `e15bd9206` | 0/40 | 0/0 | 无独有提交 |
| `DevSpace-830863d3` | `a7e23b61f` | 0/35 | 0/0 | 无独有提交 |
| `DevSpace-85f252f4` | `e9114fbd9` | 0/3 | 0/0 | 无独有提交 |
| `DevSpace-91a7d925` | `59c92467c` | 0/36 | 0/0 | 无独有提交 |
| `DevSpace-94b56b49` | `a253055e3` | 1/32 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-9a802929` | `69f4ac981` | 0/43 | 11/1 | 有独立未提交修改，保留 |
| `DevSpace-9e1299d4` | `c21a6b115` | 1/43 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-a09a35fb` | `aa1e668d0` | 1/43 | 2/5 | 有独立未提交修改，保留 |
| `DevSpace-a5e16c32` | `d510ba8ff` | 0/35 | 0/0 | 无独有提交 |
| `DevSpace-a97e0a18` | `69f4ac981` | 0/43 | 0/1 | 有独立未提交修改，保留 |
| `DevSpace-b3fd255d` | `a3333d142` | 5/43 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-b5952774` | `4f219da85` | 0/84 | 1/2 | 有独立未提交修改，保留 |
| `DevSpace-b63fad9a` | `9438b6b8e` | 0/5 | 0/0 | 无独有提交 |
| `DevSpace-e90486bb` | `a0096ce2e` | 1/43 | 1/1 | 有独立未提交修改，保留 |
| `DevSpace-e9eaf0b5` | `cbcf1df20` | 0/60 | 0/4 | 有独立未提交修改，保留 |
| `DevSpace-ea2f529e` | `c186f2cfe` | 0/2 | 0/0 | 无独有提交 |
| `DevSpace-ebcbfffb` | `fae153437` | 1/40 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-f4cdd2e2` | `492e8c622` | 1/5 | 0/0 | 独有提交需评估/去重 |
| `devspace-task-protocol-serena` | `2887dd653` | 0/94 | 0/0 | 无独有提交 |
| `DevSpace-7d956279-6d530463` | `cbcf1df20` | 0/60 | 0/4 | 有独立未提交修改，保留 |
| `DevSpace-7d956279-df2e4432` | `ee920a2e1` | 1/60 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-19817826-7e5912be` | `fe712e2b6` | 0/283 | 0/4 | 有独立未提交修改，保留 |
| `build-mailbox-prod-20261020` | `fc6b0a5b5` | 0/77 | 0/0 | 无独有提交 |
| `build-quality-20261021` | `4140fa2be` | 0/76 | 0/0 | 无独有提交 |
| `build-quality-v2-20261021` | `a8525f718` | 0/75 | 0/0 | 无独有提交 |
| `build-recovery-v2-20261021` | `4e6df1b7b` | 0/72 | 0/0 | 无独有提交 |
| `build-v1-acceptance-20261021-3974a10` | `3974a10d1` | 0/70 | 0/0 | 无独有提交 |
| `build-v1-progress-legacy-v2-020ec03` | `020ec03ed` | 0/68 | 0/0 | 无独有提交 |
| `build-v1-recovery-3367d6a` | `3367d6a3b` | 0/64 | 0/0 | 无独有提交 |
| `.staging-synrex-m1-v1` | `6d05d3f24` | 0/83 | 0/0 | 无独有提交 |
| `DevSpace-bd4add3d` | `0fe38da10` | 9/0 | 15/0 | 有独立未提交修改，保留 |
| `candidate-src` | `860a1a592` | 1/84 | 0/0 | 独有提交需评估/去重 |

## gateway 全部 Worktree 状态

| Worktree | SHA | 超前/落后 main 的提交 | tracked/untracked 未提交 | 审计分类 |
|---|---|---|---|---|
| `DevSpace` | `bffd415ba` | 1/43 | 14/46 | 有独立未提交修改，保留 |
| `DevSpace-5902de48` | `bffd415ba` | 1/43 | 7/5 | 有独立未提交修改，保留 |
| `DevSpace-5917b5c0` | `4daea81e1` | 12/43 | 0/1 | 有独立未提交修改，保留 |
| `DevSpace-5fbe95ac` | `a3333d142` | 5/43 | 0/1 | 有独立未提交修改，保留 |
| `DevSpace-8f6cb721` | `f7a14a76a` | 10/43 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-bb78b18a` | `584be814e` | 6/43 | 0/1 | 有独立未提交修改，保留 |
| `DevSpace-e3d6a2c7` | `a3333d142` | 5/43 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-e4ada141` | `4351ab2a8` | 13/43 | 0/0 | 独有提交需评估/去重 |
| `DevSpace-ffe8c1cf` | `bffd415ba` | 1/43 | 10/3 | 有独立未提交修改，保留 |
| `devspace-task-protocol-serena` | `2887dd653` | 0/94 | 0/0 | 无独有提交 |
