import { afterEach, describe, expect, it, vi } from "bun:test";
import * as agentCore from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { IdleMaintenance, type IdleMaintenanceSession } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { completeSideRequest } from "@oh-my-pi/pi-coding-agent/session/side-request";

afterEach(() => {
	vi.restoreAllMocks();
});

const baseModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const acpModel: Model<Api> = {
	...baseModel,
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3-flash",
};

function makeReply(model: Model<Api>, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content:
			stopReason === "toolUse"
				? [{ type: "toolCall", id: "tc-1", name: "emit", arguments: {} }]
				: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

describe("completeSideRequest antigravity-acp isolation", () => {
	it.each<AssistantMessage["stopReason"]>(["stop", "toolUse"])(
		"overrides prepared sessionId/providerSessionState and releases the isolated ACP session on %s",
		async stopReason => {
			const released: string[] = [];
			const sharedState = new Map<string, ProviderSessionState>();
			const getApiKeySessions: Array<string | undefined> = [];
			const resolverSessions: Array<string | undefined> = [];
			const seenOptions: SimpleStreamOptions[] = [];

			vi.spyOn(agentCore, "instrumentedCompleteSimple").mockImplementation(async (model, _context, options) => {
				seenOptions.push(options ?? {});
				options?.providerSessionState?.set("antigravity-acp", {
					close: () => {
						released.push("close");
					},
					releaseSession: async id => {
						released.push(id);
					},
				});
				return makeReply(model, stopReason);
			});

			const settings = Settings.isolated({
				modelRoles: { widget: `${acpModel.provider}/${acpModel.id}` },
			});
			const modelRegistry = {
				getAvailable: () => [acpModel],
				getApiKey: async (_m: Model<Api>, sid?: string) => {
					getApiKeySessions.push(sid);
					return "test-key";
				},
				resolver: (_m: Model<Api>, sid?: string) => {
					resolverSessions.push(sid);
					return async () => "test-key";
				},
			} as never;

			const response = await completeSideRequest(
				{
					settings,
					modelRegistry,
					sessionId: () => "main-session",
					prepareStreamOptions: opts => ({
						...opts,
						sessionId: "main-session",
						providerSessionState: sharedState,
					}),
				},
				{
					role: "widget",
					systemPrompt: "sys",
					prompt: "hello",
					maxTokens: 64,
					oneshotKind: "job_widget",
				},
				new AbortController().signal,
			);

			expect(response?.stopReason).toBe(stopReason);
			expect(getApiKeySessions).toEqual(["main-session"]);
			expect(resolverSessions).toEqual(["main-session"]);
			expect(seenOptions).toHaveLength(1);
			expect(seenOptions[0]?.sessionId).toMatch(/^side:job_widget:/);
			expect(seenOptions[0]?.sessionId).not.toBe("main-session");
			expect(seenOptions[0]?.providerSessionState).toBeInstanceOf(Map);
			expect(seenOptions[0]?.providerSessionState).not.toBe(sharedState);
			expect(sharedState.size).toBe(0);
			expect(released).toEqual([seenOptions[0]!.sessionId!]);
		},
	);
});

describe("IdleMaintenance cross-fork cache gating", () => {
	it.each<[string, Model, boolean]>([
		["antigravity-acp", acpModel, false],
		["cache sharing disabled", { ...baseModel, sharesPromptCacheAcrossForks: false }, false],
		["cache sharing enabled", { ...baseModel, sharesPromptCacheAcrossForks: true }, true],
		["cache sharing unspecified", baseModel, true],
	])("gates automatic recap generation and journaling: %s", async (_case, model, shouldRecap) => {
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const assistant = makeReply(model);
		const runEphemeralTurn = vi.fn(async () => ({
			replyText: "Finished reviewing the patch.",
			assistantMessage: assistant,
			messages: [assistant],
		}));
		const recordRecap = vi.fn();
		const onRecap = vi.fn();

		const settings = Settings.isolated({
			"recap.enabled": true,
			"recap.idleSeconds": 1,
			"compaction.idleEnabled": false,
		});
		const session: IdleMaintenanceSession = {
			settings,
			sessionManager: {
				recordRecap,
				getSessionName: () => undefined,
			} as never,
			isStreaming: false,
			isRunActive: false,
			queuedMessageCount: 0,
			isCompacting: false,
			isSessionTransitioning: false,
			hasAdmittedSubmission: false,
			model,
			messages: [assistant],
			subscribe: listener => {
				listeners.push(listener);
				return () => {};
			},
			waitForRunEnd: async () => {},
			waitForAdmittedSubmissions: async () => {},
			getContextUsage: () => undefined,
			getGoalModeState: () => undefined,
			getTodoPhases: () => [],
			runIdleCompaction: async () => {},
			promptCacheEntry: undefined,
			isSpotlightCompactionAvailable: () => false,
			runEphemeralTurn,
		};

		vi.useFakeTimers();
		const maintenance = new IdleMaintenance(session, { onRecap });
		try {
			for (const listener of listeners) {
				listener({ type: "agent_end", messages: [assistant] });
			}
			// Flush microtasks so `#armWhenQuiet` finishes awaiting `waitForRunEnd` and arms the recap timer.
			await Promise.resolve();
			await Promise.resolve();
			vi.advanceTimersByTime(1500);
			await Promise.resolve();
			const recaps = shouldRecap ? [["Finished reviewing the patch."]] : [];
			expect(runEphemeralTurn).toHaveBeenCalledTimes(recaps.length);
			expect(recordRecap.mock.calls).toEqual(recaps);
			expect(onRecap.mock.calls).toEqual(recaps);
		} finally {
			maintenance.dispose();
			vi.useRealTimers();
		}
	});
});
