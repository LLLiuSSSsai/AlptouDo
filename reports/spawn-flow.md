# 成员创建链路（spawn-flow）调查报告

调查 object：alptoudo 中「队友 / 团队成员」从 LLM 调用工具到真正跑起来的完整链路。
主要涉及 `src/agents/agent-tool.ts`、`src/teams/team.ts`、`src/teams/backend.ts`、`src/teammate.ts`、`src/teams/tools.ts`、`src/agents/tool-filter.ts`、`src/teams/team-file.ts`、`src/teams/registry.ts`。

## 1. 结论速览

- 成员创建有两条入口：
  1. **主入口**：`Agent` 工具带 `team_name`，走 `AgentTool.runAsTeammate()`，会构建队友专属工具注册表、派生成员名、支持 plan mode 与 worktree 隔离。
  2. **旧入口**：`SpawnTeammate` 工具（`src/teams/tools.ts`），直接调 `Team.spawnTeammate()`，绕过 `runAsTeammate` 的注册表构建与元信息设置。
- `Team.spawnTeammate()` 按后端模式分流：`in-process` 在本进程后台跑 idle-poll 主循环；`tmux`/`iterm` 拉起独立 `bun` 进程，通过 `--teammate` 旗标进入 `runTeammate()`。
- Windows 上 `detectBackend()` 强制 `in-process`。
- 成员落盘靠 `<home>/.alptoudo/teams/<slug>/config.json` 与 `inboxes/` 邮箱目录，跨进程通信走文件邮箱。

## 2. 装配点：三处把 TeamManager 接进 AgentTool

三处主循环都必须先 `new TeamManager(workDir)` 并注册团队工具，再调用
`agentTool.setTeamManager(teamManager, teamRunAgentFactory)`，否则 `team_name` 分支不生效。

| 装配点 | 文件 | 注册的团队工具 | teamRunAgentFactory 是否透传 checker |
|---|---|---|---|
| TUI | `src/tui/app.tsx:401-444` | TeamCreate / SpawnTeammate / SendMessage / ListTeams / TeamDelete / TaskStop / SyntheticOutput | **否**（签名只有 `registry`，漏掉第二参 `checker`） |
| print 模式 | `src/print-mode.ts:102-119` | TeamCreate / SendMessage / TeamDelete / TaskStop / SyntheticOutput | 是（转给 `spawnSubAgent` 的 `teamChecker`） |
| remote 服务器 | `src/remote/server.ts:400-493` | TeamCreate / SendMessage / TeamDelete / TaskStop / SyntheticOutput | 是 |

`AgentTool.setTeamManager()` 仅保存 `teamManager` 和 `teamRunAgentFactory`（`src/agents/agent-tool.ts:115-121`）。
`teamRunAgentFactory(registry, checker)` 返回 `RunAgent = (task, onEvent) => Promise<string>`，
具体实现通常是 `spawnSubAgent(BUILTIN_AGENTS[0], task, client, registry, provider, workDir, ..., onEvent, ..., checker)`。

## 3. 主入口：`Agent` 工具 + `team_name`

### 3.1 参数解析与分流
`AgentTool.execute()`（`src/agents/agent-tool.ts:202-268`）解析 `description` / `prompt` /
`subagent_type` / `model` / `run_in_background` / `team_name` / `isolation` / `plan_mode_required`。
优先级：

1. `team_name && teamManager && teamRunAgentFactory` → `runAsTeammate()`（`:221-225`）
2. 无 `subagent_type` → fork 路径 `runFork()`（`:228-230`）
3. 有 `subagent_type` → 定义路径，按 `AgentDefinition` 走 `spawnHandler`（`:232-267`）

即 **team_name 优先于 fork 和 subagent_type**。

### 3.2 `runAsTeammate()` 内部步骤（`src/agents/agent-tool.ts:274-347`）
1. **团队自动补齐**：`teamManager.get(teamName) ?? teamManager.create(teamName, undefined, { leadAgentId: "lead", description })`
   （`:283-288`）。coordinator 模式下 `TeamCreate` 不在白名单里，所以这里允许「团队不存在就顺手建」。
2. **成员名派生**：由 `description` 去掉空白、转小写、截断 30 字符；与已有成员重名时追加 `-2`、`-3`…（`:291-299`）。
3. **构建队友工具注册表**（`:304-314`）：
   - 复制父注册表，过滤掉 `ALL_AGENT_DISALLOWED_TOOLS`（TaskOutput / ExitPlanMode / EnterPlanMode / Agent / AskUserQuestion / TaskStop / Workflow）与 `TEAMMATE_DISALLOWED_TOOLS`（TeamCreate / TeamDelete）。
   - 注入 5 个团队工具：按本名发送的 `SendMessageTool`，以及指向同一团队任务表的 `TaskCreate/Get/List/UpdateTool`。
4. **计划模式**：`planModeRequired` 为真时由 `runAsTeammate` 新建 `PermissionChecker(workDir, "plan")`（`:318-320`），
   并把它同时交给 `teamRunAgentFactory` 与 `team.spawnTeammate`。团队层要在批复通过后「就地」把 `checker.mode` 改回 `default`，所以句柄不能只留在 `spawnSubAgent` 里。
5. **worktree 隔离**：`isolation==="worktree"` 或定义级隔离时 `createAgentWorktree(newAgentSlug())`，
   把 `worktreePath` 写入成员元信息（`team.setMemberMeta`），并在 prompt 头部拼接 worktree 提示（`:323-337`）。
6. **启动**：`const runAgent = teamRunAgentFactory(teammateRegistry, checker); team.spawnTeammate(memberName, teammatePrompt, runAgent, checker)`（`:339-340`）。

## 4. `Team.spawnTeammate()`：后端分流（`src/teams/team.ts:172-188`）

```
mode === "in-process" → spawnInProcess()
否则 try spawnExternal() catch → 回退 spawnInProcess()
```

外部后端拉起失败（缺依赖 / 平台不支持）时静默回退进程内。

### 4.1 后端检测（`src/teams/backend.ts:21-35`）
- `detectBackend()`：`process.platform === "win32"` 直接返回 `in-process`（Windows 护栏：pwsh 执行 POSIX 命令会失败）。
- `detectBackendFromEnv()`：`TMUX` 环境变量 → `tmux`；`ITERM_SESSION_ID` → `iterm`；否则 `in-process`。
- 默认进程内，进度追踪才能实时更新 Spinner Tree。

### 4.2 `spawnExternal()`（`src/teams/team.ts:195-240`）
- `addMember(name)`，`active=true`，登记全局名称注册表，创建简化版 `uiState`。
- 拼启动命令：`bun run <entry> --teammate --team-dir <mailboxDir> --team-name <team> --member-name <name> --task <task>`，
  `cwd = workDir`。`<entry>` 取 `process.argv[1]`，兜底 `src/main.tsx`。
- 调 `spawnTeammateProcess(config)`（`src/teams/backend.ts:60-148`）：
  - `tmux`：`tmux new-window`（失败则 `new-session -d`）。
  - `iterm`：`osascript` 驱动 AppleScript 新建标签页。
  - 参数经 `shellQuote()` 单引号转义，`buildShellCommand()` 拼接。
- 记录 `cancel` / `paneId` / `external=true` 到 member。

### 4.3 外部队友进程入口（`src/main.tsx:29-38` → `src/teammate.ts`）
- `parseTeammateFlags()` 解析 `--teammate` 及 `--team-dir/--team-name/--member-name/--task/--provider`；
  缺 `teamName` 时从 `teamDir` 路径兜底（去掉末级 `inboxes`）。
- `runTeammate()`：加载配置 → 建 `ConversationManager` / `SkillCatalog` / 系统提示词 / LLM client →
  `buildTeammateRegistry()` 组装工具（文件/Bash/检索/Worktree/Skill/MCP + 按本名 `SendMessage` + 团队任务板；**不含 Agent、TeamCreate、TeamDelete**）→ `PermissionChecker(workDir, "acceptEdits")` → `Agent.run()`。
- 首轮任务后向 lead 邮箱发 `[idle]` 通知，再 `mailbox.poll(2000)` 等后续消息；收到 `[shutdown]` 前缀消息退出。

### 4.4 `spawnInProcess()`（`src/teams/team.ts:247-361`）
- `addMember`、`active=true`、保存 `checker`、登记名称注册表、建 `TeammateUIState`。
- `onEvent` 回调把 `tool_use`/`usage`/`stream_text` 转为进度更新。
- 主循环（idle-poll-continue）：
  1. `runAgent(nextPrompt, onEvent)` 跑一轮；
  2. 若 `member.checker?.mode === "plan"` → `runPlanApproval()`：向 lead 发计划审批请求，阻塞轮询信箱等 `MSG_PLAN_APPROVAL_RESPONSE`，批准则把 `checker.mode` 改回 `default`，驳回则带意见重写；`null` 表示成员被停用，退出循环；
  3. 向 lead 信箱发 `[idle] <name> (reason: available)`；
  4. `waitForNextPromptOrShutdown()` 每 500ms 轮询成员信箱；收到 shutdown 请求则回 `MSG_SHUTDOWN_RESPONSE` 并退出；否则把所有消息拼成新 prompt 继续。
- `finally`：`active=false`，必要时 `saveTranscript()` 持久化对话记录。

## 5. 旧入口：`SpawnTeammate` 工具（`src/teams/tools.ts:61-98`）

- 仍在 TUI 装配点注册（`src/tui/app.tsx:408`），print-mode / remote 未注册。
- 逻辑：`team = mgr.get(team) ?? mgr.create(team)`，然后 `team.spawnTeammate(name, task, this.runAgent)`。
- **不走 `runAsTeammate`**：不构建队友专属注册表（无团队任务板注入、无过滤），不派生/去重名称，不设 `agentType/model/worktreePath`，不支持 plan mode。TUI 里传给它的 `teamRunAgent` 绑定的是 `registryRef.current`（Lead 的完整注册表）。

## 6. 名称注册表与落盘

- `getNameRegistry()` 是进程内全局单例（`src/teams/registry.ts`），维护 `名字 → agentId`；`SendMessage` 用它解析收件人。`spawnInProcess` / `spawnExternal` 都会在启动时 `register(name, name)`；`TeamManager.delete()` 时 `unregister` 并 `stopAll`、删除团队目录。
- 团队目录：`~/.alptoudo/teams/<sanitizeTeamName(name)>/`（`src/teams/team-file.ts:46-60`），名字中非字母数字转 `-` 并小写。
  - `config.json`：`Team.snapshot()` 落盘的纯元信息（members 的 agentId/name/agentType/model/joinedAt/worktreePath/backendType/isActive）。
  - `tasks.json`：`SharedTaskStore` 共享任务板。
  - `inboxes/<member>.json`：`FileMailbox` 邮箱，`lead.json` 为 Lead 收件箱。
- `writeTeamFile()` 与 `persist()` 均为 best-effort，写失败不阻塞内存中的团队。
- `TeamManager.get()` 磁盘重建只恢复元信息，成员无运行中的 agent，需重新 spawn 才会跑。

## 7. 观察到的缺口 / 不一致（供后续参考）

1. **TUI 的 `teamRunAgentFactory` 漏传 `checker`**（`src/tui/app.tsx:404-406`）：
   签名只接收 `registry`，而 `AgentTool` 调用时是 `factory(registry, checker)`。结果 TUI 下
   `plan_mode_required` 的队友拿不到 `checker`，`spawnSubAgent` 会改用定义级默认 `acceptEdits`，
   计划模式实际未生效。print-mode / remote 是对的。
2. **`SpawnTeammate` 与 `Agent(team_name)` 双轨**：前者绕过注册表过滤/任务板注入/元信息/plan mode，行为不一致；且 TUI 两套都注册了。
3. **`Team.addMember()` 重名不校验**：直接 `members.set(name, member)` 覆盖；由 `runAsTeammate` 的循环去重兜底，但 `SpawnTeammateTool` 路径无此保护。
4. **`spawnExternal` 元信息未补全**：不走 `setMemberMeta`，`agentType/model` 落盘为空；`Team.spawnTeammate` 拿不到 lead 侧传入的 `checker`（外部路径本来也不共享内存）。

## 8. 关键文件清单

- `src/agents/agent-tool.ts`：`AgentTool.execute` / `runAsTeammate` / `setTeamManager`（主入口）
- `src/agents/spawn.ts`：`spawnSubAgent()` 通用子 Agent 运行器（队友也复用）
- `src/agents/tool-filter.ts`：工具过滤常量与 `filterToolsForAgent` / `cloneRegistryForFork`
- `src/teams/team.ts`：`Team.spawnTeammate` / `spawnInProcess` / `spawnExternal` / `TeamManager`
- `src/teams/backend.ts`：`detectBackend` / `spawnTeammate`（tmux / iterm / in-process）
- `src/teams/tools.ts`：`TeamCreateTool` / `SpawnTeammateTool` / `SendMessageTool`
- `src/teams/coordinator.ts`：coordinator 模式 Lead 工具白名单
- `src/teammate.ts`：外部队友进程入口 `parseTeammateFlags` / `runTeammate` / `buildTeammateRegistry`
- `src/teams/team-file.ts`：团队目录与 `config.json` 落盘
- `src/teams/registry.ts`：进程内全局名称注册表
- `src/tui/app.tsx` / `src/print-mode.ts` / `src/remote/server.ts`：三处装配点
