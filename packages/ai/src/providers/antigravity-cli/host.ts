/**
 * One stateful agy ACP conversation across omp's per-step stream calls.
 * MCP tool calls park between steps. A deadline cancels and drains the ACP
 * prompt before releasing its MCP response; the actual late result is sent
 * only in a subsequent prompt. Failed drains kill the process and reseed.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $which, isEnoent, isRecord, logger, prompt, stableStringifyJson } from "@oh-my-pi/pi-utils";
import {
	type ContentBlock,
	ClientSideConnection,
	ndJsonStream,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type SessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { ProviderHttpError } from "../../error/classes";
import type {
	AntigravityCliCheckpoint,
	Context,
	Message,
	Model,
	ProviderSessionState,
	ToolResultMessage,
} from "../../types";
import { type JsonSchemaValidationResult, validateJsonSchemaValue } from "../../utils/schema/json-schema-validator";
import instructionsTemplate from "./instructions.md" with { type: "text" };
import nativeToolTemplate from "./native-tool.md" with { type: "text" };
import { resolveAgyBinary } from "./binary";
import {
	conversationStorePath,
	deleteConversation,
	forkConversation,
	inspectConversationCheckpoint,
	readConversationCheckpoint,
} from "./conversation-store";
import { agyCredentialEnv } from "./credentials";
import {
	type McpCallHandler,
	McpBridge,
	type McpToolDefinition,
	type McpToolOutput,
	TOOL_UNAVAILABLE,
} from "./mcp-bridge";
import {
	chunkInputBlocks,
	inputBlocks,
	type Ledger,
	lateToolResultPrompt,
	ledgerEntries,
	maxReplayBytes,
	planTurn,
	replayPrompts,
	toolResultImagesPrompt,
	transcriptDigest,
} from "./reconcile";
import type { StepWriter } from "./step-writer";
import toolResultImageReferenceTemplate from "./tool-result-image-reference.md" with { type: "text" };
import { type BridgedTool, bridgeTools, toolAliases } from "./tools";

// Native tool kinds that touch the workspace; inside the box they cannot reach it.
const WORKSPACE_KINDS: Record<string, true> = {
	read: true,
	edit: true,
	delete: true,
	move: true,
	search: true,
	execute: true,
};
const STARTUP_TIMEOUT_MS = 60_000;
const ANNOUNCEMENT_TIMEOUT_MS = 2_000;
// Leave enough time to force-stop a process that never acknowledges cancellation.
const HOLD_LIMIT_MS = 165_000;
const CANCEL_TIMEOUT_MS = 5_000;
// An idle, turn-free ACP process can always be relaunched and reload its disk history.
const IDLE_STOP_MS = 10 * 60_000;
const MCP_TOOL_NAME = /\bmcp_ide-tools_(\S+)/;
// agy <1.5.14 streams its own retry attempts as a line of agent text; anchored so prose mentioning an API error stays text.
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
// agy ≥1.5.14 retries silently and ends a turn whose retries all failed with one "⚠ <error>" line.
const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
// A trailing warning line, withheld until the turn either continues or ends on it.
const TRAILING_WARNING = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/;
const QUOTA_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b[Qq]uota reached\b/;
const AUTH_EXPIRED = /\boauth2: token expired\b|\bUNAUTHENTICATED\b|\bcode 401\b/;
const CONTEXT_OVERFLOW = /\bmaxMessageTokens must be positive\b/i;
const NOTICE_MARK = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;

/** Per-step request settings. */
export interface AgyStepOptions {
	cwd?: string;
	reasoning?: string;
	signal?: AbortSignal;
	/** Non-secret credential revision; a changed revision restarts agy's native token cache. */
	credentialVersion?: string;
}

/** ACP operations required by the host; injectable without module or environment mutation. */
export type AgyConnection = Pick<
	ClientSideConnection,
	| "initialize"
	| "newSession"
	| "loadSession"
	| "closeSession"
	| "setSessionConfigOption"
	| "prompt"
	| "cancel"
	| "signal"
> &
	Partial<Pick<ClientSideConnection, "unstable_forkSession">>;

/** Owned process/connection resources. close must terminate the transport and is idempotent. */
export interface AgyTransport {
	connection: AgyConnection;
	exited: Promise<number>;
	close(): void;
}

/** Arguments for the production transport or an isolated test transport. */
export interface AgyTransportOptions {
	geminiDir: string;
	cwd: string;
	tools: readonly McpToolDefinition[];
	signal: AbortSignal;
	onCall: McpCallHandler;
	onUpdate(notification: SessionNotification): void;
}

/** A scheduled host deadline; cancellation must be idempotent. */
export interface AgyTimer {
	cancel(): void;
}

/** Clock seam keeps lifecycle tests isolated from global timers. */
export type AgyScheduler = (delayMs: number, callback: () => void) => AgyTimer;

/** Dependency seam for deterministic ACP lifecycle tests, not an alternative inference API. */
export interface AgyHostOptions {
	startTransport?: (options: AgyTransportOptions) => Promise<AgyTransport>;
	holdLimitMs?: number;
	cancelTimeoutMs?: number;
	announcementTimeoutMs?: number;
	startupTimeoutMs?: number;
	/** Stop an idle, turn-free ACP process after this long; disk history reloads on the next turn. */
	idleStopMs?: number;
	schedule?: AgyScheduler;
	/** Per-prompt UTF-8 byte ceiling override for chunked replay tests. */
	chunkBytes?: number;
}

interface AgyProcess extends AgyTransport {
	token: object;
	toolsKey: string;
	credentialVersion?: string;
	tools: ReadonlyMap<string, BridgedTool>;
	/** Appended to agy's system prompt for every session this process opens or loads. */
	instructions: string;
	/** agy-named tools that replace agy's own workspace tools. */
	workspaceTools: string[];
	/** True when `initialize` advertised `sessionCapabilities.fork` and the connection supports it. */
	supportsFork: boolean;
	cwd: string;
	onClosed(): void;
}

interface Conversation {
	id: string;
	loaded: boolean;
	/** omp model id the conversation was last configured for. */
	model?: string;
	/** `model` value last sent to agy; differs from `model` for effort-suffixed rosters. */
	agyModel?: string;
	/** `model` values agy advertises; undefined when it reported none. */
	agyModels?: string[];
	effort?: string;
	defaultEffort?: string;
	/** Lowest advertised `thought_level` option, used for quiet history-seeding turns. */
	lowestEffort?: string;
	requestedEffort?: string;
}

interface ActiveStep {
	writer: StepWriter;
	messages: readonly Message[];
	done: PromiseWithResolvers<void>;
	interrupted: PromiseWithResolvers<never>;
	controller: AbortController;
	aborted: boolean;
	/** The step's prompt or tool result reached agy, so agy holds every message in `messages`. */
	delivered: boolean;
	/** A user interrupt is cancelling agy's turn while keeping its conversation. */
	interrupting: boolean;
	/** agy was already told to use the workspace tools during this step. */
	redirected: boolean;
	/** Leading chunks of an oversized replay or input are being acknowledged before the live turn. */
	seeding: boolean;
}

interface PendingCall {
	id: string;
	/** Tool name agy called. */
	name: string;
	state: "parked" | "cancelling" | "detached";
	settle(output: McpToolOutput): void;
	expiry: AgyTimer;
	drain?: Promise<void>;
}

interface Turn {
	conversationId: string;
	response: PromiseWithResolvers<PromptResponse>;
	stopped: PromiseWithResolvers<never>;
	cancelling: boolean;
	cancellation?: Promise<void>;
}

/** Owns one ACP process and its live ledger; callers must retain it between tool steps. */
export class AgyHost implements ProviderSessionState {
	readonly #geminiDir: string;
	readonly #options: Required<Omit<AgyHostOptions, "chunkBytes">> & Pick<AgyHostOptions, "chunkBytes">;
	readonly #ownedConversations = new Set<string>();
	readonly #exits = new Set<Promise<number>>();
	#process: AgyProcess | undefined;
	#conversation: Conversation | undefined;
	#ledger: Ledger | undefined;
	#pending: PendingCall | undefined;
	#step: ActiveStep | undefined;
	#turn: Turn | undefined;
	readonly #turns = new Set<Turn>();
	#loading: object | undefined;
	#idleStop: AgyTimer | undefined;
	#contextTokens = 0;
	/** Cancellation of a user-interrupted turn; the next request waits for it. */
	#interruption: Promise<void> | undefined;
	/** Trailing line of streamed text withheld because it may still become a quota retry notice. */
	#held: { kind: "text" | "thinking"; text: string } | undefined;
	#announced = new Map<string, number>();
	#announcementWaiters = new Set<{ name: string; finish(announced: boolean): void }>();

	/** geminiDir is the account-scoped agy configuration and conversation directory. */
	constructor(geminiDir: string, options: AgyHostOptions = {}) {
		this.#geminiDir = geminiDir;
		this.#options = {
			startTransport: options.startTransport ?? startTransport,
			holdLimitMs: options.holdLimitMs ?? HOLD_LIMIT_MS,
			cancelTimeoutMs: options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS,
			announcementTimeoutMs: options.announcementTimeoutMs ?? ANNOUNCEMENT_TIMEOUT_MS,
			startupTimeoutMs: options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
			idleStopMs: options.idleStopMs ?? IDLE_STOP_MS,
			schedule: options.schedule ?? scheduleTimer,
			chunkBytes: options.chunkBytes,
		};
		if (
			this.#options.holdLimitMs <= 0 ||
			this.#options.cancelTimeoutMs <= 0 ||
			this.#options.holdLimitMs + this.#options.cancelTimeoutMs >= 180_000
		) {
			throw new Error("Antigravity CLI cancellation must finish before its 180s MCP deadline");
		}
	}

	/** Stable identity for retaining a host when a caller omitted providerSessionState. */
	get conversationId(): string | undefined {
		return this.#conversation?.id;
	}

	/** True while inference or an unresolved tool result still belongs to this host. */
	get hasPendingTurn(): boolean {
		return this.#turn !== undefined || this.#pending !== undefined || this.#step !== undefined;
	}

	/** Emit one assistant step, parking at a tool call or finishing at the ACP turn end. */
	async step(model: Model, context: Context, options: AgyStepOptions, writer: StepWriter): Promise<void> {
		if (this.#step) throw new Error("Antigravity CLI is already running a request for this session");
		this.#cancelIdleStop();
		const step: ActiveStep = {
			writer,
			messages: context.messages,
			done: Promise.withResolvers<void>(),
			interrupted: Promise.withResolvers<never>(),
			controller: new AbortController(),
			aborted: false,
			delivered: false,
			interrupting: false,
			redirected: false,
			seeding: false,
		};
		step.done.promise.catch(() => undefined);
		step.interrupted.promise.catch(() => undefined);
		this.#step = step;
		const onAbort = () => {
			step.aborted = true;
			if (step.delivered && this.#turn && !this.#turn.cancelling && !this.#pending) this.#interrupt(step);
			else this.#fail(new Error("Request was aborted"));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			if (options.signal?.aborted) onAbort();
			step.controller.signal.throwIfAborted();
			if (this.#interruption) await this.#interruption;
			step.controller.signal.throwIfAborted();
			const cwd = options.cwd ?? process.cwd();
			const bridged = bridgeTools(context.tools ?? []);
			const instructions = prompt.render(instructionsTemplate, {
				instructions: (context.systemPrompt ?? []).join("\n\n"),
				aliases: toolAliases(bridged),
			});
			const toolsKey = stableStringifyJson({
				tools: bridged.map(tool => tool.definition),
				instructions: Bun.hash(instructions).toString(36),
			});
			const agy = this.#process;
			const processMoves = !agy || agy.toolsKey !== toolsKey || agy.cwd !== cwd;
			const credentialChanged = agy?.credentialVersion !== options.credentialVersion;
			const ledger = this.#ledger;
			let plan = planTurn(context.messages, ledger);
			const parkedTurnMoves =
				this.#pending?.state !== "detached" &&
				this.#pending !== undefined &&
				(processMoves ||
					this.#conversation?.model !== model.id ||
					this.#conversation.requestedEffort !== options.reasoning);
			if (
				plan.kind === "resume" &&
				(!this.#conversation || parkedTurnMoves || (plan.toolResult && !this.#pending))
			) {
				plan = planTurn(context.messages, undefined);
			}
			if (plan.kind !== "resume" && this.#conversation)
				logger.debug("Antigravity CLI is not continuing its live conversation", {
					plan: plan.kind,
					hasLedger: ledger !== undefined,
					ledgerCount: ledger?.entries.length,
					messages: context.messages.length,
					tailRoles: ledger
						? context.messages.slice(ledger.entries.length).map(message => message.role)
						: undefined,
					pending: this.#pending?.state,
					toolsChanged: this.#process?.toolsKey !== toolsKey,
					credentialChanged: this.#process?.credentialVersion !== options.credentialVersion,
					modelChanged: this.#conversation.model !== model.id,
					effortChanged: this.#conversation.requestedEffort !== options.reasoning,
				});
			if (plan.kind !== "resume") await this.#setup(this.#abandonTurn());
			if (!this.#process || processMoves || credentialChanged) {
				// A credential-only restart can load the same native conversation once its prompt settles.
				const pending = this.#pending;
				if (pending) {
					this.#detach(pending);
					if (pending.drain) await this.#setup(pending.drain);
				}
				await this.#startProcess(bridged, instructions, toolsKey, cwd, step, options.credentialVersion);
			}
			let loadId: string | undefined;
			let nativeForkId: string | undefined;
			if (plan.kind === "resume") {
				const conversation = this.#conversation;
				if (!conversation) throw new Error("Antigravity CLI conversation was lost");
				if (!conversation.loaded) loadId = conversation.id;
			} else if (plan.kind === "restore") {
				let checkpointState: "tip" | "rewind" | undefined;
				try {
					checkpointState = inspectConversationCheckpoint(
						this.#geminiDir,
						plan.conversationId,
						plan.checkpoint,
						plan.digest,
					);
				} catch {
					logger.debug("Antigravity CLI checkpoint unavailable; replaying the supplied transcript");
				}
				if (checkpointState === "tip" && this.#process?.supportsFork) {
					nativeForkId = plan.conversationId;
				} else if (checkpointState) {
					let forkId: string | undefined;
					try {
						forkId = forkConversation(this.#geminiDir, plan.conversationId, plan.checkpoint, plan.digest);
					} catch {
						logger.debug("Antigravity CLI checkpoint unavailable; replaying the supplied transcript");
					}
					if (forkId) {
						this.#ownedConversations.add(forkId);
						loadId = forkId;
					} else plan = { kind: "fresh", replay: [...context.messages] };
				} else {
					plan = { kind: "fresh", replay: [...context.messages] };
				}
			}
			if (nativeForkId) {
				try {
					await this.#setup(this.#forkConversation(nativeForkId, cwd));
				} catch (error) {
					if (step.controller.signal.aborted) throw error;
					this.#stopProcess();
					await this.#startProcess(bridged, instructions, toolsKey, cwd, step, options.credentialVersion);
					plan = { kind: "fresh", replay: [...context.messages] };
				}
			} else if (loadId) {
				try {
					await this.#setup(this.#loadConversation(loadId, cwd));
				} catch (error) {
					if (step.controller.signal.aborted) throw error;
					// A store can outlive an incompatible native CLI version. Do not reuse a partial load.
					this.#stopProcess();
					await this.#startProcess(bridged, instructions, toolsKey, cwd, step, options.credentialVersion);
					plan = { kind: "fresh", replay: [...context.messages] };
				}
			}
			const replayOptions = {
				maxBytes: maxReplayBytes(model.contextWindow),
				...(this.#options.chunkBytes !== undefined ? { chunkBytes: this.#options.chunkBytes } : {}),
			};
			let replayChunks: ContentBlock[][] | undefined;
			if (plan.kind === "fresh") {
				replayChunks = replayPrompts(plan.replay, replayOptions);
				if (replayChunks.length === 0) throw new Error("Antigravity CLI has nothing new to send for this request");
				await this.#setup(this.#unloadConversation());
				const agy = this.#requireProcess();
				const created = await this.#setup(
					agy.connection.newSession({ cwd, mcpServers: [], _meta: instructionsMeta(agy.instructions) }),
				);
				conversationStorePath(this.#geminiDir, created.sessionId);
				this.#ownedConversations.add(created.sessionId);
				this.#conversation = {
					id: created.sessionId,
					loaded: true,
					agyModels: modelValues(created.configOptions),
					defaultEffort: thoughtLevel(created.configOptions),
					lowestEffort: lowestThoughtLevel(created.configOptions),
				};
				this.#contextTokens = 0;
			}
			await this.#setup(this.#configure(model, options.reasoning));
			step.controller.signal.throwIfAborted();
			if (plan.kind === "resume") {
				const pending = this.#pending;
				if (pending?.drain) await this.#setup(pending.drain);
				if (plan.toolResult && pending?.state === "detached") {
					this.#releasePending();
					const chunks = chunkInputBlocks(
						[...lateToolResultPrompt(plan.toolResult, pending.name), ...plan.input.flatMap(inputBlocks)],
						replayOptions,
					);
					await this.#deliverPrompts(chunks, model, options.reasoning, step);
				} else {
					pending?.expiry.cancel();
					const steer = [
						...(plan.toolResult && pending ? toolResultImagesPrompt(plan.toolResult, pending.name) : []),
						...plan.input.flatMap(inputBlocks),
					];
					if (steer.length > 0) {
						if (!pending && !this.#turn) {
							const chunks = chunkInputBlocks(steer, replayOptions);
							await this.#deliverPrompts(chunks, model, options.reasoning, step);
						} else {
							const previous = this.#turn;
							this.#prompt(steer);
							// The old prompt settling proves agy accepted the steer before the held tool resumes.
							if (previous)
								await this.#setup(
									withTimeout(
										previous.response.promise,
										this.#options.cancelTimeoutMs,
										"Antigravity CLI did not accept steering",
										this.#options.schedule,
									),
								);
						}
					}
					if (pending?.drain) await this.#setup(pending.drain);
					if (plan.toolResult) {
						if (this.#pending !== pending || !pending || pending.state !== "parked")
							throw new Error("Antigravity CLI tool continuation was interrupted");
						this.#releasePending()?.settle(toMcpOutput(plan.toolResult));
					}
				}
			} else {
				// The instructions ride on the session; a new or restored conversation continues from the transcript.
				const chunks = replayChunks ?? replayPrompts(plan.replay, replayOptions);
				if (chunks.length === 0) throw new Error("Antigravity CLI has nothing new to send for this request");
				await this.#deliverPrompts(chunks, model, options.reasoning, step);
			}
			step.delivered = true;
			await step.done.promise;
		} catch (error) {
			if (!step.interrupting) this.#fail(error);
			throw step.aborted ? new Error("Request was aborted") : mapAgyError(error);
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (this.#step === step) this.#step = undefined;
			this.#armIdleStop();
		}
	}

	/** Immediately stop all work and settle promises/timers; retained disk history can still be forked. */
	close(): void {
		this.#cancelIdleStop();
		this.#fail(new Error("Antigravity CLI session closed"));
		this.#conversation = undefined;
	}

	/** Stop first, await process exit, then remove only conversations this host created (never fork sources). */
	async dispose(): Promise<void> {
		this.close();
		await withTimeout(
			Promise.all(this.#exits),
			this.#options.cancelTimeoutMs,
			"Antigravity CLI did not exit",
			this.#options.schedule,
		);
		await Promise.all([...this.#ownedConversations].map(id => deleteConversation(this.#geminiDir, id)));
		this.#ownedConversations.clear();
	}

	async #setup<T>(operation: Promise<T>): Promise<T> {
		const step = this.#step;
		if (!step) throw new Error("Antigravity CLI request ended during setup");
		return withTimeout(
			Promise.race([operation, step.interrupted.promise]),
			this.#options.startupTimeoutMs,
			"Antigravity CLI setup timed out",
			this.#options.schedule,
		);
	}

	#requireProcess(): AgyProcess {
		if (!this.#process) throw new Error("Antigravity CLI process is unavailable");
		return this.#process;
	}

	#cancelIdleStop(): void {
		this.#idleStop?.cancel();
		this.#idleStop = undefined;
	}

	/** Park an idle, turn-free ACP process briefly before stopping it; the next turn reloads the disk history. */
	#armIdleStop(): void {
		this.#cancelIdleStop();
		if (!this.#process || this.hasPendingTurn) return;
		this.#idleStop = this.#options.schedule(this.#options.idleStopMs, () => {
			this.#idleStop = undefined;
			if (this.#process && !this.hasPendingTurn) this.#stopProcess();
		});
	}

	async #startProcess(
		bridged: readonly BridgedTool[],
		instructions: string,
		toolsKey: string,
		cwd: string,
		step: ActiveStep,
		credentialVersion: string | undefined,
	): Promise<void> {
		const detached = this.#pending?.state === "detached" ? this.#pending : undefined;
		const ledger = this.#ledger;
		this.#stopProcess();
		if (detached) {
			this.#pending = detached;
			this.#ledger = ledger;
		}
		const token = {};
		const starting = this.#options.startTransport({
			geminiDir: this.#geminiDir,
			cwd,
			tools: bridged.map(tool => tool.definition),
			signal: step.controller.signal,
			onCall: async (name, args, id) => {
				try {
					return await this.#onToolCall(token, name, args, id);
				} catch (error) {
					if (this.#process?.token === token) this.#fail(error);
					return errorOutput("Tool transport failed; the turn was stopped.");
				}
			},
			onUpdate: update => {
				if (this.#process?.token !== token) return;
				try {
					this.#onUpdate(update);
				} catch (error) {
					this.#fail(error);
				}
			},
		});
		void starting.then(
			transport => {
				if (step.controller.signal.aborted) transport.close();
			},
			() => undefined,
		);
		const transport = await this.#setup(starting);
		const agy: AgyProcess = {
			connection: transport.connection,
			exited: transport.exited,
			close: () => transport.close(),
			token,
			toolsKey,
			credentialVersion,
			tools: new Map(bridged.map(tool => [tool.definition.name, tool])),
			instructions,
			workspaceTools: bridged.filter(tool => tool.target !== tool.definition.name).map(tool => tool.definition.name),
			supportsFork: false,
			cwd,
			onClosed: () => {
				if (this.#process === agy) this.#fail(new Error("Antigravity CLI ACP connection closed"));
			},
		};
		this.#process = agy;
		this.#exits.add(transport.exited);
		void transport.exited.then(
			code => {
				this.#exits.delete(transport.exited);
				if (this.#process === agy) this.#fail(new Error(`Antigravity CLI exited with code ${code}`));
			},
			() => {
				if (this.#process === agy) this.#fail(new Error("Antigravity CLI process exit failed"));
			},
		);
		agy.connection.signal.addEventListener("abort", agy.onClosed, { once: true });
		if (agy.connection.signal.aborted) agy.onClosed();
		const initialized = await this.#setup(
			agy.connection.initialize({
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
			}),
		);
		const sessionCapabilities = initialized?.agentCapabilities?.sessionCapabilities;
		agy.supportsFork =
			typeof agy.connection.unstable_forkSession === "function" &&
			isRecord(sessionCapabilities) &&
			sessionCapabilities.fork !== undefined &&
			sessionCapabilities.fork !== null;
	}

	#stopProcess(): void {
		const agy = this.#process;
		this.#process = undefined;
		if (this.#turn || this.#pending) this.#ledger = undefined;
		this.#turn?.stopped.reject(new Error("Antigravity CLI turn stopped"));
		this.#turn = undefined;
		for (const turn of this.#turns) {
			const error = new Error("Antigravity CLI turn stopped");
			turn.stopped.reject(error);
			turn.response.reject(error);
		}
		this.#turns.clear();
		this.#releasePending()?.settle(errorOutput("Tool call cancelled: the host stopped this turn."));
		for (const waiter of this.#announcementWaiters) waiter.finish(false);
		this.#announced.clear();
		if (this.#conversation) this.#conversation.loaded = false;
		if (agy) {
			agy.connection.signal.removeEventListener("abort", agy.onClosed);
			agy.close();
		}
	}

	async #unloadConversation(): Promise<void> {
		const conversation = this.#conversation;
		if (conversation?.loaded) {
			await this.#requireProcess().connection.closeSession({ sessionId: conversation.id });
			conversation.loaded = false;
		}
	}

	async #forkConversation(sourceId: string, cwd: string): Promise<void> {
		conversationStorePath(this.#geminiDir, sourceId);
		const agy = this.#requireProcess();
		const forkSession = agy.connection.unstable_forkSession;
		if (!forkSession) throw new Error("Antigravity CLI does not support session/fork");
		await this.#unloadConversation();
		const loading = {};
		this.#loading = loading;
		try {
			const step = this.#step;
			const forked = await forkSession.call(agy.connection, {
				sessionId: sourceId,
				cwd,
				mcpServers: [],
				_meta: instructionsMeta(agy.instructions),
			});
			if (this.#process !== agy || step !== this.#step || step?.controller.signal.aborted)
				throw new Error("Antigravity CLI fork was interrupted");
			conversationStorePath(this.#geminiDir, forked.sessionId);
			this.#ownedConversations.add(forked.sessionId);
			this.#conversation = {
				id: forked.sessionId,
				loaded: true,
				agyModels: modelValues(forked.configOptions),
				defaultEffort: thoughtLevel(forked.configOptions),
				lowestEffort: lowestThoughtLevel(forked.configOptions),
			};
			this.#contextTokens = 0;
		} finally {
			if (this.#loading === loading) this.#loading = undefined;
		}
	}

	async #loadConversation(id: string, cwd: string): Promise<void> {
		conversationStorePath(this.#geminiDir, id);
		const agy = this.#requireProcess();
		await this.#unloadConversation();
		const loading = {};
		this.#loading = loading;
		try {
			const step = this.#step;
			const loaded = await agy.connection.loadSession({
				sessionId: id,
				cwd,
				mcpServers: [],
				_meta: instructionsMeta(agy.instructions),
			});
			if (this.#process !== agy || step !== this.#step || step?.controller.signal.aborted)
				throw new Error("Antigravity CLI load was interrupted");
			this.#conversation = {
				id,
				loaded: true,
				agyModels: modelValues(loaded.configOptions),
				defaultEffort: thoughtLevel(loaded.configOptions),
				lowestEffort: lowestThoughtLevel(loaded.configOptions),
			};
			this.#contextTokens = 0;
		} finally {
			if (this.#loading === loading) this.#loading = undefined;
		}
	}

	async #configure(model: Model, effort: string | undefined): Promise<void> {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
		const connection = this.#requireProcess().connection;
		const agyModel = agyModelValue(model, effort, conversation.agyModels);
		if (conversation.agyModel !== agyModel) {
			const response = await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "model",
				value: agyModel,
			});
			conversation.agyModel = agyModel;
			conversation.agyModels = modelValues(response.configOptions) ?? conversation.agyModels;
			conversation.defaultEffort = thoughtLevel(response.configOptions) ?? conversation.defaultEffort;
			conversation.lowestEffort = lowestThoughtLevel(response.configOptions) ?? conversation.lowestEffort;
			conversation.effort = thoughtLevel(response.configOptions);
		}
		conversation.model = model.id;
		// An effort-suffixed model value already pins the thought level.
		const desired = agyModel === model.id ? (effort ?? conversation.defaultEffort) : undefined;
		if (desired && conversation.effort !== desired) {
			await connection.setSessionConfigOption({
				sessionId: conversation.id,
				configId: "thought_level",
				value: desired,
			});
			conversation.effort = desired;
		}
		conversation.requestedEffort = effort;
	}

	/**
	 * Send one or more prompt chunks. Leading chunks run quietly as acknowledgement turns at
	 * the lowest thought level so large transcripts or user pastes never hit agy's 192 KB
	 * per-prompt truncation limit; the final chunk runs at the requested effort as the live turn.
	 */
	async #deliverPrompts(
		prompts: readonly ContentBlock[][],
		model: Model,
		effort: string | undefined,
		step: ActiveStep,
	): Promise<void> {
		if (prompts.length === 0) return;
		if (prompts.length > 1) {
			const seedEffort = this.#conversation?.lowestEffort;
			if (seedEffort && seedEffort !== this.#conversation?.effort) {
				await this.#setup(this.#configure(model, seedEffort));
			}
			step.seeding = true;
			try {
				for (let index = 0; index < prompts.length - 1; index++) {
					await this.#runSeedTurn(prompts[index]!, step);
				}
			} finally {
				step.seeding = false;
			}
			await this.#setup(this.#configure(model, effort));
			step.controller.signal.throwIfAborted();
		}
		this.#prompt(prompts[prompts.length - 1]!);
	}

	/** Execute one quiet history-seeding turn without emitting output or recording a ledger step. */
	async #runSeedTurn(blocks: ContentBlock[], step: ActiveStep): Promise<void> {
		step.controller.signal.throwIfAborted();
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
		const turn: Turn = {
			conversationId: conversation.id,
			response: Promise.withResolvers<PromptResponse>(),
			stopped: Promise.withResolvers<never>(),
			cancelling: false,
		};
		turn.stopped.promise.catch(() => undefined);
		this.#held = undefined;
		this.#turn = turn;
		this.#turns.add(turn);
		try {
			void this.#requireProcess()
				.connection.prompt({ sessionId: conversation.id, prompt: blocks })
				.then(turn.response.resolve, turn.response.reject);
		} catch (error) {
			turn.response.reject(error);
		}
		let response: PromptResponse;
		try {
			response = await Promise.race([turn.response.promise, turn.stopped.promise, step.interrupted.promise]);
		} finally {
			this.#turns.delete(turn);
			if (this.#turn === turn) this.#turn = undefined;
			this.#announced.clear();
		}
		const held = this.#takeHeld();
		if (held?.kind === "text") {
			const detail = FINAL_NOTICE.exec(held.text)?.[1]?.trim();
			if (detail) {
				const exhausted = quotaNotice(FINAL_NOTICE, held.text);
				throw exhausted ? rateLimitError(exhausted) : noticeError(detail);
			}
		}
		if (response.stopReason !== "end_turn") {
			throw new Error(`Antigravity CLI history loading ended unexpectedly (${response.stopReason})`);
		}
	}

	#prompt(blocks: ContentBlock[]): void {
		const conversation = this.#conversation;
		if (!conversation) throw new Error("Antigravity CLI conversation is unavailable");
		const turn: Turn = {
			conversationId: conversation.id,
			response: Promise.withResolvers<PromptResponse>(),
			stopped: Promise.withResolvers<never>(),
			cancelling: false,
		};
		turn.stopped.promise.catch(() => undefined);
		this.#held = undefined;
		this.#turn = turn;
		this.#turns.add(turn);
		void turn.response.promise
			.then(
				response => {
					this.#turns.delete(turn);
					this.#turnEnded(turn, response);
				},
				error => {
					this.#turns.delete(turn);
					if (this.#turn === turn && !turn.cancelling) this.#fail(error);
				},
			)
			.catch(error => this.#fail(error));
		try {
			void this.#requireProcess()
				.connection.prompt({ sessionId: conversation.id, prompt: blocks })
				.then(turn.response.resolve, turn.response.reject);
		} catch (error) {
			turn.response.reject(error);
		}
	}

	#releasePending(): PendingCall | undefined {
		const pending = this.#pending;
		this.#pending = undefined;
		pending?.expiry.cancel();
		return pending;
	}

	#detach(pending: PendingCall): void {
		if (this.#pending !== pending || pending.state !== "parked") return;
		pending.expiry.cancel();
		pending.state = "cancelling";
		pending.drain = this.#cancelTurn().then(() => {
			if (this.#pending !== pending)
				throw new Error("Antigravity CLI tool call was interrupted during cancellation");
			pending.state = "detached";
			pending.settle(
				errorOutput(
					"Tool transport cancelled while the host continues execution; the actual result will follow in a new turn.",
				),
			);
		});
		void pending.drain.catch(error => this.#fail(error));
	}

	/** cancel() writes a notification; only the outstanding prompt's cancelled response acknowledges it. */
	#cancelTurn(): Promise<void> {
		const turn = this.#turn;
		if (!turn) return Promise.resolve();
		if (turn.cancellation) return turn.cancellation;
		turn.cancelling = true;
		turn.cancellation = (async () => {
			const connection = this.#requireProcess().connection;
			const [, response] = await withTimeout(
				Promise.race([
					Promise.all([connection.cancel({ sessionId: turn.conversationId }), turn.response.promise]),
					turn.stopped.promise,
				]),
				this.#options.cancelTimeoutMs,
				"Antigravity CLI did not confirm cancellation",
				this.#options.schedule,
			);
			if (response.stopReason !== "cancelled" || this.#turn !== turn)
				throw new Error("Antigravity CLI cancellation was not acknowledged");
			this.#turn = undefined;
			this.#announced.clear();
		})();
		return turn.cancellation;
	}

	/**
	 * A user interrupt cancels agy's turn but keeps its process and conversation, so the
	 * next request continues it rather than reseeding the whole transcript.
	 */
	#interrupt(step: ActiveStep): void {
		const error = new Error("Request was aborted");
		step.interrupting = true;
		step.controller.abort(error);
		step.interrupted.reject(error);
		step.done.reject(error);
		this.#held = undefined;
		this.#interruption = this.#cancelTurn()
			.then(
				() => {
					this.#ledger = { entries: ledgerEntries(step.messages) };
				},
				() => {
					this.#ledger = undefined;
					this.#stopProcess();
				},
			)
			.finally(() => {
				this.#interruption = undefined;
			});
	}

	async #abandonTurn(): Promise<void> {
		this.#ledger = undefined;
		this.#pending?.expiry.cancel();
		try {
			if (this.#pending?.drain) await this.#pending.drain;
			await this.#cancelTurn();
			this.#releasePending()?.settle(errorOutput("Tool call cancelled: the supplied conversation changed."));
		} catch {
			// A dead or unresponsive process cannot safely continue; the supplied transcript can.
			this.#stopProcess();
		}
	}

	async #onToolCall(token: object, name: string, args: unknown, callerId: string | undefined): Promise<McpToolOutput> {
		const agy = this.#process;
		if (!agy || agy.token !== token) return errorOutput("Tool call belongs to a stopped process.");
		if (this.#interruption) return errorOutput("Tool call cancelled: the user interrupted this turn.");
		if (this.#step?.seeding) {
			return errorOutput("Conversation history is still loading. Do not call tools yet; reply only with OK.");
		}
		const tool = agy.tools.get(name);
		if (!tool) return errorOutput(TOOL_UNAVAILABLE);
		// agy's own subagents run in child conversations whose calls carry their own id and
		// are never announced on ours; refuse them to the subagent instead of failing the turn.
		if (callerId !== undefined && this.#conversation && callerId !== this.#conversation.id) {
			logger.debug("Antigravity CLI tool call from another conversation refused", { tool: name });
			return errorOutput(
				"Tool call rejected; no execution occurred. Workspace tools are only available in the main conversation: return to it and call the tool there.",
			);
		}
		const announced = await this.#awaitAnnouncement(name);
		const step = this.#step;
		const conversationId = this.#conversation?.id;
		// agy sometimes skips the tool_call announcement (seen for parallel calls to
		// list_dir/run_command); the remaining checks still tie the call to this step.
		if (!announced) logger.debug("Antigravity CLI tool call arrived unannounced", { tool: name });
		// agy issues parallel calls; only one can be parked per step. Refuse the extra
		// call to the model instead of killing the whole request.
		if (
			this.#process === agy &&
			this.#pending &&
			this.#turn &&
			!this.#turn.cancelling &&
			(callerId === undefined || callerId === conversationId)
		) {
			return errorOutput(
				"Tool call rejected; no execution occurred. Another tool call is in progress: call tools one at a time and retry this call after it returns.",
			);
		}
		const outside =
			this.#process !== agy
				? "the process changed"
				: !step
					? "no step is active"
					: step.writer.done
						? "the step already finished"
						: step.aborted
							? "the step was aborted"
							: !conversationId
								? "no conversation is loaded"
								: callerId !== undefined && callerId !== conversationId
									? "the call came from another conversation"
									: !this.#turn
										? "no turn is running"
										: this.#turn.cancelling
											? "the turn is cancelling"
											: undefined;
		if (outside !== undefined || !step || !conversationId) {
			logger.warn("Antigravity CLI tool call outside the active step", {
				reason: outside,
				tool: name,
				pending: this.#pending?.state,
				stepDone: step?.writer.done,
				hasTurn: this.#turn !== undefined,
			});
			if (this.#process === agy)
				this.#fail(new Error(`Antigravity CLI requested a tool outside the active step (${outside}, tool ${name})`));
			return errorOutput("Tool call rejected; no execution occurred.");
		}
		const validation = validateJsonSchemaValue(tool.definition.inputSchema, args);
		if (!validation.success) return errorOutput(describeToolArguments(tool.definition, args, validation));
		if (!isRecord(args)) return errorOutput(describeToolArguments(tool.definition, args));
		const id = `agy_${crypto.randomUUID().replaceAll("-", "")}`;
		const result = Promise.withResolvers<McpToolOutput>();
		const pending: PendingCall = {
			id,
			name,
			state: "parked",
			settle: result.resolve,
			expiry: this.#options.schedule(this.#options.holdLimitMs, () => this.#detach(pending)),
		};
		this.#pending = pending;
		this.#releaseHeld(step.writer);
		const translated = tool.translate(args);
		step.writer.toolCall({ type: "toolCall", id, name: tool.target, arguments: translated });
		step.writer.usage(this.#contextTokens);
		const transcript = [...step.messages, step.writer.output];
		const digest = transcriptDigest(transcript);
		const entries = ledgerEntries(transcript);
		step.writer.finish("toolUse", {
			type: "antigravityCli",
			conversationId,
			digest,
			...(translated === args ? {} : { call: { name, arguments: args } }),
		});
		this.#ledger = { entries, pendingToolCallId: id };
		step.done.resolve();
		return result.promise;
	}

	#awaitAnnouncement(name: string): Promise<boolean> {
		const count = this.#announced.get(name) ?? 0;
		if (count > 0) {
			this.#announced.set(name, count - 1);
			return Promise.resolve(true);
		}
		const result = Promise.withResolvers<boolean>();
		const waiter = {
			name,
			finish: (announced: boolean) => {
				timer.cancel();
				this.#announcementWaiters.delete(waiter);
				result.resolve(announced);
			},
		};
		const timer = this.#options.schedule(this.#options.announcementTimeoutMs, () => waiter.finish(false));
		this.#announcementWaiters.add(waiter);
		return result.promise;
	}

	#onUpdate(notification: SessionNotification): void {
		if (this.#loading || !this.#turn || notification.sessionId !== this.#conversation?.id || this.#turn.cancelling)
			return;
		const update = notification.update;
		const writer = this.#step?.aborted || this.#step?.seeding ? undefined : this.#step?.writer;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk": {
				if (update.content.type !== "text") return;
				this.#stream(
					update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking",
					update.content.text,
					writer,
				);
				return;
			}
			case "usage_update":
				this.#contextTokens = update.used;
				return;
			case "tool_call": {
				if (this.#step?.seeding) return;
				const name = MCP_TOOL_NAME.exec(update.title)?.[1];
				if (!name) {
					if (update.kind && WORKSPACE_KINDS[update.kind]) this.#redirectNative();
					return;
				}
				const waiter = [...this.#announcementWaiters].find(candidate => candidate.name === name);
				if (waiter) waiter.finish(true);
				else this.#announced.set(name, (this.#announced.get(name) ?? 0) + 1);
				return;
			}
		}
	}

	/**
	 * agy's own workspace tools run in a box without the project, so a call to one is steered
	 * once per step toward the workspace tools. Never while a workspace tool call is parked:
	 * that turn resumes with its result.
	 */
	#redirectNative(): void {
		const step = this.#step;
		const agy = this.#process;
		if (!step || !agy || step.redirected || step.aborted || this.#pending || !this.#turn || this.#turn.cancelling)
			return;
		if (agy.workspaceTools.length === 0) return;
		step.redirected = true;
		this.#releaseHeld(step.writer);
		this.#prompt([{ type: "text", text: prompt.render(nativeToolTemplate, { tools: agy.workspaceTools }) }]);
	}

	/**
	 * ACP may split a retry notice across chunks, so the unfinished last line is withheld
	 * until it either reads as a quota notice or can no longer become one. A trailing
	 * warning line is withheld until the turn continues past it or ends on it.
	 */
	#stream(kind: "text" | "thinking", chunk: string, writer: StepWriter | undefined): void {
		if (this.#held?.kind !== kind) this.#releaseHeld(writer);
		const text = (this.#held?.text ?? "") + chunk;
		this.#held = undefined;
		const exhausted = quotaNotice(RETRY_NOTICE, text);
		if (exhausted) {
			this.#rateLimited(exhausted);
			return;
		}
		const lineStart = text.lastIndexOf("\n") + 1;
		const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length;
		let visible = text.slice(0, Math.min(retryStart, TRAILING_WARNING.exec(text)?.index ?? text.length));
		// Whitespace before any output waits with what follows it, so a turn that only reports
		// agy's failure emits nothing and omp can still retry the request.
		if (!visible.trim() && !(writer && hasUsableOutput(writer))) visible = "";
		if (visible.length < text.length) this.#held = { kind, text: text.slice(visible.length) };
		if (visible) emit(writer, kind, visible);
	}

	#takeHeld(): { kind: "text" | "thinking"; text: string } | undefined {
		const held = this.#held;
		this.#held = undefined;
		return held;
	}

	#releaseHeld(writer: StepWriter | undefined): void {
		const held = this.#takeHeld();
		if (held) emit(writer, held.kind, held.text);
	}

	/**
	 * agy <1.5.14 retries quota failures itself and only reports each attempt as message text.
	 * Stop its retry loop and surface a 429 so omp can rotate credentials or fall back.
	 */
	#rateLimited(detail: string): void {
		const error = rateLimitError(detail);
		const fail = () => this.#fail(error);
		this.#cancelTurn().then(fail, fail);
	}

	#turnEnded(turn: Turn, response: PromptResponse): void {
		if (this.#turn !== turn || turn.cancelling) return;
		this.#turn = undefined;
		const step = this.#step;
		if (!step || step.writer.done || this.#pending) {
			this.#fail(new Error("Antigravity CLI ended a turn while its tool was still parked"));
			return;
		}
		if (response.stopReason === "cancelled") {
			this.#fail(new Error("Antigravity CLI cancelled the request"));
			return;
		}
		const writer = step.writer;
		const exhausted = this.#held && quotaNotice(FINAL_NOTICE, this.#held.text);
		if (exhausted) {
			this.#fail(rateLimitError(exhausted));
			return;
		}
		// agy ≥1.5.14 ends a failed request on one "⚠ <error>" line: a failure, not a reply.
		const failure =
			this.#held && !hasUsableOutput(writer) ? FINAL_NOTICE.exec(this.#held.text)?.[1]?.trim() : undefined;
		if (failure) {
			this.#fail(noticeError(failure));
			return;
		}
		this.#releaseHeld(writer);
		if (!hasUsableOutput(writer)) {
			this.#fail(new Error("Antigravity CLI ended the request without a usable response"));
			return;
		}
		writer.usage(this.#contextTokens, response.usage);
		const transcript = [...step.messages, writer.output];
		const digest = transcriptDigest(transcript);
		const entries = ledgerEntries(transcript);
		let checkpoint: AntigravityCliCheckpoint | undefined;
		if (response.stopReason === "end_turn") {
			try {
				checkpoint = readConversationCheckpoint(this.#geminiDir, turn.conversationId, digest);
			} catch {
				logger.debug("Antigravity CLI has no durable turn checkpoint; live continuation remains available");
			}
		}
		writer.finish(response.stopReason === "max_tokens" ? "length" : "stop", {
			type: "antigravityCli",
			conversationId: turn.conversationId,
			digest,
			checkpoint,
		});
		this.#ledger = { entries };
		step.done.resolve();
	}

	#fail(error: unknown): void {
		if (this.#process || this.#ledger)
			logger.debug("Antigravity CLI host stopped", {
				error: error instanceof Error ? error.message : String(error),
				duringStep: this.#step !== undefined,
			});
		this.#ledger = undefined;
		const step = this.#step;
		if (step) {
			step.controller.abort(error);
			step.interrupted.reject(error);
			step.done.reject(error);
		}
		this.#stopProcess();
	}
}

/** Production ACP subprocess. Every resource is closed if spawning or setup throws. */
async function startTransport(options: AgyTransportOptions): Promise<AgyTransport> {
	const binary = await fs.realpath(await resolveAgyBinary());
	options.signal.throwIfAborted();
	const nc = $which("nc");
	if (!nc) throw new Error("Antigravity CLI needs nc (netcat) on PATH for its tool bridge");
	const box = await sandbox(options.cwd, options.geminiDir, [binary, await fs.realpath(nc)]);
	await removeLegacyAgents(options.geminiDir);
	options.signal.throwIfAborted();
	let closeProcess: (() => void) | undefined;
	const bridge = new McpBridge(options.tools, options.onCall, () => closeProcess?.());
	try {
		const child = Bun.spawn(
			[
				...box,
				binary,
				"acp",
				"--gemini-dir",
				options.geminiDir,
				"--ide-mcp-port",
				String(bridge.port),
				"--dangerously-skip-permissions",
			],
			{
				cwd: options.cwd,
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				env: { ...Bun.env, ...agyCredentialEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
			},
		);
		let closed = false;
		const close = () => {
			if (closed) return;
			closed = true;
			bridge.close();
			child.kill("SIGKILL");
		};
		closeProcess = close;
		try {
			const input = new WritableStream<Uint8Array>({
				write: async chunk => {
					child.stdin.write(chunk);
					await child.stdin.flush();
				},
				close: async () => {
					await child.stdin.end();
				},
			});
			const connection = new ClientSideConnection(
				() => ({
					requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
					sessionUpdate: options.onUpdate,
				}),
				ndJsonStream(input, child.stdout),
			);
			return { connection, exited: child.exited, close };
		} catch (error) {
			close();
			throw error;
		}
	} catch (error) {
		bridge.close();
		throw error;
	}
}

/** ACP `_meta` that appends `instructions` to agy's own system prompt. */
function instructionsMeta(instructions: string): Record<string, unknown> {
	return { antigravity: { systemPrompt: { append: instructions } } };
}

/** Custom agent files earlier releases wrote; agy now runs its default agent. */
async function removeLegacyAgents(geminiDir: string): Promise<void> {
	const directory = path.join(geminiDir, "config", "agents");
	let entries: string[];
	try {
		entries = await fs.readdir(directory);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	const legacy = entries.filter(
		entry => entry === "t3code.md" || entry === "bridge.md" || /^coder-[0-9a-z]+\.md$/.test(entry),
	);
	await Promise.all(legacy.map(entry => fs.rm(path.join(directory, entry), { force: true })));
}

/**
 * bwrap prefix that runs agy with the host filesystem read-only and the home directory and
 * workspace replaced by empty directories, so agy's own file and command tools never reach
 * the project. agy keeps its private `geminiDir`, the `files` it needs, and the network.
 * Other platforms run agy directly.
 *
 * An unprivileged bwrap refuses to start while it holds capabilities, as it does when omp itself
 * runs inside a user namespace (another sandbox or container); `setpriv` clears them first.
 */
async function sandbox(cwd: string, geminiDir: string, files: readonly string[]): Promise<string[]> {
	if (process.platform !== "linux") return [];
	const bwrap = $which("bwrap");
	if (!bwrap) throw new Error("Antigravity CLI needs bwrap (bubblewrap) on PATH to keep agy out of the workspace");
	const workspace = path.resolve(cwd);
	if (workspace === path.parse(workspace).root)
		throw new Error("Antigravity CLI cannot use the filesystem root as its workspace");
	const status = await Bun.file("/proc/self/status").text();
	const capable = /^Cap(?:Inh|Amb|Eff):\s*0*[1-9a-f]/im.test(status);
	const setpriv = capable ? $which("setpriv") : undefined;
	if (capable && !setpriv)
		throw new Error("Antigravity CLI needs setpriv on PATH to start bwrap from a process with capabilities");
	const home = os.homedir();
	const masks = [home, "/tmp", ...(isWithin(workspace, home) || isWithin(workspace, "/tmp") ? [] : [workspace])];
	return [
		...(setpriv ? [setpriv, "--inh-caps=-all", "--ambient-caps=-all"] : []),
		bwrap,
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		...masks.flatMap(dir => ["--tmpfs", dir]),
		"--dir",
		workspace,
		...files.flatMap(file => ["--ro-bind", file, file]),
		"--bind",
		geminiDir,
		geminiDir,
		"--unshare-pid",
		"--die-with-parent",
		"--chdir",
		workspace,
		"--",
	];
}

function isWithin(child: string, parent: string): boolean {
	const relative = path.relative(parent, child);
	return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function thoughtLevel(options: SessionConfigOption[] | null | undefined): string | undefined {
	const option = options?.find(candidate => candidate.id === "thought_level");
	return option?.type === "select" ? option.currentValue : undefined;
}

function lowestThoughtLevel(options: SessionConfigOption[] | null | undefined): string | undefined {
	const option = options?.find(candidate => candidate.id === "thought_level");
	return option?.type === "select" ? option.options[0]?.value : undefined;
}

function modelValues(options: SessionConfigOption[] | null | undefined): string[] | undefined {
	const option = options?.find(candidate => candidate.id === "model");
	return option?.type === "select" ? option.options.map(choice => choice.value) : undefined;
}

/**
 * agy's `model` value for an omp model. Depending on sign-in, agy advertises
 * either bare ids with a separate `thought_level` or only effort-suffixed ids
 * such as `gemini-4-hydrogen-high` (#19638). The bare id is kept when agy offers
 * it; otherwise the requested effort's suffix, then the model's default level's,
 * and the bare id only when agy advertises neither.
 */
function agyModelValue(model: Model, effort: string | undefined, advertised: string[] | undefined): string {
	if (!advertised || advertised.includes(model.id)) return model.id;
	for (const level of [effort, model.thinking?.defaultLevel]) {
		if (level && advertised.includes(`${model.id}-${level}`)) return `${model.id}-${level}`;
	}
	return model.id;
}

function toMcpOutput(result: ToolResultMessage): McpToolOutput {
	const content = result.content.flatMap(part =>
		part.type === "text" ? [{ type: "text" as const, text: part.text }] : [],
	);
	if (result.content.some(part => part.type === "image")) {
		content.push({ type: "text", text: prompt.render(toolResultImageReferenceTemplate) });
	}
	return {
		content,
		isError: result.isError,
	};
}

function errorOutput(text: string): McpToolOutput {
	return { content: [{ type: "text", text }], isError: true };
}

/**
 * The quota detail of an agy notice matched by `notice`: a RETRY_NOTICE such as
 * "⚠ API error (attempt 7): RESOURCE_EXHAUSTED (code 429): …" or a FINAL_NOTICE such as
 * "⚠ Individual quota reached. … Resets in 124h22m23s.".
 */
function quotaNotice(notice: RegExp, text: string): string | undefined {
	const detail = notice.exec(text)?.[1]?.trim();
	return detail && QUOTA_EXHAUSTED.test(detail) ? detail : undefined;
}

/** The 429 that lets omp rotate credentials or fall back on an exhausted agy account. */
function rateLimitError(detail: string): ProviderHttpError {
	return new ProviderHttpError(`Antigravity CLI rate limited: ${detail}`, 429, { code: "RESOURCE_EXHAUSTED" });
}

/** Whether a step has produced visible text or a tool call. */
function hasUsableOutput(writer: StepWriter): boolean {
	return writer.output.content.some(
		block => (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall",
	);
}

/**
 * The error for agy's lone failure line. An expired token is a 401 so omp mints a new one and
 * retries: agy cannot renew a staged token that has no refresh token (an auth-broker grant).
 */
function noticeError(detail: string): Error {
	if (AUTH_EXPIRED.test(detail)) {
		return new ProviderHttpError(`Antigravity CLI authentication failed: ${detail}`, 401);
	}
	if (CONTEXT_OVERFLOW.test(detail)) {
		return new Error(`prompt is too long: Antigravity CLI ${detail}`);
	}
	return new Error(`Antigravity CLI request failed: ${detail}`);
}

/** True while an unterminated line is a prefix of, or an unfinished, agy retry notice. */
function mayBecomeRetryNotice(line: string): boolean {
	const rest = line.replace(NOTICE_MARK, "");
	if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest);
	return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT.test(rest.slice(NOTICE_HEAD.length));
}

function emit(writer: StepWriter | undefined, kind: "text" | "thinking", text: string): void {
	if (kind === "text") writer?.text(text);
	else writer?.thinking(text);
}

const MAX_DIAGNOSTIC_ISSUES = 8;
const MAX_DIAGNOSTIC_PATH_SEGMENTS = 8;
const MAX_DIAGNOSTIC_PATH_SEGMENT = 64;
const MAX_DIAGNOSTIC_TOOL_NAME = 128;
const MAX_DIAGNOSTIC_SCHEMA = 8_192;
const MAX_DIAGNOSTIC_MESSAGE = 16_384;

/** Explains rejected arguments with the failing paths and the tool's expected schema. */
export function describeToolArguments(
	tool: McpToolDefinition,
	args: unknown,
	validation?: JsonSchemaValidationResult,
): string {
	const name = tool.name.slice(0, MAX_DIAGNOSTIC_TOOL_NAME);
	const schema = JSON.stringify(tool.inputSchema);
	const boundedSchema =
		schema.length > MAX_DIAGNOSTIC_SCHEMA ? `${schema.slice(0, MAX_DIAGNOSTIC_SCHEMA)}...` : schema;
	let problem: string;
	if (!isRecord(args)) problem = "expected an object";
	else {
		const result = validation ?? validateJsonSchemaValue(tool.inputSchema, args);
		if (result.success) problem = "arguments are valid";
		else {
			const shown = result.issues.slice(0, MAX_DIAGNOSTIC_ISSUES);
			const issues = shown
				.map(issue => {
					const path = issue.path
						.slice(0, MAX_DIAGNOSTIC_PATH_SEGMENTS)
						.map(segment => {
							const text = String(segment);
							return text.length > MAX_DIAGNOSTIC_PATH_SEGMENT
								? `${text.slice(0, MAX_DIAGNOSTIC_PATH_SEGMENT)}...`
								: text;
						})
						.join(".");
					return `${path.length === 0 ? "(root)" : path}: ${issue.message}`;
				})
				.join("; ");
			const remaining = result.issues.length - shown.length;
			problem = remaining > 0 ? `${issues}; and ${remaining} more` : issues;
		}
	}
	const message = `Invalid arguments for tool ${name}: ${problem}. Expected schema: ${boundedSchema}`;
	return message.length > MAX_DIAGNOSTIC_MESSAGE ? `${message.slice(0, MAX_DIAGNOSTIC_MESSAGE)}...` : message;
}

function mapAgyError(error: unknown): Error {
	if (error instanceof RequestError && /not logged in|unauthenticated|authentication required/i.test(error.message)) {
		return new Error("Antigravity CLI is not signed in. Run /login and choose Antigravity CLI.");
	}
	if (error instanceof RequestError && CONTEXT_OVERFLOW.test(error.message)) {
		return new Error(`prompt is too long: Antigravity CLI ${error.message}`);
	}
	return error instanceof Error ? error : new Error(String(error));
}

function scheduleTimer(delayMs: number, callback: () => void): AgyTimer {
	const timer = setTimeout(callback, delayMs);
	return { cancel: () => clearTimeout(timer) };
}

async function withTimeout<T>(operation: Promise<T>, ms: number, message: string, schedule: AgyScheduler): Promise<T> {
	const timeout = Promise.withResolvers<never>();
	const timer = schedule(ms, () => timeout.reject(new Error(message)));
	try {
		return await Promise.race([operation, timeout.promise]);
	} finally {
		timer.cancel();
	}
}
