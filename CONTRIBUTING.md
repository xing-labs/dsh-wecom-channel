# 贡献指南

使用 `.node-version` 指定的 Node.js 主版本和 `package.json` 中的 pnpm 版本。在独立分支开发，首次运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm exec lefthook check-install
pnpm run check
```

## 修改与验证

- 根据[源码入口](docs/architecture.md#源码入口)选择模块。通道和会话通过 `contracts` 协作，具体实现由 `runtime` 组装。设置页只依赖浏览器端模块和共享接口。
- 测试放在 `tests/` 下，命名为 `*.test.ts` 或 `*.test.tsx`。公共夹具放在 `tests/fixtures.ts`。优先在已有用例中覆盖变更涉及的行为，使用模拟凭据和请求。
- 修改依赖时同步更新锁文件。直接依赖的 DSH 包与 `engines.dsh` 使用相同的确切版本，开发和宿主共用的依赖保持声明一致。Zod 与 DSH 存储域同步升级。
- 新版本发布满 60 分钟后再引入。用 `pnpm permissions check` 检查依赖申请的权限，在 `pnpm-workspace.yaml` 中逐项声明。当前允许 Lefthook 安装钩子，关闭 tsdown 的技能安装。
- 提交前运行 `pnpm run check`。改动包入口、发布文件或安装依赖时，再运行 `pnpm run release:pack`。预演会在临时目录用 npm 安装实际压缩包，需要能访问依赖源。

## 提交与合并

提交信息遵守 Conventional Commits，例如 `fix(session): 避免重启后重复提交任务`。钩子会重新暂存自动修复的文件，提交前后请核对变更范围。

通过 PR 合入 `main`。在 PR 中说明行为变化、验证结果和未覆盖的场景。涉及配置、兼容性或存储格式时，补充升级和回退方式。合并前须通过 `check`，该作业会校验 PR 中的提交信息并执行完整检查。

发布由维护者手动触发，步骤见[版本与手动发布](README.md#版本与手动发布)。
