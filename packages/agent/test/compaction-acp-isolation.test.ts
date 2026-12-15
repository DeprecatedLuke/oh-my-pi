import { afterEach, describe, expect, test, vi } from "bun:test";
import { compact, type SummaryOptions } from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { makePreparation, SPLIT_TURN, sonnet, textReply } from "./helpers/tagent2";

const LIVE_SESSION_ID = "live-session-123";

function acpModel(): Model {
	return {
		...sonnet(),
		api: "antigravity-acp",
		provider: "antigravity-cli",
	};
}

interface RecordedCall {
	sessionId: string | undefined;
	providerSessionState: Map<string, ProviderSessionState> | undefined;
}

describe("compaction antigravity-acp session isolation", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("split-turn compact() isolates sessionId and providerSessionState per concurrent call and disposes in finally", async () => {
		const liveReleased: string[] = [];
		let liveClosed = 0;
		const liveState: ProviderSessionState = {
			releaseSession(id) {
				liveReleased.push(id);
			},
			close() {
				liveClosed++;
			},
		};
		const callerState = new Map<string, ProviderSessionState>([["live-host", liveState]]);

		const calls: RecordedCall[] = [];
		const releasedSessions: string[] = [];
		let fallbackCloseCount = 0;

		// Barrier so both concurrent Promise.all requests (history + turn-prefix)
		// are provably in flight at the same time before either finishes.
		const bothInFlight = Promise.withResolvers<void>();
		let concurrentCount = 0;

		const completeImpl: SummaryOptions["completeImpl"] = async (_model, _ctx, requestOptions) => {
			const callIndex = calls.push({
				sessionId: requestOptions.sessionId,
				providerSessionState: requestOptions.providerSessionState,
			});

			const stateMap = requestOptions.providerSessionState;
			expect(stateMap).toBeDefined();
			expect(stateMap).not.toBe(callerState);
			expect(requestOptions.sessionId).toBeDefined();
			expect(requestOptions.sessionId).not.toBe(LIVE_SESSION_ID);

			// Populate both a releaseSession-capable state and a close-only fallback state.
			stateMap!.set("acp-host", {
				releaseSession(id) {
					releasedSessions.push(id);
				},
				close() {
					throw new Error("close() should not be called when releaseSession() is present");
				},
			});
			stateMap!.set("close-only-host", {
				close() {
					fallbackCloseCount++;
				},
			});

			if (callIndex <= 2) {
				concurrentCount++;
				if (concurrentCount === 2) bothInFlight.resolve();
				await bothInFlight.promise;
			}

			return textReply(`summary-${callIndex}`);
		};

		const result = await compact(makePreparation(SPLIT_TURN), acpModel(), "key", undefined, undefined, {
			oneshotRetry: false,
			sessionId: LIVE_SESSION_ID,
			providerSessionState: callerState,
			completeImpl,
		});

		expect(result.summary).toContain("summary-1");
		expect(result.summary).toContain("summary-2");
		expect(result.shortSummary).toBe("summary-3");

		// Three calls: history summary, turn-prefix summary (concurrent), short summary.
		expect(calls).toHaveLength(3);

		const sessionIds = calls.map(c => c.sessionId);
		expect(new Set(sessionIds).size).toBe(3);
		expect(sessionIds.some(id => id?.startsWith("compact:compaction_summary:"))).toBe(true);
		expect(sessionIds.some(id => id?.startsWith("compact:compaction_turn_prefix:"))).toBe(true);
		expect(sessionIds.some(id => id?.startsWith("compact:compaction_short_summary:"))).toBe(true);

		const maps = calls.map(c => c.providerSessionState);
		expect(new Set(maps).size).toBe(3);

		// Every isolated state was released/closed with its matching isolated sessionId.
		expect(releasedSessions.sort()).toEqual([...(sessionIds as string[])].sort());
		expect(fallbackCloseCount).toBe(3);

		// Caller's live state was never touched or closed.
		expect(callerState.size).toBe(1);
		expect(callerState.get("live-host")).toBe(liveState);
		expect(liveReleased).toEqual([]);
		expect(liveClosed).toBe(0);
	});

	test("disposes isolated ACP providerSessionState in finally when a concurrent call throws or fails", async () => {
		const liveReleased: string[] = [];
		const callerState = new Map<string, ProviderSessionState>([
			[
				"live-host",
				{
					releaseSession(id) {
						liveReleased.push(id);
					},
					close() {
						liveReleased.push("closed");
					},
				},
			],
		]);

		const releasedSessions: string[] = [];
		let closedCount = 0;
		const bothStarted = Promise.withResolvers<void>();
		let started = 0;

		const completeImpl: SummaryOptions["completeImpl"] = async (_model, _ctx, requestOptions) => {
			expect(requestOptions.providerSessionState).not.toBe(callerState);
			expect(requestOptions.sessionId).not.toBe(LIVE_SESSION_ID);

			requestOptions.providerSessionState!.set("acp-host", {
				releaseSession(id) {
					releasedSessions.push(id);
				},
				close() {
					closedCount++;
				},
			});
			requestOptions.providerSessionState!.set("fallback-host", {
				close() {
					closedCount++;
				},
			});

			started++;
			const callIndex = started;
			if (started === 2) bothStarted.resolve();
			await bothStarted.promise;

			if (callIndex === 1) {
				throw new Error("simulated transport failure");
			}
			return textReply("other-branch");
		};

		await expect(
			compact(makePreparation(SPLIT_TURN), acpModel(), "key", undefined, undefined, {
				oneshotRetry: false,
				sessionId: LIVE_SESSION_ID,
				providerSessionState: callerState,
				completeImpl,
			}),
		).rejects.toThrow("simulated transport failure");

		expect(releasedSessions).toHaveLength(2);
		expect(new Set(releasedSessions).size).toBe(2);
		expect(closedCount).toBe(2);
		expect(liveReleased).toEqual([]);
		expect(callerState.size).toBe(1);
	});

	test("isolates ACP session state on the default completeSimple path as well", async () => {
		const callerState = new Map<string, ProviderSessionState>();
		const seen: Array<{ sessionId: string | undefined; state: Map<string, ProviderSessionState> | undefined }> = [];
		const released: string[] = [];

		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _ctx, options?: SimpleStreamOptions) => {
			seen.push({ sessionId: options?.sessionId, state: options?.providerSessionState });
			options?.providerSessionState?.set("acp-host", {
				releaseSession(id) {
					released.push(id);
				},
				close() {},
			});
			return textReply("ok");
		});

		await compact(makePreparation(), acpModel(), "key", undefined, undefined, {
			oneshotRetry: false,
			sessionId: LIVE_SESSION_ID,
			providerSessionState: callerState,
		});

		expect(seen).toHaveLength(2);
		for (const call of seen) {
			expect(call.sessionId).not.toBe(LIVE_SESSION_ID);
			expect(call.state).toBeDefined();
			expect(call.state).not.toBe(callerState);
		}
		expect(released.sort()).toEqual(seen.map(c => c.sessionId as string).sort());
		expect(callerState.size).toBe(0);
	});

	test("preserves caller sessionId and providerSessionState for non-ACP models", async () => {
		const callerState = new Map<string, ProviderSessionState>();
		const seen: RecordedCall[] = [];

		const completeImpl: SummaryOptions["completeImpl"] = async (_model, _ctx, requestOptions) => {
			seen.push({
				sessionId: requestOptions.sessionId,
				providerSessionState: requestOptions.providerSessionState,
			});
			return textReply("summary");
		};

		await compact(makePreparation(SPLIT_TURN), sonnet(), "key", undefined, undefined, {
			oneshotRetry: false,
			sessionId: LIVE_SESSION_ID,
			providerSessionState: callerState,
			completeImpl,
		});

		expect(seen).toHaveLength(3);
		for (const call of seen) {
			expect(call.sessionId).toBe(LIVE_SESSION_ID);
			expect(call.providerSessionState).toBe(callerState);
		}
	});
});
