/**
 * `codebuddy` delegation tool: runs one ACP child and mirrors its transcript
 * into a real child Session, so the run opens as a normal subagent page with
 * its own tool calls instead of an opaque external leaf.
 *
 * @module @shijiu/dsh-subagent-acp-live/tool
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerMirrorSink } from './mirror.js'

export const name = 'tool-codebuddy'
export const inject = ['tools', 'subagents', 'sessions']

/** Tool configuration. */
export const Config = z.object({
  /** Registered `ctx.subagents` provider to start runs on. */
  provider: z.string().default('codebuddy'),
  /** Model-facing tool name. */
  toolName: z.string().default('codebuddy'),
  /** Mirror the run into a child Session (see `subagent/catalog`). */
  mirror: z.boolean().default(true),
  /** Idle window that closes one streamed text block. */
  textFlushMs: z.number().default(600),
  /** Maximum characters kept from one tool result in the mirror. */
  outputCap: z.number().default(4000),
})

/** ACP tool kinds rendered as the card's tool name. */
const KIND_NAMES = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Search',
  execute: 'Shell',
  think: 'Think',
  fetch: 'Fetch',
  switch_mode: 'Mode',
  other: 'Tool',
}

/** Child-session mirrors kept per CodeBuddy session id. */
const conversations = new Map()
/** CodeBuddy conversation bound to each DSH session id. */
const bindings = new Map()
/** Per-DSH-session tool queues, so one session's turns open and finish in order. */
const sessionQueues = new Map()
/** Upper bound on retained continuation records. */
const MAX_CONVERSATIONS = 32
/** Upper bound on retained DSH-session bindings. */
const MAX_BINDINGS = 64

/**
 * Run one tool call after every earlier call for the same DSH session settles.
 * @param {string | undefined} dshSessionId - the calling DSH session id.
 * @param {() => Promise<any>} run - the tool call body.
 * @returns {Promise<any>} the body's result.
 */
async function serializeSession(dshSessionId, run) {
  if (dshSessionId === undefined) return run()
  const previous = sessionQueues.get(dshSessionId) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => { release = resolve })
  sessionQueues.set(dshSessionId, current)
  await previous.catch(() => {})
  try {
    return await run()
  } finally {
    release()
    if (sessionQueues.get(dshSessionId) === current) sessionQueues.delete(dshSessionId)
  }
}

/**
 * Bind one CodeBuddy conversation to a DSH session, evicting the oldest binding.
 * @param {string | undefined} dshSessionId - the calling DSH session id.
 * @param {{sessionId: string, cwd: string}} binding - conversation to reuse next turn.
 */
function bindSession(dshSessionId, binding) {
  if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) return
  bindings.delete(dshSessionId)
  bindings.set(dshSessionId, binding)
  while (bindings.size > MAX_BINDINGS) {
    const oldest = bindings.keys().next().value
    if (oldest === undefined) break
    bindings.delete(oldest)
  }
}

/**
 * Resolve a requested working directory against the session that owns it.
 * @param {string | undefined} requested - model-supplied cwd, absolute or relative.
 * @param {string | undefined} base - the conversation or parent session cwd.
 * @returns {string | undefined} an absolute cwd when a base is known.
 */
function resolveCwd(requested, base) {
  if (requested === undefined) return base
  return isAbsolute(requested) ? requested : resolve(base ?? process.cwd(), requested)
}

/**
 * Keep one continuation record, evicting the least recently used idle ones.
 * @param {string} sessionId - CodeBuddy ACP session id.
 * @param {{child: any, stored: any, mirror: SessionMirror, cwd: string, busy?: boolean}} record - child session mirror.
 */
function remember(sessionId, record) {
  conversations.delete(sessionId)
  conversations.set(sessionId, record)
  while (conversations.size > MAX_CONVERSATIONS) {
    let oldest
    for (const [id, item] of conversations) {
      if (item.busy !== true) {
        oldest = id
        break
      }
    }
    if (oldest === undefined) break
    const evicted = conversations.get(oldest)
    conversations.delete(oldest)
    evicted?.mirror.close()
    evicted?.stored?.close?.().catch(() => {})
  }
}

/**
 * Flatten one ContentBlock into display text.
 * @param {any} block - model content block.
 * @returns {string} its text, when any.
 */
function blockText(block) {
  if (block === null || typeof block !== 'object') return ''
  if (block.type === 'text') return typeof block.text === 'string' ? block.text : ''
  return ''
}

/**
 * Flatten one ACP tool-call content entry into display text.
 * @param {any} entry - `ToolCallContent` variant.
 * @returns {string} display text.
 */
function toolContentText(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  if (entry.type === 'content') return blockText(entry.content)
  if (entry.type === 'diff') {
    const old = typeof entry.oldText === 'string' ? entry.oldText : ''
    const next = typeof entry.newText === 'string' ? entry.newText : ''
    return `--- ${String(entry.path ?? '')}\n${old}\n+++\n${next}`
  }
  if (entry.type === 'terminal') return `terminal ${String(entry.terminalId ?? '')}`
  return ''
}

/**
 * Join every text block of an ACP content list.
 * @param {any} content - content entries, single entry, or nothing.
 * @returns {string} joined text.
 */
function contentText(content) {
  if (content === undefined || content === null) return ''
  const list = Array.isArray(content) ? content : [content]
  return list.map(toolContentText).filter(text => text.length > 0).join('\n')
}

/**
 * Card tool name for one ACP call: the mapped kind, else the call's own title.
 * @param {any} update - `tool_call` or `tool_call_update` payload.
 * @returns {string} display name.
 */
function callName(update) {
  const mapped = KIND_NAMES[update.kind]
  if (mapped !== undefined && mapped !== KIND_NAMES.other) return mapped
  const title = typeof update.title === 'string' ? update.title.trim() : ''
  if (title.length > 0 && title.length <= 32 && !title.includes('\n') && !title.includes('`')) return title
  return 'Tool'
}

/**
 * Build generic-card arguments from one ACP tool call: a `description` for the
 * summary line plus the model-supplied input.
 * @param {any} update - `tool_call` or `tool_call_update` payload.
 * @param {number} cap - maximum serialized size.
 * @returns {string} JSON arguments for the `tool/call` event.
 */
function callArguments(update, cap) {
  const title = typeof update.title === 'string' ? update.title.trim() : ''
  const args = {}
  if (title.length > 0) args.description = title
  const raw = update.rawInput
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') args[key] = value
    }
  }
  let json = JSON.stringify(args)
  if (json.length <= cap) return json
  const trimmed = { description: title.slice(0, 200) }
  json = JSON.stringify(trimmed)
  return json.length <= cap ? json : '{}'
}

/**
 * Writes ACP updates into a child Session as ordinary conversation events.
 */
class SessionMirror {
  /**
   * @param {any} ctx - plugin context (uses the logger).
   * @param {any} session - store-owned child Session.
   * @param {{textFlushMs: number, outputCap: number, provider: string}} options - mirror tuning.
   */
  constructor(ctx, session, options) {
    this.ctx = ctx
    this.session = session
    this.options = options
    this.turn = 0
    this.step = 1
    this.text = ''
    this.thought = ''
    this.lastFlushed = ''
    this.timer = undefined
    this.calls = new Map()
    this.closed = false
    this.warned = false
  }

  /** Append one event, containing every failure so the run itself never breaks. */
  write(type, data, opts) {
    try {
      return opts === undefined ? this.session.append(type, data) : this.session.append(type, data, opts)
    } catch (error) {
      if (!this.warned) {
        this.warned = true
        this.ctx.logger.warn(`tool-codebuddy: mirror append "${type}" failed: ${error?.message ?? error}`)
      }
      return undefined
    }
  }

  /**
   * Open the mirrored turn with the delegated prompt.
   * @param {string} prompt - task text sent to the child.
   * @param {string} title - short task label.
   */
  open(prompt, title) {
    this.turn += 1
    this.step = 1
    this.text = ''
    this.thought = ''
    this.lastFlushed = ''
    this.calls.clear()
    this.write('turn/start', { turn: this.turn })
    this.write('subagent/descriptor', {
      version: 3,
      mode: 'one-shot',
      provider: this.options.provider,
      ...title.length > 0 ? { label: title } : {},
    })
    this.write('step/start', { turn: this.turn, step: this.step })
    const message = { role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' }, id: randomUUID() }
    const event = this.write('user/message', message, { surfaceOp: 'append' })
    if (event !== undefined && title.length > 0 && this.turn === 1) {
      this.write('session/title', { title, messageSeqs: [event.seq], source: { kind: 'fallback' } })
    }
  }

  /** Close the pending streamed block after the idle window. */
  schedule() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, this.options.textFlushMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** Append the accumulated thought/text as one assistant message. */
  flush() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    const content = []
    if (this.thought.length > 0) content.push({ type: 'reasoning', text: this.thought })
    if (this.text.length > 0) content.push({ type: 'text', text: this.text })
    if (content.length === 0) return
    this.lastFlushed = this.text.trim()
    this.thought = ''
    this.text = ''
    this.write('assistant/message', {
      turn: this.turn,
      step: this.step,
      message: {
        role: 'assistant',
        content,
        source: { kind: 'model', provider: 'codebuddy', model: 'codebuddy' },
        id: randomUUID(),
      },
      stream: [],
    }, { surfaceOp: 'append' })
  }

  /**
   * Record one ACP tool call.
   * @param {any} update - `tool_call` payload.
   */
  openCall(update) {
    const callId = String(update.toolCallId ?? randomUUID())
    if (this.calls.has(callId)) return this.updateCall(update)
    this.flush()
    const kind = callName(update)
    const event = this.write('tool/call', {
      turn: this.turn,
      step: this.step,
      callId,
      name: kind,
      arguments: callArguments(update, 8000),
    })
    this.calls.set(callId, {
      seq: event?.seq,
      done: false,
      title: typeof update.title === 'string' ? update.title.trim() : '',
      status: typeof update.status === 'string' ? update.status : 'in_progress',
    })
  }

  /**
   * Settle or refresh one ACP tool call.
   * @param {any} update - `tool_call_update` payload.
   */
  updateCall(update) {
    const callId = String(update.toolCallId ?? '')
    let call = this.calls.get(callId)
    if (call === undefined) {
      this.openCall(update)
      call = this.calls.get(callId)
      if (call === undefined) return
    }
    if (typeof update.status === 'string') call.status = update.status
    if (typeof update.title === 'string' && update.title.trim().length > 0 && call.title.length === 0) {
      call.title = update.title.trim()
    }
    if (call.done) return
    if (call.status !== 'completed' && call.status !== 'failed') return
    this.settle(callId, call, contentText(update.content), call.status === 'failed')
  }

  /**
   * Append the `tool/result` for one call.
   * @param {string} callId - ACP call id.
   * @param {any} call - tracked call record.
   * @param {string} text - result text.
   * @param {boolean} isError - whether the ACP status was `failed`.
   */
  settle(callId, call, text, isError) {
    call.done = true
    const body = text.length > 0 ? text : `(${call.status}) ${call.title}`
    const capped = body.length > this.options.outputCap
      ? `${body.slice(0, this.options.outputCap)}\n… (${body.length} chars)`
      : body
    this.write('tool/result', {
      turn: this.turn,
      step: this.step,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: capped }],
        isError,
        id: randomUUID(),
      },
    }, {
      surfaceOp: 'append',
      ...call.seq === undefined ? {} : { sourceEventSeqs: [call.seq] },
    })
  }

  /**
   * Accept one raw ACP `session/update` payload.
   * @param {any} update - notification payload.
   */
  onUpdate(update) {
    if (this.closed || update === null || typeof update !== 'object') return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.text += blockText(update.content)
        this.schedule()
        return
      case 'agent_thought_chunk':
        this.thought += blockText(update.content)
        this.schedule()
        return
      case 'tool_call':
        this.openCall(update)
        return
      case 'tool_call_update':
        this.updateCall(update)
        return
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : []
        if (entries.length === 0) return
        this.flush()
        this.text = entries.map((entry) => `- [${String(entry.status ?? 'pending')}] ${String(entry.content ?? '')}`).join('\n')
        return
      }
      default:
        return
    }
  }

  /**
   * Close the mirrored turn after the run settles.
   * @param {{output?: readonly any[], stopReason?: string, diagnostic?: string}} result - subagent result.
   */
  finish(result) {
    if (this.closed) return
    this.flush()
    const output = (result.output ?? []).map(blockText).filter(text => text.length > 0).join('\n')
    if (output.length > 0 && output.trim() !== (this.lastFlushed ?? '')) {
      this.write('assistant/message', {
        turn: this.turn,
        step: this.step,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: output }],
          source: { kind: 'model', provider: 'codebuddy', model: 'codebuddy' },
          id: randomUUID(),
        },
        stream: [],
      }, { surfaceOp: 'append' })
    }
    for (const [callId, call] of this.calls) {
      if (call.done) continue
      this.settle(callId, call, '', call.status === 'failed')
    }
    if (result.stopReason !== undefined && result.stopReason !== 'completed') {
      const detail = typeof result.diagnostic === 'string' && result.diagnostic.length > 0 ? `：${result.diagnostic}` : ''
      this.write('assistant/message', {
        turn: this.turn,
        step: this.step,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `（${result.stopReason}${detail}）` }],
          source: { kind: 'model', provider: 'codebuddy', model: 'codebuddy' },
          id: randomUUID(),
        },
        stream: [],
      }, { surfaceOp: 'append' })
    }
    this.write('step/end', { turn: this.turn, step: this.step })
    this.write('turn/end', { turn: this.turn, reason: { kind: 'completed' } })
    this.calls.clear()
  }

  /** Stop accepting updates for good (the child session is gone). */
  close() {
    this.closed = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}

/**
 * Install the `codebuddy` tool.
 * @param {any} ctx - plugin context.
 * @param {any} config - plugin configuration.
 */
export function apply(ctx, config) {
  const provider = config.provider ?? 'codebuddy'
  const toolName = config.toolName ?? 'codebuddy'
  const mirrorEnabled = config.mirror !== false
  const options = {
    textFlushMs: config.textFlushMs ?? 600,
    outputCap: config.outputCap ?? 4000,
    provider,
  }

  ctx.effect(() => () => {
    const pending = []
    for (const record of conversations.values()) {
      record.mirror.close()
      const close = record.stored?.close?.()
      if (close !== undefined) pending.push(close.catch(() => {}))
    }
    conversations.clear()
    sessionQueues.clear()
    bindings.clear()
    return Promise.all(pending)
  })

  ctx.effect(() => ctx.tools.register(defineTool({
    name: toolName,
    description:
      'Delegate a task to a CodeBuddy agent running in its own process with its own tools, or continue an earlier '
      + 'CodeBuddy conversation. It works in the Session working directory and returns only its final answer. '
      + 'By default, later calls in the same DSH session automatically continue the CodeBuddy conversation this session '
      + 'is already bound to, so a session keeps its own history and concurrent DSH sessions never share one. '
      + 'Pass newSession: true to start a fresh conversation; pass an explicit sessionId (returned by every call) to '
      + 'continue a specific conversation, including one from before a DSH restart. The run is recorded as a child '
      + 'Session you can inspect afterwards; do not restate the task elsewhere.',
    parameters: {
      description: {
        type: 'string',
        required: true,
        description: 'A short (3-5 word) description of the delegated task, for display.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'The complete, self-contained task. The child does not see this conversation.',
      },
      cwd: {
        type: 'string',
        description: 'Initial child working directory; relative paths use your current directory.',
      },
      sessionId: {
        type: 'string',
        description: 'Continue the earlier CodeBuddy conversation with this sessionId; overrides the conversation remembered for this DSH session.',
      },
      newSession: {
        type: 'boolean',
        description: 'Start a fresh CodeBuddy conversation for this DSH session instead of continuing the remembered one; ignored when sessionId is given.',
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${toolName} requires a calling agent`)
      const manager = ctx.get('codebuddyAcp')
      if (manager === undefined) throw new Error(`${toolName}: the codebuddy ACP provider row is not enabled`)
      const parentSession = parent.session
      return serializeSession(parentSession.id, async () => {
        if (exec.signal.aborted) throw new Error(`${toolName}: aborted before start`)
        const depth = parentSession.header.delegationDepth ?? 0

        const explicit = args.sessionId !== undefined
        const binding = bindings.get(parentSession.id)
        const resuming = !explicit && args.newSession !== true && binding !== undefined
        const sessionId = explicit ? args.sessionId : resuming ? binding.sessionId : undefined

        let record = sessionId === undefined ? undefined : conversations.get(sessionId)
        if (record !== undefined && record.mirror.closed) record = undefined
        const baseCwd = resuming ? binding.cwd : record?.cwd ?? parentSession.header.cwd
        const cwd = resolveCwd(args.cwd, baseCwd)
        const label = `codebuddy:${randomUUID()}`
        let child = record?.child
        let stored = record?.stored
        let mirror = record?.mirror
        let created = false
        if (record !== undefined) record.busy = true

        if (mirror === undefined && mirrorEnabled) {
          try {
            child = ctx.sessions.create(`session-${randomUUID()}`, {
              meta: {
                ...parentSession.header.cwd === undefined ? {} : { cwd: parentSession.header.cwd },
                parentSession: parentSession.id,
                origin: 'subagent',
                delegationDepth: depth + 1,
              },
            })
            const persistence = ctx.get('sessionPersistence')
            if (persistence !== undefined) stored = await persistence.create(child.header)
            mirror = new SessionMirror(ctx, child, options)
            parentSession.append('subagent/catalog', {
              version: 1,
              childId: child.id,
              childCreatedAt: child.header.createdAt,
              mode: 'one-shot',
              label: args.description,
            })
          } catch (error) {
            ctx.logger.warn(`tool-codebuddy: mirror unavailable: ${error?.message ?? error}`)
            if (stored !== undefined) await stored.close().catch(() => {})
            child = undefined
            stored = undefined
            mirror = undefined
          }
          created = mirror !== undefined
        }

        let detach = () => {}
        const chunks = []
        try {
          mirror?.open(args.prompt, args.description)
          detach = mirror === undefined ? () => {} : registerMirrorSink(label, mirror)
          const outcome = await manager.ask({
            sessionId,
            cwd,
            text: args.prompt,
            signal: exec.signal,
            onUpdate: (update) => {
              mirror?.onUpdate(update)
              if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
                chunks.push(update.content.text)
              }
            },
          })
          const text = chunks.join('')
          mirror?.finish({ output: text.length > 0 ? [{ type: 'text', text }] : [], stopReason: outcome.stopReason })
          if (mirror !== undefined && child !== undefined) {
            remember(outcome.sessionId, { child, stored, mirror, cwd })
          }
          bindSession(parentSession.id, { sessionId: outcome.sessionId, cwd })
          return {
            sessionId: outcome.sessionId,
            output: text.length > 0 ? text : `(no answer; ${outcome.stopReason})`,
            stopReason: outcome.stopReason,
          }
        } catch (error) {
          let failure = error
          // Only a failed cold resume condemns the binding: a warm-turn failure (or an abort)
          // leaves the conversation resumable, and the next call will retry it.
          if (resuming && !exec.signal.aborted && record === undefined) {
            bindings.delete(parentSession.id)
            const message = error instanceof Error ? error.message : String(error)
            failure = new Error(`${message}; the remembered CodeBuddy session could not be resumed, retry with newSession: true to start a fresh one`)
            failure.cause = error
          }
          mirror?.finish({ stopReason: exec.signal.aborted ? 'aborted' : 'error', diagnostic: failure?.message ?? String(failure) })
          if (created) {
            mirror?.close()
            if (stored !== undefined) await stored.close().catch(() => {})
          }
          throw failure
        } finally {
          if (record !== undefined) record.busy = false
          detach()
        }
      })
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          output: { type: 'string', required: true },
          stopReason: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `sessionId: ${value.sessionId}\n${value.output}` }],
    },
  })), 'tool-codebuddy register')
}
