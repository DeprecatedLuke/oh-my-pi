/**
 * Client half of the pi-native auth-gateway protocol.
 *
 * Dispatches a {@link streamSimple}-shaped request to an `omp auth-gateway`
 * via `POST /v1/pi/stream`, reads the SSE event stream back, and pushes the
 * parsed events into a local {@link AssistantMessageEventStream} — the same
 * stream type every other provider client produces. Callers downstream of
 * `streamSimple` cannot tell whether the events came from a real provider
 * SDK or from a gateway hop; they consume `AssistantMessageEvent`s either
 * way.
 *
 * Activated when a {@link Model} has `transport: "pi-native"` set; the
 * dispatch hook lives in `streamSimple()` (see `../stream.ts`). Used by
 * containerized omp deployments (such as robomp slots) that
 * route every LLM call through a credential-holding sidecar so the slot
 * itself stays credential-free.
 */
import * as os from "node:os";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { getAppName, getInstallId, readSseJson, type ServerSentEvent } from "@oh-my-pi/pi-utils";
import { WIRE_OPTION_KEYS } from "../auth-gateway/caller-options";
import type { PiNativeCodexCompactionRequest } from "../auth-gateway/routes/codex-compaction";
import * as AIError from "../error";
import { summarizeHtmlErrorBody } from "../error/html-body";
import type {
	Api,
	AssistantMessageEvent,
	AssistantMessageEventStream as AssistantMessageEventStreamType,
	Context,
	FetchImpl,
	Model,
	RawSseEvent,
	SimpleStreamOptions,
} from "../types";
import { createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	armPreResponseTimeout,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { notifyProviderResponse } from "../utils/provider-response";
import { appendRetryAfterHint } from "../utils/retry-after";
import { toolWireSchema } from "../utils/schema";
import { notifyRawSseEvent } from "../utils/sse-debug";
import { createInitialAssistantMessage } from "./assistant-stream";

const PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR = "pi-native stream stalled while waiting for the next event";
const PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR = "pi-native stream timed out while waiting for the first event";

function isPiNativeProgressEvent(event: unknown): boolean {
	if (typeof event !== "object" || event === null || !("type" in event)) return true;
	return event.type !== "start";
}

const WIRE_TYPE_PREFIX = '{"type":"';

/**
 * Report each gateway frame to `onSseEvent`, `: keepalive` comments included, so request
 * monitors see the stream move. The wire's `data:` frames carry no `event:` line; they are
 * named after the serialized event's leading `type` without parsing the (often large) payload.
 */
function piNativeSseObserver(
	onSseEvent: SimpleStreamOptions["onSseEvent"],
	model: Model<Api>,
	requestId: string | null,
): ((event: ServerSentEvent) => void) | undefined {
	if (!onSseEvent) return undefined;
	const observer = (event: RawSseEvent): void => onSseEvent(event, model);
	return event => {
		if (event.event === null && event.data.startsWith(WIRE_TYPE_PREFIX)) {
			const end = event.data.indexOf('"', WIRE_TYPE_PREFIX.length);
			if (end > 0) event.event = event.data.slice(WIRE_TYPE_PREFIX.length, end);
		}
		notifyRawSseEvent(observer, event, requestId);
	};
}

/**
 * The options the gateway accepts ({@link WIRE_OPTION_KEYS}); it drops every
 * other key, so sending server-tier values (callbacks, `providerOptions`, the
 * fallback-credit replay body) only inflates the request. `apiKey` is server
 * tier too: the client's is the gateway bearer, sent in `Authorization`.
 * `maxTokens` stays home for a model that cannot take an output cap: a strict
 * gateway answers 400 to it.
 */
function buildWireOptions(model: Model<Api>, options: SimpleStreamOptions | undefined): Record<string, unknown> {
	if (!options) return {};
	const wire: Record<string, unknown> = {};
	for (const k in options) {
		if (!WIRE_OPTION_KEYS.has(k)) continue;
		const v: unknown = Reflect.get(options, k);
		if (v !== undefined) wire[k] = v;
	}
	if (wire.maxTokens !== undefined && !supportsOutputTokenLimit(model)) delete wire.maxTokens;
	return wire;
}

/**
 * The gateway's `{ error: { type, message } }` body, or — for a failure of the gateway itself or of
 * the proxy in front of it — `auth-gateway <status>: <body>`. The body is read once: an ingress's
 * plain-text or HTML 503 page is not JSON. Retry-After rides along as the `retry-after-ms=` hint,
 * since only the message reaches the session's retry policy.
 */
async function decodeGatewayError(response: Response): Promise<AIError.AuthGatewayError> {
	const status = response.status;
	const text = await response.text().catch(() => "");
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	const err = typeof body === "object" && body !== null && "error" in body ? body.error : undefined;
	if (typeof err === "object" && err !== null) {
		const message = "message" in err && typeof err.message === "string" ? err.message : `auth-gateway ${status}`;
		const type = "type" in err && typeof err.type === "string" ? err.type : undefined;
		return new AIError.AuthGatewayError(
			appendRetryAfterHint(message, response.headers),
			status,
			response.headers,
			type,
		);
	}
	const detail =
		summarizeHtmlErrorBody(text, status, response.headers.get("content-type")) ??
		(text.trim() || response.statusText);
	return new AIError.AuthGatewayError(
		appendRetryAfterHint(`auth-gateway ${status}: ${detail}`, response.headers),
		status,
		response.headers,
	);
}

/**
 * Resolve the `/v1/pi/stream` endpoint URL from the model's `baseUrl`.
 * Trims a trailing slash so concatenation can't double-slash; throws when
 * the baseUrl is missing (transport=pi-native without a gateway target is
 * a configuration error, not a runtime recoverable one).
 */
function resolveStreamUrl(model: Model<Api>): string {
	if (!model.baseUrl) {
		throw new AIError.ConfigurationError(
			`pi-native transport requires \`baseUrl\` on model ${model.id} (set it on the provider config in models.yml)`,
		);
	}
	return `${model.baseUrl.replace(/\/+$/, "")}/v1/pi/stream`;
}

/**
 * The delta tunnel of the gateway a pi-native model streams through (`GET /v1/tunnel`), which carries
 * its `/v1/pi/stream` turns when the request asks for it; undefined without a `baseUrl`.
 */
export function piNativeTunnelUrl(model: Model<Api>): string | undefined {
	return model.baseUrl ? `${model.baseUrl.replace(/\/+$/, "")}/v1/tunnel` : undefined;
}

/**
 * The Codex V2 compaction route of the gateway a pi-native model streams through; undefined without a
 * `baseUrl`. Only a model its gateway marked `gatewayCodexCompaction` is served there.
 */
export function piNativeCodexCompactionUrl(model: Model<Api>): string | undefined {
	return model.baseUrl ? `${model.baseUrl.replace(/\/+$/, "")}/v1/pi/codex/compact` : undefined;
}

function buildHeaders(model: Model<Api>, apiKey: string | undefined): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "text/event-stream",
		// Usage-attribution identity: the gateway reports this request's token
		// burn to the broker under the ORIGINATING client, not the gateway host.
		// Attribution-only — the gateway never forwards x-omp-* upstream. Header
		// values must stay ISO-8859-1-safe, hence the hostname scrub.
		"x-omp-install-id": getInstallId(),
		"x-omp-hostname": os.hostname().replace(/[^\x20-\x7e]/g, "?"),
		"x-omp-app": getAppName(),
		...model.headers,
	};
	if (apiKey) {
		let authHeader = "Authorization";
		for (const name in model.headers) {
			if (name.toLowerCase() === "authorization") {
				authHeader = name;
				break;
			}
		}
		if (!headers[authHeader]) headers[authHeader] = `Bearer ${apiKey}`;
	}
	return headers;
}

/**
 * Ask a gateway to compact a Codex conversation and yield the provider's response events it relays.
 *
 * @throws {AIError.AuthGatewayError} with the gateway's status, before any event, when it refuses the
 * request or the provider rejects it at once. A later failure arrives as an `error` event with a `status`.
 */
export async function openPiNativeCodexCompactionStream(
	model: Model<Api>,
	request: Omit<PiNativeCodexCompactionRequest, "modelId">,
	options: { endpoint: string; apiKey: string; fetch: FetchImpl; signal?: AbortSignal },
): Promise<AsyncGenerator<Record<string, unknown>>> {
	const { signal } = options;
	// The caller's signal bounds the request; Bun's own fetch ceiling (a `RequestInit` extension) must not cut it first.
	const init: RequestInit & { timeout: false } = {
		method: "POST",
		headers: buildHeaders(model, options.apiKey),
		body: JSON.stringify({ modelId: `${model.provider}/${model.id}`, ...request }),
		signal,
		timeout: false,
	};
	const response = await options.fetch(options.endpoint, init);
	if (!response.ok) throw await decodeGatewayError(response);
	if (!response.body) {
		throw new AIError.AuthGatewayError("auth-gateway returned empty body", response.status, response.headers);
	}
	return readCompactionEvents(response.body, signal);
}

async function* readCompactionEvents(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<Record<string, unknown>> {
	yield* readSseJson<Record<string, unknown>>(body, signal);
	// The reader ends quietly on an abort; a cut stream must not pass for a finished one.
	signal?.throwIfAborted();
}

/**
 * Stream a turn through an `omp auth-gateway` over the pi-native protocol.
 *
 * The returned {@link AssistantMessageEventStream} receives each parsed
 * `AssistantMessageEvent` verbatim from the gateway; the terminal `done` /
 * `error` event resolves `.result()` automatically via the base class's
 * completion check. Non-streaming consumers just call `.result()` and pay
 * for SSE framing they don't use — that overhead is dominated by provider
 * latency, so we always stream rather than maintaining a parallel
 * non-streaming path.
 */
export function streamPiNative<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStreamType {
	const stream = new AssistantMessageEventStream();

	void (async () => {
		const callerSignal = options?.signal;
		const abortTracker = createAbortSourceTracker(callerSignal);
		// Abort propagation: cancel the response body when the caller's signal
		// fires. Mirror `streamProxy`'s shape — explicit listener + finally
		// cleanup — so we don't leak listeners on the long-running case.
		let response: Response | null = null;
		const onAbort = (): void => {
			const body = response?.body;
			if (body) body.cancel("Request aborted by caller").catch(() => {});
		};
		if (callerSignal) {
			if (callerSignal.aborted) {
				stream.fail(
					callerSignal.reason instanceof Error
						? callerSignal.reason
						: new Error(String(callerSignal.reason ?? "aborted")),
				);
				return;
			}
			callerSignal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			const url = resolveStreamUrl(model as Model<Api>);
			const fetchImpl = options?.fetch ?? globalThis.fetch;
			const headers = buildHeaders(
				model as Model<Api>,
				typeof options?.apiKey === "string" ? options.apiKey : undefined,
			);
			const body = JSON.stringify({
				modelId: `${model.provider}/${model.id}`,
				// ArkType and zod-facade schemas are functions, which JSON drops: send their JSON Schema.
				context: context.tools
					? { ...context, tools: context.tools.map(tool => ({ ...tool, parameters: toolWireSchema(tool) })) }
					: context,
				options: buildWireOptions(model as Model<Api>, options),
				stream: true,
			});

			const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
			const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
			// Bun's native fetch ceiling (~300 s of silence) is disabled so the
			// configurable first-event watchdog governs slow-prefill turns: a gateway
			// may legitimately hold headers while the upstream model thinks
			// (issue #17363). The pre-response guard bounds time-to-headers and stays
			// armed across the error-body read.
			const watchdog = armPreResponseTimeout(abortTracker.requestSignal, firstEventTimeoutMs);
			// `timeout` is a Bun fetch extension absent from the DOM `RequestInit`.
			const init: RequestInit & { timeout: false } = {
				method: "POST",
				headers,
				body,
				signal: watchdog.signal,
				timeout: false,
			};
			try {
				response = await fetchImpl(url, init);
				if (!response.ok) {
					stream.fail(await decodeGatewayError(response));
					return;
				}
			} finally {
				watchdog.clear();
			}
			// Callers can truthfully inspect the gateway HTTP response, but its
			// request body is opaque here; callbacks themselves never cross the wire.
			const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id");
			await notifyProviderResponse(options, response, model, requestId);
			if (!response.body) {
				stream.fail(
					new AIError.AuthGatewayError("auth-gateway returned empty body", response.status, response.headers),
				);
				return;
			}

			const source = readSseJson<PiNativeWireEvent>(
				response.body as ReadableStream<Uint8Array>,
				abortTracker.requestSignal,
				piNativeSseObserver(options?.onSseEvent, model as Model<Api>, requestId),
			);
			const watchedSource = iterateWithIdleTimeout(source, {
				idleTimeoutMs,
				firstItemTimeoutMs: firstEventTimeoutMs,
				errorMessage: PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR,
				firstItemErrorMessage: PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR,
				onIdle: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR)),
				onFirstItemTimeout: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR)),
				isProgressItem: isPiNativeProgressEvent,
			});
			let sawTerminal = false;
			for await (const frame of watchedSource) {
				const event = isGatewayFailureFrame(frame) ? gatewayFailureEvent(model as Model<Api>, frame) : frame;
				if (event.type === "done" || event.type === "error") sawTerminal = true;
				stream.push(event);
				// `stream.push` resolves `.result()` on `done`/`error`; subsequent
				// pushes are silently dropped by the base class. We still iterate
				// to drain any trailing bytes from the wire so the underlying TCP
				// stream closes cleanly.
			}

			if (!sawTerminal) {
				const aborted = abortTracker.wasCallerAbort();
				const partial = createInitialAssistantMessage(model.api, model.provider, model.id);
				if (aborted) {
					partial.stopReason = "aborted";
					partial.errorMessage = "stream closed without terminal event";
					stream.push({ type: "error", reason: "aborted", error: partial });
				} else {
					stream.fail(
						new AIError.ProviderResponseError(
							"pi-native stream read error: stream closed before a terminal response event",
							{
								provider: model.provider,
								kind: "incomplete-stream",
							},
						),
					);
					return;
				}
			}
			stream.end();
		} catch (err) {
			stream.fail(err);
		} finally {
			if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
		}
	})();

	return stream;
}

/**
 * `encodeStream`'s transport-failure envelope (`pi-native-server.ts`): an
 * `error` event carrying only `errorMessage`, because the gateway had no
 * `AssistantMessage` to attach when the upstream iterator threw.
 */
interface GatewayFailureFrame {
	type: "error";
	reason: "error";
	errorMessage?: string;
	error?: undefined;
}

/** Frames a gateway can put on the `/v1/pi/stream` wire. */
type PiNativeWireEvent = AssistantMessageEvent | GatewayFailureFrame;

function isGatewayFailureFrame(frame: PiNativeWireEvent): frame is GatewayFailureFrame {
	return frame.type === "error" && frame.error === undefined;
}

/** Canonical `error` event for a {@link GatewayFailureFrame}, attributed to the requested model. */
function gatewayFailureEvent(model: Model<Api>, frame: GatewayFailureFrame): AssistantMessageEvent {
	const error = createInitialAssistantMessage(model.api, model.provider, model.id);
	error.stopReason = "error";
	error.errorMessage = frame.errorMessage || "auth-gateway stream failed";
	return { type: "error", reason: "error", error };
}
