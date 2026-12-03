/**
 * One long-lived ACP child process that can serve many prompt turns.
 *
 * The provider path (`run.js` in index.js) spawns a child per delegation and
 * disposes it after a single prompt. Continuation needs the opposite: keep the
 * child alive while the conversation is in use, and re-attach to an earlier
 * CodeBuddy session with `session/load` when the process is gone.
 *
 * @module @shijiu/dsh-subagent-acp-live/acp
 */

import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from '@agentclientprotocol/sdk'

/** Maximum stderr tail kept for diagnostics. */
const STDERR_TAIL = 4000

/**
 * Thin wrapper around one ACP child: process, JSON-RPC connection, session.
 */
export class AcpConnection {
  /**
   * @param {{command: string, args: string[], cwd: string, env: Record<string, string>, permission: 'allow' | 'reject', disposeEofGraceMs: number, disposeGraceMs: number}} spec - spawn and policy spec.
   */
  constructor(spec) {
    this.spec = spec
    this.child = undefined
    this.agent = undefined
    this.sessionId = undefined
    this.capabilities = {}
    this.onUpdate = undefined
    this.stderr = ''
    this.exited = false
    this.closed = false
    this.disposal = undefined
  }

  /**
   * Spawn the child and initialize the ACP connection.
   * @returns {Promise<this>} this connection, after `initialize`.
   */
  async start() {
    const spec = this.spec
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + String(chunk)).slice(-STDERR_TAIL)
    })
    child.on('exit', () => { this.exited = true })
    child.on('close', () => { this.exited = true })
    child.on('error', (error) => {
      this.stderr = (this.stderr + `\nspawn error: ${error.message}`).slice(-STDERR_TAIL)
    })
    try {
      const owner = this
      const app = client({ name: 'deepseek-harness-subagent-acp-live' })
        .onNotification(methods.client.session.update, ({ params }) => {
          const update = params?.update
          if (update !== undefined) {
            try {
              owner.onUpdate?.(update)
            } catch {}
          }
          return Promise.resolve()
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) => {
          return Promise.resolve(owner.#decide(params))
        })
      this.agent = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))).agent
      const closed = new Promise((_, reject) => {
        child.once('close', () => reject(new Error('ACP child closed during initialize')))
      })
      const initialized = await Promise.race([
        this.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        }),
        closed,
      ])
      this.capabilities = initialized?.agentCapabilities ?? {}
      return this
    } catch (error) {
      await this.dispose().catch(() => {})
      throw error
    }
  }

  /**
   * Decide one permission request under the configured policy.
   * @param {any} params - `session/request_permission` params.
   * @returns {any} ACP response.
   */
  #decide(params) {
    if (this.spec.permission === 'allow') {
      const allow = params?.options?.find((option) => option.kind === 'allow_once' || option.kind === 'allow_always')
      if (allow !== undefined) return { outcome: { outcome: 'selected', optionId: allow.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }

  /**
   * Open a fresh CodeBuddy session.
   * @param {string} cwd - child working directory.
   * @returns {Promise<string>} the new ACP session id.
   */
  async newSession(cwd) {
    const session = await this.agent.request(methods.agent.session.new, { cwd, mcpServers: [] })
    const sessionId = session?.sessionId
    if (typeof sessionId !== 'string') throw new Error('ACP child published no session id')
    this.sessionId = sessionId
    return sessionId
  }

  /**
   * Re-attach to an earlier session by id (cold resume in a fresh process).
   * @param {string} sessionId - the earlier ACP session id.
   * @param {string} cwd - child working directory.
   * @returns {Promise<string>} the same session id.
   */
  async loadSession(sessionId, cwd) {
    if (this.capabilities?.loadSession !== true) {
      throw new Error('CodeBuddy CLI does not advertise session/load; start a new conversation instead')
    }
    await this.agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers: [] })
    this.sessionId = sessionId
    return sessionId
  }

  /**
   * Send one prompt and wait for its turn to settle.
   * @param {string} text - prompt text.
   * @param {(update: any) => void} onUpdate - receives every `session/update`.
   * @param {AbortSignal | undefined} signal - cancellation signal.
   * @returns {Promise<{stopReason: string}>} the ACP stop reason.
   */
  async prompt(text, onUpdate, signal) {
    if (this.closed || this.exited) throw new Error('ACP child is not running')
    this.onUpdate = onUpdate
    const cancel = () => {
      if (this.sessionId !== undefined) {
        this.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId }).catch(() => {})
      }
    }
    const aborted = signal?.aborted === true
    if (aborted) {
      this.onUpdate = undefined
      throw new Error('prompt aborted before it started')
    }
    let abortReject
    const abortPromise = new Promise((_, reject) => {
      abortReject = reject
    })
    const onAbort = () => {
      cancel()
      abortReject(new Error('prompt aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    try {
      const response = await Promise.race([
        this.agent.request(methods.agent.session.prompt, {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text }],
        }),
        abortPromise,
      ])
      return { stopReason: String(response?.stopReason ?? 'end_turn') }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.onUpdate = undefined
    }
  }

  /**
   * Close stdin, then escalate SIGTERM and SIGKILL. Concurrent callers share one teardown.
   * @returns {Promise<void>} resolution after the child is gone or all graces expired.
   */
  dispose() {
    this.disposal ??= this.#disposeChild()
    return this.disposal
  }

  async #disposeChild() {
    this.closed = true
    const child = this.child
    if (child === undefined || this.exited) return
    const graces = [
      this.spec.disposeEofGraceMs,
      this.spec.disposeGraceMs,
    ]
    const waitExit = (ms) => new Promise((resolve) => {
      if (this.exited) return resolve(true)
      const onExit = () => finish(true)
      const finish = (value) => {
        clearTimeout(timer)
        child.removeListener('exit', onExit)
        child.removeListener('close', onExit)
        resolve(value)
      }
      const timer = setTimeout(() => finish(false), ms)
      if (typeof timer.unref === 'function') timer.unref()
      child.once('exit', onExit)
      child.once('close', onExit)
    })
    try {
      child.stdin.end()
    } catch {}
    if (await waitExit(graces[0])) return
    try {
      child.kill('SIGTERM')
    } catch {}
    if (await waitExit(graces[1])) return
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}
