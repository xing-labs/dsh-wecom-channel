# @xing-labs/dsh-wecom-channel

通过企业微信智能机器人私聊或群内 @ 使用 DeepSeek Harness（DSH）。v0.1 支持文本对话、连续追问、流式回复、中文快捷指令、任务操作卡片，以及业务插件注册命令。一个常驻 DSH Host 管理一个机器人。默认私聊按成员、群聊按群自动创建工作区，也可固定使用已有工作区。

通道可以独立运行。企微文档、日历、会议、待办、主动发信与办公授权沿用 [DSH 官方连接器](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/connector/wecom)。详细分工见[架构与验收计划](docs/architecture.md)。

## 安装到 DSH Web

开发和验证基线为 Node.js 26、pnpm 12.31.0 和 DSH 0.4.0-rc.2。请先在 DSH 中配置可用模型，再选择一种安装方式。若已安装旧的无组织前缀包，请先备份配置并移除旧包，避免重复注册 `wecom-channel`。

**从源码安装**，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm run build
dsh plugin --profile web add "$PWD"
```

**从 npm 安装**，默认安装最新正式版。指定版本可在包名后加 `@0.1.2`，试用预发布版可加 `@next`。

```sh
dsh plugin --profile web add @xing-labs/dsh-wecom-channel
```

**从 GitHub Release 安装**，下载同一版本的 `.tgz` 和 `.tgz.sha256`，在下载目录校验后安装。以下以 0.1.2 为例，也适用于本地打包的产物。

```sh
shasum -a 256 -c xing-labs-dsh-wecom-channel-0.1.2.tgz.sha256 &&
  dsh plugin --profile web add "$PWD/xing-labs-dsh-wecom-channel-0.1.2.tgz"
```

重启使用 `web` 配置的 DSH，在「插件 → 企业微信会话」中设置。**机器人默认关闭，首次配对无需启用机器人。**

1. 先在企微端创建并保存 API 模式的智能机器人，再回到 DSH 填写 Bot ID 和 Bot Secret，点击「保存配置」。Bot Secret 交给 DSH 凭据服务，配置文件只保留引用名，默认是 `WECOM_BOT_SECRET`。更换密钥前先关闭「启用机器人」并保存配置。
2. 点击「添加成员」[用验证码配对](#验证码配对)，或手动填写允许访问的成员 UserID，再保存配置。保存机器人凭据和至少一名成员后，「启用机器人」开关才可用。工作区默认选中「自动创建工作区」，也可以选择已有工作区。
3. 「对话模型」默认跟随 DSH。也可以为企微私聊和群聊选择固定模型，并在支持的模型下设置「推理等级」。这两项设置只影响企微对话。
4. 需要群聊时点击「添加群聊」配对，或手动填写允许的群 ChatID。群和发言成员都要获准。若回调已去掉机器人的 @ 前缀，显示名可留空。此时插件会忽略正文仍以 `@` 开头的群消息，包括 `@Override` 或 `@同事` 开头的内容。若回调保留前缀，请在配对前保存机器人显示名，例如 `小助手`，此时仅接受以 `@小助手 ` 开头的普通群消息。
5. 打开「启用机器人」并保存配置。等「机器人状态」显示「在线」后，再私聊发送 `/help` 和一条普通消息。只有 Host 运行期间才能收消息。请勿用另一个实例同时连接同一机器人。

### 验证码配对

在「插件 → 企业微信会话 → 设置」中找到「验证码配对」。每次只能发起一个配对，页面生成的 `/bind` 命令包含 6 位一次性验证码，5 分钟内有效。请使用当前页面的完整命令。

- **添加成员**　让要添加的成员私聊机器人发送该命令。不要把成员配对码发到群里。设置页会显示发送人的 UserID。
- **添加群聊**　先保存至少一名允许访问的成员。请该成员在目标群中从 @ 列表选中机器人，空一格再粘贴完整命令并发送。若回调保留 @ 前缀，名称必须与已保存的机器人显示名完全一致。设置页会显示群 ChatID 和发送人的 UserID，仅将群 ID 填入群名单。

**企微里不会收到配对回复。** 请在原设置页核对 ID，点击「确认填入」，再点击「保存配置」使名单生效。已在名单中的 ID 不会重复添加。也可以直接在名单里编辑，多个 ID 用逗号或换行分隔。群名单留空即关闭群聊。

机器人关闭时，配对会临时连接企微，只处理配对命令，匹配、取消或超时后自动断开。此时「机器人状态」仍显示「已关闭」。请先确认没有其他实例在使用同一机器人。机器人在线时，配对会复用已有连接，普通对话按已保存的权限继续处理。

如果提示「配对失败」，请先确认已在企微端保存机器人，再核对 Bot ID 和 Bot Secret，并检查 DSH 所在设备能否连接企微。DSH 显示凭据「已配置」只代表能找到已保存的凭据。

### 对话模型

- **跟随 DSH**　每条普通消息都读取当前 DSH 默认模型及其推理等级。设置页会显示当前等级，切回跟随时会清除企微单独设置的等级。旧配置无需补填。
- **固定模型**　选择提供方和模型后，可按 DSH 原生菜单提供的选项调整推理等级。切换模型时使用新模型的默认等级。`Default` 表示由提供方决定推理等级。模型不提供推理等级时隐藏该选项。
- **生效时间**　保存后从下一条普通消息开始使用新设置。模型或等级不可用时会提示检查配置，不会自动改用其他模型或等级。查询结果、停止任务等命令不依赖模型列表。
- **会话历史**　切换模型会保留工作区和上下文，新模型能收到当前会话的历史内容。若不希望共享历史，请在下一条普通消息前发送 `/new`。

### 工作区与会话

- **自动创建**　首条需要模型处理的已授权普通消息会创建工作区。私聊每位成员一个，群聊每个群一个。同群不同成员分别使用自己的会话。未授权消息、重复投递和命令不会新建工作区。
- **显示名称**　默认名类似 `企微私聊 · 8F3A21BC` 或 `企微群聊 · 905E71D3`。消息回调不保证包含姓名和群名，可直接在 DSH 侧栏重命名作为备注。重命名、重启或发送 `/new` 都会保留原工作区。
- **目录**　自动工作区位于 `$DSH_HOME/wecom-workspaces/`，默认在 `~/.dsh/wecom-workspaces/` 下。目录名由机器人 ID、私聊或群聊类型及相应的完整 ID 计算。请保留独立目录，避免给自动工作区追加业务项目目录。创建失败时检查目录权限，插件不会改用其他工作区。
- **手动指定**　选择已有工作区后，所有获准会话都使用该工作区。指定工作区失效时需重新选择或切回自动创建。升级前已保存的工作区 ID 继续生效。切换模式不会搬迁或删除历史会话，恢复原配置可以重新使用原绑定。回退到仅支持固定工作区的旧版前，请先选择已有工作区并保存。
- **删除或归档会话**　在 DSH 删除或归档会话后，下一条企微普通消息会在原工作区开启新会话，不继承旧对话内容。已归档的会话保持归档。查询或停止任务不会新建会话。若上次任务是否受理仍不确定，请先核实，再发送 `/new`。

**群内所有人都能看到回复。** 私聊、不同群和同群不同成员各有独立上下文。群内其他人无法通过命令取回或停止你的任务。对话会交给 DSH 的模型处理并保留在 DSH 会话历史中。请避免在群里提交敏感内容。

## 使用

直接发消息即可提问，追问沿用当前会话。同一会话的普通消息依次处理。获准成员首次进入私聊时，机器人会响应企微的进入会话事件，展示欢迎卡片。群聊中请先 @ 机器人。

当前仅支持文本消息。收到图片、图文混排、语音、文件或视频时，机器人会在通过授权和去重检查后提示改用文字，不下载附件、不执行其中的指令，也不创建任务。群聊已配置机器人显示名时，只有开头带正确 @ 前缀的图文混排消息能触发这条提示。

发送 **菜单** 查看最近任务。执行中可以点「查看进度」或「停止本次任务」，任务结束后可以点「查看结果」或「新建会话」。任务受理 10 秒后仍在处理，机器人会在原对话中单独回复一张「本次任务操作」卡片，文字回复继续更新。菜单显示发卡时的状态，历史卡片不会随任务进度自动变化。短对话只返回正常回复。

每张卡片仅供原发起人在原对话中使用一次，最多有效 5 分钟。点击后只向点击人更新卡片。结果较长时卡片显示摘要，可发送「查看结果」获取文本。点击更新后的结果卡片可打开插件使用说明。

卡片过期后，按钮可能仍然可见。机器人收到点击事件且能识别这张卡片时，会在原卡片上提示已过期，不执行操作。卡片已使用、点击无反应或插件重载后，重新发送「菜单」即可。新任务开始后，旧卡片不能停止新任务或切换会话。

| 中文输入             | 快捷命令  | 行为                                                         |
| -------------------- | --------- | ------------------------------------------------------------ |
| 菜单                 |           | 按任务状态显示操作卡片，没有任务时提供常用指令               |
| 帮助                 | `/help`   | 列出系统命令和已注册的业务命令                               |
| 任务状态、查看进度   | `/status` | 查询最近任务。需要审批或补充输入时到 DSH 处理                |
| 查看结果、最近结果   | `/result` | 查询最近任务的最终文本，适合断线或原回复超时后使用           |
| 停止任务、取消任务   | `/stop`   | 只尝试停止能确认归属的当前运行任务，排队的后续消息会继续处理 |
| 新建会话、开启新对话 | `/new`    | 空闲时解除当前绑定，下条消息新建会话。原有 DSH 历史保留      |

中文指令须整条消息匹配。「取消任务」会请求停止，「帮我分析怎样取消任务」仍是普通问题。`/bind` 仅用于设置页配对。

- 默认使用 `wecom-channel` 受限预设，关闭工具。安装办公连接器不会自动开放工具。管理员如需自定义 `agentPreset`，应先隔离账号、工作区和工具权限。
- 企微普通消息不支持 DSH 会话引用。收到提示后，移除引用再发送即可，原会话保留。
- 机器人、工作区、预设或准入名单变化会影响会话映射。不要在 DSH 界面向同一会话追加其他任务。若会话混入其他会话的消息或来源不明的输入，插件会停止转发，拒绝取回结果、停止任务或继续追问。请在 DSH 核实任务结束后使用 `/new`。
- 只回复原请求。文本过长时会截断，普通对话的全文可在 DSH 查看。业务命令不创建 DSH 任务，回复被截断、处理失败或超时时，请先到对应的业务系统核实结果，避免重复操作。
- 连接被另一实例占用时日志显示 `conflict`，请先关闭冲突实例，再重新启用本插件。
- 普通对话、`/new` 与业务命令共用 4 个执行名额。普通消息每个会话最多排队 3 条，全局最多等待 32 条。`/status` 和 `/result` 另有 3 个查询名额，`/stop` 独享 1 个名额。设置页执行数包含这些控制请求。
- 从消息到达开始，排队、会话检查、提交和跟踪共用 280 秒。过期后不再发起新任务或停止操作。已送达 DSH 的任务可能继续执行，请用 `/status` 或 `/result` 查询。
- 同一机器人收到的同一条消息去重 24 小时。重启时不会自动重放队列。若企微再次投递，只有因重载或异常退出中断、尚未进入提交阶段且会话与授权范围一致的普通消息可重新受理。命令及提交结果未知的请求不会自动重试。
- 看到「DSH 未受理」时，上一条有效绑定仍然可用。若提示无法确认是否受理，先在 DSH 中核对，避免重复发送。没有足够证据确认归属时，通道会阻止追问，可在确认原任务状态后用 `/new` 重新开始。
- 设置页每 5 秒刷新一次机器人状态、工作区和预设可用性、通道执行及排队数量、最近异常类别。机器人关闭时，运行时尚未检查的项目显示为「—」。

### 可选的手动配置

安装后也可在对应 profile 的 `cordis.patch.yml` 中编辑插件配置。下面是示例，请替换占位值。先在 DSH 凭据服务或 Host 环境变量中配置 `WECOM_BOT_SECRET`，并确认工作区模式和成员范围，再将 `enabled` 改为 `true`。

```yaml
- id: wecom-channel
  name: '@xing-labs/dsh-wecom-channel'
  config:
    enabled: false
    botId: your-bot-id
    secretRef: WECOM_BOT_SECRET
    workspaceId: '' # 省略或留空时自动创建，固定模式填写已有工作区 ID
    modelProvider: '' # 与 modelId 同时留空时跟随 DSH
    modelId: '' # 固定模型时同时填写 DSH 模型目录中的提供方 ID 和模型 ID
    reasoningEffort: '' # 仅固定模型可填写该模型支持的推理等级 ID，留空沿用默认值
    allowedUsers: [your-user-id]
    allowedGroups: []
```

## 注册业务命令

业务插件通过 Cordis 声明依赖，用 `ctx.effect` 管理注册和卸载。只有通过准入校验的消息才会分发。业务命令直接调用处理函数，未知命令只提示查看帮助。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@xing-labs/dsh-wecom-channel'

export const inject = ['wecomChannel']

export function apply(ctx: Context) {
  ctx.effect(() =>
    ctx.wecomChannel.commands.register('/日报', async event => {
      await event.reply(`已收到日报请求，日期为 ${event.args || '今天'}。`)
    }),
  )
}
```

`event` 提供 `requestId`、`userId`、可选的 `groupId`、参数 `args`、进度更新 `progress(text)` 和原请求回复 `reply(text)`。系统命令和重名命令不可注册。业务插件需自行校验业务权限和数据可见范围。

业务命令占用一个并发名额，名额耗尽时立即拒绝。命令最多执行 30 秒，`event.deadline` 是截止时间的 Unix 毫秒数。请将 `event.signal` 传入支持取消的异步操作。命令注销、插件卸载、超时、通道重载或处理函数返回时，通道会中止信号并关闭该次回复句柄。已提交的外部操作仍可能完成，业务插件可使用 `event.requestId` 作为同一条企微消息的幂等键。用户重新发送会生成新的标识。

其他插件可通过 `ctx.wecomChannel.status` 读取连接状态，或调用 `await ctx.wecomChannel.snapshot()` 获取与设置页相同的只读诊断信息。

## 开发设置页

浏览器端入口是 `src/client/index.ts`。在 `src/client/Settings.tsx` 编辑设置表单，在 `Settings.module.css` 和 `locales.ts` 中维护局部样式和中英文文案。表单使用 DSH 的 `SettingsForm`、`SettingsValueField`、`SettingsSecretField`、`Switch` 和 `Menu` 等共享组件。

首次开发运行 `pnpm run build`，只改设置页时可运行 `pnpm run build:client` 或 `pnpm run watch:client`。监听模式在源码变更后重新打包，刷新 DSH Web 页面检查结果。浏览器通过包的 `./client` 导出加载生成的 `dist/client.js`。

## 本地验证

DSH 的开发依赖、宿主依赖和 `engines.dsh` 按同一版本升级。存储表的 Schema 直接传给 DSH，项目使用与 `@deepseek-ai/dsh-storage-domain` 相同的 Zod 版本，避免跨版本的类型不兼容。

开发环境、分层约定与提交流程见[贡献指南](CONTRIBUTING.md)。合入 `main` 需通过 PR。创建或更新 PR 时，[Check 工作流](.github/workflows/check.yml) 会按锁文件安装依赖，校验 PR 中的提交信息并运行 `pnpm run check`。发布仍需手动触发。

运行 `pnpm run check` 会依次检查依赖权限和版本、格式、Oxlint 规则、工具和测试代码的类型，再运行 `pnpm test`。Host 与客户端在构建时由 `tsc` 进行类型检查，任一环节失败都会中止流程。整个过程无需机器人凭据。

| 命令                          | 作用                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `pnpm run check:dependencies` | 检查 pnpm 依赖权限、DSH 版本、宿主依赖声明和存储域的 Zod 版本                                |
| `pnpm run lint`               | 使用 Oxlint 和 tsrs 执行类型感知检查，检查分层和循环依赖，警告和无效的禁用注释都会使检查失败 |
| `pnpm run lint:typed`         | `pnpm run lint` 的兼容别名                                                                   |
| `pnpm run lint:fix`           | 应用 Oxlint 的自动修复                                                                       |
| `pnpm run format:check`       | 使用 Oxfmt 检查格式，不改文件                                                                |
| `pnpm run format`             | 使用 Oxfmt 统一格式                                                                          |
| `pnpm run typecheck`          | 使用 tsrs 检查 Host、客户端、工具和测试，不生成构建产物                                      |
| `pnpm run typecheck:tools`    | 仅检查发布脚本和工具配置                                                                     |
| `pnpm run typecheck:test`     | 按 `tsconfig.test.json` 单独检查 `tests/` 下的 TypeScript 用例和测试辅助代码                 |
| `pnpm test`                   | 构建插件，按包名加载 Host、检查公开导出和类型声明文件，再运行全部测试                        |
| `pnpm run test:watch`         | 监听并重跑相关用例，客户端加载测试从源码在内存中打包                                         |

要单独验证组合包能否加载，可在临时目录中检查配置。

```sh
(
  export DSH_HOME="$(mktemp -d)"
  dsh plugin --profile channel-test add "$PWD"
  dsh --profile channel-test --dump-config
)
```

输出应包含名为 `@xing-labs/dsh-wecom-channel` 的插件行。DSH 0.4.0-rc.2 的独立配置目录关闭了自动安装 peer 依赖，pnpm 可能提示缺少宿主依赖。请核对 DSH 版本，Cordis、Schemastery 和 DSH 的 peer 依赖由宿主提供。真实企微环境的联调步骤见[首版验收](docs/architecture.md#acceptance)。

## 提交代码

在本地 Git 仓库运行 `pnpm install --frozen-lockfile` 安装开发依赖时，Lefthook 会自动安装钩子。可用 `pnpm exec lefthook check-install` 检查安装状态，必要时用 `pnpm exec lefthook install` 重新安装。

- **pre-commit** 仅处理已暂存的匹配文件。先用 `pnpm run lint:fix` 执行类型感知检查和自动修复，再用 Oxfmt 格式化代码、配置和文档。修复结果会重新暂存，未解决的警告或错误会阻止提交。
- **commit-msg** 使用 Commitlint 校验 Conventional Commits 格式，范围可选。例如 `feat(bot): 支持群聊追问`、`fix: 避免重复回复`。

提交被拦截后，可用 `git diff --cached` 检查自动修复结果，修正剩余问题再提交。

## 存储升级

`wecom_channel` 存储域升级为 v2，兼容读取 v1 的会话绑定和数字回执。未过期的旧回执继续去重。升级前请备份原存储，旧版插件无法读取 v2 数据。如需回退，请停用通道并核对升级后提交的任务，避免恢复备份后重复执行。

## 版本与手动发布

`package.json` 中的 `version` 是发布版本。用 `pnpm run release:version patch` 递增修订号，也可传入 `minor`、`major` 或明确的版本号（如 `0.2.0-rc.1`）。命令不会提交代码或创建 Git 标签。

运行 `pnpm run release:pack` 完成全部检查、构建和打包。脚本会在独立的临时目录用 npm 安装 `.tgz`，加载 Host 并编译使用 Host 和客户端公开接口的 TypeScript 示例。验证通过后，`artifacts/` 中会有安装包和 SHA-256 校验文件。可用上面的安装包命令在独立 DSH 环境试装。

### 配置 Trusted Publishing

1. 将工作流随待发布代码合入默认分支 `main` 后，GitHub 才会显示[手动运行入口](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)。推送、合并和创建标签都不会自动发布。
2. 在 [npm 包设置](https://www.npmjs.com/package/@xing-labs/dsh-wecom-channel/access) 中配置 GitHub Actions，填写组织 `xing-labs`、仓库 `dsh-wecom-channel`、工作流文件 `release.yml`，环境留空，勾选 **Allow npm publish**。只有正式发布作业拥有 `id-token: write` 权限，通过 OIDC 认证，无需配置 `NPM_TOKEN`。
3. 新建连接后，在 [npm 规定的期限](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry) 内通过该工作流成功发布一次，再到包设置确认连接已通过验证。预演不会验证连接。

### 运行 Release

1. 在 **Actions → Release → Run workflow** 选择分支，输入与该分支 `package.json` 完全一致的版本号，不带 `v`。
2. 默认只预演，执行检查、构建、打包和 npm 试发布，可从本次运行的 Artifacts 下载安装包及校验文件。预演无需发布凭据。
3. 确认预演结果后，在原仓库选择 `main`，勾选正式发布并再次运行。工作流会将同一份安装包公开发布到 npm，随后在本次运行的提交上创建 Git 标签和 GitHub Release，附上安装包和校验文件。

| 版本示例     | npm 标签 | GitHub Release         |
| ------------ | -------- | ---------------------- |
| `0.1.2`      | `latest` | `v0.1.2` 正式版        |
| `0.2.0-rc.1` | `next`   | `v0.2.0-rc.1` 预发布版 |

正式发布会检查版本顺序和重复标签。若 npm 已成功而 GitHub Release 失败，先检查是否已有标签或草稿。没有时可重跑失败的作业，工作流仅在 npm 上同版本安装包的完整性校验一致时跳过上传。若已有标签或草稿，请核对目标提交并补全对应的 Release。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
