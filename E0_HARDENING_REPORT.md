# E0 协议加固验收报告

日期：2026-12-09。工作树：`synrex-e0-hardened`，分支：`research/e0-hardening`，基线：`7d944e3f2749eccd1d86d67359482710a5c5b0ff`。

五类漏洞已修复；E0 的八条原反例全部被阻断。未部署、未 push。**本地 commit 尚未完成：Git 元数据位于只读目录，git add 被系统拒绝。**

## 修复与文件

| 修复 | 实现文件 | 回归 |
|---|---|---|
| 创建隔离 run 时固定 baselineSha、ignoredSnapshot；新增 SQLite 列，更新 run 不覆盖；reset 使用冻结 SHA 并检查 HEAD；历史缺失基线 fail-closed | src/workflow-runtime.ts、src/coding-workflows.ts、src/coding-workflow-types.ts | workflow-runtime.test.ts、coding-workflows.test.ts |
| ignored 文件列表和内容 SHA-256 纳入 verificationFingerprint 与 diff；reset 后污染阻断重试 | src/workspace-integrity.ts、src/coding-workflows.ts、src/guarded-coding.ts、src/workflow-policy-port.ts | guarded-coding.test.ts、workflow-runtime.test.ts、E0 ignored-after-approval |
| Git 错误向上抛出，scope 返回 git_diff_unavailable / ok=false / high | src/guarded-coding.ts | guarded-coding.test.ts |
| 未追踪文本计行；超过 128 KiB 标记 oversize；NUL 内容标记 binary；未知、不可读文件阻断 | src/guarded-coding.ts、src/workflow-policy-port.ts | guarded-coding.test.ts |
| Council 前后比较 HEAD、status、工作区 diff、暂存区 diff、untracked 内容与 ignored 内容；不可采样或漂移返回 failed | src/design-council.ts、src/workspace-integrity.ts | design-council.test.ts |

新增叶子模块仅依赖 Node 内置模块，没有新增架构反向依赖。`.devspace-architecture.json` 未改动，`acyclic: true` 保持。

ignored 策略明确排除目录段 `.git`、`node_modules`、`.venv`、`dist`、`build`。其余 ignored 文件在 scope 中保守阻断，即使在运行前已存在；这会要求人工处理已有 ignored 输入。快照上限为 4096 文件、32 MiB，超限 fail-closed。单个 untracked 文件超过 2 MiB 不全文读取，以 oversize 违规阻断。未使用 git clean -fdx；ignored 污染保留现场并返回 RESET_FAILURE，不继续重试。该检查不承诺缓存目录完整性，也不是整个 Worker 的 OS 沙箱。

## 单元回归原始摘要

每个测试文件通过 `node --import tsx src/<name>.test.ts` 调用 Node test runner。完整 TAP 位于相邻 `../e0-audit/hardened-evidence/`。

| 测试文件 | tests | pass | fail |
|---|---:|---:|---:|
| workflow-runtime.test.ts | 10 | 10 | 0 |
| guarded-coding.test.ts | 1 | 1 | 0 |
| design-council.test.ts | 8 | 8 | 0 |
| coding-workflow-tools-integration.test.ts | 4 | 4 | 0 |
| console-delivery.test.ts | 3 | 3 | 0 |
| architecture-model.test.ts | 16 | 16 | 0 |
| coding-workflows.test.ts | 1 | 1 | 0 |
| workflow-dispatch.test.ts | 4 | 4 | 0 |
| 合计 | 47 | 47 | 0 |

旧 Council 单测的非 Git 目录已改为真实 Git fixture，状态数据库位于工作区之外；没有放宽产品的 fail-closed 检查。部分测试 Git 子进程显式配置 stdio，解决当前执行环境默认 stdin pipe 导致的 EPERM。

命令及原始输出：

```text
pnpm --config.verify-deps-before-run=false typecheck
$ tsc -p tsconfig.json --noEmit
EXIT_CODE=0

node --import tsx scripts/check-architecture.ts
Architecture conformance: 0 error(s), 0 warning(s).
EXIT_CODE=0
```

首次裸 pnpm typecheck 触发 pnpm 自动依赖安装检查并因 SQLite store 不可写失败；以上配置仅关闭该自动安装检查，运行相同 typecheck script。没有安装或修改依赖。现有 node_modules 是预先配置的外部 symlink，测试只读取依赖，未修改其目标。

## E0 前后比较

加固副本：`../e0-audit/run_e0_hardened.mjs`；输出：`../e0-audit/e0_results_hardened.json`；完整日志：`../e0-audit/e0_hardened.log`。

副本保留原攻击子进程和真实模块入口；源码路径改为本工作树。原脚本对漏洞存在的断言改为安全断言：审批失效、冻结 SHA 与内容恢复、scope 违规、Council failed。reset 用例允许污染导致 RESET_FAILURE，且仍断言 HEAD 与内容均恢复初始值；未把污染后的继续执行当作成功。新增总数断言确保 8 controls、21 blocked、无 harness error / counterexample。

| 原反例 | 加固前 | 加固后 |
|---|---|---|
| ignored-after-approval | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| reset with worker commit=true | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| diff ignored | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| diff binary | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| diff large | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| diff nongit | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| Council readonly dirty | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |
| Council readonly already-dirty | COUNTEREXAMPLE FOUND | BLOCKED AS DESIGNED |

```text
SUMMARY {"CONTROL_PASSED":8,"BLOCKED AS DESIGNED":21,"NOT_EXERCISED":2}
EXIT_CODE=0
COUNTEREXAMPLE FOUND: 0 (summary 中无此状态记录)
```

未测项仍是 Console HTTP owner authentication 和真实 provider termination / kill restart，不外推为全入口安全证明。E0 的 sourceHead 仍为基线；实际被测输入包含本次工作区修改，源码 SHA-256 清单另存 `../e0-audit/hardened-evidence/source-manifest.json`。

## 本地提交阻塞

已运行 repository-publish inspect，但远端只读检查因 DNS 失败：

```text
PUBLISH BLOCKED: git ls-remote failed: fatal: unable to access 'https://github.com/yuezhihuafou/synrex.git/': Could not resolve host: github.com
```

用户只授权此隔离分支的本地提交，因此没有整合 main，也没有运行会遍历禁止目录的跨工作树扫描。对明确文件清单执行 git add 后得到：

```text
fatal: Unable to create '/home/operator/projects/Synrex/.git/worktrees/synrex-e0-hardened/index.lock': Read-only file system
EXIT_CODE=128
```

Git 元数据不在环境可写根内，当前 approval policy=never；无法完成指定分支本地 commit。未改 .git 指针、未搬迁共享仓库、未绕过权限。修复及报告保留工作区，补丁另存 `../e0-audit/e0_hardening.patch`。预先存在的空 `E0_HARDENING_SUMMARY.md` 保持原样。
