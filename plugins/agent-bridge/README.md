# 核心实现

使用方法和流程图见 [主 README](../../README.md)。宿主按目标下放强度安排工作，选择 worker/model/effort、核对用户授权和最终验收；`high / max` 的方案与任务拆分由 worker 提出，宿主审核。worker 不继续委派。

| 文件 | 职责 |
| --- | --- |
| `scripts/mcp-server.mjs` | MCP 工具及参数校验 |
| `scripts/goals.mjs` | 目标状态、串行决策、主控消息转发、累计预算与源码版本验收 |
| `scripts/parallel-goals.mjs` | 并行目标、任务依赖、宿主与 worker 认领、产物评审与调度恢复 |
| `scripts/live-channel.mjs` | [可选混合协作](GOAL_LOOP.md#混合协作)、轮数限制、定向投递与回执 |
| `scripts/panel-server.mjs` / `panel-pty.py` | [Flutter 桌面面板](../../panel/README.md)专用的本机进程管道与独立终端 |
| `scripts/conversation-inbox.mjs` / `native-inbox.mjs` | 聚合明确选择的 Bridge 任务和原生只读历史，向获授权的运行中任务提问 |
| `scripts/chat-rooms.mjs` / `mobile-hub.mjs` | 独立文本对话和可撤销的局域网 HTTPS 配对，手机端仅开放聊天与用量 |
| `scripts/chat-archive.mjs` | 仅按用户确认保存独立聊天的公开快照，按项目隔离、只读重开和删除 |
| `scripts/token-analysis.mjs` | 用量覆盖、原生续接差分、消息估算和验收对照 |
| `scripts/delegation-policy.mjs` | 下放强度、worker 方案读取、版本绑定、设计覆盖审核和结构化反馈 |
| `scripts/design-validation.mjs` | 版本化设计 schema、有效样例、全量格式与语义预校验 |
| `scripts/goal-budgets.mjs` | 独立重试/返工类别、累计预算和明确的受阻操作 |
| `scripts/worker-recovery.mjs` | 结构化故障分类、官方额度恢复条件和宿主处理建议 |
| `scripts/goal-workspaces.mjs` | 独立 Git worktree、源码基线、产物范围检查与串行集成 |
| `scripts/quality.mjs` | 任务标准校验、推理建议、验收证据规则和质量状态 |
| `scripts/destination.mjs` / `codex-config.mjs` | 本地解析实际 provider/endpoint（Codex 使用其生效配置和登录类型），显式识别宿主 |
| `scripts/bridge.mjs` | 预检、参数绑定、任务锁、去重、取消、检查点、续接、结果恢复 |
| `scripts/*-adapter.*` / `zcode-protocol.mjs` | 调用各 worker，复用其配置；凭据不写入任务记录 |
| `scripts/zcode-progress.mjs` | 全 worker 共用的进度跟踪：阶段、最近活动、工具进度与仅提示性停滞评估 |
| `skills/dispatch/SKILL.md` | 当前宿主的调度和验收规则 |
| `skills/loop/SKILL.md` | 目标循环的推进、恢复、消息和整体验收规则 |
| `../../scripts/build-packages.mjs` | 从根 `plugin.json` 生成各宿主清单与 MCP 配置 |
| `../../scripts/host-config.mjs` | 打印手动接入配置，不修改宿主设置 |

`AGENT_BRIDGE_HOST` 支持 `codex / claude / zcode / hermes / antigravity / generic`，未配置时为 `generic`；客户端名称不作为授权证据。可用 `AGENT_BRIDGE_NODE_PATH` 指定 Node 路径。worker 路径可用 `ZCODE_WORKER_ENTRY`、`CLAUDE_WORKER_ENTRY`、`CODEX_WORKER_ENTRY`（及 `CODEX_HOME`）、`HERMES_WORKER_PYTHON`、`DEEPSEEK_WORKER_ENTRY`、`ANTIGRAVITY_WORKER_ENTRY` 配置。

## 运行数据目录

新建预检、任务、目标及运行时文件统一保存在项目的 `.agent-bridge/`。历史 `.ai/` 记录保留，不会自动迁移或删除；升级前应结束或取消仍在运行的旧任务。旧记录含绝对路径，且 `.ai/` 可能属于其他应用，不要手工整体重命名该目录。

新版不会直接接管旧 `.ai/tasks/` 或 `.ai/goals/` 记录，读取这些路径时会提示使用旧版完成或取消。不要在同一项目并行运行新旧两版。`.ai/` 现在按普通项目内容处理；若其中保留了大量旧日志或工作区，请将源码范围明确限定到相关目录。

## Worker

| worker | 运行时 | 目的地预检 | 原生续接 |
| --- | --- | --- | --- |
| `zcode` | Z Code app-server | 本地 provider 配置解析 baseUrl | 会话 `session/resume` |
| `claude` | Claude Code 无头 CLI | 原生订阅登录，或显式 API 配置 | 对应原生/隔离 profile 中的 `--resume` 会话 |
| `codex` | Codex CLI app-server | 生效配置的默认 provider 与登录类型 | 线程 `thread/resume` |
| `hermes` | Hermes AIAgent 隔离 profile | 既有 zai 配置 | 无（检查点续接） |
| `deepseek` | 官方 DeepSeek Harness headless CLI | 原生 profile 的账号或 API 路由 | 独立运行目录中的 `--session-id` 会话 |
| `antigravity` | Google Antigravity CLI 无头模式 | Google 账号或独立 Gemini API | 新会话，可附上一轮摘要 |

Codex 通过本地 app-server 的 `config/read` 与 `account/read` 解析项目生效配置，只派发当前默认 provider。支持自定义 `model_providers.<id>.base_url`、内置 ChatGPT 登录与 API Key 路由；无法确定目的地时预检明确失败。只读取登录类型，不读取或保存认证凭据。启动时核对 `thread/start` / `thread/resume` 返回的 provider/model 与派发一致；沙箱按模式取 `read-only` / `workspace-write`，审批策略为 `on-request`，审批请求返回适配器并拒绝、作为阻塞上报，绝不自动批准。worker 禁用子 agent、Hooks、插件、MCP 和 Apps。

Claude 默认 `CLAUDE_WORKER_AUTH_MODE=auto`：没有显式 API 配置时使用既有原生 profile 的订阅登录，通过 `claude auth status --json` 验证登录类型；已有 API 配置仍优先。可显式设为 `native` 或 `api`，但不得为了绕过失败静默修改模式。原生模式不复制 OAuth 凭据，也不启用 API 模式的 `--bare`；认证来源与模型权限验证分别记录。模型目录中的原生别名和登录成功均不等于一次真实推理已通过。

Z Code 使用本机 app-server 及已有配置。当运行时要求宿主提供桌面账号代理时，Bridge 返回 `native_account_bridge_required`，保留真实失败阶段；不会把空目录归因为订阅到期，不提取桌面凭据，也不会静默改用 API Key。当前实现提供这类阻塞诊断，未宣称所有 Z Code 版本的原生订阅已经接通。

Z Code 3.16.2 的 Coding Plan API Key 路径已通过真实最小任务验证，可独立于桌面账户代理运行。BigModel 的 `bigmodel-api` 模板使用 `https://open.bigmodel.cn/api/anthropic`，Z.ai 的 `zai-api` 模板使用 `https://api.z.ai/api/anthropic`。在原生个人 provider 配置中使用对应模板、`config.group: "standard-personal"` 与 `config.access.type: "zhipu-coding-plan-api-key"`；Key 只保存在本地原生配置中。个人配置不要写 `config.builtinModelIds`，内置模型由模板继承，否则此版本可能无法加载个人配置。选择明确的 Coding Plan provider，避免误选普通余额 API。API 调用成功仅证明所测 Key 和模型可用，不代表所有模型权限或剩余额度已知。

### DeepSeek Harness

发现顺序为 `DEEPSEEK_WORKER_ENTRY`、PATH 中的 `dsh`、`~/.local/bin/dsh`、macOS 官方 App 内置 CLI；不会自动下载运行时。默认读取 `~/.dsh/profiles/desktop`，可用 `DEEPSEEK_WORKER_HOME` 和 `DEEPSEEK_WORKER_PROFILE` 指定既有 home/profile。本地探针使用所安装 Harness 自带的 YAML 和模型能力解析器，只读取静态路由和模型元数据，不执行 profile 中的 `!!js`，不读取凭据内容或调用模型。

支持 `deepseek-account` 和 `deepseek-official`，保持原配置的认证来源。原生账号由 Harness 的凭据服务按原文件路径使用；Bridge 不复制 token。任务在 `.agent-bridge/tasks/<任务>/deepseek-runtime` 下启动独立 headless profile；续接继续使用首次任务的目录。动态或无法安全还原的自定义配置会明确失败。

`plan` 只提供文本读取与搜索，`edit` 增加文件写入和编辑；命令与测试由宿主执行。禁用子 Agent、消息工具、工作流、外部搜索、插件管理、Skill、遥测及自动标题推理。原生文件沙箱按模式使用 `read-only` / `workspace-write`，审批没有自动批准处理器；审批请求记录为宿主待处理。推理参数在原生 `request/header` 中核对，服务端实际执行的推理强度仍保持未知。

如果使用受支持的 CLI 安装但原生 profile 无法解析，可显式设置 `DEEPSEEK_WORKER_CONFIG` 为绝对 JSON 文件路径，仅包含路由元数据和凭据引用。例如：

```json
{
  "provider": "deepseek-official",
  "baseURL": "https://api.deepseek.com/anthropic",
  "model": "deepseek-flash",
  "models": [{ "id": "deepseek-flash", "reasoningLevels": ["off", "low", "high", "max"] }],
  "apiKeyEnv": "DEEPSEEK_API_KEY"
}
```

JSON 中的模型与能力必须来自已核实的运行时配置，不表示账号权限；不要内联 Key/token。账号路由额外保留 `credentialPath`、`platformOrigin` 和 `inferenceOrigin`，不得为了运行成功切换计费来源。集成测试使用本机真实 Harness 和本地模拟 API，覆盖权限、模型/推理参数及原生续接；线上账号推理需按具体目的地与任务范围授权。

### Antigravity

安装 Google 官方 **agy** CLI。Bridge 依次查找 `ANTIGRAVITY_WORKER_ENTRY`、PATH 和 `~/.local/bin/agy`。`list_models` 选择一条配置路径，失败时返回诊断。

- **Google 账号**。未配置 Gemini API 时使用此路径，也可显式设置 `ANTIGRAVITY_AUTH_MODE=google-account`。macOS 上由 `agy` 使用本机的官方登录。若需要登录，先在正常终端运行 `agy`，完成登录后再刷新模型目录。派发用 `provider=google-account`、`mode=plan`、`read_scope=[]`，把文字放进任务卡。Bridge 使用空目录运行，隔离用户和项目扩展，拒绝工具操作，并给当次会话关闭 AI Credits 超额消耗。预检从官方 CLI 的模型目录请求取得 Google 服务地址，提交和 worker 启动时复查，收到结果后核对推理路由。
- **独立 Gemini API**。已有 `GEMINI_API_KEY` 或 `GOOGLE_GEMINI_BASE_URL` 时保留旧配置，也可显式设置 `ANTIGRAVITY_AUTH_MODE=api-key`。该路径需要宿主环境提供 `GEMINI_API_KEY`，默认端点为 `https://generativelanguage.googleapis.com`，用 `provider=gemini` 派发。运行时使用临时配置与独立额度。项目可用于 `plan` 或 `edit`，遇到自动加载 hooks、MCP 或插件的工作区时拒绝执行。命令和测试由宿主执行。

模型和推理档位从 CLI 读取，并可在结果里核对 CLI 收到的模型 ID。目录只说明可选项，服务端权限由实际推理确认。Bridge 续接会启动新会话。做多轮文字评审时，宿主把必要的上轮摘要和待复核的问题放进下一轮任务卡。

## 调用约定

聊天调用支持短参数：`$agent-bridge:dispatch -w=zcode -m=GLM-5.3 -e=high <任务>`。`-w / -m / -e` 分别对应 `worker / model / effort`，可省略，支持空格、英文或中文逗号分隔。宿主把短参数映射到 MCP 完整字段；CLI 仍使用现有长参数。

目标循环另外支持 `$agent-bridge:loop -d=max -w=claude -m=glm-5.3 -e=high <目标>`。`-d` 对应创建目标时的 `delegation_level`，可选 `low / medium / high / max`，默认 `medium`；与推理强度和并发数量分别设置。`high / max` 通过 `submit_goal_design / review_goal_design` 审核 worker 的方案，后续任务绑定获批版本。`max` 的宿主只审核、调度和验证，不能接手设计或实现。具体格式、返修和恢复规则见 [Goal Loop](GOAL_LOOP.md#下放强度和设计审核)。

`-f` 由宿主识别，表示用户预授权本次任务使用所选 worker 当前配置的模型服务及任务相关范围。仍须预检并说明实际目的地、项目、范围和模式，再直接派发；目的地或范围变化时重新核对。仅重新预检（目的地与范围不变）不需要重新询问已足够的直接授权。它不传入 MCP 或 CLI，也不改变系统审批、worker 交互阻塞或凭据保护。

先发现模型，再调用 `prepare_dispatch`，提供 `worker / project / task / provider / model / effort / selection_reason / read_scope / mode`。`project` 为绝对路径；`read_scope` 为已有相对文件或目录，`[]` 表示不读源码，`["."]` 表示整个项目。相关项目指令和任务元数据仍可读取。

宿主核对实际地址与用户授权后，以相同参数调用 `dispatch_task`，再提供预检返回的 `prepared_ref` 和 `destination.endpoint`（作为 `endpoint`），并分配 `request_id`。预检绑定范围、模型、模式、宿主和运行时；目的地在提交和 worker 启动时重新核对。该机制不证明人类授权，也不限制操作系统文件访问。预检 30 分钟有效期只约束新的提交：过期阻止新派发，但绝不终止已开始的任务，也不影响状态读取、结果或检查点。

同一 `request_id` 参数不变时返回原 job，包括失败或取消的任务。已有 job 的复用不启动 worker；参数冲突会拒绝。新工作使用新 ID。去重保证依赖 `.agent-bridge/tasks/` 记录仍然存在。

`plan` 只开放读取/搜索；`edit` 开放文件修改，Z Code/Hermes/Codex 还可执行范围内命令（Codex 受其运行时沙箱约束）。Claude 和 DeepSeek Harness 的命令和测试由宿主执行。结果必须独立验收，失败不自动重试或换模型。

## 调度质量与验收

宿主按更新后的 Skill 默认选择实际目录中的首选完整模型：普通任务用支持的 `high`，复杂开发、跨模块/平台集成和疑难修复用最高支持的推理档。`list_models` 提供各模型的 `recommended_effort`；未知的服务商专用级别不会被猜测排序，也不按名字推断模型排名。执行核心仍要求显式模型参数，保留用户选择，不暗中升级或降级。

效率通过减少无效准备和往返改善：简单独立任务默认由宿主完成，明确委派时缩短任务卡和设计篇幅；同一任务复用当前模型目录与足够的直接授权，继续核对每次派发的实际目的地。续接只传新增事实、失败证据和剩余工作；适合并行的任务使用隔离工作区。验收说明实际源码/构建版本、端口、工作目录和环境，视觉任务保留已确认的参考基线。构建成功、文件有效和测试数量不能替代用户页面操作、视频镜头检查或实际听感。

设计任务从目标状态获取 `design_instructions`，在预检前放入任务文本，其中含准确 schema、版本与 fingerprint、范围约束和最小有效示例。`validate_design_result(goal, source_job)` 只读取本目标的 worker 结果，一次返回字段、JSON fence、截断、范围和依赖错误；`submit_goal_design` 使用相同校验并冻结 schema 信息。只接受 worker 的真实输出，不自动把对象改成字符串列表或删除多余字段。格式通过后仍须独立检查方案内容并登记审核。

新任务在 MCP 的 `task_contract` 或 CLI 的 `--task-contract-file` 中提供结构化交接。例如：

```json
{
  "complexity": "complex",
  "context": "相关背景、已有决定和源码入口",
  "allowed_edits": ["src/settings.mjs", "tests/settings.test.mjs"],
  "preserve": ["保留已有未提交改动"],
  "integration": "worker 实现服务和测试；宿主验证实际 Release 的完整操作流程",
  "acceptance_criteria": [
    {
      "id": "settings-restart",
      "description": "保存设置后重启仍生效",
      "verification": "在实际 Release 中使用合成设置保存、退出、重启并读取，记录版本及运行环境",
      "verification_kind": "runtime"
    }
  ]
}
```

`allowed_edits` 必须在 `read_scope` 内（可包含新文件）；plan 必须为 `[]`。`preserve` 可为空；验收标准至少一项，ID 唯一，全部为必要项。`verification_kind` 是 `source / test / runtime`：源码审查、自动测试或实际运行验证。只验证 Mock 不能满足实际运行标准。交接标准绑定预检、请求去重和续接，变更需要重新预检。它仍是行为约束，不是操作系统沙箱。

旧客户端可继续省略 contract，任务标记 `legacy/unstructured`，不把既有执行记录当作已验收。更新后的 Skill 要求每个新任务提供 contract；旧任务可在同一授权范围内带 contract 续接。

worker 返回并退出后，宿主独立检查文件和执行验证，再调用 `record_review`：

```json
{
  "job": "/absolute/project/.agent-bridge/tasks/job-id",
  "review_id": "settings-review-1",
  "checks": [
    {
      "criterion_id": "settings-restart",
      "status": "passed",
      "verification_kind": "runtime",
      "evidence": "宿主在指定 Release 版本和环境中执行了保存、退出、重启、读取；观察到合成设置保留"
    }
  ]
}
```

验收不得只转抄 worker 自述。每项标准必须恰好对应一个检查；`passed` 必须使用约定的验证类型。全部通过且 worker 无错误才得到 `quality.acceptanceStatus: accepted`；有失败项为 `changes_requested`，有未验证项为 `incomplete`。执行 `status` 保持不变，两者分开。Bridge 校验覆盖和证据类型，证据内容仍由宿主如实记录，不替代实际验证。

验收记录保存在私有 `.agent-bridge/tasks/<job>/reviews/`，最新记录在 `review.json`，权限为 0600。相同 `review_id` 和证据重试复用已有记录，不启动推理，也不撤销更新的验收；改变证据需新 ID。结果或执行状态变化时既有验收标记 `stale`。验收反映记录时的验证，后续源码变化仍须重新验证。

单任务返修使用显式 `continue_task`，原 contract 和标准保持不变，失败/未验证项与证据自动进入交接提示；新任务记录 `reworkCount`。两次返修后提示宿主重新评估根因、拆分或模型，单任务执行器不自动循环或切换模型。显式启用 [Goal Loop](GOAL_LOOP.md) 时，串行目标由宿主通过 `advance_goal` 推进派发与续接；并行目标使用任务认领、启动、提交、评审和集成工具。两者都受累计预算约束。CLI 对应 `review --job DIR --review-id ID --review-file CHECKS_JSON`（文件内容是 checks 数组）；目标工具当前由 MCP 提供。

`effortEvidence` 分开记录 `requested`、`sentToRuntime`、`runtimeConfirmed`、`providerConfirmed`、参数位置和确认来源。没有回传确认时为 null；发送参数不等于服务端确认思考预算。Z Code 可记录模型设置回执；Codex 只使用当前回合的明确 effort 回执，不把线程原有默认值当作本回合确认。Claude/Hermes 通常没有 effort 回传，因此不声称已确认。`selectedModel` 保留为兼容的选择元数据。

## 时间预算

默认执行没有总时长上限：不提供 `timeout_seconds` 时任务不会因为运行久而终止。显式提供的正数预算会被严格执行，范围为 1 秒至 30 天；预算按墙钟计算，活动不会顺延它。启动、目录查询与控制 RPC 保持独立的短超时；适配器对运行中的回合不设内部计时器。运行时或服务商自身的上下文、轮次及额度限制仍然适用，结束后可按检查点续接。

货币类预算控制不被接受：Token/用量计数只是参考，不是费用、配额或订阅额度；不要把 `usage` 当作账单。单任务执行器只强制执行上面的显式时间预算；Goal Loop 另外限制累计步骤、返修、无进展及可选目标时长。

Goal Loop 分别限制设计返修、实现返修、启动重试、格式修复和额度恢复，并在 `budget.blocked_actions` 中说明哪种操作受阻。用户要求交接或增加预算时用 `amend_goal` 记录实际授权，保留同一目标、已审方案、累计消耗和历史；详情见 [Goal Loop](GOAL_LOOP.md#分类预算与明确交接)。

## 额度耗尽与恢复

`task_recovery(job)` 根据运行时的结构化错误区分 `quota_exhausted / rate_limited / authentication / timeout / startup / unknown`，返回恢复条件；Token 数量、普通 429、空模型目录或模型回答中的描述不会自动认定为额度耗尽。

目前只有 Codex 宿主上的原生 ChatGPT Codex worker 对接宿主官方重置工具。宿主先验证工具与 worker 使用同一账号，调用 `get_usage_limits` 读最新额度并说明可用重置条件，每次得到用户确认后调用 `consume_usage_reset`，随后再次查询。结果不确定时复用同一幂等 ID，避免重复消耗重置次数。

`record_usage_reset` 接收原 `job`、UUID `reset_id`、`user_confirmed: true`、确认说明、官方工具 outcome 和复查证据；重置成功，或官方返回 `nothingToReset` 且确认额度已自然恢复时，所有适用限制窗口的最低剩余额度必须大于零，才记录 `quota_verified: true`。同一 reset ID 可追加后续额度复查，不重复兑换。该记录来源为 `host_reported_official_tool`，Bridge 不自行查询或操作账号后台。无重置额度、失败或未验证时不据此继续；额度已自然恢复则不需要消耗重置。验证成功后按原检查点和已完成产物续接，保留目标及全部验收历史。Z Code/Claude 主动重置接口未注册；只能依据已知官方恢复时间等待，或由用户明确选择替代路径。

## 任务进度

每个 worker 的适配器都把紧凑进度写入任务目录的 `progress.json`：Z Code 订阅 `session/event`，Codex 使用 app-server 通知，Claude 使用 CLI 的 stream-json 事件，Hermes 使用运行时流式和工具回调，DeepSeek Harness 使用 headless 事件和只读的原生事件观察器。旧运行时缺少这些接口时如实标记 `monitoring: unsupported`。适配器每 30 秒上报一次，真实活动另行记录；流式更新每秒最多合并写入一次，工具状态和阶段变化立即保存。`task_status` 和 `task_result` 读取本地文件，不触发模型调用。

| `progress` 字段 | 含义 |
| --- | --- |
| `monitoring` | `subscribed` 表示已订阅运行时事件；`unsupported` 表示该运行时无流式遥测 |
| `lastActivityAt` / `idleSeconds` / `reportedAt` | 最近运行时活动、静默秒数、适配器上报时间；定期上报和监督进程心跳不刷新真实活动 |
| `phase` | 最近工作阶段，如等待模型、推理、回答、执行工具、等待交互或收集结果 |
| `tools.total / active / completed / failed` | 工具调用计数，同一调用的多次进度更新不重复计数 |
| `tools.byName / current / lastCompleted` | 按工具名称汇总、当前工具（最多 20 项）与最近结束的工具 |
| `reasoningCharacters / responseCharacters` | 已观察到的流式字符数，用于判断有活动；不是 Token 或费用统计 |
| `pendingInteractions / hostInteractionRequired` | 待处理交互与宿主交互阻塞，不自动批准请求 |
| `assessment` | 仅提示性的评估：`active / idle / unknown / blocked`、`suspectedStall` 与 `attention`；`automaticAction` 恒为 `none` |

`assessment` 区分适配器/进程心跳、真实运行时活动和任务成果：静默超过阈值只会得到 `suspectedStall: true` 的提示，绝不自动终止；进度缺失或 `unsupported` 一律按未知处理，不能据此判断卡住。权限/输入等待显示为 `blocked` 且 `attention: host_interaction_required`，永远不会被自动批准。取消的判断依据是阻塞、经过核实的停滞或任务预算，而不是单纯的时间流逝。

进度中不保存推理文本、源码、工具参数或输出内容。旧任务返回 `progress: null`，同样表示未知。

## 检查点与续接

监督进程每 60 秒及结束时写入原子 `checkpoint.json`：运行时会话 ID、续接支持类型、阶段/成果元数据（工具计数、是否观察到推理/回答）、结果文件标记，以及 Git 项目授权范围内的基线/当前文件变更路径、状态和修改时间（最多 256 项）。不含推理文本、源码内容、凭据或工具参数。非 Git 项目只记录运行时和结果引用。检查点写入不计为任务活动；最终检查点保存后才发布结束状态。

`continue_task`（CLI `continue`）是显式的宿主控制续接路径：要求全新预检（`prepared_ref`/`endpoint`）、全新 `request_id`、与原任务相同的 worker/provider/model/effort/mode/读取范围和宿主，且原监督进程与 worker 都已退出。Z Code、Codex、Claude 和 DeepSeek Harness 使用原生会话/线程续接并标记 `native`；Hermes 及 prompt 传输使用新的运行时会话，明确标记 `checkpoint`（提示包含检查点并指向原任务目录）。续跑要求先核对现有产物，只处理剩余工作。相同续跑 ID 和参数重试返回原任务，不重复执行；不同参数会拒绝。不会自动重放或自动推理；`recover_result` 只读取已保存结果，绝不是续接。

## 开发与 CLI

```sh
node scripts/build-packages.mjs
node --test tests/*.test.mjs
node plugins/agent-bridge/scripts/bridge.mjs help
```

CLI 同样先 `prepare`，再使用返回的 `--prepared-ref` 和 `--endpoint` 执行 `submit`；选择参数必须相同。已结束任务用 `continue` 续接（同样需要全新预检与 `--request-id`）。CLI 不执行人类授权交互，由调用宿主负责核对授权。

测试使用合成进程和 Mock API；适配器测试缺少运行时时跳过。`tests/live-mcp-smoke.mjs` 会调用真实模型，运行前需明确授权服务目的地与任务范围。
