# 调查：成员执行循环与回收（team-loop）

范围：`src/teams/team.ts` 的 `spawnInProcess` 主循环、plan 审批、`spawnSubAgent` 接线、成员协作面、停止与回收。
相关文件：`src/teams/team.ts`、`src/teammate.ts`、`src/agents/agent-tool.ts`、`src/agents/spawn.ts`、`src/teams/tools.ts`、`src/teams/task-stop.ts`、`src/teams/backend.ts`、`src/teams/protocol.ts`、`src/tui/app.tsx`、`src/print-mode.ts`、`src/remote/server.ts`、`src/agent/agent.ts`、`src/permissions/checker.ts`。

测试状态：`bun test tests/teams.test.ts tests/coordinator.test.ts` → 24 pass / 0 fail（现有测试只覆盖 idle 通知与工具参数校验，未覆盖下面的问题）。

---

## 1. spawnInProcess 主循环（idle-poll-continue）

入口 `Team.spawnTeammate(name, task, runAgent, checker)`（team.ts:172）按 `mode` 分流：`in-process` 直接进 `spawnInProcess`（team.ts:247），tmux/iterm 走 `spawnExternal`（拉起独立的 `--teammate` 进程，见 teammate.ts:156），外部拉起抛错时回退进程内（team.ts:184-187）。

主循环（team.ts:297-360）在 `void (async () => …)()` 里跑，不阻塞调用方（`runAsTeammate` 立刻返回 "spawned"，agent-tool.ts:340-346）：

```
while (member.active)
  uiState.status = "running"
  result = await runAgent(nextPrompt, onEvent)      // 一轮 agent
  ├─ member.checker?.mode === "plan"                // team.ts:309
  │    next = await runPlanApproval(...); next===null → break; nextPrompt = next; continue
  ├─ uiState.status = "idle"; leadMailbox.send(`[idle] ${name} (reason: available)`)
  └─ pollResult = await waitForNextPromptOrShutdown(member)
       关机请求 → 回 shutdown_response 后 break
       普通消息 → 拼成 "You have new messages from your team:\n\n…" 作下一轮 prompt
catch → uiState.status = "failed" + `[idle] name (reason: failed)`
finally → member.active = false；status 兜底；有 conversation 则 saveTranscript（best-effort）
```

要点：
- 每轮之间靠 `waitForNextPromptOrShutdown`（team.ts:366）以 500ms 间隔轮询 `member.mailbox.receiveSync()`（`IDLE_POLL_INTERVAL_MS`，team.ts:161），收到多条文本会拼接成一条 prompt 一起喂。
- 事件回调 `onEvent`（team.ts:272）只更新 UI：`tool_use`→`recordToolUse`、`usage`→`recordTokens`、`stream_text`→`uiState.lastMessage`。`recordTokens` 不会影响权限或循环控制。
- `uiState.lastMessage` 被截断到 200 字符（team.ts:305），仅供 TUI 展示。
- 依赖单次 `member.active` 布尔标志做退出判断；`finally` 兜底保证异常路径也会把成员置为非激活。

---

## 2. plan 审批链路

1. `AgentTool` 把 `plan_mode_required` 转成 `new PermissionChecker(workDir, "plan")`（agent-tool.ts:318-320），传给 `teamRunAgentFactory(registry, checker)` 与 `team.spawnTeammate(..., checker)`（agent-tool.ts:339-340）。检查器必须留在团队层持有，因为批复通过后要就地改 `checker.mode`（agent.ts 侧只读）。
2. 队友那一轮跑完后，`spawnInProcess` 看到 `member.checker?.mode === "plan"`，从磁盘读计划文件 `getOrCreatePlanPath(workDir)`（team.ts:394-402，读不到给兜底文案），调 `runPlanApproval`：发 `plan_approval_request`（带 `requestId`）到 lead 信箱（team.ts:405-406）。
3. 等待侧（team.ts:408-420）以 500ms 轮询，只认 `type === plan_approval_response && requestId === req.requestId` 的消息，其它消息被 `receiveSync()` 取走即丢弃（**注意：这一条与 team.ts:411 注释「别的消息留到下一轮再处理」不符——消息已被消费，不会再回来**）。
4. 批准 → `member.checker.mode = "default"`（team.ts:414），返回「Lead 已批准…」作为下一轮 prompt；驳回 → 返回「Lead 驳回了你的计划，修改意见：…」让队友重写，检查器保持 plan。`member.active` 变为 false 时返回 `null` 让主循环 `break`。
5. 无超时是明确的设计选择（team.ts:387-393 注释）：只读状态下等待不会造成破坏，宁可让用户从 Lead 侧推进。
6. Lead 侧应答通过 `SendMessage(to=member, type="plan_approval_response", request_id=…, approve=…)` 生成（tools.ts:186-194）；`approved()` 对 `approve !== true` 一律按驳回处理（protocol.ts:96-98）。

---

## 3. spawnSubAgent 接线

`spawnSubAgent(definition, prompt, parentClient, parentRegistry, parentProvider, workDir, onProgress?, onEvent?, modelOverride?, checkerOverride?)`（spawn.ts:26-99）：解析模型（override > def.model > parent）→ 可选重建 client → `filterToolsForAgent` 过滤父注册表（`isAsync=false`）→ `checker = checkerOverride ?? new PermissionChecker(workDir, def.permissionMode ?? "acceptEdits")`（spawn.ts:58-59）→ 新建 `ConversationManager` 与 `Agent`（`maxIterations = def.maxTurns ?? 200`）→ 事件转译成 `onProgress/onEvent`，`loop_complete` 返回输出文本，`error` 把错误拼进输出返回（不抛）。

调用点与 checker 透传情况：

| 调用点 | 位置 | 队友专属注册表 | plan checker 透传 |
| --- | --- | --- | --- |
| `AgentTool` 队友路径（`teamRunAgentFactory`） | app.tsx:404-406（TUI） | 是 | **否（缺陷）** |
| 同上 | print-mode.ts:113-116 | 是 | 是 |
| 同上 | remote/server.ts:401-417 | 是 | 是 |
| `SpawnTeammateTool`（`teamRunAgent`） | app.tsx:401-402 | 否（用父注册表，spawnSubAgent 内再过滤） | 无此参数 |

队友注册表构建（agent-tool.ts:304-314）：复制父注册表的全部工具，跳过 `ALL_AGENT_DISALLOWED_TOOLS`（Agent/TaskStop/AskUserQuestion/ExitPlanMode/EnterPlanMode/TaskOutput/Workflow）和 `TEAMMATE_DISALLOWED_TOOLS`（TeamCreate/TeamDelete），再挂 `SendMessageTool(memberName)` + 四个任务板工具。

---

## 4. 成员协作面

- **信箱**：`Team` 构造时建 `<teamDir>/inboxes`，每成员一个 `FileMailbox`；Lead 用 `leadMailbox`。`TeamManager.drainLeads()`（team.ts:582）把 lead 信箱未读消息包成 `<team-notification team="…">from=…: …</team-notification>`，由 Agent 的 `notificationFn` 注入 system reminder（app.tsx:1038、print-mode.ts:139、remote/server.ts:672）。
- **名称注册表**：`spawnInProcess`/`spawnExternal` 都 `getNameRegistry().register(name, name)`（team.ts:200、258），`SendMessage` 文本投递前先 `resolve(to)`（tools.ts:216），团队删除时逐个 `unregister`（team.ts:560-564）。
- **任务板**：每团队一份 `SharedTaskStore(<teamDir>/tasks.json)`（team.ts:544-551），`TeamManager.create` 初始化空表（team.ts:505-507）；队友（agent-tool.ts:311-314、teammate.ts:130-133）与独立进程队友按团队名接同一张表。
- **结构化消息**：`type` 走独立通道（tools.ts:172-202），`requestId` 用随机串避免跨进程撞号（protocol.ts:29-31）；`to === "lead"` 走 `t.leadMailbox`，`to` 为成员走 `member.mailbox`。
- **广播**：`to === "*"` 遍历除发送者外全部成员（tools.ts:205-213）。

---

## 5. 停止与回收

- `TaskStopTool`（task-stop.ts:17）：按 `teammate` 名在各团队里找第一个匹配成员，`active` 为 false 时返回「nothing to stop」而非报错，找不到时列出已知成员名。
- `Team.stopMember`（team.ts:436）→ `stopOne`（team.ts:455）：先 `member.active = false`，`uiState.status === "running"` 则置 `stopped`，外部成员额外往自己信箱写 `[shutdown] stop` 通知优雅退出，最后 `member.cancel?.()`（tmux 为 `kill-session`，iterm 为空操作，backend.ts:100-142）。
- 进程内成员的退出路径：`active=false` → 轮询点返回 → 主循环 break → `finally` 里 `active=false` 并持久化 transcript。
- `TeamManager.delete`（team.ts:557-572）：解绑名称 → `stopAll()` → 删内存缓存 → `rmSync(teamDir, {recursive:true, force:true})`；`TeamDeleteTool` 是 Lead 进入/离开 coordinator 模式的收尾手段（coordinator.ts:20-22）。
- 持久化：`snapshot()`（team.ts:133）/`persist()`（team.ts:156）写 `config.json`；`TeamManager.get` 从磁盘重建的 Team 只有元信息，成员 `active = isActive === true` 但没有运行中的 agent（team.ts:512-542 注释已说明）。

---

## 6. 发现的问题

### 6.1 阻断级：队友文本 `SendMessage` 发给 lead 直接失败
`SendMessageTool.execute` 的文本分支只对 `to === "*"` 特殊处理（tools.ts:205），其余走 `t.sendMessage(from, recipient, content)`，而 `Team.sendMessage` 用 `members.get("lead")` 查成员（team.ts:429-432）——lead 不在 `members` 里，于是抛 `Member 'lead' not found`。结构化分支却专门写了 `to === "lead" ? t.leadMailbox`（tools.ts:198），两条路径不一致。

实测（临时脚本，未改仓库）：
```
SendMessageTool(mgr, "w1").execute({ to: "lead", content: "result text" })
→ {"output":"Error: Member 'lead' not found in team 't1'","isError":true}
leadMailbox.receiveSync() → []
```
影响：队友无法用自然语言把结论回传给 Lead（队长也收不到），coordinator 模式下「队员把结论带回来」的路径实际只能靠 [idle] 通知。修复方向：文本分支对 `to === "lead"` 也写 `t.leadMailbox`。

### 6.2 阻断级：进程内队友的停止无法打断正在跑的一轮
`spawnInProcess` 从不给 `member.cancel` 赋值（只有 `spawnExternal` 在 team.ts:237 设置），而 `runAgent` 内部（`spawnSubAgent` → `Agent.run()`）没有中止信号。`TaskStop` 只置 `member.active = false`；主循环要等当前这一轮 `await runAgent(...)` 返回后才在下一轮开始前检查 `active`。也就是说「派错方向及时止损」对进程内队友等于「等它把这轮干完」，而进程内正是默认模式（`detectBackend()` 回退）。修复方向：给 `RunAgent` 增加 `AbortSignal`/`cancel` 通道，或让 `Agent.run()` 支持外部中止并在 `stopOne` 里触发。

### 6.3 高风险：计划模式的只读约束实际没有兜住
- TUI 里 checker 被丢弃：`app.tsx:404` 的 `teamRunAgentFactory` 只声明了 `(registry: ToolRegistry)`，`AgentTool` 传进来的 `checker`（agent-tool.ts:339）被忽略，`spawnSubAgent` 于是按 `def.permissionMode ?? "acceptEdits"` 自建检查器（spawn.ts:58-59）。结果：TUI 中 `plan_mode_required` 队友以 acceptEdits 跑 agent，可以自由写文件；团队层持有的 plan checker 只影响 `member.checker.mode` 判断（team.ts:309），拦不住写。print-mode.ts:116 与 remote/server.ts:417 都正确透传了 `teamChecker`，TUI 是唯一漏的。
- 即使 checker 透传成功，`plan` 模式下写/命令返回 `"ask"`（checker.ts:256-257），而 `Agent` 只在 `onPermissionRequest` 存在时才处理 ask（agent.ts:587），`spawnSubAgent` 构造的 Agent 不带 `onPermissionRequest`（spawn.ts:63-70）→ ask 分支跳过，工具照常执行。除 plan 文件例外（checker.ts:295-298）外，计划模式的只读性依赖模型自律而非代码。

### 6.4 中风险：队友一轮结果文本不回传 Lead
`spawnInProcess` 只发 `[idle] ${name} (reason: available)`（team.ts:319-322），`teammate.ts:226` 也只发 idle 通知，`result` 仅落在 `uiState.lastMessage`（截断 200 字符）与可选 transcript。`TeammateUIState.lastMessage` 的注释是 "last text sent to lead"（progress.ts:26），与实际行为不符。结合 6.1，Lead 目前基本拿不到队友的结论正文。测试名 `spawnTeammate runs the task and posts its result to the lead mailbox`（tests/teams.test.ts:42）与断言（只查 `[idle]`）也不一致。

### 6.5 中风险：plan 审批期间其它消息被静默丢弃
`runPlanApproval`（team.ts:410）每轮 `member.mailbox.receiveSync()` 取走全部消息后只挑 requestId 匹配的那条，其余直接丢；team.ts:411 的注释却写「别的消息留到下一轮再处理」。若 Lead 在等待批复期间发了指令或 shutdown 请求，会被吞掉，且 teammate 的 agent 收不到 shutdown（`member.active` 也仍是 true）。修复方向：把不匹配的消息重新入队，或先筛出 shutdown 请求单独处理。

### 6.6 低风险：plan 模式收尾注释与实现不符
team.ts:307 注释称「一轮跑完意味着它调了 ExitPlanMode」，但 ExitPlanMode 在 `ALL_AGENT_DISALLOWED_TOOLS` 里（tool-filter.ts:11），队友注册表构建时被过滤掉（agent-tool.ts:306），队友根本没有这个工具；Agent 主循环里「看到 ExitPlanMode 就 loop_complete」的分支（agent.ts:420-449）对队友永远不走到。队友计划模式的这一轮实际是以模型自然 `end_turn` 结束的。

### 6.7 低风险：外部队友不回 shutdown_response
`teammate.ts:231-233` 收到 shutdown 请求只打印并 break，不回 `shutdown_response`；进程内路径会回（team.ts:331-335）。同时 team.ts:460-466 的停止通知写的就是纯文本 `[shutdown] stop`（无 requestId），`stopOne` 之后 lead 信箱不会有确认。`protocol.isShutdownRequest` 认文本前缀（protocol.ts:87-90）兜住了这一路径，行为可用但两套后端语义不对称。

### 6.8 低风险：队友名由 description 派生，无空名/非法名兜底
`runAsTeammate` 把 description 压成成员名（agent-tool.ts:291-299），描述全为空白时得到 `""`，进而生成空文件名与空注册名。`SendMessage.to`、`TaskStop.teammate` 都会解析失败。建议派生后做空值兜底。

### 6.9 观察（非缺陷，需知晓）
- 从磁盘重建的 Team（team.ts:518-542）里成员 `active` 可能为 true 但没有运行中的 agent：`TaskStop` 会报「stopped」但没有任何东西真的被停；`SendMessage` 能写进信箱但无人消费。
- `Team.delete` 直接 `rmSync` 团队目录（team.ts:571），包含未消费的信箱消息与 transcript，属不可恢复操作。
- `waitForNextPromptOrShutdown` 在 `active` 已为 false 时返回一条伪造的 `shutdownRequest("lead", "member deactivated")`（team.ts:384），调用方靠 `|| !member.active` 短路才没把它误当真实请求；若日后单独复用该函数要小心。
- `runAsTeammate` 复用父注册表里的工具实例而非克隆（agent-tool.ts:305-309），`ToolSearchTool` 之类带内部状态的工具在 Lead 与多个队友之间共享同一实例。
