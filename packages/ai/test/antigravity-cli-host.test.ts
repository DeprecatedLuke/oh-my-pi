import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isContextOverflow } from "@oh-my-pi/pi-ai/error";
import {
	conversationStorePath,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	AgyHost,
	type AgyConnection,
	type AgyStepOptions,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { maxReplayBytes, transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Context, Message, Model, UserMessage } from "@oh-my-pi/pi-ai/types";
import type { ContentBlock, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

interface FakeTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
	cancel(): void;
}

class FakeTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly exited: Promise<number>;
	closed = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
		this.exited = new Promise<number>(() => undefined);
	}

	close(): void {
		this.closed = true;
	}
}

class Harness {
	readonly model: Model<"antigravity-acp"> = testModel("antigravity-acp", "antigravity-cli", "agy-test");
	readonly timers: FakeTimer[] = [];
	readonly transports: FakeTransport[] = [];
	readonly loadSessions: string[] = [];
	readonly sessions: string[] = [];
	readonly geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-test-"));

	schedule = (delayMs: number, callback: () => void): FakeTimer => {
		const timer: FakeTimer = { delayMs, callback, cancelled: false, cancel: () => (timer.cancelled = true) };
		this.timers.push(timer);
		return timer;
	};

	/** A connection whose first prompt emits text, then ends the turn. */
	startTransport = (options: AgyTransportOptions): Promise<AgyTransport> => {
		const controller = new AbortController();
		const connection = {
			signal: controller.signal,
			initialize: async () => ({}),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				this.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async (params: { sessionId: string }) => {
				this.loadSessions.push(params.sessionId);
				return { configOptions: [] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async (params: { sessionId: string }) => {
				this.emitText(options, params.sessionId, "ok");
				return { stopReason: "end_turn" };
			},
			cancel: async () => ({}),
		} as unknown as AgyConnection;
		const transport = new FakeTransport(connection);
		this.transports.push(transport);
		return Promise.resolve(transport);
	};

	emitText(options: AgyTransportOptions, sessionId: string, text: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}

	writer(): StepWriter {
		return new StepWriter(this.model, new AssistantMessageEventStream());
	}

	step(
		messages: readonly Message[],
		host: AgyHost,
		tools?: Context["tools"],
		options: AgyStepOptions = {},
		model: Model<"antigravity-acp"> = this.model,
	): Promise<StepWriter> {
		const context = { messages, ...(tools ? { tools } : {}) } as Context;
		const writer = new StepWriter(model, new AssistantMessageEventStream());
		return host.step(model, context, options, writer).then(() => writer);
	}

	armedIdleStop(idleStopMs: number): FakeTimer | undefined {
		return this.timers.find(timer => timer.delayMs === idleStopMs && !timer.cancelled);
	}
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

describe("AgyHost idle stop", () => {
	it("stops the transport on the idle timer and reloads the same conversation on the next turn", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost(harness.geminiDir, {
			idleStopMs,
			schedule: harness.schedule,
			startTransport: harness.startTransport,
		});
		const messages = [user("first")];
		const first = await harness.step(messages, host);

		expect(host.conversationId).toBe(harness.sessions[0]);
		expect(harness.transports[0].closed).toBe(false);
		const idle = harness.armedIdleStop(idleStopMs);
		expect(idle).toBeDefined();

		idle!.callback();
		expect(harness.transports[0].closed).toBe(true);

		const next = user("second");
		await harness.step([...messages, first.output, next], host);
		expect(harness.transports.length).toBe(2);
		expect(harness.transports[1].closed).toBe(false);
		expect(harness.loadSessions).toEqual([harness.sessions[0]]);
		expect(host.conversationId).toBe(harness.sessions[0]);
	});

	it("does not arm the idle timer while a tool call is parked", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost(harness.geminiDir, {
			idleStopMs,
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async (params: { sessionId: string }) => {
						harness.loadSessions.push(params.sessionId);
						return { configOptions: [] };
					},
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						harness.emitText(options, params.sessionId, "reading");
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						// Park the host at the unresolved tool call; the result never arrives.
						await options.onCall("read", { path: "foo" }, params.sessionId);
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		const read = {
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		};
		await harness.step([user("read the file")], host, [read]);

		expect(harness.transports[0].closed).toBe(false);
		expect(harness.armedIdleStop(idleStopMs)).toBeUndefined();
	});
});

function configOptionsFor(modelId: string, currentThoughtLevel: string): SessionConfigOption[] {
	return [
		{
			id: "model",
			name: "Model",
			type: "select",
			currentValue: modelId,
			options: [{ value: modelId, name: modelId }],
		},
		{
			id: "thought_level",
			name: "Thought Level",
			type: "select",
			currentValue: currentThoughtLevel,
			options: [
				{ value: "minimal", name: "Minimal" },
				{ value: "medium", name: "Medium" },
				{ value: "high", name: "High" },
			],
		},
	];
}

async function expectAsyncContextOverflow(promise: Promise<unknown>): Promise<Error> {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(Error);
	const err = caught as Error;
	expect(isContextOverflow({ stopReason: "error", errorMessage: err.message })).toBe(true);
	return err;
}

describe("AgyHost chunked replay and context overflow", () => {
	it("seeds multi-chunk fresh replay at lowest thought_level, hides seed output, rejects seed tool calls, and emits only the final turn", async () => {
		const harness = new Harness();
		const chunkBytes = 1_600;
		let activeThoughtLevel = "medium";
		const thoughtLevelChanges: string[] = [];
		const promptRecords: { thoughtLevel: string; prompt: ContentBlock[] }[] = [];
		const seedToolOutputs: { isError?: boolean; text: string }[] = [];

		const host = new AgyHost(harness.geminiDir, {
			chunkBytes,
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: configOptionsFor(harness.model.id, activeThoughtLevel) };
					},
					loadSession: async () => ({ configOptions: configOptionsFor(harness.model.id, activeThoughtLevel) }),
					closeSession: async () => ({}),
					setSessionConfigOption: async (params: { configId: string; value: string }) => {
						if (params.configId === "thought_level") {
							activeThoughtLevel = params.value;
							thoughtLevelChanges.push(params.value);
						}
						return { configOptions: configOptionsFor(harness.model.id, activeThoughtLevel) };
					},
					prompt: async (params: { sessionId: string; prompt: ContentBlock[] }) => {
						promptRecords.push({ thoughtLevel: activeThoughtLevel, prompt: params.prompt });
						const header = params.prompt[0]?.type === "text" ? params.prompt[0].text : "";
						const isSeed = header.includes('Reply only with "OK"');
						if (isSeed) {
							options.onUpdate({
								sessionId: params.sessionId,
								update: {
									sessionUpdate: "agent_thought_chunk",
									content: { type: "text", text: "seed thinking should stay hidden" },
								},
							});
							harness.emitText(options, params.sessionId, "OK seed text should stay hidden");
							options.onUpdate({
								sessionId: params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: "seed_t1", title: "mcp_ide-tools_read_file" },
							});
							const output = await options.onCall(
								"read_file",
								{ AbsolutePath: "/repo/foo.ts" },
								params.sessionId,
							);
							seedToolOutputs.push({
								isError: output.isError,
								text: output.content.map(c => (c.type === "text" ? c.text : "")).join(""),
							});
							return { stopReason: "end_turn" };
						}
						options.onUpdate({
							sessionId: params.sessionId,
							update: {
								sessionUpdate: "agent_thought_chunk",
								content: { type: "text", text: "final thinking" },
							},
						});
						harness.emitText(options, params.sessionId, "final answer");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const readTool = {
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		};
		const messages: Message[] = [
			user("inspect repo"),
			assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "big.ts" } }]),
			toolResultMessage("agy_1", "data-".repeat(900)),
			assistantMessage([{ type: "text", text: "done reading" }], { stopReason: "stop" }),
			user("summarize now"),
		];

		const writer = await harness.step(messages, host, [readTool], { reasoning: "high" });

		expect(promptRecords.length).toBeGreaterThan(2);
		for (const seed of promptRecords.slice(0, -1)) {
			expect(seed.thoughtLevel).toBe("minimal");
		}
		expect(promptRecords.at(-1)!.thoughtLevel).toBe("high");
		expect(thoughtLevelChanges.slice(-2)).toEqual(["minimal", "high"]);

		expect(seedToolOutputs.length).toBe(promptRecords.length - 1);
		for (const rejected of seedToolOutputs) {
			expect(rejected.isError).toBe(true);
			expect(rejected.text).toContain("history is still loading");
		}

		expect(host.hasPendingTurn).toBe(false);
		expect(writer.output.content).toEqual([
			expect.objectContaining({ type: "thinking", thinking: "final thinking" }),
			{ type: "text", text: "final answer" },
		]);
	});

	it("rejects fresh replay upfront with a context-overflow error without creating a session when exceeding maxReplayBytes", async () => {
		const harness = new Harness();
		const smallModel = testModel("antigravity-acp", "antigravity-cli", "agy-small", { contextWindow: 10_000 });
		const budget = maxReplayBytes(smallModel.contextWindow)!;
		let newSessionCalls = 0;
		let promptCalls = 0;

		const host = new AgyHost(harness.geminiDir, {
			schedule: harness.schedule,
			startTransport: () => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						newSessionCalls++;
						return { sessionId: crypto.randomUUID(), configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async () => {
						promptCalls++;
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const messages: Message[] = [
			user("start"),
			assistantMessage([{ type: "text", text: "x".repeat(budget + 1_024) }], { stopReason: "stop" }),
			user("continue"),
		];

		await expectAsyncContextOverflow(harness.step(messages, host, undefined, {}, smallModel));
		expect(newSessionCalls).toBe(0);
		expect(promptCalls).toBe(0);
	});

	it("maps a seed-turn maxMessageTokens notice to context overflow and stops before subsequent prompts", async () => {
		const harness = new Harness();
		let promptCalls = 0;

		const host = new AgyHost(harness.geminiDir, {
			chunkBytes: 1_600,
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: configOptionsFor(harness.model.id, "medium") };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						promptCalls++;
						harness.emitText(options, params.sessionId, "⚠ API error: maxMessageTokens must be positive");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const messages: Message[] = [
			user("start"),
			assistantMessage([{ type: "text", text: "y".repeat(4_000) }], { stopReason: "stop" }),
			user("continue"),
		];

		await expectAsyncContextOverflow(harness.step(messages, host));
		expect(promptCalls).toBe(1);
	});

	it("maps a normal-turn maxMessageTokens notice to context overflow", async () => {
		const harness = new Harness();
		let promptCalls = 0;

		const host = new AgyHost(harness.geminiDir, {
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						promptCalls++;
						harness.emitText(options, params.sessionId, "⚠ maxMessageTokens must be positive");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		await expectAsyncContextOverflow(harness.step([user("hello")], host));
		expect(promptCalls).toBe(1);
	});
});

function seedRestoreSource(
	geminiDir: string,
	modelId: string,
): { sourceId: string; storePath: string; messages: Message[] } {
	const sourceId = crypto.randomUUID();
	const storePath = conversationStorePath(geminiDir, sourceId);
	fs.mkdirSync(path.dirname(storePath), { recursive: true });
	const db = new Database(storePath);
	try {
		db.run("PRAGMA journal_mode = WAL");
		db.run(`
			CREATE TABLE trajectory_meta (
				cascade_id TEXT NOT NULL,
				trajectory_id TEXT NOT NULL,
				trajectory_type INTEGER NOT NULL
			);
			CREATE TABLE steps (
				idx INTEGER PRIMARY KEY,
				step_type INTEGER NOT NULL,
				data BLOB NOT NULL
			);
			CREATE TABLE parent_references (
				idx INTEGER PRIMARY KEY,
				data BLOB NOT NULL
			);
			CREATE TABLE gen_metadata (
				idx INTEGER PRIMARY KEY,
				data BLOB NOT NULL
			);
			CREATE TABLE executor_metadata (
				idx INTEGER PRIMARY KEY,
				data BLOB NOT NULL
			);
		`);
		db.run("INSERT INTO trajectory_meta (cascade_id, trajectory_id, trajectory_type) VALUES (?, ?, ?)", [
			sourceId,
			crypto.randomUUID(),
			1,
		]);
		db.run("INSERT INTO steps (idx, step_type, data) VALUES (0, 10, ?), (1, 20, ?)", [
			Buffer.from("step-0"),
			Buffer.from("step-1"),
		]);
		db.run("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)", [Buffer.from("gen-0")]);
		db.run("INSERT INTO executor_metadata (idx, data) VALUES (0, ?)", [Buffer.from("exec-0")]);
	} finally {
		db.close();
	}

	const firstUser = user("first");
	const firstAssistantBase = assistantMessage([{ type: "text", text: "first reply" }], {
		api: "antigravity-acp",
		provider: "antigravity-cli",
		model: modelId,
		stopReason: "stop",
	});
	const digest = transcriptDigest([firstUser, firstAssistantBase]);
	const checkpoint = readConversationCheckpoint(geminiDir, sourceId, digest);
	const firstAssistant = {
		...firstAssistantBase,
		providerPayload: {
			type: "antigravityCli" as const,
			conversationId: sourceId,
			digest,
			checkpoint,
		},
	};
	return { sourceId, storePath, messages: [firstUser, firstAssistant, user("second")] };
}

describe("AgyHost restore forking", () => {
	it("uses native unstable_forkSession on tip restore when sessionCapabilities.fork is advertised", async () => {
		const harness = new Harness();
		try {
			const { sourceId, messages } = seedRestoreSource(harness.geminiDir, harness.model.id);
			const nativeForkId = crypto.randomUUID();
			const forkCalls: { sessionId: string; cwd: string; mcpServers: unknown[]; _meta?: unknown }[] = [];
			const promptSessions: string[] = [];

			const host = new AgyHost(harness.geminiDir, {
				schedule: harness.schedule,
				startTransport: options => {
					const controller = new AbortController();
					const connection = {
						signal: controller.signal,
						initialize: async () => ({
							agentCapabilities: { sessionCapabilities: { fork: {} } },
						}),
						newSession: async () => {
							const sessionId = crypto.randomUUID();
							harness.sessions.push(sessionId);
							return { sessionId, configOptions: [] };
						},
						loadSession: async (params: { sessionId: string }) => {
							harness.loadSessions.push(params.sessionId);
							return { configOptions: [] };
						},
						unstable_forkSession: async (params: {
							sessionId: string;
							cwd: string;
							mcpServers: unknown[];
							_meta?: unknown;
						}) => {
							forkCalls.push(params);
							return { sessionId: nativeForkId, configOptions: [] };
						},
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						prompt: async (params: { sessionId: string }) => {
							promptSessions.push(params.sessionId);
							harness.emitText(options, params.sessionId, "forked reply");
							return { stopReason: "end_turn" };
						},
						cancel: async () => ({}),
					} as unknown as AgyConnection;
					const transport = new FakeTransport(connection);
					harness.transports.push(transport);
					return Promise.resolve(transport);
				},
			});

			const writer = await harness.step(messages, host, undefined, { cwd: "/tmp/work" });

			expect(forkCalls).toHaveLength(1);
			expect(forkCalls[0]!.sessionId).toBe(sourceId);
			expect(forkCalls[0]!.cwd).toBe("/tmp/work");
			expect(forkCalls[0]!.mcpServers).toEqual([]);
			expect(forkCalls[0]!._meta).toBeDefined();
			expect(harness.loadSessions).toEqual([]);
			expect(harness.sessions).toEqual([]);
			expect(promptSessions).toEqual([nativeForkId]);
			expect(host.conversationId).toBe(nativeForkId);
			expect(writer.output.content).toEqual([{ type: "text", text: "forked reply" }]);

			// Host must not have created a copied SQLite DB on disk itself.
			const dbFiles = fs
				.readdirSync(path.join(harness.geminiDir, "antigravity-cli", "conversations"))
				.filter(name => name.endsWith(".db"));
			expect(dbFiles).toEqual([`${sourceId}.db`]);
		} finally {
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("uses SQLite forkConversation + loadSession on rewind restore even when sessionCapabilities.fork is advertised", async () => {
		const harness = new Harness();
		try {
			const { sourceId, storePath, messages } = seedRestoreSource(harness.geminiDir, harness.model.id);

			// Advance source DB past the recorded checkpoint so restore is a rewind.
			const db = new Database(storePath);
			try {
				db.run("INSERT INTO steps (idx, step_type, data) VALUES (2, 30, ?)", [Buffer.from("step-2")]);
			} finally {
				db.close();
			}

			const forkCalls: unknown[] = [];
			const promptSessions: string[] = [];

			const host = new AgyHost(harness.geminiDir, {
				schedule: harness.schedule,
				startTransport: options => {
					const controller = new AbortController();
					const connection = {
						signal: controller.signal,
						initialize: async () => ({
							agentCapabilities: { sessionCapabilities: { fork: {} } },
						}),
						newSession: async () => {
							const sessionId = crypto.randomUUID();
							harness.sessions.push(sessionId);
							return { sessionId, configOptions: [] };
						},
						loadSession: async (params: { sessionId: string }) => {
							harness.loadSessions.push(params.sessionId);
							return { configOptions: [] };
						},
						unstable_forkSession: async (params: unknown) => {
							forkCalls.push(params);
							return { sessionId: crypto.randomUUID(), configOptions: [] };
						},
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						prompt: async (params: { sessionId: string }) => {
							promptSessions.push(params.sessionId);
							harness.emitText(options, params.sessionId, "rewound reply");
							return { stopReason: "end_turn" };
						},
						cancel: async () => ({}),
					} as unknown as AgyConnection;
					const transport = new FakeTransport(connection);
					harness.transports.push(transport);
					return Promise.resolve(transport);
				},
			});

			await harness.step(messages, host);

			expect(forkCalls).toEqual([]);
			expect(harness.loadSessions).toHaveLength(1);
			const copiedForkId = harness.loadSessions[0]!;
			expect(copiedForkId).not.toBe(sourceId);
			expect(fs.existsSync(conversationStorePath(harness.geminiDir, copiedForkId))).toBe(true);
			expect(promptSessions).toEqual([copiedForkId]);
			expect(host.conversationId).toBe(copiedForkId);
		} finally {
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("falls back to SQLite forkConversation + loadSession on tip restore when sessionCapabilities.fork is absent", async () => {
		const harness = new Harness();
		try {
			const { sourceId, messages } = seedRestoreSource(harness.geminiDir, harness.model.id);
			const forkCalls: unknown[] = [];
			const promptSessions: string[] = [];

			const host = new AgyHost(harness.geminiDir, {
				schedule: harness.schedule,
				startTransport: options => {
					const controller = new AbortController();
					const connection = {
						signal: controller.signal,
						initialize: async () => ({
							agentCapabilities: { sessionCapabilities: {} },
						}),
						newSession: async () => {
							const sessionId = crypto.randomUUID();
							harness.sessions.push(sessionId);
							return { sessionId, configOptions: [] };
						},
						loadSession: async (params: { sessionId: string }) => {
							harness.loadSessions.push(params.sessionId);
							return { configOptions: [] };
						},
						unstable_forkSession: async (params: unknown) => {
							forkCalls.push(params);
							return { sessionId: crypto.randomUUID(), configOptions: [] };
						},
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						prompt: async (params: { sessionId: string }) => {
							promptSessions.push(params.sessionId);
							harness.emitText(options, params.sessionId, "fallback reply");
							return { stopReason: "end_turn" };
						},
						cancel: async () => ({}),
					} as unknown as AgyConnection;
					const transport = new FakeTransport(connection);
					harness.transports.push(transport);
					return Promise.resolve(transport);
				},
			});

			await harness.step(messages, host);

			expect(forkCalls).toEqual([]);
			expect(harness.loadSessions).toHaveLength(1);
			const copiedForkId = harness.loadSessions[0]!;
			expect(copiedForkId).not.toBe(sourceId);
			expect(fs.existsSync(conversationStorePath(harness.geminiDir, copiedForkId))).toBe(true);
			expect(promptSessions).toEqual([copiedForkId]);
			expect(host.conversationId).toBe(copiedForkId);
		} finally {
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});
