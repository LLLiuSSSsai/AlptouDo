# 任务板与消息通道调查（task-board）

## 1. 共享任务板

- 落盘位置：`<团队目录>/tasks.json`，团队目录 = `~/.alptoudo/teams/<sanitize(团队名)>`（`src/teams/team-file.ts:46-59`），本团队实测在 `~/.alptoudo/teams/walkthrough-demo/tasks.json`（与 `config.json`、`inboxes/` 同级）。
- 存储形态：单文件 JSON，`{ next_id, tasks[] }`（`src/teams/shared-task.ts:22-37`）。内存用 camelCase（`blockedBy`/`createdBy`），落盘转 snake_case（`blocked_by`/`created_by`，`shared-task.ts:85-94` 写、`shared-task.ts:66-75` 读回）。
- 字段：`id/title/description/status/assignee/blocks/blockedBy/createdBy`（`shared-task.ts:10-19`），status 取值由工具层校验为 `pending|in_progress|completed|blocked`（`task-tools.ts:13,191-196`）。
- 读写与落盘时机：构造时 `load()`（`shared-task.ts:56-59`）；`create` 与 `update` 结尾 `save()` 整份重写（`:119`、`:156`）；`get`/`listTasks`/`update` 入口先 `load()` 重新读盘（`:125`、`:131`、`:144`），所以跨进程队友能拿到最新数据。`initEmpty()` 在 `TeamManager.create` 时清空建库（`team.ts:505-507`）。
- 依赖关系：`blocks`/`blockedBy` 只是字符串数组追加去重（`shared-task.ts:150-155`），不校验目标 id 是否存在，也不参与任何状态机/阻塞判定——纯记录。
- 工具封装：`TaskCreate`（title 必填，把 `this.agentName` 作为 `createdBy` 传入，`task-tools.ts:56-63`）、`TaskGet`（回显 `Created by`，`:100`）、`TaskList`（status/assignee 过滤 + 图标，`:131-157`）、`TaskUpdate`（`add_blocks`/`add_blocked_by` 追加，`:220-231`）。
- `agentName` 记录点：只有 `TaskCreateTool` 存进 `createdBy`；`TaskUpdateTool` 没有 agentName 参数（`task-tools.ts:166-169`），改状态不留操作者痕迹。
- 接线：队友侧 `agent-tool.ts:310-314`（in-process 队友，注入本人名字）与 `src/teammate.ts:129-133`（外部队友进程，`TeamManager` 用同一 workDir 新建、按团队名解析同一份 tasks.json，`team.ts:544-551`）；**Lead 侧 `tui/app.tsx:407-412` 只注册了团队协调工具，没有注册 `teams/task-tools.ts`**（见疑点 1）。

## 2. 消息投递

- `SendMessageTool`（`src/teams/tools.ts:100-224`）三分支，入口统一先 `senderTeam()`（`:111-117`：先按成员名找团队，Lead 不在花名册则取 `teams[0]`）：
  1. 结构化（`type !== "text"`，`:172-202`）：`shutdown_request` 只带 reason、`shutdown_response` 必须给 `approve`、`plan_approval_response` 必须给 `request_id + approve`（`:176-197`），消息由 `protocol.ts` 的 `typed()` 生成（`protocol.ts:33-48`，构造点 `:51-79`，requestId 用随机串 `req-<8字节hex>`，`protocol.ts:29-31`）。收件人解析在 `:198`，**对 `lead` 有特判走 `t.leadMailbox`**。
  2. 广播 `to === "*"`（`:205-213`）：遍历 `listMembers()`，跳过发送者自己，逐条 `Team.sendMessage`。
  3. 普通文本（`:216-222`）：`getNameRegistry().resolve(to) ?? to` 解析收件人。
- `NameRegistry`（`src/teams/registry.ts:10-48`）是进程内单例 Map，只在 spawn 时 `register(name, name)`（`team.ts:200`、`:258`），团队删除时 `unregister`（`team.ts:562-564`）；所以 resolve 基本是恒等映射，兜底 `?? to` 也等于原样。
- `Team.sendMessage`（`team.ts:428-434`）：`members.get(to)` 取 member → 扔进它的 `mailbox`；查不到就 `throw`。
- `FileMailbox`（`src/teams/file-mailbox.ts`）：**每个收件人一份独立 JSON 数组文件** `<inboxes>/<name>.json`（`:116-123`），不是 JSONL；写整份重写（`:136-138`）。互斥用 `wx` 独占创建的 `.lock` 文件 + 指数退避 + 10s 陈旧锁抢占 + 5s 超时抛错（`:42-112`）。`send` 置 `read=false` 后追加（`:144-156`）；`receiveSync` 取出 `read!==true` 的并**把整份数组全部标成已读**（`:159-169`），即消费式，消息不会消失但不会被第二次取到。
- 队友侧收消息：`waitForNextPromptOrShutdown` 每 500ms 轮询 `receiveSync`（`team.ts:366-385`），拼成 `From X: ...` 当下一轮 user prompt；外部队友进程同名逻辑在 `teammate.ts:229-246`。

## 3. Lead 如何看到消息

- `TeamManager.drainLeads`（`team.ts:578-596`）：遍历所有团队的 `leadMailbox.receiveSync()`，把一次读到的多条消息包成一段 `<team-notification team="...">` / `from=名字: 正文` / `</team-notification>`，返回字符串数组（消费式，读一次就标已读）。
- `drainLeads` 被 TeamManager 持有者注入为 `Agent` 的 `notificationFn`（`Agent` 侧回调名就是 `notificationFn`）：`tui/app.tsx:1038`、`src/print-mode.ts:139`、`src/remote/server.ts:672`。
- 注入点：`src/agent/agent.ts:185-189`，每轮 LLM 调用前调一次 `notificationFn()`，每条结果 `conversation.addSystemReminder(note)`，即作为 system-reminder 追加到对话末尾（与 `agent.ts:174-176` 的 coordinator 提醒同一机制）；hook 通知走另一路 `:180-184`。
- 约定格式写在 coordinator 提示词里：`src/prompt/coordinator.ts:37-51`（通知以 user-role、`<team-notification>` 包裹，`from=` 即回信 `to=` 用的名字）和示例 `:150-160`；提醒通过 `coordinatorReminder(iteration)` 每轮注入、每 5 轮复述全文（`:184-189`、`:165-173`）。

## 4. 特别核实：队友 → `"lead"` 发普通 text

**会失败**，且失败点是 `Team.sendMessage` 的 `members.get("lead")`。走位：`tools.ts:171-172` 判 type 为 text 不进结构化分支 → `:205` `to !== "*"` 不走广播 → `:216` `resolve("lead")` 返回 undefined（registry 只登记成员名，lead 不在其中）→ 兜底 `"lead"` → `:218` `t.sendMessage(成员名, "lead", ...)` → `team.ts:429-431` 抛 `Member 'lead' not found in team '<team>'` → `tools.ts:219-221` 捕获后返回 `{ output: "Error: ...", isError: true }`。结构化分支在 `:198` 有 `to === "lead" ? t.leadMailbox` 特判，普通文本分支没有对应特判，两条路径语义不一致。

## 疑点（未下结论）

1. **Lead 侧没有团队共享任务板工具**：`tui/app.tsx:39,115-118` 与 `remote/server.ts:48,527-530` 注册的 `TaskCreate/TaskUpdate` 来自 `src/todo/tools.ts`（个人 todo，参数是 `subject/description/activeForm`），与 `src/teams/task-tools.ts`（`title/assignee/blocks/blocked_by`）**同名不同物**。结果是：队友操作的是共享 `tasks.json`，Lead 的同名工具操作的是自己的 todo 列表，Lead 看不到、也改不了队员登记的共享任务。`print-mode.ts:102-108` 更是两个版本都没注册。这与任务里「任务板同时接到 Lead 侧」的预期不符，属实现缺口还是有意设计需要 Lead 判断。
2. **队友回信给 Lead 只能走结构化消息**：见第 4 节。队友收到 Lead 的指令后想用普通 text 汇报会直接报错，实际可用路径是 Lead 主动 `SendMessage` 或队友发 `plan_approval_request`/`shutdown_response`；in-process 队友的 `[idle]` 通知恰好不走 `SendMessageTool` 而直写 `leadMailbox`（`team.ts:319-322`），所以平时看不出这个缺口。
3. **`TaskUpdate` 不记录操作者**：只写 status/assignee，任务历史无从追溯（`task-tools.ts:166-169`、`shared-task.ts:143-158`）。
4. 依赖字段不联动状态：`blocked_by` 里任务没完成也能把任务标 `in_progress`，`blocks` 指向不存在的 id 也不报错（`shared-task.ts:150-155`）。

## 消息发送实测

1. `SendMessage({to:"lead", content:"task-board 已完成调查…"})` → `Error: Member 'lead' not found in team 'walkthrough-demo'`（isError=true，未重试）——与上面第 4 节的推断完全一致。
2. `SendMessage({to:"team-loop", content:"task-board 已完成调查，报告在 reports/task-board.md"})` → `Message sent to 'team-loop'.`（成功）
3. 旁证：`inboxes/` 下至今没有 `lead.json`，lead 信箱里无任何队友来信（`ls ~/.alptoudo/teams/walkthrough-demo/inboxes` 为空）。
任务板：Task #2（title「调查：任务板与消息通道」，createdBy/assignee=task-board）已由 in_progress → completed。
