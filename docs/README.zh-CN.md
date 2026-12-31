# `@futuretea/tea`

[English](../README.md) | 简体中文

基于 [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`1.12.0`，不修改、不 fork 上游内核）构建的开源 CLI 启动器与扩展套件。

`tea` 为 Pi 提供独立的 `~/.tea` 配置环境、只读外部规则/技能/Agent 挂载、同步运行时护栏、基于项目信任的质量门禁、双层智能模型路由、隔离式子代理以及丰富的终端交互工作流，同时 100% 兼容原生 Pi 参数与子命令。

## 为什么选择 Tea？

- **默认环境隔离**：使用 `~/.tea` 目录，不静默读取或修改 `~/.pi/agent`；支持 4 层配置合并与严格的仓库层安全裁剪。
- **零拷贝外部挂载**：以只读方式挂载外部规则、技能、Agent 卡片与整套 Pack，也可自动复用已有的 `~/.agents`。
- **安全护栏与仓库门禁**：内置 `/readonly`、可选 `/git-allow`、高置信度密钥写入拦截、受保护路径（`protectedPaths`），以及受项目信任保护的外部 CLI 门禁（`0`/`1`/`2`）。
- **团队角色、智能路由、模型顾问与联网检索**：一站式 `/team` 角色与路由面板（`Leader` / `Worker` / `Advisor` / `Work Review` / `Plan Review` / `Security Review` / `Fast`）、多策略智能路由（`tea/<id>` 同时支持双层分流与纯主备高可用）、自动门控 `/advisor`、分组 `/model` 选择器与 `/v1/models` 同步，以及原生 `web_search` / `web_fetch`。
- **子代理与结构化工作流**：分角色权限隔离的子代理与实时 `/agents` 面板、只读并行扇出、`/plan`、`/wf`（TWL）与 `/goal`。
- **高效终端交互体验**：底部停靠式 `/btw` 侧边对话（`Ctrl+\`）、影子 Git `/rewind` 回退、后台进程 `/tasks`、`/todo`、`/context`、`#` 跨会话引用 `/ref`、`/code` 与内联 `/html`。

## 快速开始

### 环境要求

- Node.js `>= 22.19.0`
- pnpm `>= 10`（仅本地源码开发需要）

### 安装

```bash
npm install -g @futuretea/tea
# 或
pnpm add -g @futuretea/tea
```

### 首次使用

```bash
# 1. 初始化独立的 ~/.tea 环境（不会静默读取 ~/.pi/agent）
tea init

# 可选：显式导入现有 Pi 的 auth.json（权限 0600）
tea init --import-pi-auth

# 2. 登录模型提供商（也可启动 `tea` 后在会话内运行 `/login`）
tea auth login <provider> [--api-key]

# 3. 检查 Node、Pi 运行时、配置、模型、Web 搜索、挂载、门禁与项目信任状态
tea doctor

# 4. 启动 Tea（完全透传 Pi 参数与子命令，例如 `tea -p "..."`）
tea
```

> **已有 `~/.agents` 目录？** 默认开启 `mounts.useUserAgents: true`，Tea 会零拷贝自动复用 `~/.agents`：若其中包含规则（`AGENTS.md` / `rules/*.md`）或 Agent 卡片（`agents/*.md`），Tea 会完整挂载它并自动让出内置 `tea-stack`；若仅包含 `skills/`，则同时加载这些技能并保留 `tea-stack`。如需使用纯内置 `tea-stack`，在 `~/.tea/tea.config.json` 中设置 `"mounts": { "useUserAgents": false }` 即可。

## 核心能力

完整的配置键、默认值、取值区间与 `piSettings` 白名单请参阅[配置参考文档](../packs/tea-config/skills/tea-config/references/config-reference.md)——也可在任意 Tea 会话中调用 `/skill:tea-config`，让助手协助检查并安全修改配置。

### 1. 四层配置与安全的仓库级覆盖

Tea 按优先级从低到高合并 4 层配置：

1. **内置默认层**：包含默认 `tea-guard` 门禁预设（默认在 `pre_commit` 与 `/gate` 触发，`onMissing: "warn"`，当仓库没有 `tea-guard.yaml` 或 `.tea-guard.yaml` 时自动跳过）。
2. **团队/共享层**：`<TEA_HOME>/tea.config.json`（或环境变量 `TEA_CONFIG` 指定路径）。
3. **本机个人层**：`<TEA_HOME>/tea.local.json`。
4. **仓库项目层**：`<repo>/.tea/config.json`（仅按 `(teaHome, cwd)` 在内存中求值，永不写回 `<TEA_HOME>/settings.json`）。

**仓库层（Layer 4）安全边界：**
- **仅接受**顶层键 `gates` 与 `protectedPaths`。其余所有键（`mounts`、`mountsAppend`、`bundledExtensions`、`display`、`promptSuggestion`、`autoUpdate`、`compactionCache`、`models`、`team`、`routing`、`advisor`、`web`、`voice`、`guardrails`、`subagents`、`piSettings`、`trust`、`teaHome` 及未知键）均会被剥离并输出安全告警。
- **严格单调不降级**：`.tea/config.json` 不能禁用或削弱更高层规则，不能重新启用更高层已禁用的 gate，也不能覆盖更高层 gate 的 `timeoutMs`（直接剥离并告警）。
- **项目信任门禁**：任何新增的仓库 gate、修改了 `command` 的 gate，或新增了自动触发器（`before_settle` / `pre_commit`）的 gate，都必须先经 `tea trust approve` 显式授权才会执行。

### 2. 规则、技能、Agent 与 Pack 只读挂载

在 Layer 2 或 Layer 3 中直接挂载外部 Markdown 规则、技能目录、Agent 卡片或完整 Pack，不复制也不改写源文件：

```json
{
  "mounts": {
    "packs": ["~/team-workflow-pack"],
    "rules": ["~/team-rules/coding-standards.md"],
    "skills": ["~/team-skills"],
    "agents": ["~/team-agents"],
    "useUserAgents": true,
    "skillTiers": [
      { "match": { "nameListFile": "~/team-profiles/core.txt" }, "tier": "always" },
      { "match": { "nameGlob": "experimental-*" }, "tier": "disabled" },
      { "match": { "nameGlob": "*" }, "tier": "manual" }
    ],
    "skillBudget": { "maxAlwaysCount": 30, "maxAlwaysChars": 16000 }
  }
}
```

- **`mounts.packs`**：一行挂载符合约定目录结构（`AGENTS.md`、`rules/*.md`、`skills/`、`agents/`、`prompts/`、`themes/`、`workflows/*.twl`）的目录。
- **`mountsAppend`**（Layer 3 `tea.local.json`）：在 Layer 2 基础上以去重方式追加本机 `rules`、`skills`、`agents`、`packs` 或 `skillTiers`，不会覆盖团队配置。
- **`skillTiers`**：将技能划分为 `always`（默认：注入 `<available_skills>` 索引且支持 `/skill:<name>`）、`manual`（从提示词索引隐藏，仍可通过 `/skill:<name>` 显式调用）或 `disabled`（完全排除并在消息任意位置拦截）。单条消息可在任意位置引用多个 `/skill:<name>`，支持句中自动补全。
- **`skillBudget`**：当 `always` 技能超出数量或字符预算时，在 `tea doctor` 与会话启动时给出非阻塞提醒。

### 3. 运行时护栏、外部质量门禁与项目信任

在 Layer 2–3 配置同步运行时护栏（`protectedPaths` 亦可在 Layer 4 单调追加）：

```json
{
  "guardrails": {
    "readonly": false,
    "gitWriteAuth": false,
    "secretDrop": true,
    "protectWorkflowState": true,
    "redactToolOutput": false,
    "staleWriteCheck": "off",
    "runawayGuard": { "enabled": false, "threshold": 3 },
    "protectedPaths": [
      { "glob": "**/.state/v1/**/state.json", "reason": "Use the controller CLI instead." }
    ]
  }
}
```

- **写入与密钥护栏**：`/readonly` 严格拦截 `write`/`edit` 并对 shell 写入启用协作式安全带；在 `/readonly`、`/plan`、`/btw-readonly` 与 `readonly-shell` 子代理中，MCP 只读护栏会硬拦截 `readOnlyHint: false` 工具，对未标注或 `destructiveHint: true` 的 `mcp__*` 调用在交互式主会话弹一次确认（其余场景 fail-closed），并对 `tea-mcp` / `tea mcp` shell 调用施加 fail-closed 只读白名单。`gitWriteAuth`（可选，默认 `false`）要求主会话在执行 Git 写操作前获得一次性确认（`/git-allow` 或弹窗确认；子代理、`/btw` 与后台任务无条件禁止 `git commit`）；`secretDrop` 阻止高置信度密钥落盘；`protectedPaths` 与 `protectWorkflowState` 防止直接篡改受保护文件和 TWL 工作流运行状态。
- **稳定性保护与上下文压缩**：默认开启多项运行时保护，包括流式死循环熔断（`streamLoopGuard`）、流式无响应看门狗（`streamInactivityWatchdog`）、工具调用参数自愈（`toolCallRepair`）、延迟工具自动激活（`deferredToolAutoActivate`）、`cache_control` 网关兼容回退（`cacheControlFallback`）、提前停顿续推（`announcedNextStepNudge`），以及 `compactionCache`（缓存友好压缩、防抖动熔断、活跃工作锚定与脱敏对话归档）。可选主会话护栏（`redactToolOutput` 同时脱敏 `tool_result` 文本块与 `structuredContent`、`staleWriteCheck`、`runawayGuard`、`toolOutputCapBytes`、`rtkBridge`）默认关闭，按需开启。完整字段见[配置参考文档](../packs/tea-config/skills/tea-config/references/config-reference.md#guardrails)。
- **外部 Gate CLI 退出码契约（`0` / `1` / `2`）**：可将任意遵循退出码约定的 CLI 工具接入 `before_settle`、`pre_commit` 或 `/gate`：
  - 退出码 `0`：通过
  - 退出码 `1`：策略或代码违规（阻断并在 settle 前触发有上限的自动修复）
  - 退出码 `2`、其他非零或超时：环境或配置错误（fail-closed 阻断）
  - 可执行文件不存在（`ENOENT`）：仅在 `onMissing: "warn"` 时告警放行，否则阻断
- **项目信任（`<TEA_HOME>/trust.json`）**：仓库声明的自定义 gate 以及项目级 `<cwd>/.pi/mcp.json` MCP 服务器需先通过 Pi 原生 `ProjectTrustStore` 授权（自动兼容已在 Pi TUI 中信任的项目）：

```bash
tea trust list
tea trust approve [path]
tea trust revoke [path]
```

### 4. 团队角色配置、多策略智能路由、模型顾问与 Web 搜索

- **多团队角色统一配置（`/team`）**：支持在 Layer 2–3 的 `team.profiles` 下预先配置多套相互隔离的团队方案（可配合 `team.default` 指定新会话默认团队，完全兼容原有扁平 `team.*` 配置），并通过 `tea --team <id>`、`TEA_TEAM=<id>`、`/team use <id>` 或 4 标签页交互面板 `/team`（`Team` / `Profiles` / `Routes` / `Advanced`，支持原地实时编辑、团队切换/新建/复制/删除/设默认、行内 `←`/`→` 调推理强度、单键 `s` 切换保存至 `tea.local.json` 或 `tea.config.json` 与零 JSON 可视化路由构建）在不同会话间灵活切换（按会话分支持久化，不修改全局 `settings.json`，`tea -r`/`tea -c` 恢复会话自动保持原团队）。每个团队内部为 7 个语义角色分配物理模型或智能路由策略（`tea/<id>`），未配置项仅在本团队内部按角色 DAG 自动继承：
  - **`leader`**：主会话规划与统筹模型（与 `<TEA_HOME>/settings.json` 双向同步）
  - **`worker`**（继承 `leader`）：编码与修复模型，驱动内置 `@worker` 子代理与 `/plan approve` 阶段切换
  - **`advisor`**（继承 `leader`）：无工具顾问模型（强制 `noEconomy: true`）
  - **`reviewer`**（继承 `leader`）：代码/工作审查模型，驱动 `@code-reviewer`（强制 `noEconomy: true`）
  - **`planReviewer` / `securityReviewer`**（继承 `reviewer` → `leader`）：方案审查与安全审计模型，驱动 `@plan-reviewer` / `@security-reviewer`（强制 `noEconomy: true`）
  - **`fast`**（独立工具槽，不继承 `leader`）：轻量快模型，自动作为 `promptSuggestion.model`、`voice.polishModel` 与 Advisor 摘要模型的默认来源（仍保留单字段高级覆盖）
- **分组模型选择器与 `/v1/models` 同步**：通过 `models.groups` 在 `/model`（`Ctrl+L`）、`/team`、`/agents` 与 `/advisor` 中将常用模型分组置顶。打开 `/model` 会后台刷新远端目录（`Ctrl+R` 或 `/model refresh` 强制刷新）；`/model sync [provider]` 可从已认证提供商的 `/v1/models` 拉取新模型并在确认后原子合并到 `<TEA_HOME>/models.json`。
- **多策略智能模型路由（`routing.routes`）**：在 Layer 2–3（或 `/team` → `Routes` 标签页）定义任意多个命名虚拟模型 `tea/<id>`，同时支持**纯主备高可用**（省略 `economy`，仅 `primary + fallback[]`）与**双层成本/难度分流**（`economy + primary + fallback[]` + 热上下文 `stickyPrimaryTokens` 与工作流粘滞），并可按角色自由组合：

```json
{
  "routing": {
    "routes": [
      {
        "id": "leader-ha",
        "name": "Leader HA (Opus -> GPT-5.4)",
        "primary": { "model": "anthropic/claude-opus-4-6", "effort": "high" },
        "fallback": ["openai/gpt-5.4"]
      },
      {
        "id": "worker-auto",
        "name": "Worker (Haiku / Sonnet)",
        "economy": { "model": "anthropic/claude-haiku-4-5", "effort": "off" },
        "primary": { "model": "anthropic/claude-sonnet-4-6", "effort": "high" },
        "fallback": ["openai/gpt-5"],
        "stickyPrimaryTokens": 20000,
        "classifier": { "model": "anthropic/claude-haiku-4-5", "timeoutMs": 3000 },
        "primarySkills": ["review-code"],
        "primaryPatterns": ["migration", "security"]
      }
    ]
  },
  "team": {
    "leader": "tea/leader-ha",
    "worker": "tea/worker-auto",
    "advisor": "anthropic/claude-opus-4-6",
    "reviewer": { "model": "openai/gpt-5.4", "effort": "high" },
    "fast": "anthropic/claude-haiku-4-5"
  }
}
```

  在 `/model`、`/team` 中选择 `tea/<id>` 或通过 `--model tea/<id>` 启动；使用 `/route [status|pin <primary|economy|auto>|explain]` 查看成本估算、固定分支档位或解释路由决策；`tea doctor` 会离线校验全部团队与路由目标。同轮工具续跑锁定 `(model, effort)` 且热上下文自动粘滞在 `primary` 以保住 KV prompt cache；重试单调升级（`economy -> primary -> fallback[]`）；审查与顾问角色强制 `noEconomy: true`；显式配置给子代理的 `tea/<id>` 策略在子会话内原生执行，继承自主会话的虚拟路由继续确定性解包（只读子代理、`/btw ask` 与输入建议用 `economy ?? primary`，读写/Shell 子代理与上下文/独立 `/btw` 用 `primary`）。
- **自动门控模型顾问（`/advisor`）**：基于 `team.advisor`（支持物理模型或强制 `noEconomy: true` 的 `tea/<id>` 路由）的单次、无工具咨询能力。默认开启 `advisor.enabled: true` 并内置防自问门控——仅当主会话当前执行模型/推理强度与 `team.advisor` 不同时才激活 `advisor` 工具（Leader 与 Advisor 相同则自动待机，切到 Worker 或其他模型时自动生效）；随时可运行 `/advisor ask <question>` 手动提问（`/advisor cancel` 取消）。由 `tea doctor` 离线校验。
- **原生 Web 搜索与抓取（`/web`）**：提供商无关的只读 `web_search` 与 `web_fetch` 工具，直连 DeepSeek、Kimi/Moonshot 开放平台（不含 `kimi-coding`）或 GLM/BigModel/Z.AI 的独立 REST API。默认 `enabled: "auto"`，自动复用现有 Pi 认证或环境变量，未配置时零工具占用；自动透传到 `/readonly`、`/plan`、子代理与 `/btw`，配置错误或运行异常直接显式报错，不做静默降级。
- **输入幽灵建议与版本检查**：在空输入框中提供 1–3 条基于当前上下文的高杠杆下一步提示词策略（`Tab` 或 `→` 采纳，连续按 `Tab` 轮换候选，`on`/`manual` 模式下空输入框双击 `Tab` 可按需触发，连续两次 `Esc` 忽略会在本会话自动暂停打扰）。未显式设置 `promptSuggestion.model` 时默认继承 `team.fast`（保留单字段高级覆盖）；低/中思考档位的直连物理模型复用热前缀，高思考档位、自定义覆盖、虚拟路由与独立回落路径走轻量 `reasoning: "minimal"` 合成（非推理模型省略）并仅注入高相关性 Top-3 Skill；通过 `/suggestions [on|manual|off|status|model <provider/model|reset>]` 或 `TEA_PROMPT_SUGGESTIONS` 管理三态开关。默认开启只读启动版本检查（`autoUpdate.enabled`，24 小时节流），有新版本时提醒并通过 `tea update` 显式升级。

### 5. 权限隔离的分角色子代理

开箱即用内置团队角色子代理（`@worker`、`@code-reviewer`、`@plan-reviewer`、`@security-reviewer`），也可通过 `mounts.agents` 挂载自定义 Markdown Agent 卡片（frontmatter 支持 `name`、`description`、可选 `capability` 与 `role`），并在 Layer 2–3 中按角色绑定权限与模型：

```json
{
  "subagents": {
    "defaultCapability": "readonly",
    "profiles": {
      "review": { "capability": "readonly-shell", "role": "reviewer", "skills": ["review-checklist"] },
      "verify": { "capability": "shell", "role": "worker" },
      "coding": { "capability": "write", "model": "provider/model-id", "effort": "high" }
    }
  }
}
```

- **四级权限档位**：`readonly`（仅 `read`/`grep`/`find`/`ls`）、`readonly-shell`（增加只读安全带保护的 `bash`）、`shell`（开放 `bash`，无 `edit`/`write`）、`write`（完整文件读写 + `bash`，并将工作区变更传播至父会话 `before_settle` 门禁）。匿名调用默认 `readonly`，用户挂载的命名卡片默认 `write`，内置 `code-reviewer` 默认 `readonly-shell`。优先级为显式 `profiles.<role>.capability` > 卡片 frontmatter > 来源默认值。
- **隔离边界与技能可见性**：每个子代理运行在内存隔离会话中，禁用项目信任与嵌套调用，不加载外部扩展、context files、prompt 模板或主题；同时会继承主会话的 `always`-tier `<available_skills>` 索引（遵循 `skillTiers` 与项目信任）以便按需读取 `SKILL.md`，显式 `skills: [...]` 或 `profiles.<role>.skills` 则额外预加载完整技能正文（上限 5 个 / 64 KB；`disabled` 技能会被拒绝）。
- **只读并行上限**：`parallel_readonly_subagents`（默认并发 `6`）以及 `readonly = true` 的委派工作流节点会将 `shell`/`write` 限制在 `readonly-shell`（保留受保护的 Bash、禁用 `edit`/`write`；如需彻底禁用 Bash 请使用 `readonly`）。`background: true` 仍仅允许 `readonly` 与 `readonly-shell`。
- **实时控制与续跑**：运行 `/agents` 打开内联控制台，可实时查看步骤、Token 消耗、向运行中子代理发送引导（`s`）、切换模型/推理强度（`m`/`e`）及查看历史；传入 `resume: "<run-id>"`（或 `/agents resume <id> <prompt>`）可在同会话内续跑已完成或中断的子代理。所有显式配置或覆盖的模型在未解析或未认证时均 fail-closed 报错。

### 6. 终端交互工作流

- **计划模式（`/plan`）**：只读调研仓库并在 `<TEA_HOME>/plans/` 下起草私有方案；批准前严格阻止项目写入、可写子代理、后台写入、`/btw` 写入与 `/rewind` 文件回退。方案提交后弹出内联审阅面板，支持批准执行（`y`/`Enter`，若配置了独立 `team.worker` 则自动切换到 Worker 模型并默认以零 LLM 调用的精简交接启动以保住 KV 缓存且完整保留 JSONL 历史；按 `Y` 或 `/plan approve --keep` 可保留完整规划上下文）、退回修改（`r`）或导出到仓库（`e`）。`/plan exit` 或重新 `/plan` 时自动恢复 `team.leader`。
- **受保护侧边对话（`/btw`，按 `Ctrl+\` 开关）**：底部停靠式分屏控制台，将主对话流向上推移而非遮挡最新输出。推荐使用 `/btw ask`（默认带主会话上下文且严格只读），也可用 `/btw [question]` / `tangent` 在 Tea 护栏保护下发起完整或无上下文侧边对话；在窗口内用 `/clear`（别名 `/new`）新建 BTW 会话、`/exit` 关闭会话，并通过 `/inject` 或 `/summarize` 把结论回传主会话。
- **工作区与对话回退（`/rewind` 或空输入框双击 `Esc`）**：通过 `<TEA_HOME>/rewind/` 下的独立裸影子 Git 仓库记录每轮前快照，绝不改动仓库自身的 `.git/index`、`HEAD`、分支或 stash。支持同时回退代码与对话、仅回退对话、仅回退代码或从检查点摘要继续（自动排除 `.gitignore`、`protectedPaths`、submodule 与 `.tea-workflow/runs/**`；在 `/readonly` 或 `/plan` 规划/审阅期间禁止恢复文件）。
- **受管后台进程（`/tasks` / `/bg` 与 `background_task`）**：启动独立进程组（`sh-N`），提供实时脱敏日志追踪、可选 `wakeOnExit: true` 退出回调通知、护栏检查、无条件 `git commit` 拦截，并在退出 Tea 时自动清理进程组。
- **工作流、任务图与上下文工具**：
  - **`/workflow`（`/wf`）**：发现、编写、启动并监控声明式 TWL 工作流（`[project]` > `[user]` > `[pack]` > `[builtin]`），自动保护 `run.json`/`.run.lock`。
  - **`/todo`（`todo_write`）**：分支局部 DAG 任务清单，跨压缩与 `/rewind` 保持状态，支持 `/todo export` 导出为经校验的 `.twl` 工作流。
  - **`/context`**：只读查看当前上下文各部分 Token 占比（系统提示词、指令文件、技能、工具、消息、思考、工具 I/O 与摘要）并逐层下钻。
  - **`/ref`（或在输入框输入 `#`）**：关联并按需通过 `read_referenced_session` 查阅历史会话。
  - **`ask_user`**：内联单选/多选澄清面板（1–4 个问题，内置 `Other…` 自由输入）。
  - **`/goal`**：内置 [`@narumitw/pi-goal`](https://github.com/narumiruna/pi-extensions)（MIT）自主目标循环，持续推进单个目标直至调用 `goal_complete`、`goal_blocked`、`goal_wait` 或触及预算上限。
- **统一 MCP 集成（`/mcp` 与 `tea mcp`）**：由内置 [`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp) 驱动（接管 Pi 内置 `mcp` 扩展的同时完整保留 `codemode` 与 `tool_search`）。统一共享 `<TEA_HOME>/mcp.json`（及受信任项目的 `<cwd>/.pi/mcp.json`）、系统钥匙串 OAuth 2.1、同源 Bearer API Key 与可扩展外部凭据插件（`tea-mcp.credential/v1`，例如 Obot 设备码登录，不落明文 `mcp-auth.json`）、MCP Registry `v0.1` 动态发现（`tea mcp registry` / `tea mcp add --from-registry`，Registry 与 vMCP 严格独立授权），以及跨 `/reload` 常驻、与终端 `tea mcp` / `tea-mcp` CLI 复用的独立后台桥接。会话内输入 `/mcp` 可打开内联管理面板（外部插件设备码、OAuth 或掩码 Bearer 登录、共享同源安全登出、按需加载 Registry Catalog 浏览与安装、重连、`codemode`/`deferred`/`direct`/`hidden` 暴露模式切换、启停与日志查看），也可在终端使用 `tea mcp add|remove|list|login|logout|registry|auth provider` 管理。
- **代码/图片复制与原生交互 HTML（`/code`、`/image`、`/html` 与 `html_view`）**：通过可点击 `[copy]` / `[copy img]` 按钮、`/code` 或 `/image` 一键预览并复制助手回复中的 Markdown 代码块及图片（支持工具结果内联图片、Markdown 图片、`data:image/...` 与本地图片路径写入系统剪贴板）；借助轻量原生系统 WebView 助手 `tea-html`（`WKWebView` / `WebView2` / `WebKit2GTK`）以原生浮窗渲染交互式 HTML/CSS/JS 页面（通过 `window.tea.submit()` / `cancel()` 回传结构化数据）。

### 7. 开箱即用的内置 Pack 套件

`tea` 默认内置并启用 6 个基础 Pack，均处于**最低挂载优先级**（同名技能或 Agent 卡片一律以用户挂载为准）：

- **`tea-config`**（内置，Apache-2.0）：提供 `tea-config` 配置助手技能（附完整[配置参考文档](../packs/tea-config/skills/tea-config/references/config-reference.md)）与 `html-view` 终端交互 HTML 技能。
- **`tea-stack`**（[`futuretea/tea-stack`](https://github.com/futuretea/tea-stack)，MIT）：轻量基础规则、5 个研发工作流技能（`using-tea-stack`、`write-plan`、`debug`、`review-code`、`feature-ready`）及默认 `readonly-shell` 的 `code-reviewer` 子代理。
- **`tea-mcp`**（[`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp)，Apache-2.0）：统一 MCP 后端，驱动 Tea 的 `/mcp` 扩展（支持 `codemode` / `tool_search` / `direct` 工具、系统钥匙串 OAuth 与同源 Bearer 凭据共享、按需 MCP Registry `v0.1` Catalog 与常驻独立桥接）、`tea mcp` CLI（`add`/`remove`/`list`/`login`/`logout`/`registry` 及完整 `tea-mcp` CLI 透传，会话内自动进入 `PATH`）以及按需加载的 `tea-mcp` 技能（`/skill:tea-mcp`）。
- **`tea-guard`**（[`@futuretea/tea-guard`](https://github.com/futuretea/tea-guard)，Apache-2.0）：预构建架构与熵增门禁 CLI（`tea guard`，会话内自动进入 `PATH`）、默认门禁预设及 `tea-guard` 技能。
- **`tea-workflow`**（[`@futuretea/tea-workflow`](https://github.com/futuretea/tea-workflow)，Apache-2.0）：预构建声明式 TWL 工作流控制面 CLI（`tea workflow`，会话内自动进入 `PATH`）、`/wf` 面板与 `tea-workflow` 技能。
- **`tea-lens`**（[`@futuretea/tea-lens`](https://github.com/futuretea/tea-lens)，Apache-2.0）：预构建面向 Agent 的符号级代码智能 CLI（`tea lens`，会话内自动进入 `PATH`）及内置 `lens` 工具与 `/lens` 扩展。仅在 Go / TypeScript / JavaScript / Rust / Python / Java / Kotlin / Scala / Swift / PHP / Ruby / C# / C / C++ / Lua 代码仓按需激活（非代码仓零工具 token），开箱提供零依赖 tree-sitter `outline`，装有对应语言服务器后自动升级为常驻热 LSP 驱动的 `inspect`、分组 `impact`、静默 post-edit 增量报错与受护栏保护的原子语义 `rename`：

| 语言 | 自动探测的 LSP（按优先级） | 安装命令 |
|---|---|---|
| **Go** | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| **TypeScript / JS** | `tsgo --lsp` → `typescript-language-server --stdio` | `npm i -g @typescript/native-preview` 或 `npm i -g typescript-language-server typescript` |
| **Rust** | `rust-analyzer` | `rustup component add rust-analyzer` |
| **Python** | `basedpyright-langserver --stdio` → `pyright-langserver --stdio` | `uv tool install basedpyright` 或 `pipx install basedpyright` 或 `npm i -g pyright` |
| **Java** | `jdtls` | `brew install jdtls`（或将 Eclipse jdtls 安装到 `PATH`） |
| **Kotlin** | `kotlin-lsp --stdio` → `kotlin-language-server` | 安装 JetBrains `kotlin-lsp` 或 `brew install kotlin-language-server` |
| **Scala** | `metals` | `cs install metals` 或 `brew install scalameta/metals/metals` |
| **Swift** | `sourcekit-lsp` | 安装 Xcode / Swift 工具链（内置 `sourcekit-lsp`） |
| **PHP** | `intelephense --stdio` → `phpactor language-server` | `npm i -g intelephense` 或 `composer global require phpactor/phpactor` |
| **Ruby** | `ruby-lsp` → `solargraph stdio` | `gem install ruby-lsp` 或 `gem install solargraph` |
| **C#** | `roslyn-language-server` → `csharp-ls` → `OmniSharp` | `dotnet tool install -g csharp-ls`（或安装 Roslyn LSP / OmniSharp） |
| **C / C++** | `clangd` | `brew install llvm`（macOS）或 `apt install clangd` / `winget install LLVM.LLVM` |
| **Lua** | `lua-language-server` | `brew install lua-language-server`（或将 LuaLS 安装到 `PATH`） |

  > 运行 `tea doctor` 或 `/lens doctor` 可查看检测到的语言服务器并直接复制安装命令；未安装 LSP 时 Tea 静默保持 L1 语法模式并在页脚显示 `lens: L1 (...)`。对于在项目 `node_modules/.bin`、`.venv/bin`（`venv/bin`）或 `vendor/bin` 中安装了本地 LSP 的 TypeScript / Python / PHP 仓库，执行 `tea trust approve` 后会自动为该受信任仓库启用本地 bin 探测（不会跨仓库影响未信任项目）。

面向 `/skill:tea-guard` 工作流，内置技能还附带离线[配置参考](../packs/tea-guard/skills/tea-guard/references/configuration.md)、纯静态检查的[复用审查指南](../packs/tea-guard/skills/tea-guard/references/reuse-review.md)、[熵增治理工作流](../packs/tea-guard/skills/tea-guard/references/entropy-remediation.md)、[Agent 与预提交 Hook 配方](../packs/tea-guard/skills/tea-guard/references/agent-hooks.md)，以及可选的 [Go](../packs/tea-guard/skills/tea-guard/references/go-mutation.md) 与 [TypeScript (Vitest)](../packs/tea-guard/skills/tea-guard/references/ts-mutation.md) 变异测试指南。两种变异测试执行器都会运行目标项目代码，请仅在受信任安装与经授权的隔离环境中手动使用；安装 Tea、挂载技能及运行默认静态门禁绝不会触发这些执行器或下载其依赖。

所有内置扩展与 Pack 均可在 `~/.tea/tea.config.json` 或 `~/.tea/tea.local.json` 中单独开关：

```json
{
  "display": {
    "tools": "compact",
    "thinking": "collapsed"
  },
  "bundledExtensions": {
    "plan": true,
    "goal": true,
    "teaConfig": true,
    "teaStack": false,
    "teaMcp": true,
    "teaGuard": true,
    "teaWorkflow": true,
    "teaLens": true
  }
}
```

### 8. 可选生态扩展

可通过 `tea install` 将可选的 Pi / Tea 生态扩展直接安装到 `<TEA_HOME>`（`~/.tea`，不影响 `~/.pi/agent`）：

- **`@futuretea/tea-magpie`**（[`futuretea/tea-magpie`](https://github.com/futuretea/tea-magpie)，Apache-2.0）：面向本地（`http://127.0.0.1:3425`）或远端（`/login magpie`）[`magpie`](https://github.com/yetone/magpie) 网关的独立扩展。支持按模型自动选择原生协议（OpenAI Responses / Anthropic Messages / OpenAI Chat）、自适应思考档位、解析 `/v1/models` 真实单价、原生联动 Tea 虚拟路由（`tea/<id>`）、紧凑/完整/关闭三档配额余额与路由组底栏（`/magpie footer`），以及默认零写盘、按需原子同步 `models.json`（`/magpie sync`，兼容 `tea doctor`、`routing.routes`、`subagents` 与 `advisor` 且绝不落明文远端密钥）：

  ```bash
  tea install npm:@futuretea/tea-magpie
  ```

## 命令与快捷键参考

### CLI 命令

| 命令 | 说明 |
|---|---|
| `tea init [--import-pi-auth]` | 初始化独立 `<TEA_HOME>`（`~/.tea`），不静默读取 `~/.pi/agent` |
| `tea doctor [--json] [--install-herdr]` | 检查 Node、Pi 运行时、配置、挂载、护栏、门禁、信任、Web 搜索与已配置的团队/路由/子代理/顾问模型（存在阻塞错误或已移除旧键时退出码为 `1`）。`--install-herdr`（与 `--json` 互斥）通过 `herdr integration install pi` 将 Herdr 的 Pi 状态集成安装到 `<TEA_HOME>/extensions` |
| `tea trust <list\|approve [path]\|revoke [path]>` | 管理 `<TEA_HOME>/trust.json` 中的仓库门禁授权（`approve` 写入信任并打印已放行的仓库 gate 命令） |
| `tea update [--check] [--force]` | 检查 npm 上最新的稳定版 `@futuretea/tea`，并通过对应的全局 `npm` 或 `pnpm` 执行升级 |
| `tea mcp [args...]` | 管理 `<TEA_HOME>/mcp.json`、MCP Registry `v0.1` 注册表、外部凭据插件（`auth provider`）与系统钥匙串 OAuth / Bearer / Exec 凭据（`add [--from-registry] [--provider <name>]`/`remove`/`list`/`login [--grant exec --provider <name>]`/`logout`/`registry`），或运行内置 [`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp) 桥接/CLI 命令（会话内 `tea-mcp` 同样在 `PATH` 上） |
| `tea guard [args...]` | 运行内置 [`@futuretea/tea-guard`](https://github.com/futuretea/tea-guard) CLI（会话内 `tea-guard` 同样在 `PATH` 上） |
| `tea workflow [args...]` | 运行内置 [`@futuretea/tea-workflow`](https://github.com/futuretea/tea-workflow) CLI（会话内 `tea-workflow` 同样在 `PATH` 上） |
| `tea lens [args...]` | 运行内置 [`@futuretea/tea-lens`](https://github.com/futuretea/tea-lens) 符号级代码智能 CLI（会话内 `tea-lens` 同样在 `PATH` 上） |
| `tea --help` / `tea <cmd> --help` | 输出零副作用的 Tea CLI 或子命令帮助信息 |
| `tea --version` / `tea -v` | 输出 Tea 与 Pi 运行时版本（例如 `tea 0.21.0 (pi 1.12.0)`） |
| `tea [pi-args...]` | 原样透传给内置 Pi（例如 `tea auth login <provider>`、`tea -p "..."`） |

### 会话内斜杠命令

#### 模型、路由与上下文

| 命令 | 说明 |
|---|---|
| `/team [use <id> \| list \| status \| default <id\|clear> \| create <id> \| delete <id> \| reset \| set <role> <model\|tea/route> [effort] [--team <id>] [--save=shared\|local] \| clear <role> \| help]` | 打开 4 标签页 `/team` 团队与路由面板（`Team` / `Profiles` / `Routes` / `Advanced`），按会话切换或管理预配置的多套团队，或调整各角色模型分配 |
| `/model [query \| refresh \| sync [provider]]` | 打开分组模型选择器（`Ctrl+L`）、刷新远端目录，或同步 `/v1/models` 至 `<TEA_HOME>/models.json` |
| `/effort [<level> \| status]` | 切换主会话推理强度（当前为虚拟路由时提示使用 `/route pin`） |
| `/route [status \| pin <primary\|economy\|auto> \| explain \| help]` | 查看智能路由消耗与轮次、锁定当前分支档位，或解释近期路由决策 |
| `/advisor [on \| off \| status \| reset \| ask <question> \| cancel \| help \| <provider/model\|tea/route> [effort]]` | 配置、开关、手动咨询或取消 `team.advisor`（当前模型与顾问相同时自动待机） |
| `/web [status \| on \| off \| auto \| provider <auto\|deepseek\|kimi\|glm>]` | 查看或切换原生 `web_search` / `web_fetch` 设置 |
| `/mcp [status \| catalog [registry] \| reconnect [server] \| login <server> \| logout <server> \| logs <server>]` | 打开内联统一 MCP 管理面板（`tea-mcp` 常驻桥接、OAuth / 掩码 Bearer 认证、Registry Catalog 安装、暴露模式与日志）或执行快捷子命令 |
| `/context` | 以只读面板查看当前上下文 Token 分布并逐层下钻 |
| `/refresh [status \| help]` | 轻量刷新 `AGENTS.md`/规则、子目录 `AGENTS.md`、技能与子代理定义，不中断后台子代理与 `/btw`（新增/删除技能仍需 `/reload` 更新 `/skill:` 补全） |
| `/reload` | 完整重载扩展、快捷键、设置、`AGENTS.md`/规则（含子目录 `AGENTS.md`）与全部技能（同步刷新 `/skill:` 自动补全并汇报变更摘要） |
| `/ref [query \| <id> [prompt] \| list \| remove <id> \| clear \| help]` | 关联或管理历史会话（也可直接输入 `#`），供 `read_referenced_session` 按需查阅 |
| `/lens [status \| warm \| reload \| doctor \| pause \| resume]` | 查看或控制内置 `@futuretea/tea-lens` LSP 守护进程、post-edit 增量诊断与缺失 LSP 安装指引 |
| `/clear` | 开启新会话（Pi `/new` 别名） |

#### 规划、子代理与工作流

| 命令 | 说明 |
|---|---|
| `/plan [start [<prompt>] \| <prompt> \| show \| approve [--compact\|--keep] [1..N] \| revise [feedback] \| export [path] \| status \| exit \| off \| help]` | 内置只读计划模式，管理 `<TEA_HOME>/plans/` 草案、内联审阅面板与 Leader ↔ Worker 自动切换交接 |
| `/goal [[--tokens <budget>] <objective> \| edit [--tokens <budget>] <objective> \| status \| pause \| resume \| clear \| stop]` | 内置单目标自主推进循环（`@narumitw/pi-goal`） |
| `/agents [dashboard \| [@<agent>] <prompt> \| bg [@<agent>] <prompt> \| model ... \| effort ... \| resume <id> <prompt> \| steer <id> <msg> \| stop <id> \| history [id] \| list \| help]` | 打开实时子代理面板、管理模型/强度覆盖，或启动/续跑/引导/停止子代理 |
| `/workflow`（`/wf`）`[list\|show\|new\|save\|run\|status\|answer\|amend\|stop\|resume\|attach\|detach]` | 内联 TWL 工作流控制台、编写与受控执行 |
| `/todo [show \| clear \| export [name] [--scope project\|user] [--overwrite]]` | 查看、清空分支局部任务 DAG，或导出为 `.twl` 工作流 |
| `/tasks`（`/bg`）`[run <cmd>\|list\|logs <id>\|stop <id\|all>\|clear]` | 查看实时日志并管理受管后台进程（`sh-N`） |
| `/btw [question \| ask \| clear \| new \| tangent \| inject \| summarize \| exit]` | 底部停靠式受保护侧边对话（`Ctrl+\` 开关；抽屉内可直接使用 `/clear`、`/new`、`/exit`、`/inject`、`/summarize`） |
| `/rewind` | 通过影子 Git 检查点回退对话和/或工作区文件（空输入框双击 `Esc` 同样可触发） |

#### 护栏与质量门禁

| 命令 | 说明 |
|---|---|
| `/readonly [on\|off\|status]` | 开关会话只读护栏（页脚显示 `[READONLY]`，跨 `/reload` 保持） |
| `/git-allow [--once\|status\|clear]` | 为当前会话授权或清除一次 Git 写操作许可 |
| `/gate [run\|status\|bypass --once "<reason>" [--trigger pre_commit\|before_settle]\|bypass clear]` | 运行外部门禁，或签发/清除带审计记录的一次性绕过 |

#### 展示、复制与实用工具

| 命令 | 说明 |
|---|---|
| `/tools [compact\|expanded\|default <compact\|expanded>\|default thinking <collapsed\|expanded>\|copy [cmd\|output\|both]\|status]` | 切换紧凑时间线与代码块卡片、复制完整命令/输出，或持久化默认展示模式（`verbose` 等价于 `expanded`） |
| `/code [number \| all]` | 预览并复制助手回复中的 Markdown 代码块 |
| `/image [number \| latest]` | 浏览并将助手回复与工具结果中的图片复制到系统剪贴板 |
| `/html <file>` | 通过 `tea-html` 在轻量级原生 OS WebView 窗口中交互式打开工作区 HTML 文件 |
| `/footer [compact\|detailed\|on\|off\|status]` | 切换紧凑/详细页脚与每轮遥测信息（默认 `compact`） |
| `/suggestions [on\|manual\|off\|status\|model <provider/model\|reset>]` | 切换下一步幽灵文本建议模式（`on`/`manual`/`off`）或配置模型 |
| `/autoupdate [on\|off\|status\|check]` | 开关或手动触发只读 `@futuretea/tea` npm 更新检查 |
| `/changelog [version]` | 在可滚动内联面板中查看 `@futuretea/tea` 更新日志（已自动屏蔽上游 Pi 启动 changelog） |
| `/ride [on\|off\|status]` | 按当前明暗主题临时切换 Ember 配色（深色用 `tea-ember`、浅色用 `tea-ember-light`）和七行摩托赛道（至少 34 列 × 22 行）。`/effects off` 隐藏赛道。预览主题后可用 `/ride on` 重新套用 Ember 配色。退出时恢复原色，不写设置；有项目主题覆盖时，即使手动选了同名 Ember，退出也可能显示原色。自动明暗跟随需在 `/settings` 重新选择或重启恢复。 |
| `/dive [on\|off\|status]` | 显示七行海豚与潮汐（至少 34 列 × 22 行），不改当前配色。浅色主题从 50 列起显示晨日，深色主题从 40 列起显示弯月。与 `/ride` 互相切换，只在本次会话生效。两种动画都随打字和近期模型输出速度变化，不代表完成进度。`/effects off` 隐藏动画。 |
| `/snake` | 在内联 TUI 面板中游玩贪吃蛇（最高分保存在 `<TEA_HOME>/snake-state.json`） |
| `/novel [<path> \| list]` | 在内联 TUI 面板中阅读本地 `.txt` 小说（支持 UTF-8/GB18030、章节目录与 `<TEA_HOME>/novel-state.json` 书架进度） |
| `/fm [play \| pause \| resume \| stop \| next \| prev \| vol <0-100> \| mute \| search <q> \| add <url> [name] \| fav \| list \| status]` | 后台收听网络 FM 电台，内置适合写代码/专注的精选电台、Radio Browser 在线搜索、自定义流地址与收藏、ICY 实时曲名、底部播放条与 `<TEA_HOME>/fm-state.json` 持久化（macOS/Windows 支持零外部依赖原生播放，Linux 自动探测 `mpv`/`ffplay`/`cvlc`/`gst-play-1.0`/`mpg123`） |
| `/pomo`（`/pomodoro`）`[start [min] [label] \| break [short\|long] [min] \| next \| pause \| resume \| skip \| reset \| stop \| label \| preset \| config \| bell \| stats \| status]` | 后台番茄时钟，支持输入框下方实时倒计时条、内联 Timer/Presets/Stats 交互面板、阶段完成等待确认、可开关终端提示音与专注完成 Power Mode 烟花特效，配置与每日统计原子持久化至 `<TEA_HOME>/pomo-state.json` |
| `/polish [light \| struct \| raw \| status \| model [provider/model \| reset]] [text]` | 结合当前工作区文件、可用 `/skill:`、`/plan` 状态、近期对话与自定义词典对输入框草稿（或内联文本）做语义整理；支持 `/polish model` 交互选模型、润色中按 `s` 跳过、原文/整理稿一键无损切换且绝不自动发送 |
| `/voice [setup \| start \| stop \| cancel \| status \| preset \| hold \| model \| url \| key-env \| lang \| style \| auto-polish \| dict]` | 支持全终端长按空格 Push-to-Talk 与 Tap 录音（纯内存 PCM→WAV 零落盘、2 行 OKLCH 频谱与流光转写特效、交互式 `/voice setup` 面板含凭据状态与一键试麦/测识别、接入 DeepSeek ASR `/v1/tools/asr` 与 `groq`/`openai`/`siliconflow`/`local`、识别失败按 `r` 一键重试、录音自动暂停 `/fm`），停录后原文先上屏并自动语义整理 |
| `/tr`（`/translate`）`[<lang> <text> \| --to <lang> <text> \| draft \| raw \| reply [n] \| model \| lang \| style \| glossary \| history \| status]` | 内置零上下文占用的流式翻译扩展：随时打开内联查译面板（剥离代码块后自动中英互译、Markdown 高亮、`v` 原文对照、`y` 复制、`i` 填入输入框、纯内存历史）、原位翻译输入框草稿（绝不自动发送、支持 `F7` / `/tr raw` 无损切回原文），以及点击助手回复下方 `[tr]` 按钮或执行 `/tr reply` 一键翻译回复并保留代码块 |

### 快捷键速查

| 快捷键 | 作用 |
|---|---|
| `Ctrl+L` | 打开分组 `/model` 选择器（面板内按 `Ctrl+R` 强制刷新目录） |
| `Ctrl+\` | 开关底部 `/btw` 控制台（兼容别名：``Ctrl+` ``、`Alt+/`） |
| `Shift+Tab` | 切换 `/btw`、`/plan` 面板的紧凑/高视图高度 |
| `Ctrl+O` | 展开/折叠工具卡片与可折叠提示卡片 |
| `Ctrl+T` | 全局展开/折叠思考块 |
| `Tab` / `→` | 采纳幽灵建议（再次按 `Tab` 轮换候选；空输入框双击 `Tab` 按需请求建议） |
| 双击 `Esc` | 输入框为空时打开 `/rewind`（若有可见幽灵建议，首次 `Esc` 先关闭建议） |
| `#` / `/skill:` | 输入框内联补全历史会话引用（`#ref:...`）与已挂载技能 |
| 长按 `Space` / `Ctrl+;`（`F4` / `Alt+M`） | 长按 `Space` 对讲录音、松手即转写（`/voice hold` 可开关），或按 `Ctrl+;` 切换录音（`Enter`/`Space` 停录并整理、`r` 仅留原文、`Esc` 取消；润色中 `s` 跳过、识别失败 `r` 重试） |
| `Ctrl+.`（`F3` / `Alt+L`） | 对当前输入框草稿执行上下文语义整理（`/polish`） |
| `Ctrl+,`（`F2` / `Alt+R`） | 在语义整理稿与原文之间一键无损切换（`/polish raw`） |
| `Ctrl+'`（`F6` / `Alt+T`） | 原位翻译当前输入框草稿（输入框为空时直接打开 `/tr` 翻译面板） |
| `F7`（`Alt+Shift+T`） | 在译文草稿与原文草稿之间一键无损切换（`/tr raw`） |

### 环境变量

| 变量 | 说明 |
|---|---|
| `TEA_HOME` | 覆盖独立配置目录（默认 `~/.tea`，注入为 `PI_CODING_AGENT_DIR`） |
| `TEA_CONFIG` | 覆盖 Layer 2 共享配置文件路径（默认 `<TEA_HOME>/tea.config.json`） |
| `TEA_PI_BIN` | 使用本地自定义可执行文件覆盖内置 Pi |
| `TEA_MCP_BIN` | 覆盖内置 `tea-mcp` 可执行文件路径 |
| `TEA_MCP_HOME` | 覆盖 `tea-mcp` 桥接/状态目录（默认 `~/.tea` 时留空以与独立 `tea-mcp` 共享会话和钥匙串；自定义 `TEA_HOME` 配置集默认隔离至 `<TEA_HOME>/mcp-state`） |
| `TEA_GUARD_BIN` | 覆盖内置 `tea-guard` 可执行文件路径 |
| `TEA_WORKFLOW_BIN` | 覆盖内置 `tea-workflow` 可执行文件路径 |
| `TEA_LENS_BIN` | 覆盖内置 `tea-lens` 可执行文件路径 |
| `TEA_LENS_HOME` | 覆盖 `tea-lens` 守护进程状态目录（默认 `~/.tea` 时留空以共享常驻进程；自定义 `TEA_HOME` 配置集默认隔离至 `<TEA_HOME>/lens-state`） |
| `TEA_HTML_BIN` | 覆盖 `/html` 与 `html_view` 使用的 `tea-html` 原生 WebView 可执行文件路径 |
| `TEA_FM_PLAYER` | 覆盖 `/fm` 音频播放后端（`avfoundation`/`powershell`/`mpv`/`ffplay`/`cvlc`/`gst-play`/`mpg123`，不可用时显式报错） |
| `TEA_FM_PLAYER_BIN` | 覆盖 `/fm` 音频播放器可执行文件路径 |
| `TEA_VOICE_RECORDER` | 覆盖 `/voice` 录音后端（`sox`/`ffmpeg`/`pw-record`/`arecord`，不可用时显式报错） |
| `TEA_VOICE_RECORDER_BIN` | 覆盖 `/voice` 录音可执行文件路径 |
| `TEA_VOICE_INPUT_DEVICE` | 覆盖 `/voice` 麦克风输入设备名称 |
| `HERDR_BIN_PATH` | 覆盖 `tea doctor --install-herdr` 使用的 `herdr` 可执行文件路径 |
| `TEA_NO_AUTO_UPDATE` | 设为 `1`（或 `true`/`yes`）禁用启动更新提醒（`CI` 与 `VITEST` 环境下自动跳过） |
| `TEA_PROMPT_SUGGESTIONS` | 覆盖下一步幽灵文本建议模式（`on`、`manual` 或 `off`） |
| `BASH_DEFAULT_TIMEOUT_MS` | 未指定超时时的默认 `bash`/`powershell` 工具超时毫秒数（默认 `120000` / 120s） |
| `BASH_MAX_TIMEOUT_MS` | `bash`/`powershell` 工具超时上限毫秒数（默认 `600000` / 600s） |
| `PI_OFFLINE` | 跳过 `/model` 与 `/model sync` 的网络目录刷新 |
| `npm_config_registry` | 覆盖 `tea update` 与 `/autoupdate` 使用的 HTTPS npm 镜像源 |

## 安全边界与已知限制

- **上游 Pi 完整性**：`@futuretea/tea` 直接调用未修改的上游 `@earendil-works/pi-coding-agent` 运行时，不 fork 也不打补丁。提供商认证与订阅使用遵循上游 Pi 及各模型提供商的服务条款。
- **配置目录隔离**：`tea` 从不静默读取或改动 `~/.pi/agent`。
- **密钥拦截与脱敏**：写入文件前拦截高置信度密钥（PEM 私钥、AWS/GitHub/API/Slack Token 等）且不回显明文。
- **侧边会话与工作流边界**：
  - **内置 `/btw`**：实时执行 `/readonly`、`protectedPaths`、`secretDrop`、`gitWriteAuth` 并无条件拦截 `git commit`；`/btw ask` 严格限制为只读工具。`before_settle` 门禁变更传播适用于主会话与子代理，不适用于 `/btw` 侧边对话。
  - **内置 `/plan`**：起草私有计划的同时保持项目文件只读；若同时开启 `/readonly on`，全局写入仍保持阻塞直至 `/readonly off`。
  - **内置打包 `/goal`**：运行在主会话内，持续受 Tea 护栏与门禁约束；自动续跑在触发安全/预算上限前可能产生多次付费模型调用。
- **已知限制（命令模式护栏）**：只读模式与 Git 写入拦截基于工具名与 shell 命令语法分析，属于协作式安全带而非操作系统级沙箱。隐藏在不透明脚本内部的间接写入仍需依赖系统权限、禁用 `bash`（`readonly` 子代理档位 / `/btw ask`）以及外部门禁。

## 常见问题排查

- **启动时出现配置、模型或 Web 搜索报错**：运行 `tea doctor`（或 `tea doctor --json`）。遇到损坏 JSON、缺失 `onMissing: "block"` 门禁程序、显式 `web` 配置有误，或子代理/路由/顾问模型无法解析或未认证时均以退出码 `1` 报错。
- **仓库门禁因未信任被阻塞**：在仓库根目录执行 `tea trust approve`，并用 `tea trust list` 确认。
- **`.tea/config.json` 触发 `Security strip` 警告**：将非门禁配置（`mounts`、`subagents`、`team`、`routing`、`advisor`、`web`、`voice`、`guardrails`、`compactionCache`、`display`、`piSettings`）移至 `~/.tea/tea.config.json` 或 `~/.tea/tea.local.json`。
- **希望忽略 `~/.agents` 并使用纯内置 `tea-stack`**：在 `~/.tea/tea.config.json` 中设置 `"mounts": { "useUserAgents": false }` 并重启 `tea`。

## 本地开发与离线验证

### 源码安装

```bash
pnpm install
pnpm build

# 方式 A：通过 pnpm 全局链接
pnpm link --global

# 方式 B：软链到已在 PATH 中的目录
ln -sf "$(pwd)/dist/cli/main.js" ~/.local/bin/tea
```

### 离线全量校验

```bash
pnpm run verify:release
```

`verify:release` 会依次执行 `pnpm build`、`pnpm run typecheck`、`pnpm run lint`、`pnpm test`（默认禁止外网请求，并包含真实 VT100 `@xterm/headless` TUI 断言）、`pnpm run self-check`、`tea-guard`（已安装时）、`scripts/pre-commit-leak-guard.mjs`，以及严格的 `npm pack --dry-run` 打包白名单检查。

可选本地防泄漏规则：新建被 `.gitignore` 忽略的 `.tea-local-denylist`（每行一条模式），并在提交前运行 `node scripts/pre-commit-leak-guard.mjs`。

## 许可证

[Apache-2.0](../LICENSE)
