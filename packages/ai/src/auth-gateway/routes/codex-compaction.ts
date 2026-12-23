/**
 * Codex V2 compaction for pi-native clients: `POST /v1/pi/codex/compact`.
 *
 * A pi-native client builds the compaction body itself (its transcript, tools and trigger item) and the
 * gateway sends it through {@link openCodexCompactionEventStream}, under the account the conversation's
 * `/v1/pi/stream` turns use. Not a raw Codex proxy: only a request that ends in a `compaction_trigger` is
 * accepted, only {@link FORWARDED_BODY_FIELDS} reach the provider, and the wire model, endpoint, headers,
 * identity metadata and credential are the gateway's own.
 *
 *   body:    { modelId, body, sessionId?, compaction?, codexAccessPrograms?, preferWebsockets? }
 *   200 SSE: the Codex response events verbatim, ended by `data: [DONE]`, between `: keepalive` comments;
 *            a failure after the headers left is a final `{ type: "error", status, code, message }` event
 *   4xx/5xx: { error: { code, type, message } }
 */
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { type } from "@oh-my-pi/omptype";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { withAuth } from "../../auth-retry";
import * as AIError from "../../error";
import { classifyGatewayError } from "../../error/gateway";
import { createInitialAssistantMessage } from "../../providers/assistant-stream";
import {
	applyCodexResponsesLiteShape,
	resolveCodexResponsesLite,
} from "../../providers/openai-codex/request-transformer";
import { createOpenAICodexCompactionRequestContext } from "../../providers/openai-codex-compaction";
import {
	createCodexProviderStreamError,
	type OpenAICodexCompactionBody,
	openCodexCompactionEventStream,
	parseCodexResponseUsage,
} from "../../providers/openai-codex-responses";
import { populateResponsesUsageFromResponse } from "../../providers/openai-shared";
import { encodeSseEvents } from "../../providers/pi-native-server";
import type { Api, CodexCompactionContext, Model } from "../../types";
import { deterministicUuid } from "../../utils/deterministic-id";
import { withResolvedHeaders } from "../../utils/model-headers";
import { withTransportFetch } from "../../utils/transport-fetch";
import {
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	normalizeClientSessionKey,
	recordGatewayUsage,
	resolveGatewayAccount,
	resolveGatewayApiKey,
} from "../dispatch";
import { beginGatewayJsonRequest, codedErrorResponse, resolveClientIdentity, sseResponse } from "../http";
import type { AuthGatewaySessionStateStore } from "../session-state";
import { abortedResponse, gatewayFailureResponse, logGatewayRequest } from "./gateway-request";

const FORMAT = "pi-codex-compact";

/**
 * How long the status line waits for the upstream's first answer, so its rejection keeps its HTTP status.
 * After that the headers leave and keepalives hold the connection: a WebSocket compaction yields nothing
 * until it is finished, which can outlast every idle timer on the way.
 */
const STATUS_HOLD_MS = 15_000;

/** The body fields a caller decides: its transcript and how the model reads it. Billing, identity and routing are not here. */
const FORWARDED_BODY_FIELDS = [
	"instructions",
	"input",
	"tools",
	"tool_choice",
	"parallel_tool_calls",
	"reasoning",
	"text",
	"include",
	"prompt_cache_key",
	"stream_options",
] as const;

/** Events that say nothing about the outcome; a failure right after them can still move to another account. */
const PREAMBLE_EVENTS: Readonly<Record<string, true>> = {
	"codex.rate_limits": true,
	"codex.response.metadata": true,
	"response.metadata": true,
	"response.created": true,
	"response.queued": true,
	"response.in_progress": true,
};

type CodexEvent = Record<string, unknown>;

/** `POST /v1/pi/codex/compact` request body. */
export interface PiNativeCodexCompactionRequest {
	/** `provider/id` of a model the gateway's roster marks `gatewayCodexCompaction`. */
	modelId: string;
	/** Codex request body whose last `input` item is the `compaction_trigger`; its `prompt_cache_key` is the prompt-cache id. */
	body: OpenAICodexCompactionBody;
	/** The session id the conversation's turns send, so both use one account. */
	sessionId?: string;
	/** Lifecycle facts for the Codex turn metadata. */
	compaction?: CodexCompactionContext;
	/** `false` leaves out the account's cyber access program; ignored from a scoped client, as on chat routes. */
	codexAccessPrograms?: boolean;
	/** `false` keeps the gateway's provider request off WebSockets; ignored from a scoped client, as on chat routes. */
	preferWebsockets?: boolean;
}

const requestSchema = type({
	modelId: "string > 0",
	body: { input: "unknown[]", "prompt_cache_key?": "string" },
	"sessionId?": "string",
	"compaction?": {
		operationId: "string > 0",
		trigger: "'manual' | 'auto'",
		reason: "'user_requested' | 'context_limit' | 'model_downshift' | 'comp_hash_changed'",
		phase: "'standalone_turn' | 'pre_turn' | 'mid_turn'",
		strategy: "'memento' | 'prefix_compaction'",
	},
	"codexAccessPrograms?": "boolean",
	"preferWebsockets?": "boolean",
});

function parseRequest(raw: unknown): typeof requestSchema.infer {
	const parsed = requestSchema(raw);
	if (parsed instanceof type.errors) throw new AIError.ValidationError(parsed.summary);
	const trigger = parsed.body.input.at(-1);
	if (!isRecord(trigger) || trigger.type !== "compaction_trigger") {
		throw new AIError.ValidationError("body.input must end with a compaction_trigger item");
	}
	return parsed;
}

/**
 * Whether this route compacts for `model`: a Codex chat model the gateway itself calls on its normal
 * Responses endpoint. The roster marks exactly these models (`gatewayCodexCompaction`).
 */
export function servesCodexCompaction(model: Model<Api>): model is Model<"openai-codex-responses"> {
	const config = model.remoteCompaction;
	return (
		model.api === "openai-codex-responses" &&
		modelKind(model) === "chat" &&
		model.transport === undefined &&
		config?.v2StreamingEnabled === true &&
		config.enabled !== false &&
		(config.api === undefined || config.api === model.api) &&
		config.v2Endpoint === undefined &&
		config.streamingEndpoint === undefined
	);
}

/** The provider body: the caller's {@link FORWARDED_BODY_FIELDS} on the gateway's wire model, in the shape its turns take. */
function buildProviderBody(
	model: Model<"openai-codex-responses">,
	source: Readonly<Record<string, unknown>>,
	responsesLite: boolean,
): OpenAICodexCompactionBody {
	const body: OpenAICodexCompactionBody = {
		model: model.remoteCompaction?.model ?? model.requestModelId ?? model.id,
		store: false,
		stream: true,
	};
	for (const field of FORWARDED_BODY_FIELDS) {
		if (source[field] !== undefined) body[field] = source[field];
	}
	if (responsesLite) {
		applyCodexResponsesLiteShape(body);
		body.reasoning = { ...(isRecord(body.reasoning) ? body.reasoning : {}), context: "all_turns" };
	}
	return body;
}

/** The error a stream's failure event stands for, with the HTTP status the event carries. */
function failureEventError(event: CodexEvent): Error {
	const error = createCodexProviderStreamError(event);
	if (typeof event.status !== "number") return error;
	return new AIError.ProviderHttpError(error.message, event.status, { code: error.code, cause: error });
}

/** An open compaction stream, with the events already read from it to learn that it was accepted. */
interface OpenedCompaction {
	read: CodexEvent[];
	source: AsyncGenerator<CodexEvent>;
}

/**
 * Read past the preamble. A failure another credential may not share is thrown, for the caller's rotation;
 * any other event, a failure included, is left for the client to judge as it judges a direct stream.
 */
async function readPreamble(source: AsyncGenerator<CodexEvent>): Promise<OpenedCompaction> {
	const read: CodexEvent[] = [];
	while (true) {
		const next = await source.next();
		if (next.done) break;
		const event = next.value;
		read.push(event);
		if (event.type === "error" || event.type === "response.failed") {
			const error = failureEventError(event);
			if (AIError.isAuthRetryableError(error)) {
				await source.return(undefined);
				throw error;
			}
		}
		if (typeof event.type !== "string" || !PREAMBLE_EVENTS[event.type]) break;
	}
	return { read, source };
}

export async function handleCodexCompaction(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	sessionStates: AuthGatewaySessionStateStore,
): Promise<Response> {
	const begun = await beginGatewayJsonRequest(req, codedErrorResponse);
	if (begun instanceof Response) return begun;
	const { requestId, controller } = begun;
	const { signal } = controller;

	let parsed: typeof requestSchema.infer;
	try {
		parsed = parseRequest(begun.body);
	} catch (error) {
		return codedErrorResponse(400, "invalid_request_error", error instanceof Error ? error.message : String(error));
	}

	const model = bootOpts.resolveModel(parsed.modelId);
	if (!model) return codedErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	if (!servesCodexCompaction(model)) {
		return codedErrorResponse(
			400,
			"invalid_request_error",
			`Model ${model.provider}/${model.id} has no Codex compaction on this gateway`,
		);
	}
	const client = resolveClientIdentity(req.headers);
	const clientKey =
		normalizeClientSessionKey(parsed.sessionId) ?? normalizeClientSessionKey(parsed.body.prompt_cache_key);
	const sessionId = clientKey ?? deterministicUuid(`${FORMAT}\u0000${model.provider}/${model.id}`);

	const apiKey = await resolveGatewayApiKey(bootOpts, model, sessionId, signal, peer);
	if (signal.aborted) return abortedResponse();
	if ("status" in apiKey) return codedErrorResponse(apiKey.status, apiKey.type, apiKey.message);
	logGatewayRequest(bootOpts, {
		requestId,
		format: FORMAT,
		modelId: parsed.modelId,
		model,
		stream: true,
		peer,
		apiKey,
	});

	// The conversation's turns retain their Codex identity (thread, window, turn) here. Without a session
	// key there is no conversation to join.
	const lease =
		clientKey === undefined
			? undefined
			: sessionStates.acquire({
					clientKey,
					model,
					context: { messages: [] },
					account: resolveGatewayAccount(apiKey),
					client: bootOpts.client?.name,
				});
	// The stream outlives this function, and so do its claims on the session and the client's accounts.
	const clientHold = bootOpts.client?.retain();
	const settle = (): void => {
		lease?.release();
		clientHold?.();
	};

	const responsesLite = resolveCodexResponsesLite();
	const body = buildProviderBody(model, parsed.body, responsesLite);
	const open = async (): Promise<OpenedCompaction> => {
		const requestModel = await withResolvedHeaders(model, signal);
		const { fetch } = withTransportFetch(requestModel, { fetch: bootOpts.fetch });
		return withAuth(
			buildGatewayApiKeyResolver(bootOpts, model, sessionId, apiKey, signal, FORMAT, peer, resolved =>
				lease?.updateAccount(resolveGatewayAccount(resolved)),
			),
			async key =>
				readPreamble(
					await openCodexCompactionEventStream(requestModel, body, {
						apiKey: key,
						signal,
						fetch,
						sessionId: clientKey,
						providerSessionState: lease?.states,
						responsesLite,
						...(!bootOpts.client && {
							codexAccessPrograms: parsed.codexAccessPrograms,
							preferWebsockets: parsed.preferWebsockets,
						}),
						// Given `codexCompaction`, use a socket of its own: a turn of the same session may be running.
						isolateCompactionTransport: true,
						codexCompaction: createOpenAICodexCompactionRequestContext({
							context: parsed.compaction,
							implementation: "responses_compaction_v2",
						}),
					}),
				),
			{ signal },
		);
	};

	const opening = open();
	const hold = Promise.withResolvers<undefined>();
	const holdTimer = setTimeout(() => hold.resolve(undefined), STATUS_HOLD_MS);
	const rejected = await Promise.race([
		opening.then(
			() => undefined,
			(error: unknown) => ({ error }),
		),
		hold.promise,
	]);
	clearTimeout(holdTimer);
	if (rejected) {
		settle();
		return gatewayFailureResponse(rejected.error, signal, "compaction", FORMAT, peer);
	}
	if (signal.aborted) {
		void opening.then(({ source }) => source.return(undefined)).then(settle, settle);
		return abortedResponse();
	}

	const usageHolder = createInitialAssistantMessage(model.api, model.provider, model.id);
	const noteUsage = (event: CodexEvent): CodexEvent => {
		if (isRecord(event.response)) {
			populateResponsesUsageFromResponse(usageHolder, parseCodexResponseUsage(event.response.usage));
		}
		return event;
	};
	const relay = async function* (): AsyncGenerator<CodexEvent> {
		try {
			const { read, source } = await opening;
			try {
				for (const event of read) yield noteUsage(event);
				for await (const event of source) yield noteUsage(event);
			} finally {
				await source.return(undefined);
			}
		} finally {
			calculateCost(model, usageHolder.usage);
			recordGatewayUsage(bootOpts.storage, model, client, usageHolder.usage);
			settle();
		}
	};
	// `encodeSseEvents` starts reading as it is constructed, so `relay` always reaches its `finally`.
	return sseResponse(
		model,
		requestId,
		encodeSseEvents(relay(), {
			encodeFailure: error => {
				const classified = classifyGatewayError(error);
				logger.warn("auth-gateway compaction failed", { format: FORMAT, error: classified.message, peer });
				return { type: "error", status: classified.status, code: classified.type, message: classified.message };
			},
			control: {
				signal,
				onCancel: reason => {
					if (!signal.aborted) {
						controller.abort(reason instanceof Error ? reason : new Error("client closed request"));
					}
				},
			},
		}),
	);
}
