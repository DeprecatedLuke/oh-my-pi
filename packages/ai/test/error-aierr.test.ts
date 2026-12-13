import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";

const { AuthFailed, ContextOverflow, EmptyResponse, PayloadRejected, ThinkingLoop, Timeout, Transient, UsageLimit } =
	AIError.Flag;
const codexError = (name: string, retryable?: boolean) =>
	Object.assign(new Error("Provider stream failed"), { name, retryable });

describe("AIError.classify", () => {
	it.each<[string, Error, AIError.Flag[]]>([
		["Anthropic timeout", new AIError.AnthropicConnectionTimeoutError(), [Timeout, Transient]],
		["Anthropic connection failure", new AIError.AnthropicConnectionError(new Error("ECONNRESET")), [Transient]],
		["5xx status", new AIError.ProviderHttpError("Service Unavailable", 503), [Transient]],
		[
			"overloaded provider code",
			new AIError.ProviderHttpError("Request failed", 200, { code: "overloaded_error" }),
			[Transient],
		],
		["401 status", new AIError.ProviderHttpError("Unauthorized", 401), [AuthFailed]],
		["403 status", new AIError.ProviderHttpError("Forbidden", 403), [AuthFailed]],
		["AWS credentials", new AIError.AwsCredentialsError("opaque provider setup failure", "resolution"), [AuthFailed]],
		[
			"quota code on 429",
			new AIError.ProviderHttpError("Payment Required", 429, { code: "usage_limit_reached" }),
			[UsageLimit],
		],
		["Codex transport", codexError("CodexWebSocketTransportError"), [Transient]],
		["retryable Codex stream", codexError("CodexProviderStreamError", true), [Transient]],
	])("classifies %s structurally", (_name, error, flags) => {
		const id = AIError.classify(error);
		for (const flag of flags) expect(AIError.is(id, flag)).toBe(true);
	});

	it.each([
		["Error Code no_capacity: The system is currently experiencing high demand", true],
		["Provider is at capacity", true],
		["Insufficient capacity during peak load", true],
		["Capacity exhausted", true],
		["This model has a 128k token capacity", false],
	] as const)("classifies statusless capacity message %j with retryable=%j", (message, retryable) => {
		const id = AIError.classify(new Error(message));
		expect(AIError.is(id, Transient)).toBe(retryable);
		expect(AIError.retriable(id)).toBe(retryable);
	});

	it.each([
		["incomplete-stream", true, false],
		["empty-body", true, false],
		["empty-output", true, true],
		["output", false, false],
	] as const)("classifies provider response kind %s", (kind, retryable, emptyOutput) => {
		const id = AIError.classify(
			new AIError.ProviderResponseError("Provider response failed", { provider: "google", kind }),
		);
		expect(AIError.retriable(id)).toBe(retryable);
		expect(AIError.is(id, Transient)).toBe(retryable);
		expect(AIError.is(id, EmptyResponse)).toBe(emptyOutput);
	});

	it.each([
		[400, "unexpected EOF", false],
		[503, "unexpected EOF", true],
		[429, "eof while parsing", true],
	] as const)("keeps HTTP wrapper status %d authoritative over truncation", (status, message, retryable) => {
		const error = new AIError.ProviderHttpError("Request failed", status, { cause: new Error(message) });
		const id = AIError.classify(error);
		expect(AIError.retriable(id)).toBe(retryable);
		expect(AIError.is(id, Transient)).toBe(retryable);
	});

	it("does not retry a fatal Codex stream error", () => {
		expect(AIError.is(AIError.classify(codexError("CodexProviderStreamError", false)), Transient)).toBe(false);
	});
});

describe("AIError.finalize", () => {
	it("exposes the classified error reason and timeout flags", async () => {
		const result = await AIError.finalize(new AIError.AnthropicConnectionTimeoutError(), {});
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.id, Timeout)).toBe(true);
		expect(AIError.is(result.id, Transient)).toBe(true);
	});

	it("reports aborted when the caller signal is aborted", async () => {
		const result = await AIError.finalize(new Error("cancelled"), { signal: AbortSignal.abort() });
		expect(result.stopReason).toBe("aborted");
	});

	it("surfaces the HTTP status from a ProviderHttpError", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError("Bad Gateway", 502), {});
		expect(result.status).toBe(502);
		expect(AIError.is(result.id, Transient)).toBe(true);
	});

	it("applies a captured terminal 4xx before classifying a truncation error", async () => {
		const result = await AIError.finalize(new Error("unexpected EOF"), { capturedErrorResponse: { status: 400 } });
		expect(result.status).toBe(400);
		expect(AIError.is(result.id, Transient)).toBe(false);
		expect(AIError.retriable(result.id)).toBe(false);
	});

	it("preserves nested token-overflow evidence through finalization", async () => {
		const cause = Object.assign(new Error("Error: maximum context length is 128000 tokens"), { status: 413 });
		const result = await AIError.finalize(new Error("Provider returned error", { cause }));
		expect(AIError.is(result.id, ContextOverflow)).toBe(true);
		expect(AIError.is(result.id, PayloadRejected)).toBe(false);
	});

	it("keeps an incomplete-stream error retryable after serialization and reclassification", async () => {
		const error = new AIError.ProviderResponseError("stream ended without a finish reason", {
			kind: "incomplete-stream",
		});
		const result = await AIError.finalize(error, {});
		expect(result.stopReason).toBe("error");
		expect(AIError.retriable(result.id)).toBe(true);
		expect(AIError.retriable(AIError.classifyMessage({ errorId: result.id, errorMessage: result.message }))).toBe(
			true,
		);
	});

	it("keeps a blank 429 a rotatable usage limit after describing it", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError("", 429), { provider: "anthropic" });
		expect(result.message).toBe("anthropic request failed: HTTP 429 (no body)");
		expect(AIError.is(result.id, UsageLimit)).toBe(true);
		expect(
			AIError.isAuthRetryableError({ errorId: result.id, errorStatus: result.status, errorMessage: result.message }),
		).toBe(true);
	});

	it("keeps a blank 402 a billing cap after describing it", async () => {
		const result = await AIError.finalize(new AIError.ProviderHttpError(" ", 402), { provider: "anthropic" });
		expect(result.message).toBe("anthropic request failed: HTTP 402 (no body)");
		expect(AIError.isBillingCapUsageLimit(result.status, result.message)).toBe(true);
	});

	it("describes a blank 429 that carries a retry hint as a throttle, keeping the hint", async () => {
		const error = new AIError.ProviderHttpError("", 429, { headers: new Headers({ "retry-after": "1" }) });
		const result = await AIError.finalize(error, { provider: "anthropic" });
		expect(result.message).toBe("anthropic request failed: HTTP 429 retry-after-ms=1000");
		expect(AIError.is(result.id, UsageLimit)).toBe(false);
		expect(AIError.is(result.id, Transient)).toBe(true);
	});

	it("keeps the captured response body of a null rejection", async () => {
		const result = await AIError.finalize(null, {
			provider: "anthropic",
			rawRequestDump: { provider: "anthropic", api: "anthropic-messages", model: "claude-sonnet-4-5" },
			capturedErrorResponse: { status: 403, bodyText: "Your organization has disabled this model" },
		});
		expect(result.message).toBe("Your organization has disabled this model");
		expect(result.status).toBe(403);
	});
});

it.each([
	["The provided URL does not appear to be valid. Ensure it is correctly formatted.", true],
	["Download multimodal file timed out", true],
	["unknown field 'temperaturee' in request body", false],
] as const)("retries only flaky Aliyun gateway 400s (%s)", (message, retryable) => {
	const body = `<400> InternalError.Algo.InvalidParameter: ${message}`;
	const errorMessage = retryable
		? `400 ${body}\n${body} (type=invalid_request_error param=invalid_parameter_error)`
		: `400 invalid_request_error: ${message}`;
	expect(AIError.is(AIError.classifyMessage({ errorStatus: 400, errorMessage }), Transient)).toBe(retryable);
});

it("composes flags independently and retries transient or usage-limited errors", () => {
	const id = AIError.create(ThinkingLoop, Transient);
	expect(AIError.is(id, ThinkingLoop)).toBe(true);
	expect(AIError.is(id, Transient)).toBe(true);
	expect(AIError.is(id, Timeout)).toBe(false);
	expect(AIError.retriable(AIError.create(Transient))).toBe(true);
	expect(AIError.retriable(AIError.create(UsageLimit))).toBe(true);
});

it.each<[string | Error, boolean]>([
	[new Error("JSON Parse error: Unterminated string"), true],
	[new Error("response truncated"), true],
	["JSON Parse error: Unterminated string", true],
	["Unexpected end of JSON input", true],
	["JSON.parse: unexpected end of data at line 1 column 8", true],
	["Unexpected EOF", true],
	["EOF while parsing", true],
	["truncated", false],
	["end of file", false],
	["Unexpected token in JSON", false],
])("matches transient parse diagnostics (%s)", (input, expected) => {
	expect(AIError.isTransientStreamParseError(input)).toBe(expected);
});

describe("AIError.isSignedContentRejection (#15377)", () => {
	const mismatch = "400 invalid_request_error: compaction_content_mismatch: unexpected EOF; quota exceeded";
	it.each([
		["an Anthropic compaction mismatch, whatever wording rides along", "anthropic-messages", 400, mismatch, true],
		[
			"modified latest-turn thinking",
			"anthropic-messages",
			400,
			"messages.1.content.5: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified",
			true,
		],
		["the same text on a 429", "anthropic-messages", 429, "compaction_content_mismatch", false],
		["the same text from another API", "openai-responses", 400, mismatch, false],
	] as const)("%s", (_name, api, errorStatus, errorMessage, expected) => {
		expect(AIError.isSignedContentRejection(api, { errorStatus, errorMessage })).toBe(expected);
	});

	it("separates content refusals from account-scoped denials", () => {
		const refusal = (errorMessage: string, stopDetails?: { type: string }) => ({
			stopReason: "error",
			stopDetails,
			errorMessage,
		});
		expect(AIError.isClassifierRefusal(refusal("", { type: "refusal" }))).toBe(true);
		expect(AIError.isClassifierRefusal(refusal("", { type: "sensitive" }))).toBe(true);
		// Codex cyber policy carries ContentBlocked alongside AccountPolicy.
		expect(
			AIError.isClassifierRefusal(
				refusal(
					"This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
				),
			),
		).toBe(true);
		// OpenAI content filters block content without an account scope.
		expect(AIError.isClassifierRefusal(refusal("incomplete: content_filter"))).toBe(true);
		// Account-scoped denials another credential can clear are not refusals.
		expect(
			AIError.isClassifierRefusal(refusal("OAuth authentication is currently not allowed for this organization.")),
		).toBe(false);
		// A Codex ChatGPT plan denial carries ContentBlocked too, but is not a
		// content refusal: only its own wording identifies `cyber_policy`.
		expect(
			AIError.isClassifierRefusal(
				refusal(
					"Codex error event: The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account. (code=model_not_found)",
				),
				AIError.create(AIError.Flag.AccountPolicy | AIError.Flag.ContentBlocked),
			),
		).toBe(false);
		expect(AIError.isClassifierRefusal({ stopReason: "stop", errorMessage: "content_filter" })).toBe(false);
	});

	it("lets a caller opt out of rotating a cyber_policy denial", () => {
		const cyberPolicy = new Error(
			"This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
		);
		expect(AIError.isCyberPolicyError(cyberPolicy)).toBe(true);
		expect(AIError.isAuthRetryableError(cyberPolicy)).toBe(true);
		expect(AIError.isAuthRetryableError(cyberPolicy, { cyberPolicyRotatesCredentials: false })).toBe(false);

		// Plan and entitlement denials keep rotating under the opt-out.
		const planDenial = new Error("OAuth authentication is currently not allowed for this organization.");
		expect(AIError.isCyberPolicyError(planDenial)).toBe(false);
		expect(AIError.isAuthRetryableError(planDenial, { cyberPolicyRotatesCredentials: false })).toBe(true);
	});
});
