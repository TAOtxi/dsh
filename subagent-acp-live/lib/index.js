import z from "@deepseek-ai/schemastery";
import { AssistantOutputFold, assertUsableCwd, settleRunResult, subprocessRunHandle } from "@deepseek-ai/dsh-subagent";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { PROTOCOL_VERSION, client, methods, ndJsonStream } from "@agentclientprotocol/sdk";
import { brandString } from "@deepseek-ai/dsh-brand";
import { mirrorSinkFor } from "./mirror.js";
import { AcpConnection } from "./acp.js";
//#region lib/types/run.js
/**
* Fresh-process ACP subagent client. Drives one child session and owns cancellation and
* quiescent disposal.
*
* @module @deepseek-ai/dsh-subagent-acp/run
*/
/** EOF grace for child flush and nested-process teardown; wider than the signal grace below. */
const DEFAULT_DISPOSE_EOF_GRACE_MS = 6e3;
/** Default POSIX grace between SIGTERM and SIGKILL on dispose (the `disposeGraceMs` config). */
const DEFAULT_DISPOSE_GRACE_MS = 3e3;
const ACP_TOOL_KINDS = new Set([
	"read",
	"edit",
	"delete",
	"move",
	"search",
	"execute",
	"think",
	"fetch",
	"switch_mode",
	"other"
]);
/** Fixed safe failure text derived only from provider-owned structured facts. */
function failureDiagnostic(facts) {
	const fields = [
		"provider: ACP",
		`stage: ${facts.stage}`,
		`category: ${facts.category}`
	];
	if (facts.stopReason !== void 0) fields.push(`stop reason: ${facts.stopReason}`);
	if (facts.outcome?.exitCode !== null && facts.outcome?.exitCode !== void 0) fields.push(`exit code: ${facts.outcome.exitCode}`);
	/* v8 ignore next -- Windows does not report POSIX child signals in SubprocessOutcome. */
	if (facts.outcome?.signal !== null && facts.outcome?.signal !== void 0) fields.push(`signal: ${facts.outcome.signal}`);
	return `Subagent failure (${fields.join("; ")})`;
}
/** Fixed permission fact; ACP tool titles and option text never enter it. */
function permissionDiagnostic(permission) {
	return `ACP unattended decision (policy: ${permission.policy}; request: ${permission.request}; decision: ${permission.decision})`;
}
/** Put the operation failure first, followed by the latest permission decision. */
function diagnosticText(facts, permission) {
	const failure = failureDiagnostic(facts);
	return permission === void 0 ? failure : `${failure}\n${permissionDiagnostic(permission)}`;
}
var AcpRunFailure = class extends Error {
	constructor(facts, cause) {
		super(`subagent-acp: ${failureDiagnostic(facts)}`, { cause });
		this.name = "AcpRunFailure";
	}
};
/**
* Hide a pre-spawn workspace/configuration failure behind fixed safe facts.
* @param cause - original Host failure retained on the Error cause chain.
* @returns an Error whose message contains only the fixed ACP failure line.
*/
function acpConfigurationFailure(cause) {
	return new AcpRunFailure({
		stage: "initialize",
		category: "configuration"
	}, cause);
}
/** Keep only the closed ACP tool-kind vocabulary; future values use a fixed fallback. */
function permissionRequestKind(kind) {
	const candidate = kind ?? "unknown";
	return ACP_TOOL_KINDS.has(candidate) ? candidate : "unknown";
}
/** Bounded managed-range exit wait: observes the handle's range until it is empty or `ms` elapses. */
async function rangeExitsWithin(child, ms) {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		controller.abort();
	}, ms);
	try {
		return await child.waitForExit(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}
/**
* Cooperative teardown ladder for an out-of-process agent, over the seam's
* public verbs; resolves only at whole-range quiescence: stdin EOF (the child's
* window to flush persistence and reap its own descendants), then the
* terminate() escalation (SIGTERM → spec grace → SIGKILL) and its
* whole-range exit proof.
* @param child - the spawned ACP child's handle.
* @param eofGraceMs - tier-1 window after stdin EOF.
*/
async function disposeAcpChild(child, eofGraceMs) {
	const failures = [];
	child.stdin?.end();
	let exited = false;
	try {
		exited = await rangeExitsWithin(child, eofGraceMs);
	} catch (error) {
		failures.push(toError(error));
	}
	if (exited) return;
	child.terminate();
	try {
		await child.waitForExit();
	} catch (error) {
		failures.push(toError(error));
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "ACP subprocess teardown failed");
}
/**
* Map an ACP {@link StopReason} to a harness {@link SubagentStopReason}.
* @param reason - the terminal reason from the child's `session/prompt` response.
* @returns the harness equivalent; `max_turn_requests` and any unknown future
* variant map to `error`, so an unclean stop is never reported as `completed`.
*/
function acpStopReason(reason) {
	switch (reason) {
		case "end_turn": return "completed";
		case "max_tokens": return "max-tokens";
		case "refusal": return "refusal";
		case "cancelled": return "aborted";
		case "max_turn_requests": return "error";
		default: return "error";
	}
}
/**
* Collect the text of an ACP content block (non-text blocks contribute nothing).
* @param content - the content block off a streamed `agent_message_chunk`.
* @returns the block's text, or `''` for a non-text block.
*/
function acpContentText(content) {
	return content.type === "text" ? content.text : "";
}
/**
* Translate the harness prompt blocks into ACP prompt blocks (text only).
* @param prompt - the harness prompt; non-text blocks are dropped.
* @returns the ACP text blocks, in order.
*/
function toAcpPrompt(prompt) {
	const blocks = [];
	for (const block of prompt) if (block.type === "text") blocks.push({
		type: "text",
		text: block.text
	});
	return blocks;
}
/** Normalize an unknown thrown value to an Error (the catch binding is `unknown`). */
function toError(value) {
	/* v8 ignore next */
	return value instanceof Error ? value : new Error(String(value));
}
/** Report an original Host failure without letting the observation sink replace it. */
function reportFailure(spec, error) {
	try {
		spec.onError?.(toError(error), "error");
	} catch {}
}
/** Classify an unpublished failure from the active protocol operation and observed process facts. */
function startupFailure(error, stage, outcome) {
	return new AcpRunFailure(
		/* v8 ignore next -- Windows anonymous pipes cannot expose a live-child protocol close during startup. */
		outcome === void 0 ? {
			stage,
			category: "transport"
		} : {
			stage,
			category: "process-exit",
			outcome
		},
		error
	);
}
/** Map one remote terminal reason to the optional safe failure line it needs. */
function terminalFailure(reason, permission) {
	switch (reason) {
		case "end_turn": return;
		case "max_turn_requests": return diagnosticText({
			stage: "prompt",
			category: "remote-limit",
			stopReason: "max_turn_requests"
		}, permission);
		case "max_tokens":
		case "refusal":
		case "cancelled": return permission === void 0 ? void 0 : permissionDiagnostic(permission);
		default: return diagnosticText({
			stage: "prompt",
			category: "unknown",
			stopReason: "unknown"
		}, permission);
	}
}
//#region live activity
/** Idle window after which a streamed thought/message chunk becomes one line. */
const ACTIVITY_FLUSH_IDLE_MS = 400;
/** Local clock stamp for one transcript line. */
function activityStamp() {
	const now = new Date();
	return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
}
/** Collapse whitespace runs so one update occupies one line. */
function activityText(value, cap) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length > cap ? `${text.slice(0, cap)}…` : text;
}
/**
* Translate ACP session updates into human transcript lines. Streamed text is
* coalesced per kind and flushed on a short idle window, so a token-by-token
* thought becomes one line per pause instead of one line per token.
* @param sink - the run spec's optional activity sink.
* @returns push/flush/note entry points.
*/
function createActivityReporter(sink) {
	let label;
	let text;
	let progress;
	let timer;
	const titles = new Map();
	const statuses = new Map();
	const write = (line, nextProgress, kind) => {
		if (sink?.onActivity === void 0) return;
		try {
			sink.onActivity(line, nextProgress, kind);
		} catch {}
	};
	const emit = () => {
		if (timer !== void 0) {
			clearTimeout(timer);
			timer = void 0;
		}
		if (text === void 0 || text.length === 0) {
			label = void 0;
			return;
		}
		write(`${activityStamp()} ${label.padEnd(6)} ${text}`, progress, label);
		label = void 0;
		text = void 0;
	};
	const note = (kind, value, nextProgress) => {
		emit();
		write(`${activityStamp()} ${kind.padEnd(6)} ${value}`, nextProgress, kind);
	};
	const append = (kind, chunk, nextProgress) => {
		if (label !== kind) {
			emit();
			label = kind;
			text = "";
		}
		text += chunk.replace(/\s*\n\s*/g, " ");
		if (nextProgress !== void 0) progress = nextProgress;
		if (timer !== void 0) clearTimeout(timer);
		timer = setTimeout(emit, ACTIVITY_FLUSH_IDLE_MS);
		if (typeof timer.unref === "function") timer.unref();
	};
	const push = (update) => {
		switch (update.sessionUpdate) {
			case "agent_thought_chunk":
				append("think", acpContentText(update.content));
				return;
			case "agent_message_chunk":
				append("say", acpContentText(update.content));
				return;
			case "tool_call": {
				const title = activityText(update.title ?? update.toolCallId, 140);
				if (update.toolCallId !== void 0) {
					titles.set(update.toolCallId, title);
					if (update.status !== void 0) statuses.set(update.toolCallId, update.status);
				}
				note("tool", `${update.kind ?? "other"} ${title}${update.status === void 0 ? "" : ` (${update.status})`}`, title);
				return;
			}
			case "tool_call_update": {
				if (update.toolCallId !== void 0) {
					const title = activityText(update.title ?? titles.get(update.toolCallId) ?? update.toolCallId, 140);
					titles.set(update.toolCallId, title);
					if (update.status !== void 0) {
						if (statuses.get(update.toolCallId) === update.status) return;
						statuses.set(update.toolCallId, update.status);
					}
					if (update.status === void 0) return;
					note("tool", `${title} -> ${update.status}`, title);
					return;
				}
				if (update.status === void 0) return;
				note("tool", `${activityText(update.title ?? "tool", 140)} -> ${update.status}`);
				return;
			}
			case "plan": {
				const entries = update.entries ?? [];
				note("plan", `${entries.length} step(s)`);
				for (const entry of entries) note("plan", `${entry.status ?? "pending"} ${activityText(entry.content, 140)}`);
				return;
			}
			case "current_mode_update":
				note("mode", String(update.currentModeId ?? ""));
				return;
			default: return;
		}
	};
	return {
		push,
		flush: emit,
		note
	};
}
//#endregion
/**
* Start and publish one ACP child after initialization and session creation.
* Child failures resolve through the run result. Startup rejects with fixed
* safe facts after provider-owned cleanup; successful cleanup proves managed
* range quiescence. Cleanup failure preserves startup plus teardown facts for an ordinary
* failure, or teardown alone after cancellation, without claiming quiescence.
* Disposal cancels, terminates, and settles the child's managed range.
* @param request - the start request; its signal is the cancellation channel.
* @param spec - the resolved spawn spec: command/args/cwd, env, permission
* policy, dispose graces, and the optional error sink.
* @returns the ready run handle for the child subprocess.
*/
async function startAcpRun(request, spec) {
	if (request.signal.aborted) throw new Error("subagent request was aborted before the ACP child started");
	const id = brandString(randomUUID());
	let child;
	try {
		child = spec.spawn({
			argv: [spec.command, ...spec.args],
			cwd: spec.cwd,
			stdio: {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "inherit"
			},
			graceMs: spec.disposeGraceMs,
			env: spec.env
		});
	} catch (error) {
		reportFailure(spec, error);
		throw new AcpRunFailure({
			stage: "process",
			category: "process-start"
		}, error);
	}
	/* v8 ignore start -- 'pipe' dispositions expose both streams by the seam contract; defensive. */
	if (child.stdin === void 0 || child.stdout === void 0) throw new Error("subagent-acp: subprocess implementation dropped a piped protocol stream");
	/* v8 ignore stop */
	let processOutcome;
	let processFailure;
	const processDone = child.done.then((outcome) => {
		processOutcome = outcome;
		return outcome;
	}, (error) => {
		processFailure = toError(error);
		throw processFailure;
	});
	const processRejected = processDone.then(
		/* v8 ignore next -- the success arm's never-settling executor is intentionally empty. */
		() => new Promise(() => {}),
		(err) => Promise.reject(toError(err))
	);
	processRejected.catch(() => {});
	const observeProcessOutcome = async (signal) => {
		if (processOutcome !== void 0) return processOutcome;
		const timeout = AbortSignal.timeout(Math.ceil(spec.disposeGraceMs));
		const bound = signal === void 0 ? timeout : AbortSignal.any([signal, timeout]);
		const aborted = Promise.withResolvers();
		/* v8 ignore next -- Windows cannot expose the live-child protocol close needed to await this abort. */
		const onObservationAbort = () => {
			aborted.resolve(void 0);
		};
		bound.addEventListener("abort", onObservationAbort, { once: true });
		/* v8 ignore next -- closes the event-loop race between listener registration and the preceding derived-signal check. */
		if (bound.aborted) onObservationAbort();
		try {
			return await Promise.race([processDone, aborted.promise]);
		} catch {
			return processOutcome;
		} finally {
			bound.removeEventListener("abort", onObservationAbort);
		}
	};
	let processDisposal;
	const disposeProcess = () => processDisposal ??= disposeAcpChild(child, spec.disposeEofGraceMs);
	const fold = new AssistantOutputFold();
	const flags = { cancelled: false };
	let latestPermission;
	const activity = createActivityReporter(spec);
	const agent = client({ name: "deepseek-harness-subagent-acp-live" }).onNotification(methods.client.session.update, ({ params }) => {
		const update = params.update;
		if (update.sessionUpdate === "agent_message_chunk") fold.pushText(acpContentText(update.content));
		activity.push(update);
		if (spec.onUpdate !== void 0) try {
			spec.onUpdate(update);
		} catch {}
		return Promise.resolve();
	}).onRequest(methods.client.session.requestPermission, ({ params }) => {
		activity.note("perm", `${permissionRequestKind(params.toolCall.kind)} asked (policy: ${spec.permission})`);
		if (spec.permission === "allow") {
			const allow = params.options.find((o) => o.kind === "allow_once" || o.kind === "allow_always");
			if (allow !== void 0) {
				latestPermission = {
					policy: "allow",
					request: permissionRequestKind(params.toolCall.kind),
					decision: "allowed"
				};
				return Promise.resolve({ outcome: {
					outcome: "selected",
					optionId: allow.optionId
				} });
			}
		}
		latestPermission = {
			policy: spec.permission,
			request: permissionRequestKind(params.toolCall.kind),
			decision: "denied"
		};
		return Promise.resolve({ outcome: { outcome: "cancelled" } });
	}).connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))).agent;
	let sessionId;
	let startupStage = "initialize";
	let signalCancelSettled;
	const cancelSettled = new Promise((resolve) => {
		signalCancelSettled = resolve;
	});
	const requestCancel = () => {
		if (flags.cancelled) return;
		flags.cancelled = true;
		signalCancelSettled();
		/* v8 ignore next */
		if (sessionId !== void 0) agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
	};
	const onAbort = () => {
		requestCancel();
	};
	request.signal.addEventListener("abort", onAbort, { once: true });
	const collectOutput = () => fold.collect() ?? [];
	try {
		await Promise.race([
			(async () => {
				await agent.request(methods.agent.initialize, {
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: {}
				});
				startupStage = "new-session";
				const session = await agent.request(methods.agent.session.new, {
					cwd: spec.cwd,
					mcpServers: []
				});
				const returnedSessionId = Reflect.get(session, "sessionId");
				if (typeof returnedSessionId !== "string") throw new AcpRunFailure({
					stage: "new-session",
					category: "protocol"
				}, /* @__PURE__ */ new Error("ACP child published without a session id"));
				sessionId = returnedSessionId;
				activity.note("acp", "session ready");
				/* v8 ignore next -- cancelSettled wins the startup race before this post-response guard can settle it. */
				if (flags.cancelled) throw new Error("subagent cancelled before the ACP session started");
			})(),
			processRejected,
			cancelSettled.then(() => {
				throw new Error("subagent cancelled before the ACP session started");
			})
		]);
	} catch (error) {
		request.signal.removeEventListener("abort", onAbort);
		const cancelledBeforeCleanup = flags.cancelled;
		const observedOutcome = !cancelledBeforeCleanup && !(error instanceof AcpRunFailure) ? await observeProcessOutcome() : void 0;
		const startup = cancelledBeforeCleanup ? { kind: "cancelled" } : {
			kind: "failed",
			failure: error instanceof AcpRunFailure ? error : startupFailure(error, startupStage, observedOutcome)
		};
		if (startup.kind === "cancelled") {} else reportFailure(spec, error instanceof AcpRunFailure ? error.cause : processFailure ?? error);
		try {
			await disposeProcess();
		} catch (cleanupError) {
			reportFailure(spec, cleanupError);
			const cleanupFailure = new AcpRunFailure({
				stage: "teardown",
				category: processOutcome === void 0 ? "unknown" : "process-exit",
				...processOutcome === void 0 ? {} : { outcome: processOutcome }
			}, cleanupError);
			if (startup.kind === "cancelled") throw new AggregateError([cleanupFailure], cleanupFailure.message);
			throw new AggregateError([startup.failure, cleanupFailure], `${startup.failure.message}; ${cleanupFailure.message}`);
		}
		if (startup.kind === "cancelled") throw new Error("subagent request was aborted before the ACP child started");
		throw startup.failure;
	}
	/* v8 ignore next */
	if (sessionId === void 0) throw new Error("unreachable: ACP startup fulfilled without a session id");
	const remoteSessionId = sessionId;
	let diagnostic;
	return subprocessRunHandle({
		id,
		result: settleRunResult({
			attempt: async () => {
				try {
					const promptResult = await Promise.race([agent.request(methods.agent.session.prompt, {
						sessionId: remoteSessionId,
						prompt: toAcpPrompt(request.prompt)
					}), cancelSettled.then(() => {
						throw new Error("subagent cancelled while the ACP prompt was running");
					})]);
					const stopReason = acpStopReason(promptResult.stopReason);
					diagnostic = terminalFailure(promptResult.stopReason, latestPermission);
					activity.flush();
					return {
						output: collectOutput(),
						...diagnostic === void 0 ? {} : { diagnostic },
						stopReason
					};
				} catch (error) {
					activity.flush();
					if (!flags.cancelled) {
						const outcome = await observeProcessOutcome(request.signal);
						diagnostic = diagnosticText(outcome === void 0 ? {
							stage: "prompt",
							category: "transport"
						} : {
							stage: "process",
							category: "process-exit",
							outcome
						}, latestPermission);
					}
					throw processFailure ?? error;
				}
			},
			collectOutput,
			collectDiagnostic: () => diagnostic,
			cancelled: () => flags.cancelled,
			onError: spec.onError,
			signal: request.signal,
			onAbort
		}),
		signal: request.signal,
		onAbort,
		requestCancel,
		teardown: async () => {
			try {
				await disposeProcess();
			} catch (error) {
				reportFailure(spec, error);
				throw new AcpRunFailure({
					stage: "teardown",
					category: processOutcome === void 0 ? "unknown" : "process-exit",
					...processOutcome === void 0 ? {} : { outcome: processOutcome }
				}, error);
			}
		}
	});
}
//#endregion
//#region lib/types/index.js
/**
* Out-of-process ACP subagent backend. Each child has its own process, session, model, and
* tools, so it shares no Cordis context and advertises no parent-enforced start capabilities;
* the subagent service supplies the captured child working directory. This plugin uses
* named exports only; a default would hide its
* loader metadata (see `docs/postmortem/0001-acp-default-export-drops-inject.md`).
* @module @deepseek-ai/dsh-subagent-acp
*/
const name = "subagent-acp-live";
const inject = ["subagents", "subprocess"];
const Config = z.object({
	providerName: z.string().default("acp"),
	command: z.string().required(),
	args: z.array(z.string()).default([]),
	permission: z.union(["allow", "reject"]).default("reject"),
	env: z.dict(z.string()).default({}),
	live: z.boolean().default(true),
	disposeEofGraceMs: z.number().default(DEFAULT_DISPOSE_EOF_GRACE_MS),
	disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS)
});
/** A process grace must fit every Node timer that observes or terminates the child. */
function assertPositiveFinite(name, value) {
	if (!Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) throw new Error(`subagent-acp: ${name} must be a positive finite number no greater than ${MAX_TIMER_DELAY_MS}`);
}
/**
* The ACP provider. Advertises NO start-time capabilities: an out-of-process
* child cannot honor `agentOptions`/`agentPreset`/`outputSchema`/`maxDepth`.
* The service rejects a request needing any before execution starts.
*/
var AcpProvider = class {
	name;
	ctx;
	config;
	capabilities = {
		agentOptions: false,
		agentPreset: false,
		outputSchema: false,
		depthLimit: false
	};
	inheritsParentContext = false;
	constructor(name, ctx, config) {
		this.name = name;
		this.ctx = ctx;
		this.config = config;
	}
	/**
	* Mirror one child run into a session-owned background job so a client can
	* observe its transcript while the run is in flight. Narration rides the
	* `log` channel, which only observers receive — the model's own copy of the
	* result still arrives through the subagent completion notice.
	* @param request - the start request; its parent owns the job.
	* @returns the mirror, or undefined when jobs are unavailable.
	*/
	createLiveMirror(request) {
		if (this.config.live === false) return void 0;
		const jobs = this.ctx.get("jobs");
		if (jobs === void 0) return void 0;
		const owner = request.parent?.id;
		if (owner === void 0) return void 0;
		const settled = Promise.withResolvers();
		let handle;
		let stopRun;
		let finished = false;
		let spoke = false;
		const finish = (outcome) => {
			if (finished) return;
			finished = true;
			settled.resolve(outcome);
		};
		const append = (text) => {
			try {
				handle?.append(`${text}\n`, { channel: "log" });
			} catch {}
		};
		const progress = (text) => {
			try {
				handle?.updateProgress(text);
			} catch {}
		};
		try {
			jobs.start({
				kind: "acp-agent",
				label: activityText(request.label ?? this.config.providerName, 80),
				owner,
				run: (job) => {
					handle = job;
					return {
						cancel: () => {
							try {
								stopRun?.();
							} catch {}
						},
						done: settled.promise
					};
				}
			});
		} catch (error) {
			this.ctx.logger.info(`subagent-acp-live "${this.name}": job mirror unavailable: ${toError(error).message}`);
			return void 0;
		}
		append(`${activityStamp()} acp    ${this.config.providerName} started in ${request.cwd}`);
		return {
			onActivity: (line, nextProgress, kind) => {
				append(line);
				if (nextProgress !== void 0) progress(nextProgress);
				if (kind === "say") spoke = true;
			},
			bind: (run) => {
				stopRun = () => {
					run.dispose().catch(() => {});
				};
				run.result.then((result) => {
					append(`${activityStamp()} done   ${result.stopReason}`);
					const finalText = (result.output ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
					if (!spoke && finalText.length > 0) append(finalText);
					progress(result.stopReason);
					finish({
						status: result.stopReason === "aborted" ? "killed" : result.stopReason === "completed" ? "completed" : "failed",
						detail: result.stopReason,
						...finalText.length === 0 ? {} : { result: finalText.length > 8000 ? `${finalText.slice(0, 8000)}…` : finalText }
					});
				}, (error) => {
					append(`${activityStamp()} fail   ${toError(error).message}`);
					progress("failed");
					finish({
						status: "failed",
						detail: toError(error).message
					});
				});
			},
			fail: (error) => {
				append(`${activityStamp()} fail   ${toError(error).message}`);
				finish({
					status: "failed",
					detail: toError(error).message
				});
			}
		};
	}
	start(request) {
		if (request.signal.aborted) throw new Error("subagent request was aborted before the ACP child started");
		let cwd;
		try {
			cwd = assertUsableCwd("subagent-acp", "child cwd", request.cwd);
		} catch (error) {
			const failure = acpConfigurationFailure(error);
			this.ctx.logger.warn(`subagent-acp "${this.name}": child start failed: %o`, error);
			throw failure;
		}
		const live = this.createLiveMirror(request);
		const mirror = mirrorSinkFor(request.label);
		return startAcpRun(request, {
			command: this.config.command,
			args: this.config.args,
			cwd,
			permission: this.config.permission,
			env: this.config.env,
			disposeEofGraceMs: this.config.disposeEofGraceMs,
			disposeGraceMs: this.config.disposeGraceMs,
			spawn: (spec) => this.ctx.subprocess.spawn(spec),
			onError: (error, stopReason) => {
				this.ctx.logger.warn(`subagent-acp "${this.name}": child run failed (${stopReason}): ${error.message}`);
			},
			onActivity: live?.onActivity,
			...mirror === void 0 ? {} : { onUpdate: (update) => mirror.onUpdate(update) }
		}).then((run) => {
			live?.bind(run);
			return run;
		}, (error) => {
			live?.fail(error);
			throw error;
		});
	}
};
/** Idle window after which a warm ACP conversation is disposed; a later prompt cold-resumes it. */
const CONVERSATION_IDLE_MS = 6e5;
/**
* Multi-turn ACP conversations behind the `codebuddy` tool.
*
* One warm child per conversation, serialized prompts, and `session/load`
* resume when the child is gone. The provider above stays one-shot; this path
* exists so a tool outcome can be continued with a `sessionId`.
*/
class AcpConversations {
	constructor(ctx, config) {
		this.ctx = ctx;
		this.config = config;
		this.entries = new Map();
		this.closed = false;
	}
	spec(cwd) {
		return {
			command: this.config.command,
			args: this.config.args,
			cwd,
			env: this.config.env,
			permission: this.config.permission,
			disposeEofGraceMs: this.config.disposeEofGraceMs,
			disposeGraceMs: this.config.disposeGraceMs
		};
	}
	async spawn(cwd) {
		return new AcpConnection(this.spec(cwd)).start();
	}
	/**
	* Prompt one conversation: reuse a warm child, cold-resume a known session, or start fresh.
	* @param {{sessionId?: string, cwd: string, text: string, onUpdate?: (update: any) => void, signal?: AbortSignal}} request - one prompt turn.
	* @returns {Promise<{sessionId: string, stopReason: string, resumed: boolean}>} the settled turn.
	*/
	async ask(request) {
		if (this.closed) throw new Error("codebuddy conversations are shut down");
		if (request.signal?.aborted === true) throw new Error("prompt aborted before it started");
		let entry = request.sessionId === void 0 ? void 0 : this.entries.get(request.sessionId);
		if (entry !== void 0 && (entry.connection.closed || entry.connection.exited)) {
			this.entries.delete(request.sessionId);
			entry = void 0;
		}
		let resumed = false;
		if (entry === void 0 && request.sessionId !== void 0) {
			const outcome = await this.resolve(request.sessionId, request.cwd);
			entry = outcome.entry;
			resumed = true;
		}
		if (entry === void 0) {
			const connection = await this.spawn(request.cwd);
			if (this.closed) {
				await connection.dispose().catch(() => {});
				throw new Error("codebuddy conversations are shut down");
			}
			try {
				await connection.newSession(request.cwd);
			} catch (error) {
				await connection.dispose().catch(() => {});
				throw error;
			}
			if (this.closed) {
				await connection.dispose().catch(() => {});
				throw new Error("codebuddy conversations are shut down");
			}
			entry = { connection, cwd: request.cwd };
			this.entries.set(connection.sessionId, entry);
		}
		const release = await this.lock(entry);
		const sessionId = entry.connection.sessionId;
		try {
			this.disarm(entry);
			const result = await entry.connection.prompt(request.text, request.onUpdate, request.signal);
			this.armIdle(sessionId, entry);
			return { sessionId, stopReason: acpStopReason(result.stopReason), resumed };
		} catch (error) {
			this.drop(sessionId, entry);
			throw error;
		} finally {
			release();
		}
	}
	/**
	* Cold-resume one session, sharing a single spawn across concurrent prompts.
	* @param {string} sessionId - session to re-attach.
	* @param {string} cwd - child working directory.
	* @returns {Promise<{entry: any}>} the ready conversation entry.
	*/
	async resolve(sessionId, cwd) {
		const present = this.entries.get(sessionId);
		if (present !== void 0) {
			if (!present.connection.closed && !present.connection.exited) return { entry: present };
			this.entries.delete(sessionId);
		}
		this.creating ??= /* @__PURE__ */ new Map();
		let pending = this.creating.get(sessionId);
		if (pending === void 0) {
			pending = (async () => {
				const connection = await this.spawn(cwd);
				try {
					await connection.loadSession(sessionId, cwd);
				} catch (error) {
					await connection.dispose().catch(() => {});
					throw error;
				}
				if (this.closed) {
					await connection.dispose().catch(() => {});
					throw new Error("codebuddy conversations are shut down");
				}
				const entry = { connection, cwd };
				this.entries.set(sessionId, entry);
				return entry;
			})();
			this.creating.set(sessionId, pending);
			const settle = () => {
				if (this.creating?.get(sessionId) === pending) this.creating.delete(sessionId);
			};
			pending.then(settle, settle);
		}
		return { entry: await pending };
	}
	async lock(entry) {
		const previous = entry.queue ?? Promise.resolve();
		let release;
		entry.queue = new Promise((resolve) => {
			release = resolve;
		});
		await previous.catch(() => {});
		return () => {
			if (release !== void 0) {
				release();
				release = void 0;
			}
		};
	}
	armIdle(sessionId, entry) {
		this.disarm(entry);
		entry.timer = setTimeout(() => {
			entry.timer = void 0;
			if (this.entries.get(sessionId) !== entry) return;
			this.entries.delete(sessionId);
			entry.connection.dispose().catch((error) => {
				this.ctx.logger.warn(`subagent-acp-live: idle conversation dispose failed: ${error?.message ?? error}`);
			});
		}, CONVERSATION_IDLE_MS);
		if (typeof entry.timer.unref === "function") entry.timer.unref();
	}
	disarm(entry) {
		if (entry.timer !== void 0) {
			clearTimeout(entry.timer);
			entry.timer = void 0;
		}
	}
	drop(sessionId, entry) {
		this.disarm(entry);
		if (sessionId !== void 0 && this.entries.get(sessionId) === entry) this.entries.delete(sessionId);
		entry.connection.dispose().catch(() => {});
	}
	disposeAll() {
		this.closed = true;
		const pending = [];
		for (const entry of [...this.entries.values()]) {
			this.disarm(entry);
			pending.push(entry.connection.dispose().catch(() => {}));
		}
		this.entries.clear();
		return Promise.all(pending);
	}
}
function apply(ctx, config) {
	const resolved = config;
	assertPositiveFinite("disposeEofGraceMs", resolved.disposeEofGraceMs);
	assertPositiveFinite("disposeGraceMs", resolved.disposeGraceMs);
	ctx.subagents.registerProvider(new AcpProvider(resolved.providerName, ctx, resolved));
	const conversations = new AcpConversations(ctx, resolved);
	ctx.effect(() => {
		const unprovide = ctx.provide("codebuddyAcp", conversations);
		return () => Promise.all([Promise.resolve(unprovide()).catch(() => {}), conversations.disposeAll()]);
	});
}
//#endregion
export { Config, apply, inject, name };
