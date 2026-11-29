// CodeBuddy CLI as a dsh subagent, with its steps made observable.
//
// Two jobs:
//  1. Environment whitelist — the CodeBuddy desktop / WorkBuddy host injects
//     CODEBUDDY_* and product variables for its embedded runtime
//     (FORCE_LITE_WB_BUNDLE, SESSION_ID, GATEWAY_*, VLM_*, proxies ...). Inherited
//     into a standalone CLI they flip it out of ACP mode or strip credentials,
//     and session/prompt answers `stopReason: refusal` + "Authentication
//     required". The child therefore gets a whitelist, not the parent's env.
//  2. Transparent ACP proxy — dsh's ACP client and the CLI both speak ndjson
//     JSON-RPC, so frames are forwarded byte-for-byte while a side copy is
//     parsed into a readable transcript. dsh's provider drops every non-final
//     update (thoughts, tool calls, plans), so those go to
//     ~/.dsh/logs/codebuddy/; a compact tool-call digest is additionally
//     appended as one agent_message_chunk just before the prompt response, and
//     that digest is the only part that reaches the chat transcript.
//
// Usage: node codebuddy-acp.mjs --acp [more codebuddy args]
//
// Env:
//   CODEBUDDY_CLI_BIN        override the CLI entry
//   CODEBUDDY_ACP_PASS       extra env names to pass through (comma separated)
//   CODEBUDDY_ACP_MINIMAL=1  system essentials only (troubleshooting)
//   CODEBUDDY_ACP_LOG_DIR    transcript directory (default ~/.dsh/logs/codebuddy)
//   CODEBUDDY_ACP_SUMMARY=0  disable the appended tool-call digest
//   CODEBUDDY_ACP_RAW=1      no proxy: exec the CLI directly

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const CLI_REL = 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy'
const PATH_DIRS = (process.env.PATH ?? process.env.Path ?? '')
  .split(process.platform === 'win32' ? ';' : ':')
  .filter(Boolean)

const CANDIDATES = [
  process.env.CODEBUDDY_CLI_BIN,
  // `node` is usually the global npm prefix's own binary, and global packages
  // live next to it.
  join(dirname(process.execPath), CLI_REL),
  // The npm prefix is normally on PATH, so look for the package next to each
  // PATH entry instead of shelling out to `npm prefix -g`.
  ...PATH_DIRS.flatMap(dir => [join(dir, CLI_REL), join(dir, '..', 'lib', CLI_REL)]),
  join(process.env.APPDATA ?? '', 'npm', CLI_REL),
  join(homedir(), 'AppData/Roaming/npm', CLI_REL),
  '/usr/local/lib/' + CLI_REL,
].filter(Boolean)

const bin = CANDIDATES.find((p) => existsSync(p))
if (!bin) {
  process.stderr.write('codebuddy-acp: CodeBuddy CLI entry not found; set CODEBUDDY_CLI_BIN\n')
  process.exit(127)
}

const KEEP = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'ComSpec',
  'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'PROGRAMFILES',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'ALLUSERSPROFILE', 'PUBLIC',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'OS',
  'USERNAME', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'LOGONSERVER', 'SESSIONNAME',
  'LANG', 'LC_ALL', 'TERM', 'MSYSTEM',
  'JAVA_HOME', 'MAVEN_HOME', 'GRADLE_HOME', 'GRADLE_USER_HOME',
  'MYSQL_HOME', 'REDIS_HOME', 'CARGO_HOME', 'RUSTUP_HOME',
  'NVM_HOME', 'NVM_SYMLINK', 'HORIZON_HOME', 'CONDA_HOME',
  'PYTHONPATH', 'PYTHONUTF8', 'PYTHONIOENCODING',
  'GIT_TERMINAL_PROMPT', 'GIT_PAGER',
]
const MINIMAL = ['PATH', 'PATHEXT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME']

const extra = (process.env.CODEBUDDY_ACP_PASS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const env = {}
for (const key of [...(process.env.CODEBUDDY_ACP_MINIMAL === '1' ? MINIMAL : KEEP), ...extra]) {
  if (process.env[key] !== undefined) env[key] = process.env[key]
}
env.CODEBUDDY_SKIP_GIT_BASH_CHECK = '1'

const raw = process.env.CODEBUDDY_ACP_RAW === '1'
const child = spawn(process.execPath, [bin, ...process.argv.slice(2)], {
  stdio: raw ? ['inherit', 'inherit', 'inherit'] : ['pipe', 'pipe', 'inherit'],
  env,
  windowsHide: true,
})
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig))
child.on('error', (err) => {
  process.stderr.write(`codebuddy-acp: spawn failed: ${err.message}\n`)
  process.exit(127)
})
child.on('exit', (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 0)))

if (!raw) proxy()

/** Forward frames untouched, keep a readable transcript, digest tools into the answer. */
function proxy() {
  // A cancelled or vanished parent closes the pipe; that is a normal end, not a crash.
  process.stdout.on('error', (err) => { if (err.code === 'EPIPE') process.exit(0) })
  const summaryOn = process.env.CODEBUDDY_ACP_SUMMARY !== '0'
  const logDir = process.env.CODEBUDDY_ACP_LOG_DIR || join(homedir(), '.dsh/logs/codebuddy')
  let sinks = []
  try {
    mkdirSync(logDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const runFile = join(logDir, `run-${stamp}-${process.pid}.log`)
    writeFileSync(runFile, `# codebuddy ACP transcript ${new Date().toISOString()}\n`, 'utf8')
    writeFileSync(join(logDir, 'latest.log'), `# mirror of ${runFile}\n`, 'utf8')
    sinks = [runFile, join(logDir, 'latest.log')]
  } catch { /* logging is best effort and never blocks the protocol */ }

  const clock = () => new Date().toISOString().slice(11, 19)
  const log = (line) => {
    for (const f of sinks) {
      try { appendFileSync(f, `${clock()} ${line}\n`, 'utf8') } catch { /* ignore */ }
    }
  }
  const textOf = (content) => (content?.type === 'text' ? content.text : '')

  // Streamed chunks arrive token by token; hold them and flush on kind change,
  // on any discrete event, and after a short idle gap.
  let held = { kind: null, text: '' }
  let heldTimer = null
  const flushHeld = () => {
    if (heldTimer) { clearTimeout(heldTimer); heldTimer = null }
    if (held.kind === null) return
    const body = held.text.trim()
    if (body) log(`[${held.kind}] ${body.length > 1200 ? `${body.slice(0, 1200)}…` : body}`)
    held = { kind: null, text: '' }
  }
  const pushHeld = (kind, text) => {
    if (held.kind !== null && held.kind !== kind) flushHeld()
    held.kind = kind
    held.text += text
    if (heldTimer) clearTimeout(heldTimer)
    heldTimer = setTimeout(flushHeld, 400)
  }

  const tools = new Map()
  const promptIds = new Set()
  let sessionId

  const onFrame = (direction, msg) => {
    if (direction === 'up' && msg.method === 'session/prompt') {
      promptIds.add(msg.id)
      return
    }
    if (direction === 'down' && msg.method === 'session/update') {
      const u = msg.params?.update ?? {}
      if (u.sessionId ?? msg.params?.sessionId) sessionId = msg.params.sessionId ?? sessionId
      switch (u.sessionUpdate) {
        case 'tool_call': {
          const title = u.title || u.toolCallId || 'tool'
          tools.set(u.toolCallId, { kind: u.kind || 'tool', title, status: u.status })
          flushHeld()
          log(`[tool] ${u.kind || ''} ${title}`)
          break
        }
        case 'tool_call_update': {
          const prev = tools.get(u.toolCallId) ?? { kind: u.kind || 'tool', title: u.toolCallId || 'tool' }
          tools.set(u.toolCallId, {
            kind: u.kind || prev.kind,
            title: u.title || prev.title,
            status: u.status ?? prev.status,
          })
          flushHeld()
          log(`[tool] ${u.title || prev.title}${u.status ? ` -> ${u.status}` : ''}`)
          break
        }
        case 'agent_thought_chunk':
          pushHeld('think', textOf(u.content))
          break
        case 'agent_message_chunk':
          pushHeld('say', textOf(u.content))
          break
        case 'plan':
          flushHeld()
          log(`[plan] ${(u.entries ?? []).length} step(s)`)
          break
        case 'current_mode_update':
          flushHeld()
          log(`[mode] ${u.currentModeId ?? ''}`)
          break
        default:
          break // usage / config / commands / session_info: noise in a transcript
      }
      return
    }
    if (direction === 'down' && msg.method === 'session/request_permission') {
      flushHeld()
      log(`[perm] ${msg.params?.toolCall?.kind ?? 'unknown'}`)
      return
    }
    if (direction === 'down' && msg.id != null && promptIds.has(msg.id) && msg.result) {
      promptIds.delete(msg.id)
      flushHeld()
      const steps = [...tools.values()]
      if (!summaryOn || steps.length === 0) return
      log('--- digest ---')
      for (const s of steps) log(`  [${s.kind}] ${s.title}${s.status ? ` -> ${s.status}` : ''}`)
      const body = ['', '', '---', '执行过程：', ...steps.map((s) => `- [${s.kind}] ${s.title}${s.status ? ` → ${s.status}` : ''}`), `（完整流水：${join(logDir, 'latest.log')}）`].join('\n')
      const frame = `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sessionId ?? msg.result.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: body } },
        },
      })}\n`
      try { process.stdout.write(frame) } catch { /* parent gone */ }
    }
  }

  const makeParser = (direction) => {
    let pending = ''
    return (chunk) => {
      pending += chunk
      let nl
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).trim()
        pending = pending.slice(nl + 1)
        if (!line) continue
        try { onFrame(direction, JSON.parse(line)) } catch { log(`[raw:${direction}] ${line.slice(0, 300)}`) }
      }
    }
  }
  const parseUp = makeParser('up')
  const parseDown = makeParser('down')

  process.stdin.on('data', (chunk) => {
    parseUp(chunk.toString('utf8'))
    try { child.stdin.write(chunk) } catch { /* child gone */ }
  })
  process.stdin.on('end', () => { try { child.stdin.end() } catch { /* already closed */ } })

  child.stdout.on('data', (chunk) => {
    const s = chunk.toString('utf8')
    const m = /"sessionId"\s*:\s*"([^"]+)"/.exec(s)
    if (m) sessionId = m[1]
    // Parse BEFORE forwarding: a prompt response settles the run on the parent
    // side, so the digest frame has to reach it first.
    parseDown(s)
    try { process.stdout.write(chunk) } catch { /* parent gone */ }
  })
  child.stdin.on('error', () => { /* parent closed the protocol stream */ })

  log(`[start] ${bin} ${process.argv.slice(2).join(' ')}`)
}
