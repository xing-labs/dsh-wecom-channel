# dsh-wecom-channel

让企业微信成为 DeepSeek Harness（DSH）的会话入口。规划支持在私聊或群内 @ 机器人发起任务、追问、查看进度和停止自己的任务。业务插件可以注册自己的命令。

**当前进度**　已提供可加载的 DSH 组合包、Cordis 服务和命令注册机制。企微长连接、身份校验、消息路由和 DSH 会话执行仍在规划中。当前版本不连接企业微信，也不需要机器人密钥。

企微文档、日历、会议、待办、主动发信与办公授权沿用 [DSH 官方连接器](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/connector/wecom)。本项目可以独立加载，详见[功能边界、架构与验收计划](docs/architecture.md)。

## 本地开发

开发基线为 Node.js 26、pnpm 12.31.0 和 DSH 0.4.0-rc.1。在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

测试会先编译源码，再使用 Node.js 测试运行器验证命令注册、重名保护与 Cordis 的加载和卸载。单独构建可运行 `pnpm run build`。

## 验证组合包

构建后可在临时 DSH 目录检查配置。子 Shell 退出后，原有的 DSH 配置目录不受影响。

```sh
(
  export DSH_HOME="$(mktemp -d)"
  dsh plugin --profile channel-test add "$PWD"
  dsh --profile channel-test --dump-config
)
```

输出应包含名为 `dsh-wecom-channel` 的插件行。该命令只检查配置组装，不会连接机器人。

## 注册业务命令

业务插件通过 `inject` 声明服务依赖，在 `ctx.effect` 中注册命令，卸载时自动注销。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from 'dsh-wecom-channel'

export const inject = ['wecomChannel']

export function apply(ctx: Context) {
  ctx.effect(() =>
    ctx.wecomChannel.commands.register('/日报', async (event) => {
      await event.reply('日报已生成。')
    }),
  )
}
```

示例展示注册方式。真实会话需要后续接入机器人和授权路由。`/help`、`/new`、`/status`、`/result` 和 `/stop` 已预留给系统，业务插件不能覆盖。
