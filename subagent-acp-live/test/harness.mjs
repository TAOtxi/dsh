/**
 * Harness for @shijiu/dsh-subagent-acp-live: drives the forked provider with a
 * fake subagents registry, a fake jobs registry, and a real child process, so
 * the transcript lines and the job settlement can be inspected without a live
 * dsh session.
 */
import { spawn as spawnProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const chunks = []
const progress = []
let hooks

const fakeJobs = {
  start(spec) {
    const handle = {
      id: 'acp-agent-test',
      append: (text, options) => chunks.push({ text, channel: options?.channel }),
      updateProgress: (line) => progress.push(line),
    }
    hooks = spec.run(handle)
    return handle.id
  },
}

const launcher = process.env.CODEBUDDY_ACP_BIN ?? join(homedir(), '.dsh', 'bin', 'codebuddy-acp.mjs')

const config = {
  providerName: 'codebuddy',
  command: process.execPath,
  args: [launcher, '--acp', '--permission-mode', 'acceptEdits'],
  permission: 'allow',
  env: {},
  live: true,
  disposeEofGraceMs: 6000,
  disposeGraceMs: 3000,
}

const services = new Map()

let provider
const ctx = {
  logger: {
    info: (m) => console.log('[info]', m),
    warn: (m, e) => console.log('[warn]', m, e ?? ''),
  },
  effect: (execute) => {
    const dispose = execute()
    return { dispose }
  },
  provide: (name, value) => {
    services.set(name, value)
    return () => { services.delete(name) }
  },
  get: (name) => (name === 'jobs' ? fakeJobs : services.get(name)),
  subagents: { registerProvider: (p) => { provider = p } },
  subprocess: {
    spawn(spec) {
      const cp = spawnProcess(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env },
        stdio: ['pipe', 'pipe', 'inherit'],
      })
      const done = new Promise((resolve, reject) => {
        cp.on('close', (code, signal) => resolve({ exitCode: code, signal }))
        cp.on('error', reject)
      })
      return {
        stdin: cp.stdin,
        stdout: cp.stdout,
        done,
        terminate: () => cp.kill(),
        waitForExit: async () => done,
      }
    },
  },
}

apply(ctx, config)
if (provider === undefined) throw new Error('provider did not register')

const request = {
  cwd: process.cwd(),
  prompt: [{ type: 'text', text: process.env.ACP_PROMPT ?? '用工具看一下当前目录，只回复文件名数量' }],
  label: 'harness',
  signal: new AbortController().signal,
  parent: { id: 'session-test' },
}

const started = Date.now()
const run = await provider.start(request)
const result = await run.result
await run.dispose()

console.log('--- result ---')
console.log(JSON.stringify({
  stopReason: result.stopReason,
  output: result.output.map((b) => b.text).join(''),
  ms: Date.now() - started,
}))
console.log('--- job chunks ---')
for (const c of chunks) console.log(`${c.channel} | ${c.text.trimEnd()}`)
console.log('--- progress ---')
console.log(progress.join(' -> '))
if (hooks !== undefined) {
  const outcome = await Promise.race([
    hooks.done,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
  ])
  console.log('--- job outcome ---')
  console.log(JSON.stringify(outcome))
}
