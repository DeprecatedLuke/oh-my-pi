import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, ProviderRetry, RawSseEvent } from "@oh-my-pi/pi-ai";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { RequestMonitor } from "../../src/session/request-trace";

const T = 1_800_000_000_000;
const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

function reply(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: T,
	};
}

const frame = (event: string | null, data = "{}"): RawSseEvent => ({ event, data, raw: [] });
const keepAlive: RawSseEvent = { event: null, data: "", raw: [": keep-alive"], comment: "keep-alive" };

/** A monitor with one live request begun at `T`, and its instrumented hooks. */
function begin(forward: { onSseEvent?: () => void; onProviderRetry?: () => void } = {}) {
	setSystemTime(new Date(T));
	const monitor = new RequestMonitor();
	const trace = monitor.begin(model);
	const hooks = trace.instrument(forward);
	const at = (ms: number) => setSystemTime(new Date(T + ms));
	return { monitor, trace, hooks, at };
}

afterEach(() => {
	setSystemTime();
	vi.restoreAllMocks();
});

describe("RequestMonitor.finish", () => {
	it("records the provider's retries and a minute-long silence on the reply, forwarding every hook", () => {
		const onSseEvent = vi.fn();
		const onProviderRetry = vi.fn();
		const { monitor, hooks, at } = begin({ onSseEvent, onProviderRetry });
		const retry: ProviderRetry = { at: T + 2_000, attempt: 1, maxAttempts: 11, status: 529, delayMs: 1_000 };
		at(1_000);
		hooks.onSseEvent?.(frame("message_start"));
		at(2_000);
		hooks.onProviderRetry?.(retry);
		at(3_000);
		hooks.onSseEvent?.(frame("content_block_delta"));
		at(70_000);
		hooks.onSseEvent?.(frame("content_block_delta"));
		at(71_000);
		const message = reply();
		monitor.finish(message);

		expect(message.providerRetries).toEqual([retry]);
		expect(message.longestSilenceMs).toBe(67_000);
		expect(onSseEvent).toHaveBeenCalledTimes(3);
		expect(onProviderRetry).toHaveBeenCalledWith(retry, undefined);
	});

	it("does not count keepalive pings as data: a silence padded with pings is still recorded", () => {
		const { monitor, trace, hooks, at } = begin();
		at(1_000);
		hooks.onSseEvent?.(frame("message_start"));
		at(31_000);
		hooks.onSseEvent?.(frame("ping"));
		at(61_000);
		hooks.onSseEvent?.(keepAlive);
		at(66_000);
		hooks.onSseEvent?.(frame("content_block_delta"));
		const message = reply();
		monitor.finish(message);

		expect(trace.pings).toBe(2);
		expect(trace.frames).toBe(2);
		expect(message.longestSilenceMs).toBe(65_000);
	});

	it("leaves a healthy reply untouched, and a reply no request produced finds nothing to record", () => {
		const { monitor, hooks, at } = begin();
		at(1_000);
		hooks.onSseEvent?.(frame("message_start"));
		at(5_000);
		hooks.onSseEvent?.(frame("message_stop"));
		const healthy = reply();
		monitor.finish(healthy);
		const gateStop = reply();
		monitor.finish(gateStop);

		expect(healthy).toEqual(reply());
		expect(gateStop).toEqual(reply());
		expect(monitor.live).toBeUndefined();
	});

	it("counts the silence a stalled stream ended on", () => {
		const { monitor, hooks, at } = begin();
		at(1_000);
		hooks.onSseEvent?.(frame("message_start"));
		at(91_000);
		const message = reply();
		monitor.finish(message);

		expect(message.longestSilenceMs).toBe(90_000);
	});

	it("counts a stream that answered and then sent nothing from its headers, but not a slow first event", () => {
		const hung = begin();
		hung.at(1_000);
		void hung.hooks.onResponse?.({ status: 200, headers: {} });
		hung.at(601_000);
		const stalled = reply();
		hung.monitor.finish(stalled);
		expect(stalled.longestSilenceMs).toBe(600_000);

		const slow = begin();
		slow.at(1_000);
		void slow.hooks.onResponse?.({ status: 200, headers: {} });
		slow.at(70_000);
		slow.hooks.onSseEvent?.(frame("message_start"));
		slow.at(72_000);
		const answered = reply();
		slow.monitor.finish(answered);
		expect(answered.longestSilenceMs).toBeUndefined();
	});
});

describe("RequestTrace over the pi-native gateway transport", () => {
	const encoder = new TextEncoder();
	const wire = (event: AssistantMessageEvent) => `data: ${JSON.stringify(event)}\n\n`;

	/**
	 * Streams a pi-native reply whose frames arrive at the given offsets from `T`
	 * (a `keepalive` entry is the gateway's `: keepalive` comment) and settles it on the monitor.
	 */
	async function streamAt(schedule: Array<{ atMs: number; keepalive?: true }>) {
		const { monitor, trace, hooks, at } = begin();
		let body!: ReadableStreamDefaultController<Uint8Array>;
		const response = new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					body = controller;
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
		const stream = streamPiNative(
			{ ...model, baseUrl: "http://gateway.test", transport: "pi-native" },
			{ messages: [] },
			{
				...hooks,
				apiKey: "gw-bearer",
				fetch: async () => response,
			},
		);
		const events = stream[Symbol.asyncIterator]();
		const partial = reply();
		for (const step of schedule) {
			at(step.atMs);
			if (step.keepalive) {
				body.enqueue(encoder.encode(": keepalive\n\n"));
				continue;
			}
			body.enqueue(encoder.encode(wire({ type: "thinking_delta", contentIndex: 0, delta: "…", partial })));
			await events.next();
		}
		const last = schedule[schedule.length - 1].atMs;
		at(last + 1_000);
		body.enqueue(encoder.encode(`${wire({ type: "done", reason: "stop", message: partial })}data: [DONE]\n\n`));
		body.close();
		const message = await stream.result();
		monitor.finish(message);
		return { trace, message };
	}

	it("records no silence for a long reply whose frames keep arriving", async () => {
		const { trace, message } = await streamAt(Array.from({ length: 12 }, (_, i) => ({ atMs: 1_000 + i * 15_000 })));

		expect(trace.frames).toBeGreaterThanOrEqual(13);
		expect(message.longestSilenceMs).toBeUndefined();
	});

	it("records a real gap between frames, counting gateway keepalives as pings", async () => {
		const { trace, message } = await streamAt([
			{ atMs: 1_000 },
			{ atMs: 16_000 },
			{ atMs: 31_000, keepalive: true },
			{ atMs: 46_000, keepalive: true },
			{ atMs: 96_000 },
			{ atMs: 97_000 },
		]);

		expect(trace.pings).toBe(2);
		expect(message.longestSilenceMs).toBe(80_000);
	});
});

describe("RequestMonitor.mirror", () => {
	it("follows a remote trace: begins on a new id, syncs its facts, and ends on its final state", () => {
		setSystemTime(new Date(T));
		const home = new RequestMonitor();
		const restart = vi.fn();
		const mirror = new RequestMonitor();
		const seen: number[] = [];
		mirror.subscribe(trace => seen.push(trace.id));

		const source = home.begin(model);
		source.instrument({}).onSseEvent?.(frame("message_start"));
		mirror.mirror(source.capture(), restart);

		expect(mirror.live?.id).toBe(source.id);
		expect(seen).toEqual([source.id]);
		expect(mirror.live?.frames).toBe(1);

		// A milestone on the home thread arrives as a synced fact.
		void source.instrument({}).onResponse?.({ status: 200, headers: {}, requestId: "req_1" });
		mirror.mirror(source.capture(), restart);
		expect(mirror.live?.response).toMatchObject({ status: 200, requestId: "req_1" });

		// Restart is forwarded home instead of failing a local attempt twice.
		expect(mirror.live?.restart()).toBe(true);
		expect(restart).toHaveBeenCalledTimes(1);
		expect(mirror.live?.restart()).toBe(false);

		// The final state ends the mirror but stays visible as the last request.
		home.finish(reply());
		mirror.mirror(source.capture(), restart);
		expect(mirror.live).toBeUndefined();
		expect(mirror.last?.id).toBe(source.id);
		expect(mirror.last?.endedAt).toBeDefined();
	});

	it("does not surface a trace that ended before it was observed", () => {
		setSystemTime(new Date(T));
		const home = new RequestMonitor();
		const source = home.begin(model);
		home.finish(reply());

		const mirror = new RequestMonitor();
		const seen: number[] = [];
		mirror.subscribe(trace => seen.push(trace.id));
		mirror.mirror(source.capture(), () => {});

		expect(mirror.live).toBeUndefined();
		expect(mirror.last?.endedAt).toBeDefined();
		expect(seen).toEqual([]);
	});
});

describe("RequestTrace", () => {
	it("resets the attempt's response when the provider retries, and counts the wait into the next attempt", () => {
		const { trace, hooks, at } = begin();
		at(1_000);
		void hooks.onResponse?.({
			status: 200,
			headers: { "Set-Cookie": "x", "Request-Id": "req_1" },
			requestId: "req_1",
		});
		expect(trace.response).toMatchObject({ status: 200, requestId: "req_1", headers: { "request-id": "req_1" } });
		expect(trace.response?.headers["set-cookie"]).toBeUndefined();

		at(2_000);
		hooks.onProviderRetry?.({ at: T + 2_000, attempt: 1, status: 529, delayMs: 8_000 });
		expect(trace.response).toBeUndefined();
		expect(trace.attemptStartedAt).toBe(T + 10_000);
	});

	it("restart fails the attempt once, through the stall signal, and not after the reply ended", () => {
		const { monitor, trace, hooks } = begin();
		expect(trace.restart()).toBe(true);
		expect(hooks.stallSignal?.aborted).toBe(true);
		expect(trace.restarting).toBe(true);
		expect(trace.restart()).toBe(false);

		monitor.finish(reply());
		expect(trace.restarting).toBe(false);
		const next = monitor.begin(model);
		monitor.finish(reply());
		expect(next.restart()).toBe(false);
	});
});
