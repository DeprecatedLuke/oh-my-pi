import { afterEach, describe, expect, it, vi } from "bun:test";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { createCodexTestToken } from "./helpers/tai5";
import { type GatewayOptions, readSse, startGateway, type UpstreamCall } from "./helpers/tai7";

const ROUTE = "/v1/pi/codex/compact";
const TRIGGER = { type: "compaction_trigger" };
const USER_ITEM = { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] };
const COMPACTION_ITEM = { type: "compaction", id: "cmp_1", encrypted_content: "opaque" };
const V2 = { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true } as const;

function codexModel(id: string, spec: Partial<ModelSpec<"openai-codex-responses">> = {}): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.test/backend-api",
		reasoning: true,
		preferWebsockets: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_000,
		remoteCompaction: V2,
		...spec,
	});
}

const sse = (events: object[]): Response =>
	new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

const COMPACTED = [
	{ type: "response.created", response: { id: "resp_1" } },
	{ type: "response.output_item.done", output_index: 0, item: COMPACTION_ITEM },
	{
		type: "response.completed",
		response: {
			id: "resp_1",
			status: "completed",
			usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 },
		},
	},
];

const request = (modelId: string, extra: object = {}, body: object = {}) => ({
	modelId,
	body: { model: modelId, input: [USER_ITEM, TRIGGER], ...body },
	...extra,
});

/** A gateway serving `models`, resolving ids the way `serve` does for a scoped client. */
const boot = (models: Model<Api>[], options: GatewayOptions = {}) =>
	startGateway({
		keys: { "openai-codex": createCodexTestToken("acct-gateway") },
		models,
		listModels: () => models,
		upstream: () => sse(COMPACTED),
		...options,
	});

const wireBody = (call: UpstreamCall | undefined) => call?.json as Record<string, unknown>;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("POST /v1/pi/codex/compact", () => {
	it("relays the provider's events verbatim and books their usage once", async () => {
		await using gw = await boot([codexModel("gpt-served")]);
		const observe = vi.spyOn(gw.storage.usage, "observe").mockImplementation(() => {});

		const response = await gw.post(ROUTE, request("openai-codex/gpt-served", { sessionId: "s-1" }), {
			"x-omp-app": "robomp",
		});

		expect(response.status).toBe(200);
		const frames = await readSse(response.body!);
		expect(frames.map(frame => (frame.raw === "[DONE]" ? "[DONE]" : frame.data))).toEqual([...COMPACTED, "[DONE]"]);
		expect(gw.calls.map(call => call.url)).toEqual(["https://chatgpt.test/backend-api/codex/responses"]);
		expect(wireBody(gw.calls[0]).input).toEqual([USER_ITEM, TRIGGER]);
		expect(observe.mock.calls.map(([entry]) => entry)).toMatchObject([
			{ provider: "openai-codex", model: "gpt-served", usage: { input: 90, output: 10 }, client: { app: "robomp" } },
		]);
	});

	it("keeps model, billing, identity and routing the gateway's own", async () => {
		await using gw = await boot([codexModel("gpt-served"), codexModel("gpt-other")]);

		const response = await gw.post(
			ROUTE,
			request(
				"openai-codex/gpt-served",
				{ headers: { originator: "caller" }, endpoint: "https://caller.test", apiKey: "caller-key" },
				{
					model: "gpt-other",
					store: true,
					service_tier: "ultrafast",
					access_programs: { cyber: "caller" },
					client_metadata: { caller: "marker" },
				},
			),
			{ "chatgpt-account-id": "acct-caller", originator: "caller", "openai-organization": "caller-org" },
		);
		await response.text();

		const [call] = gw.calls;
		expect(new URL(call.url).host).toBe("chatgpt.test");
		expect(call.auth).toBe(`Bearer ${createCodexTestToken("acct-gateway")}`);
		expect(call.headers.get("chatgpt-account-id")).toBe("acct-gateway");
		expect(JSON.stringify([...call.headers])).not.toContain("caller");
		const body = wireBody(call);
		expect(body).toMatchObject({ model: "gpt-served", store: false });
		expect(body).not.toHaveProperty("service_tier");
		expect(body).not.toHaveProperty("access_programs");
		expect(JSON.stringify(body)).not.toContain("caller");
	});

	it("refuses a scoped client's model outside its scope before any credential or upstream use", async () => {
		const token = "scoped-client-bearer";
		const models = [codexModel("gpt-granted"), codexModel("gpt-refused")];
		await using gw = await boot(models, {
			clients: [{ name: "ci", tokenSha256: hashAuthGatewayToken(token), models: ["openai-codex/gpt-granted"] }],
		});
		const lookup = vi.spyOn(gw.storage.keys, "getWithCredential");
		const auth = { Authorization: `Bearer ${token}` };

		const refused = await gw.post(ROUTE, request("openai-codex/gpt-refused"), auth);
		expect(refused.status).toBe(404);
		expect(lookup).not.toHaveBeenCalled();
		expect(gw.calls).toHaveLength(0);

		// Naming the refused model inside the body does not reach it either.
		const granted = await gw.post(ROUTE, request("openai-codex/gpt-granted", {}, { model: "gpt-refused" }), auth);
		expect(granted.status).toBe(200);
		await granted.text();
		expect(gw.calls.map(call => wireBody(call).model)).toEqual(["gpt-granted"]);
	});

	it("answers an upstream rejection with its status and message", async () => {
		await using gw = await boot([codexModel("gpt-served")], {
			upstream: () =>
				Response.json(
					{ error: { message: "tool schema rejected", type: "invalid_request_error" } },
					{ status: 400 },
				),
		});

		const response = await gw.post(ROUTE, request("openai-codex/gpt-served"));

		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: { message: string } };
		expect(body.error.message).toContain("tool schema rejected");
	});

	it("ends a stream that breaks midway with an error event carrying a status", async () => {
		await using gw = await boot([codexModel("gpt-served")], {
			upstream: () => {
				let pulls = 0;
				return new Response(
					new ReadableStream({
						pull(controller) {
							if (pulls++ > 0) return controller.error(new Error("upstream connection lost"));
							const added = {
								type: "response.output_item.added",
								output_index: 0,
								item: { type: "compaction" },
							};
							controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(added)}\n\n`));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});

		const response = await gw.post(ROUTE, request("openai-codex/gpt-served"));

		expect(response.status).toBe(200);
		const frames = await readSse(response.body!);
		expect(frames.at(-2)?.data).toMatchObject({ type: "error", status: expect.any(Number) });
		expect(frames.at(-1)?.raw).toBe("[DONE]");
	});

	it("aborts the provider request when the client goes away", async () => {
		const upstreamAborted = Promise.withResolvers<void>();
		const upstreamCalled = Promise.withResolvers<void>();
		await using gw = await boot([codexModel("gpt-served")], {
			upstream: call => {
				const signal = call.init?.signal;
				const answer = Promise.withResolvers<Response>();
				signal?.addEventListener("abort", () => {
					upstreamAborted.resolve();
					answer.reject(signal.reason);
				});
				upstreamCalled.resolve();
				return answer.promise;
			},
		});
		const caller = new AbortController();
		const pending = fetch(`${gw.url}${ROUTE}`, {
			method: "POST",
			headers: { Authorization: "Bearer gw-token", "Content-Type": "application/json" },
			body: JSON.stringify(request("openai-codex/gpt-served")),
			signal: caller.signal,
		});

		await upstreamCalled.promise;
		caller.abort();

		await expect(pending).rejects.toThrow();
		await upstreamAborted.promise;
	});

	it.each([
		{ name: "a body without a trailing compaction_trigger", body: { input: [TRIGGER, USER_ITEM] } },
		{ name: "a body without input", body: { input: undefined } },
	])("rejects $name", async ({ body }) => {
		await using gw = await boot([codexModel("gpt-served")]);
		expect((await gw.post(ROUTE, request("openai-codex/gpt-served", {}, body))).status).toBe(400);
		expect(gw.calls).toHaveLength(0);
	});

	it("marks in the roster exactly the models it serves", async () => {
		const models = [
			codexModel("gpt-served"),
			codexModel("gpt-disabled", { remoteCompaction: { ...V2, enabled: false } }),
			codexModel("gpt-no-v2", { remoteCompaction: { ...V2, v2StreamingEnabled: false } }),
			codexModel("gpt-own-endpoint", { remoteCompaction: { ...V2, v2Endpoint: "https://compact.test/v2" } }),
			buildModel({
				...codexModel("gpt-responses"),
				api: "openai-responses",
				provider: "openai",
				compat: undefined,
				remoteCompaction: { enabled: true, v2StreamingEnabled: true },
			} as ModelSpec<Api>),
		];
		await using gw = await boot(models, { keys: { "openai-codex": createCodexTestToken(), openai: "key" } });

		const { models: rows } = (await (await gw.get("/v1/pi/models")).json()) as {
			models: Array<Record<string, unknown>>;
		};

		expect(rows.filter(row => row.gatewayCodexCompaction === true).map(row => row.id)).toEqual(["gpt-served"]);
		for (const row of rows) expect(row).not.toHaveProperty("remoteCompaction");
		for (const model of models) {
			const response = await gw.post(ROUTE, request(`${model.provider}/${model.id}`));
			await response.text();
			expect([model.id, response.status]).toEqual([model.id, model.id === "gpt-served" ? 200 : 400]);
		}
		expect(gw.calls).toHaveLength(1);
	});
});

describe("Codex compaction credentials", () => {
	const account = (id: string) => ({
		type: "oauth" as const,
		access: createCodexTestToken(id),
		refresh: `refresh-${id}`,
		expires: Date.now() + 60 * 60_000,
		accountId: id,
		email: `${id}@example.com`,
	});

	async function twoAccounts(): Promise<AuthStorage> {
		const storage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
		await storage.credentials.set("openai-codex", [account("acct-a"), account("acct-b")]);
		return storage;
	}

	it("compacts on the account the session's turns use", async () => {
		const storage = await twoAccounts();
		await using gw = await boot([codexModel("gpt-served")], { keys: {}, storage });

		for (const { accountId, credentialId } of storage.oauth.accounts("openai-codex")) {
			const sessionId = `session-${accountId}`;
			expect(storage.sessions.pin("openai-codex", sessionId, credentialId)).toBe(true);
			const turn = await gw.post("/v1/pi/stream", {
				modelId: "openai-codex/gpt-served",
				context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				options: { sessionId },
			});
			await turn.text();
			await (await gw.post(ROUTE, request("openai-codex/gpt-served", { sessionId }))).text();
			const bearer = `Bearer ${createCodexTestToken(accountId)}`;
			expect(gw.calls.splice(0).map(call => call.auth)).toEqual([bearer, bearer]);
		}
	});

	const LIMIT = { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 3600 };
	it.each([
		{
			name: "HTTP 429",
			limited: () => Response.json({ error: LIMIT }, { status: 429, headers: { "retry-after": "3600" } }),
		},
		{
			name: "a failure event after the preamble",
			limited: () => sse([COMPACTED[0], { type: "error", status: 429, error: LIMIT }]),
		},
	])("moves to a sibling account when the first is out of quota ($name)", async ({ limited }) => {
		let first: string | null | undefined;
		await using gw = await boot([codexModel("gpt-served")], {
			keys: {},
			storage: await twoAccounts(),
			upstream: call => {
				first ??= call.auth;
				return call.auth === first ? limited() : sse(COMPACTED);
			},
		});

		const response = await gw.post(ROUTE, request("openai-codex/gpt-served", { sessionId: "s-1" }));

		expect(response.status).toBe(200);
		const frames = await readSse(response.body!);
		expect(frames.map(frame => frame.data.type)).toEqual([...COMPACTED.map(event => event.type), undefined]);
		expect(new Set(gw.calls.map(call => call.auth)).size).toBe(2);
	});
});
