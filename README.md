# dsh

把外部 agent CLI 接进 dsh，作为可在面板里点开观察的子代理。当前接入的是 CodeBuddy CLI。

## 组成

| 路径 | 内容 |
| --- | --- |
| `subagent-acp-live/` | dsh 插件包 `@shijiu/dsh-subagent-acp-live`。fork 自 `@deepseek-ai/dsh-subagent-acp`，提供 `codebuddy` 工具与 ACP 子代理的流水采集 |
| `launcher/codebuddy-acp.mjs` | 启动器。用白名单环境变量拉起 CodeBuddy CLI 的 `--acp` 模式，并在转发 ACP 帧的同时记录流水 |

## 效果

- 模型侧多一个 `codebuddy` 工具：给一个自包含任务，父轮次等它跑完，拿到最终回答。每个 DSH 会话自动绑定一个 CodeBuddy 会话，后续调用默认续用（并发会话各续各的）；传 `newSession: true` 新开，传 `sessionId` 显式续接指定对话（dsh 重启后绑定丢失时用）。历史保留（进程内复用，进程没了用 ACP `session/load` 冷恢复）。
- 每次委派在父会话页头生成一个可点击的子代理条目。点进去是标准对话页：任务文本、思考、每次工具调用（Read / Edit / Shell / Search …）与输出、最终回答。
- 会话级后台任务 `acp-agent` 同步输出流水；`live: false` 时不注册。

## 安装

插件侧：见 [`subagent-acp-live/README.md`](subagent-acp-live/README.md)。

Linux 上可直接在 profile 里登记目录依赖后，用 `plugin_manager` 的 `install_bundle`（绝对包目录）安装；不要手写 `cordis.yml`。

启动器放到 `~/.dsh/bin/codebuddy-acp.mjs`。查找 CLI 的顺序：`CODEBUDDY_CLI_BIN` → `node` 所在目录的全局 `node_modules` → PATH 上每个目录的 `node_modules` → `%APPDATA%\npm` → `~/AppData/Roaming/npm` → `/usr/local/lib`。

## 启动器环境变量

| 变量 | 作用 |
| --- | --- |
| `CODEBUDDY_CLI_BIN` | 直接指定 CLI 入口 |
| `CODEBUDDY_ACP_PASS` | 额外透传给子进程的变量名，逗号分隔 |
| `CODEBUDDY_ACP_MINIMAL=1` | 只保留系统必需变量（排查用） |
| `CODEBUDDY_ACP_LOG_DIR` | 流水目录，默认 `~/.dsh/logs/codebuddy` |
| `CODEBUDDY_ACP_SUMMARY=0` | 不向回答末尾追加工具调用摘要 |
| `CODEBUDDY_ACP_RAW=1` | 不代理，直接 exec CLI |
