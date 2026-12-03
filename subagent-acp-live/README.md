# @shijiu/dsh-subagent-acp-live

`@deepseek-ai/dsh-subagent-acp` 的 fork，附一个 `codebuddy` 工具。子进程 ACP agent 的会话更新（thought / 工具调用 / 正文）边跑边写进一个**真实子 Session**，父会话页头的子代理目录里能点开，页面就是标准对话：每步工具调用一张卡片，可展开看输出。

子代理契约不变：模型只拿到最终结果。中间过程进子 Session，不进父上下文。

## 两个插件

| 入口 | 插件名 | 作用 |
| --- | --- | --- |
| `.` | `subagent-acp-live` | ACP provider，附带把流水写进会话级后台任务（`kind: acp-agent`） |
| `./tool` | `tool-codebuddy` | 面向模型的 `codebuddy` 工具：起一轮 ACP、续接同一会话，并把它镜像成子 Session |

`codebuddy` 是**同步**工具：等子进程跑完才返回它的最终回答，父级不需要 `wait_agent`。

## 多轮续聊

每个 DSH 会话会自动绑定一个 CodeBuddy 会话：第一次调用 `codebuddy` 新建会话，成功后把 `sessionId` 与 cwd 记在当前 DSH 会话名下；同一 DSH 会话内后续调用（不传 `sessionId`）默认续用它，不需要手动复制 id。

- 自动绑定：绑定只存在进程内存里，最多 64 条，按 LRU 淘汰最旧；dsh 重启后绑定丢失，需要续聊时显式传之前的 `sessionId`（每次返回值里都带）。
- 并发隔离：绑定按 DSH 会话区分，多个 DSH 会话并发运行时各续各的，不会串到「最近一次」；同一 DSH 会话内的调用按到达顺序串行，不同 DSH 会话之间保持并行。
- 新开会话：传 `newSession: true` 忽略已有绑定，重新起一个 CodeBuddy 会话，成功后覆盖绑定。
- 显式续聊：传 `sessionId` 时以它为准（并覆盖绑定），用于指定某个特定对话。
- 进程内：ACP 子进程保持存活，后续 prompt 复用同一个 session；一轮结束到下一轮之间串行排队。
- 空闲 10 分钟后自动回收子进程（`CONVERSATION_IDLE_MS`），下次调用对同一 `sessionId` 走冷恢复。
- 冷恢复：新进程 `initialize` 后调用 ACP `session/load`（CodeBuddy 声明 `loadSession: true`），回放历史后再 prompt；进程重启不影响。
- 冷恢复失败：隐式续聊且需要冷恢复（进程里没有这个会话）而恢复失败时，删除该 DSH 会话的绑定并在错误里提示改用 `newSession: true` 新开；暖会话里的一轮失败或用户中断不删绑定，下次调用会再试。显式 `sessionId` 失败不删绑定。
- 镜像：同一段对话的后续轮次追加到同一个子 Session（`turn/start` 递增），页头目录仍是一条记录，点开能看到完整多轮。
- 冷恢复时若镜像记录已丢，会新建一条子会话，历史以 CodeBuddy 返回为准。

## 镜像出来的子 Session

一次委派写这些事件：`turn/start` → `subagent/descriptor` → `step/start` → `user/message`（任务文本）→ `session/title` → 每个工具调用一对 `tool/call` / `tool/result` → `assistant/message`（思考与正文分段落）→ `step/end` → `turn/end`。

- Session id 为 `session-<uuid>`，header 带 `origin: subagent`、`parentSession`、`delegationDepth`。
- 建 Session 时同时向 `ctx.sessionPersistence` 取写句柄，否则会话只存在于内存，客户端读不到。
- 父会话追加一条 `subagent/catalog`（`version: 1`、`mode: one-shot`），页头目录里因此出现可点击的一次性对话项。
- 子会话必须在 `turn/start` 之后追加 `subagent/descriptor`（`version: 3`、`mode: one-shot`、`provider`、`label`）；缺了它，`subagent` 投影视图为 `null`，客户端打开子页报 `subagent/catalog-diagnostic: subagent descriptor is corrupt`。
- 工具卡片是通用卡片：名字取 ACP `kind`（Read/Edit/Shell/Search…），描述取 ACP `title`，输出取 `tool_call_update` 的 `content`。
- 文本按 `textFlushMs`（默认 600ms）空闲合并成一条 assistant 消息，工具调用开始时也强制落盘，读起来是「正文 → 工具 → 正文」。

## 与上游的差异

| 位置 | 差异 |
| --- | --- |
| `startAcpRun` | 新增 `spec.onActivity`（流水行）与 `spec.onUpdate`（原始 `session/update`） |
| `AcpProvider.start` | 读 `request.label` 找 `lib/mirror.js` 注册的 sink；有 sink 时把原始更新转发给它 |
| `AcpProvider.start` | 另有 `ctx.jobs.start` 注册 `kind: acp-agent` 后台任务，owner = 父会话；任务行进度跟随当前工具 |
| 任务结算 | 跟随 `run.result`：`aborted` → `killed`，其余非 `completed` → `failed` |
| 配置 | 新增 `live`（默认 `true`）：`false` 退回上游行为，不注册任何任务 |
| 插件名 | `subagent-acp-live` |

没有 jobs 服务、没有已挂载的 job controller、或 `live: false` 时静默降级，跑法完全等同上游。

## 流水格式（后台任务通道）

```
02:17:09 acp    codebuddy started in D:\game\Server
02:17:12 acp    session ready
02:17:17 think  The user wants me to look at the current directory...
02:17:17 tool   other PowerShell (in_progress)
02:17:18 tool   execute `Get-ChildItem -File -Force | Measure-Object` (pending)
02:17:18 tool   `Get-ChildItem -File -Force | Measure-Object` -> completed
02:17:20 say    2
02:17:20 done   completed
```

时间戳为本地时间，`HH:MM:SS`；标签固定 6 字符宽。同一 `toolCallId` 的状态只报一次变化，标题沿用首次 `tool_call` 的值。

## 安装

Linux / macOS（本次实际安装方式）：profile 的 `node_modules/@shijiu/dsh-subagent-acp-live` 软链到仓库目录，

```sh
mkdir -p ~/.dsh/profiles/web/node_modules/@shijiu
ln -sfn <仓库路径>/subagent-acp-live ~/.dsh/profiles/web/node_modules/@shijiu/dsh-subagent-acp-live
```

`package.json` 的 `dependencies` 登记 `"@shijiu/dsh-subagent-acp-live": "link:<仓库路径>/subagent-acp-live"`，再把包名加进 `dsh.profile.bundles`。包自带 `cordis.patch.yml`，`dsh.bundle.patch` 指向它，装载时自动插入两条插件行。

也可以直接用插件管理器的 `install_bundle`（target 传绝对包目录）：它负责 `pnpm add`、校验 bundle、写入 `bundles` 并热重载，失败会回滚。

Windows 下用目录联接：

```powershell
New-Item -ItemType Junction -Path "$HOME\.dsh\profiles\web\node_modules\@shijiu\dsh-subagent-acp-live" -Target "<仓库路径>\subagent-acp-live"
```

profile patch（`~/.dsh/profiles/web/cordis.patch.yml`）：

```yaml
- id: subagent-codebuddy
  name: "@shijiu/dsh-subagent-acp-live"
  config:
    providerName: codebuddy
    command: node
    args: [<用户主目录>/.dsh/bin/codebuddy-acp.mjs, --acp, --permission-mode, acceptEdits]
    permission: allow
    live: true
    env: {}
- id: tool-codebuddy
  name: "@shijiu/dsh-subagent-acp-live/tool"
  config:
    provider: codebuddy
    toolName: codebuddy
```

`codebuddy` 工具配置：`provider`（默认 `codebuddy`）、`toolName`（默认 `codebuddy`）、`mirror`（默认 `true`，关掉就只跑不建会话）、`textFlushMs`（600）、`outputCap`（4000，单条工具结果入库上限）。

## 自测

`node_modules/` 下几个目录联接指向 dsh 安装树与 profile 的同名包，只服务于下面的裸 node 测试（dsh 运行时自带解析层，不需要它们）：

```sh
node test/harness.mjs
```

用假 subagents / jobs 注册表 + 真子进程跑一轮，打印最终结果、任务流水、进度行与任务结算。

## 升级上游

上游升级后重新取 `lib/index.js` 再打补丁：`createActivityReporter` 区段、通知回调里的 `activity.push(update)` 与 `spec.onUpdate` 转发、`AcpProvider` 的 `createLiveMirror` / `start`。`lib/index.js` 是上游 tsc 产物，未压缩。

