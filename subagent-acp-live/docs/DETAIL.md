# CodeBuddy 子代理

把一个自包含任务交给本机安装的 CodeBuddy CLI（`@tencent-ai/codebuddy-code`），作为一个**同步**子代理运行：父轮次等到子进程结束后，只拿到它的最终回答；中间过程不会进入父上下文。

## 用法

模型会多一个 `codebuddy` 工具，参数是任务文本。调用后，父会话页头的子代理目录里出现一条可点开的子会话，页面就是标准对话形式：

- 任务文本
- 思考（thought）与正文分段显示
- 每个工具调用一张卡片（Read / Edit / Shell / Search …），可展开查看输出
- 最终回答

会话级后台任务 `acp-agent`（在任务面板中）同步输出纯文本流水；`live: false` 时既不建子会话也不注册任务。

### 继续同一段对话

每个 DSH 会话会自动绑定一个 CodeBuddy 会话。第一次调用 `codebuddy` 新建会话，成功后把 `sessionId` 与 cwd 记到这个 DSH 会话名下；同一 DSH 会话内后续调用（不传 `sessionId`）自动续用它，不需要手动复制 id。

- 传 `newSession: true`：忽略已有绑定，新开一个 CodeBuddy 会话，成功后覆盖绑定。
- 传 `sessionId`：显式指定要续的对话，覆盖绑定；dsh 重启后绑定已丢失（只存在进程内存，最多 64 条 LRU），这时必须显式传之前的 `sessionId`。
- 绑定按 DSH 会话隔离：并发运行的多个 DSH 会话各续各的；同一 DSH 会话内的调用串行排队，不同 DSH 会话之间并行。
- 隐式续聊冷恢复失败时删除该 DSH 会话的绑定，并在错误里提示用 `newSession: true` 新开；暖会话轮次失败或中断不删除绑定；显式 `sessionId` 失败不删除绑定。
- 子进程还活着时直接复用（一轮一轮串行），空闲 10 分钟后回收。
- 子进程已重启（binding 还在内存）时，新进程用 ACP `session/load` 冷恢复，历史从 CodeBuddy 侧回放。
- 续聊的轮次追加到同一个子会话页，`turn` 递增，页面上是完整多轮对话。

## 前提

- 已全局安装并登录 CodeBuddy CLI。若自动查找不到，请在插件配置的 `env.CODEBUDDY_CLI_BIN` 里写明 CLI 入口（`.../bin/codebuddy`）。
- `launcher/codebuddy-acp.mjs` 负责两件事：用白名单环境变量拉起 `codebuddy --acp`（避免宿主注入的 `CODEBUDDY_*` 变量破坏 ACP 会话或挤掉凭据）；原样转发 ndjson JSON-RPC 帧，同时把 thought / tool_call / 正文解析成可读流水写到 `~/.dsh/logs/codebuddy/`，并在最终回答末尾追加一段工具调用摘要。
- ACP 子进程拥有自己的模型、工具与会话，不共享父代理的 Cordis 上下文，也不继承父代理的工具权限。

## 限制

- 一次调用只跑一轮，工具返回前父代理保持等待；长任务可多轮续聊分轮推进（默认自动续用本 DSH 会话绑定的对话，也可显式传 `sessionId`）。
- 子进程的 cwd 是父会话的 cwd；CodeBuddy 对该目录的信任与权限由其自身设置决定。
- 仅当 profile 中存在 `jobs` 服务时才会注册 `acp-agent` 后台任务；不存在时静默降级为纯粹的 ACP 子代理。
- 本包以本地目录依赖（Linux/macOS 用 `link:` + 软链，Windows 用目录联接）挂载，移动仓库或 `~/.dsh` 迁移后需要重新安装。
