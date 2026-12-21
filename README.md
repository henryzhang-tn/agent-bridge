# Agent Bridge

当前版本为 [0.3.0](https://github.com/henryzhang-tn/agent-bridge/releases/tag/v0.3.0)。更新记录见 [CHANGELOG](CHANGELOG.md)。

Agent Bridge 是插件，包含 MCP 执行核心、`dispatch` 和 `loop` Skill。Skill 指导宿主如何派发、协作与验收，MCP 负责执行并持久化状态。

由当前宿主 Agent 选择 worker、模型和推理强度，Bridge 执行任务，结果交回宿主验收。装在 Codex、Claude Code、Z Code、Hermes、Antigravity 或 DeepSeek Harness 中，就由对应的当前会话调度；仍可调用其他 worker。

## 核心实现

```mermaid
flowchart LR
    U[用户] --> H[当前宿主 Agent]
    H -->|选 worker / 模型 / 任务范围| B[Agent Bridge MCP]
    B --> W[Z Code / Claude Code / Codex / Hermes / DeepSeek Harness / Antigravity]
    W -->|执行结果| B
    B -->|摘要与状态| H
    H -->|检查 diff 和验证结果| U
```

- 一套执行核心，多个宿主安装入口；按目标的下放强度分配宿主与 worker 的工作。
- 每次明确选择 worker、provider、model、effort，不自动换模型或继续嵌套委派。
- 宿主默认质量优先：选择已配置的首选完整模型，普通任务用支持的 `high`，复杂任务用最高支持的推理档；保留用户明确选择，不根据 worker 名字猜模型能力。
- 新任务通过 `task_contract` 明确背景、修改边界、集成责任和逐项验收标准。worker 返回后由宿主独立验证并用 `record_review` 保存证据；失败项可随显式续接交回返修。
- `prepare_dispatch` 从本地配置解析实际服务地址，绑定任务、宿主、运行时和声明的读取范围；有效期 30 分钟且只约束新的提交，不调用模型。
- `dispatch_task` 核对预检参数与当前目的地，再启动异步任务。同一物理工作区串行执行，相同 `request_id` 和参数复用原任务。默认没有总时长上限；显式给出的正数时间预算会被执行且可超过一小时。
- `.agent-bridge/` 保存预检记录、任务、结果与周期性检查点，支持取消和已保存结果恢复；不要提交这些运行产物。历史 `.ai/` 不会自动迁移或删除，也不把同名目录当作 Bridge 专用数据。
- 每个 worker 都持久化紧凑进度：阶段、最近活动、工具进度、阻塞和会话编号，并附带仅提示性的疑似停滞评估；静默不会被自动终止。
- 可选 Goal Loop 保存总目标、固定参与者、消息、预算和验收。串行模式按轮次推进；并行模式让宿主与多个 worker 在独立工作区执行，结果串行集成。
- 设计派发携带版本化 schema 和有效样例；`validate_design_result` 在验收前一次报告格式、范围与依赖错误，保留 worker 原始结果。
- 启动重试、格式修复、设计返修、实现返修和额度恢复分别计数；用户明确调整分工时通过 `amend_goal` 续用原目标、历史和累计预算。

调度以拿到可用结果的总时间为准：小任务默认由宿主完成，明确委派时使用简短任务卡；同一任务复用有效模型目录和已有授权，只传必要的增量上下文，独立工作可并行。用户选择的模型、推理强度和下放级别保持不变，`high / max` 仍须由 worker 先设计。UI、视频和音频的验收绑定用户实际打开的版本、环境和参考基线。

## 目标导向协作

```text
$agent-bridge:loop -d=max -w=claude -m=glm-5.3 -e=high 实现 <目标>，修改范围 <目录>，最多 8 个任务、3 次返修
```

宿主创建目标后持续选择下一步，通过 Bridge 派发设计、实现或评审 Agent，并在每轮结束后转发结构化消息。整体目标只有经过独立验证才能完成；源码改变后原验收失效。暂停、恢复、取消、重复请求和累计停止规则都有持久化记录。

`-d` 设置工作下放强度，创建目标时保存为 `delegation_level`，省略时为 `medium`。它与模型推理强度 `-e`、worker 并发数量分别设置；短参数只用于聊天调用。

| 下放强度 | worker 负责 | 宿主负责 |
| --- | --- | --- |
| `low` | 调研、局部任务、评审 | 主要设计与实现、验收 |
| `medium`（默认） | 按宿主方案实现、自测与返修 | 设计、拆分、评审，可参与实现 |
| `high` | 先设计和拆分，通过审核后实现 | 审核、调度、验收，可协助实现 |
| `max` | 分析、设计、拆分、实现、自测与返修 | 审核、提出修改要求、调度和独立验证 |

`high / max` 必须先通过 worker 设计审核，后续任务绑定获批版本。`max` 的宿主不接手设计或实现；worker 受阻时保留现场并报告原因，不自动降低强度。用户明确要求交接后，可用 `amend_goal` 记录授权和新的分工，保留目标标准和已消耗预算。宿主仍可读代码、执行验证和集成通过的产物。控制器检查经 Bridge 发起的操作，Skill 约束宿主行为；这不是阻止宿主在 Bridge 之外编辑文件的系统沙箱。

任务较多时，可以设置最多同时运行的 worker 数量；`low / medium / high` 也允许宿主参与实现。并行目标支持任务依赖、认领和独立 worktree；宿主自己实现的内容由另一个 worker 评审。首期并行模式要求干净的 Git 基线，已有目标未设置强度时保持 `medium` 行为。

默认由宿主在轮次间转交消息。并行目标还可显式启用[混合协作](plugins/agent-bridge/GOAL_LOOP.md#混合协作)，让同一读范围内的已授权 Codex 与 Z Code 在执行中直接问答。具体流程见 [Goal Loop](plugins/agent-bridge/GOAL_LOOP.md) 和 [Loop Skill](plugins/agent-bridge/skills/loop/SKILL.md)。

## 统一会话客户端

[下载 macOS 客户端](https://github.com/henryzhang-tn/agent-bridge/releases/download/v0.3.0/Agent-Bridge-0.3.0-macOS-arm64.dmg) · [下载多宿主插件包](https://github.com/henryzhang-tn/agent-bridge/releases/download/v0.3.0/agent-bridge-plugin-0.3.0.zip) · [SHA-256](https://github.com/henryzhang-tn/agent-bridge/releases/download/v0.3.0/SHA256SUMS.txt)

客户端面向 Apple Silicon 和 macOS 12 及以上系统。打开 DMG，将 Agent Bridge 拖入「应用程序」，启动后选择项目目录。内置 Node.js、原生终端助手和手机端资源。当前为本地 ad hoc 签名，未获 Developer ID 签名和 Apple 公证，下载的应用可能被系统拦截。请遵循系统安全提示。现有 Agent 和 MCP 插件需单独配置，安装客户端不会替换它们。

从源码开发时需要 Flutter、Xcode、Node.js 22.13+ 和 Python 3。

```sh
scripts/panel --demo
scripts/panel /path/to/authorized/project
```

[Flutter 客户端](panel/README.md)默认打开聊天。到「设备与授权」选取本机 Codex、Z Code 原生历史和 Bridge 任务。原生历史只读，可选段引用到新对话。运行中的兼容任务可以点名提问，独立文本 Bot 支持单聊、群聊及可选的有限互问。群聊权限与普通会话聚合相互独立。

授权前可按来源筛选并逐条「本机预览」。在桌面聊天右上角点「保存到本机」可[保存和回看独立对话](panel/README.md#保存与回看独立聊天)，存档仅对同一项目可见，需要单独勾选才会同步给手机。

安装版可直接从桌面开启[局域网 HTTPS 配对](panel/README.md#手机配对与撤销)。服务默认关闭。手机可查看已授权的会话、进度、文件记录、用量与效率，交互终端只在电脑提供。演示使用合成记录，不连接模型，Shell 仍以本机用户身份执行。

## 怎么使用

需要 Node.js 22+、POSIX 运行环境，以及至少一个已安装并配置模型服务的 worker。

```sh
git clone https://github.com/henryzhang-tn/agent-bridge.git
cd agent-bridge
node plugins/agent-bridge/scripts/bridge.mjs workers
```

| 宿主 | 接入方式 |
| --- | --- |
| Codex | 安装 [插件目录](plugins/agent-bridge/)，或使用下面的 MCP 命令 |
| Claude Code | 本地使用 `claude --plugin-dir ./plugins/agent-bridge`；市场安装见下方 |
| Z Code | 在插件市场添加本仓库，通过 `.claude-plugin/marketplace.json` 的目录安装；包内有 Z Code 专用清单 |
| Hermes | 运行 `node scripts/host-config.mjs hermes`，将输出合并到 Hermes 配置，保留已有 MCP 和 Skill 配置 |
| Antigravity | 将 [插件目录](plugins/agent-bridge/) 放到 `~/.gemini/config/plugins/agent-bridge`（或通过 `~/.gemini/config/plugins.json` 引用所在 `plugins` 目录并设置 `include_only: ["agent-bridge"]`）；仅接入 MCP 时运行 `node scripts/host-config.mjs antigravity` 合并到 `~/.gemini/config/mcp_config.json` |
| DeepSeek Harness | 运行 `node scripts/host-config.mjs deepseek` 生成 Cordis 贴片，将 MCP 和技能的两项注册合并到 `$DSH_HOME/cordis.patch.yml`（默认 `~/.dsh/cordis.patch.yml`），再重启 Harness |

Codex 只注册 MCP 的方式：

```sh
codex mcp add agent_bridge --env AGENT_BRIDGE_HOST=codex -- node "$(pwd)/plugins/agent-bridge/scripts/mcp-server.mjs"
```

这不会自动安装 Skill；让当前会话阅读 [dispatch Skill](plugins/agent-bridge/skills/dispatch/SKILL.md)。通过完整插件安装时无需重复注册 MCP。

Claude Code 市场安装：

```text
/plugin marketplace add henryzhang-tn/agent-bridge
/plugin install agent-bridge@agent-bridge
```

需要手动接入其他宿主时，`node scripts/host-config.mjs <host>` 可生成绝对路径配置。安装后重新加载宿主会话，检查 `list_workers` 返回的 `host`。

安装后，直接调用 Skill 并描述任务：

```text
$agent-bridge:dispatch -w=zcode -m=GLM-5.3 -e=high 只读分析当前项目
```

`-w` 指定 worker（`zcode / claude / codex / hermes / deepseek / antigravity`），`-m` 指定模型，`-e` 指定推理强度。参数可省略，也支持用中文逗号分隔；未指定的参数由宿主选择。Codex worker 复用其生效配置中的默认 provider 与既有登录，支持 ChatGPT 登录、API Key 和自定义 `base_url`；预检通过本地运行时确定实际服务地址。

DeepSeek Harness 使用 `-w=deepseek`，支持已安装的 `dsh` 和 macOS 官方桌面版内置 CLI。默认读取原生 `desktop` profile，按既有 `deepseek-account` 登录或 `deepseek-official` API 配置执行；每个任务使用独立运行目录并支持原生续接。模型和推理档以发现结果为准，例如 `$agent-bridge:dispatch -w=deepseek -e=high <任务>`。配置和当前工具边界见 [核心实现](plugins/agent-bridge/README.md#deepseek-harness)。

Antigravity 使用 `-w=antigravity`。macOS 上可通过官方 CLI 用既有 Google 账号做纯文字评审，也可配置独立 Gemini API。模型和档位以 CLI 发现结果为准。配置见 [核心实现](plugins/agent-bridge/README.md#antigravity)。

Claude worker 支持既有原生订阅登录；显式配置的 API 路由继续优先，不静默切换认证或计费来源。Z Code 复用本机运行时配置，但当前无头链路若需要桌面账号代理，会明确返回阻塞原因；读取到配置、桌面有模型或目录为空均不能证明订阅已接通或失效。

加 `-f` 表示预授权本次任务：宿主预检并说明当前配置的模型服务地址、项目范围和模式后，直接派发，不再重复确认。授权仅限本次任务；服务地址或范围变化时重新核对，系统审批仍保留。仅重新预检（目的地与范围不变）不需要重新询问已足够的直接授权。

```text
$agent-bridge:dispatch -w=zcode -m=GLM-5.3 -e=high -f 只读分析当前项目
```

```text
$agent-bridge:dispatch -w=zcode 实现 <需求>，修改范围限定为 <目录>
```

宿主会发现可用 worker 和模型，预检实际服务地址及任务范围，核对授权后派发。可在同一会话中要求查看进度、读取结果或取消任务。

```mermaid
flowchart TD
    D[发现 worker 和模型] --> P[prepare_dispatch：核对目的地和任务范围]
    P --> A{用户已有授权是否覆盖？}
    A -->|覆盖| E[dispatch_task：核对参数并执行]
    A -->|未覆盖| U[宿主说明具体范围并请求授权]
    U -->|用户批准| E
    U -->|未批准| S[保持未派发]
    E --> R[读取状态和结果，宿主独立验收]
    E -.任务已结束且需要继续.-> C[continue_task：重新预检＋全新 request_id]
```

预检编号只绑定参数，不代表用户批准。已有明确授权可以复用；目的地或任务范围变化时重新核对。`plan` 不修改源码，但读取的内容仍可能发送到模型服务；声明的读取范围和工具限制不是操作系统沙箱，不能绕过宿主审批。

## 工具与 worker

| MCP 工具 | 用途 |
| --- | --- |
| `list_workers` / `list_models` | 发现运行时、模型与推理强度；模型查询可能访问服务目录，但不发送推理任务 |
| `prepare_dispatch` | 本地目的地与任务范围预检（30 分钟绑定，仅约束新提交） |
| `dispatch_task` | 授权后派发，返回 job；可选显式时间预算，缺省无总时长上限 |
| `task_status` / `task_result` | 读取本地状态、全 worker 进度与结果 |
| `record_review` | 宿主记录每项验收证据，区分通过、失败和未验证；不调用模型 |
| `validate_design_result` | 只读预校验本目标的设计结果，返回 schema 版本、指纹及完整错误列表 |
| `task_recovery` / `record_usage_reset` | 查看失败分类和可用恢复方式，记录宿主通过官方工具执行并验证的额度重置 |
| `continue_task` | 已结束任务的显式续接：重新预检、全新 request_id；原生续接或明确标记的检查点续接 |
| `cancel_task` / `recover_result` | 取消，或恢复已有结果（不重新推理，也不是续接） |

worker 复用各自的模型服务配置；可用执行器、模型和推理强度以发现结果为准。安装 worker 后，应先检查配置，再派发任务。

额度耗尽与临时限流、认证失败、启动失败分别处理。原生 ChatGPT Codex worker 在同账号的 Codex 宿主上，可由宿主查询官方额度、每次征得用户确认后调用官方重置工具，再复查额度并记录结果，随后续接原任务。Bridge 本身不调用账号重置后台；Z Code 和 Claude 暂无注册的主动重置接口。自动恢复时间仅在有官方证据时显示，不把 Token 计数当作剩余额度，也不自动购买或切换服务。

`ready_for_review` 表示 worker 已返回。只有 `quality.acceptanceStatus: accepted` 表示宿主已记录所有必要项通过；`changes_requested` 表示有失败项，`incomplete` 表示仍有未验证项。旧客户端未传任务标准时标记 `unstructured`，可以执行和读取，需带标准续接后才能记录验收。推理请求、传给运行时的参数、运行时确认和服务端确认分别见 `effortEvidence`，未确认值保持未知。

`orphaned` 时先取消存活的 worker，再检查部分修改；`interrupted` 可读取已有产物和检查点。取消不会回滚源码；`recover_result` 只读取已保存结果，不会恢复执行——需要继续时用 `continue_task`。

开发、CLI 和参数说明见 [核心实现](plugins/agent-bridge/README.md)。Token 统计仅供参考，以服务商账单或额度记录为准；货币类预算控制不被接受。单任务执行器支持显式时间预算，Goal Loop 另外限制累计步骤、返修、无进展及可选目标时长。

[MIT License](LICENSE)
