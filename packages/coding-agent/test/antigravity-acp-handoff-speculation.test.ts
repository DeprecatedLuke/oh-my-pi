import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, UserMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionHandoff, type SessionHandoffHost } from "@oh-my-pi/pi-coding-agent/session/compaction/handoff";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const CONTEXT_WINDOW = 100_000;
const THRESHOLD = 50_000;
const SPECULATION_BAND_START = THRESHOLD - 8_192;
const HANDOFF_TEXT = "## Goal\nContinue from here";

const baseModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const acpModel: Model = {
	...baseModel,
	id: "acp-live",
	api: "antigravity-acp",
	provider: "antigravity-cli",
	contextWindow: CONTEXT_WINDOW,
} as Model;
const altAcpModel: Model = { ...acpModel, id: "acp-other" };
const anthropicModel: Model = { ...baseModel, contextWindow: CONTEXT_WINDOW };

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(model: Model, text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10_000,
			output: 100,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
		...extra,
	};
}

function createFakeModelRegistry(available: Model[]): ModelRegistry {
	return {
		getAvailable: () => available,
		getApiKey: async () => "test-key",
		resolver: () => async () => "test-key",
	} as unknown as ModelRegistry;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("SessionMaintenance cross-fork cache gating", () => {
	function createMaintenance(model: Model, generateHandoffDocument: () => Promise<string>): SessionMaintenance {
		const sessionManager = SessionManager.inMemory();
		const text = "conversation ".repeat(8_000);
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage(model, "response ".repeat(8_000)));
		sessionManager.appendMessage(userMessage(text));
		sessionManager.appendMessage(assistantMessage(model, "final response"));

		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": true,
			"compaction.methodOrder": ["handoff", "soft"],
			"compaction.thresholdPercent": 50,
			"compaction.keepRecentTokens": 1,
			"compaction.autoContinue": false,
		});
		const fields: Record<string, unknown> = {
			agent,
			sessionManager,
			settings,
			modelRegistry: createFakeModelRegistry([model]),
			extensionRunner: undefined,
			sideStreamFn: async () => {
				throw new Error("unexpected sideStreamFn");
			},
			providerSessionState: new Map(),
			model: () => model,
			promptGeneration: () => 0,
			sessionId: () => sessionManager.getSessionId(),
			messages: () => agent.state.messages,
			baseSystemPrompt: () => ["Test"],
			planReferencePath: () => "",
			nonMessageTokenSource: () => ({}),
			emitSessionEvent: async () => undefined,
			persistTurnMessagesForMidRunCompaction: async () => false,
			buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
			convertToLlmForSideRequest: (messages: AgentMessage[]) => messages,
			buildLiveProviderContext: async (): Promise<Context> => ({ messages: [] }),
			obfuscateTextForProvider: (value: string | undefined) => value,
			obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			generateHandoffDocument,
			findLastAssistantMessage: () => assistantMessage(model, "final response"),
		};
		const host = new Proxy(fields, {
			get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
		}) as unknown as SessionMaintenanceHost;
		return new SessionMaintenance(host);
	}

	it.each<[string, Model]>([
		["antigravity-acp", acpModel],
		["a model without cross-fork cache sharing", { ...anthropicModel, sharesPromptCacheAcrossForks: false }],
	])("does not arm, defer, or bridge speculative compaction on %s", async (_case, model) => {
		const generateHandoffDocument = vi.fn(async () => HANDOFF_TEXT);
		const maintenance = createMaintenance(model, generateHandoffDocument);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(maintenance.speculationState).toBe("idle");

		expect(maintenance.deferThresholdCompactionToSpeculation(THRESHOLD, CONTEXT_WINDOW)).toBe(false);
		expect(maintenance.speculationState).toBe("idle");

		expect(maintenance.bridgeCompactionEstimate(THRESHOLD)).toBeUndefined();
		expect(await maintenance.startBridgeCompaction()).toBe("failed-unaccepted");
		expect(generateHandoffDocument).not.toHaveBeenCalled();
	});

	it.each<[string, Model]>([
		["unspecified", anthropicModel],
		["enabled", { ...anthropicModel, sharesPromptCacheAcrossForks: true }],
	])("arms speculative handoff compaction when cache sharing is %s", async (_case, model) => {
		const calls: Array<{ speculative?: boolean }> = [];
		const generateHandoffDocument = vi.fn(async (_instructions?: string, options?: { speculative?: boolean }) => {
			calls.push({ speculative: options?.speculative });
			return HANDOFF_TEXT;
		});
		const maintenance = createMaintenance(model, generateHandoffDocument);

		maintenance.maybeStartSpeculativeCompaction(SPECULATION_BAND_START, CONTEXT_WINDOW);
		await maintenance.speculationCompletion();
		expect(maintenance.speculationState).toBe("armed");
		expect(calls).toEqual([{ speculative: true }]);
	});
});

describe("SessionHandoff live session reuse", () => {
	const isolatedModel: Model = {
		...anthropicModel,
		sharesPromptCacheAcrossForks: false,
		omitMaxOutputTokens: true,
	};
	const liveModel: Model = { ...isolatedModel, supportsLiveHandoff: true };

	function createHandoff(activeModel: Model, sideStreamFn: StreamFn) {
		const sessionManager = SessionManager.inMemory();
		const sessionId = sessionManager.getSessionId();
		const agent = new Agent({
			initialState: {
				model: activeModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [userMessage("seed"), assistantMessage(activeModel, "seed reply")],
			},
		});
		const settings = Settings.isolated({
			"compaction.handoffSaveToDisk": false,
			"compaction.handoffTimeoutSeconds": 0,
		});
		const releasedSessionIds: string[] = [];
		const host: SessionHandoffHost = {
			agent,
			sessionManager,
			settings,
			modelRegistry: createFakeModelRegistry([activeModel, altAcpModel, anthropicModel]),
			sideStreamFn,
			obfuscator: () => undefined,
			thinkingLevel: () => undefined,
			sessionId: () => sessionId,
			obfuscateTextForProvider: text => text,
			convertMessagesToLlm: async messages => compactionModule.defaultConvertToLlm(messages),
			sideRequestOptions: (_m, sid, req): SimpleStreamOptions => ({ ...req, sessionId: sid }),
			prepareConversationRequest: (_m, context, options) => ({ context, options }),
			releaseSideSession: sid => {
				releasedSessionIds.push(sid);
			},
		};
		return { handoff: new SessionHandoff(host), sessionId, releasedSessionIds };
	}

	function okStream(capturedSessionIds: Array<string | undefined>): StreamFn {
		return (requestModel, _context, options) => {
			capturedSessionIds.push(options?.sessionId);
			const stream = new AssistantMessageEventStream();
			const message = assistantMessage(requestModel, HANDOFF_TEXT);
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
			return stream;
		};
	}

	it("resumes an opted-in idle conversation without forcing an output cap or allowing tools", async () => {
		const capturedSessionIds: Array<string | undefined> = [];
		const stream = vi.fn(okStream(capturedSessionIds));
		const { handoff, sessionId, releasedSessionIds } = createHandoff(liveModel, stream);
		const doc = await handoff.generateDocument(undefined, {
			model: liveModel,
			signal: new AbortController().signal,
			autoTriggered: true,
		});

		expect(doc).toBe(HANDOFF_TEXT);
		expect(capturedSessionIds).toEqual([sessionId]);
		const options = stream.mock.calls[0]![2];
		expect(options?.toolChoice).toBe("none");
		expect(options?.maxTokens).toBeUndefined();
		expect(releasedSessionIds).toEqual([]);
	});

	it.each([
		["no live-handoff opt-in", isolatedModel, {}],
		["a speculative run", liveModel, { speculative: true }],
		[
			"a different transcript of the same length",
			liveModel,
			{ messages: [userMessage("other branch"), assistantMessage(liveModel, "different reply")] },
		],
	] as const)("uses and releases an isolated session for %s", async (_case, model, overrides) => {
		const capturedSessionIds: Array<string | undefined> = [];
		const { handoff, sessionId, releasedSessionIds } = createHandoff(model, okStream(capturedSessionIds));
		await handoff.generateDocument(undefined, {
			model,
			signal: new AbortController().signal,
			autoTriggered: true,
			...overrides,
		});

		expect(capturedSessionIds).toEqual([expect.stringMatching(new RegExp(`^${sessionId}:side:`))]);
		expect(capturedSessionIds).toEqual(releasedSessionIds);
	});

	it("reuses the live sessionId without releasing it for non-speculative antigravity-acp handoff on the active model", async () => {
		const capturedSessionIds: Array<string | undefined> = [];
		const { handoff, sessionId, releasedSessionIds } = createHandoff(acpModel, okStream(capturedSessionIds));

		const doc = await handoff.generateDocument(undefined, {
			model: acpModel,
			signal: new AbortController().signal,
		});

		expect(doc).toBe(HANDOFF_TEXT);
		expect(capturedSessionIds).toEqual([sessionId]);
		expect(releasedSessionIds).toEqual([]);
	});

	it("does not release the live sessionId when a live-reused antigravity-acp handoff fails", async () => {
		const capturedSessionIds: Array<string | undefined> = [];
		const failingStream: StreamFn = (requestModel, _context, options) => {
			capturedSessionIds.push(options?.sessionId);
			const stream = new AssistantMessageEventStream();
			const error = assistantMessage(requestModel, "", { stopReason: "error", errorMessage: "boom" });
			queueMicrotask(() => stream.push({ type: "error", reason: "error", error }));
			return stream;
		};
		const { handoff, sessionId, releasedSessionIds } = createHandoff(acpModel, failingStream);

		await expect(
			handoff.generateDocument(undefined, {
				model: acpModel,
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("boom");
		expect(capturedSessionIds).toEqual([sessionId]);
		expect(releasedSessionIds).toEqual([]);
	});

	it("isolates explicit-snapshot, speculative, different-model, and non-ACP handoffs onto :side: and releases them", async () => {
		const capturedSessionIds: Array<string | undefined> = [];
		const { handoff, sessionId, releasedSessionIds } = createHandoff(acpModel, okStream(capturedSessionIds));
		const signal = new AbortController().signal;

		await handoff.generateDocument(undefined, {
			model: acpModel,
			signal,
			messages: [userMessage("snapshot")],
		});
		await handoff.generateDocument(undefined, {
			model: acpModel,
			signal,
			speculative: true,
		});
		await handoff.generateDocument(undefined, {
			model: altAcpModel,
			signal,
		});
		await handoff.generateDocument(undefined, {
			model: anthropicModel,
			signal,
		});

		expect(capturedSessionIds).toHaveLength(4);
		for (const sid of capturedSessionIds) {
			expect(sid).toMatch(new RegExp(`^${sessionId}:side:`));
		}
		expect(releasedSessionIds).toEqual(capturedSessionIds as string[]);
	});
});
