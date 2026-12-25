import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	createCompactionSummaryMessage,
	DEFAULT_COMPACTION_SETTINGS,
	defaultConvertToLlm,
	shouldUseProviderNativeCompaction,
	type SummaryOptions,
} from "@oh-my-pi/pi-agent-core/compaction";
import {
	buildCompactionV2RequestFromBody,
	getCompactionV2PreserveData,
	requestCompactionV2Streaming,
	shouldUseCompactionV2Streaming,
	shouldUseOpenAiRemoteCompaction,
} from "@oh-my-pi/pi-agent-core/compaction/openai";
import * as ai from "@oh-my-pi/pi-ai";
import { type AuthGatewayRouter, createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchPiNativeModels } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as snapcompact from "@oh-my-pi/snapcompact";

const GATEWAY = "http://gateway.test:4000";
const COMPACT_PATH = "/v1/pi/codex/compact";
const V2 = { enabled: true, api: "openai-codex-responses", v2StreamingEnabled: true } as const;
const COMPACTION_ITEM = { type: "compaction", encrypted_content: "opaque-history", extra: { nested: [1, "two"] } };
const ACCOUNT_TOKEN = `h.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } }),
).toString("base64url")}.s`;

type WireBody = Record<string, unknown> & { input: Array<Record<string, unknown>> };

function codexSpec(overrides: Partial<ModelSpec<Api>> = {}): ModelSpec<Api> {
	return {
		id: "gpt-gateway",
		name: "GPT Gateway",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.test/backend-api",
		reasoning: true,
		preferWebsockets: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
		remoteCompaction: V2,
		...overrides,
	};
}

function sse(events: object[]): Response {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

const usage = { input_tokens: 8, output_tokens: 2, total_tokens: 10 };

/** Answers a compaction request with one compaction item and any other request with a short reply. */
function codexUpstream(body: WireBody): Response {
	if (body.input.at(-1)?.type === "compaction_trigger") {
		return sse([
			{ type: "response.output_item.done", output_index: 0, item: COMPACTION_ITEM },
			{ type: "response.completed", response: { id: "resp-c", status: "completed", usage } },
		]);
	}
	const item = {
		type: "message",
		id: "msg-1",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "ok" }],
	};
	return sse([
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "resp-t", status: "completed", usage } },
	]);
}

interface Harness extends AsyncDisposable {
	/** The client's fetch: every request goes to the in-process gateway router. */
	fetch: FetchImpl;
	/** Paths the client requested from the gateway. */
	paths: string[];
	/** Bodies the gateway sent to the provider. */
	upstream: WireBody[];
	/** The client's model, built from the gateway's own roster. */
	discover(): Promise<Model<Api>>;
}

/** `rewriteRoster` stands in for a gateway of another version. */
async function gateway(
	served: Model<Api>,
	respond: (body: WireBody) => Response = codexUpstream,
	rewriteRoster: (row: Record<string, unknown>) => Record<string, unknown> = row => row,
): Promise<Harness> {
	const storage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
	storage.keys.setRuntime("openai-codex", ACCOUNT_TOKEN);
	storage.keys.setRuntime("openai", "sk-test");
	const upstream: WireBody[] = [];
	const router: AuthGatewayRouter = createAuthGatewayRouter({
		storage,
		resolveModel: id => (id === `${served.provider}/${served.id}` ? served : undefined),
		listModels: () => [served],
		fetch: async (_input, init) => {
			const body = JSON.parse(requestBodyText(init) ?? "{}") as WireBody;
			upstream.push(body);
			return respond(body);
		},
	});
	const paths: string[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		const path = new URL(request.url).pathname;
		paths.push(path);
		const response = await router.route(request, "test");
		if (path !== "/v1/pi/models") return response;
		const { models } = (await response.json()) as { models: Array<Record<string, unknown>> };
		return Response.json({ models: models.map(rewriteRoster) });
	};
	return {
		fetch,
		paths,
		upstream,
		discover: async () => {
			const rows = await fetchPiNativeModels({ providerId: served.provider, baseUrl: GATEWAY, fetch });
			const [row] = rows ?? [];
			if (!row) throw new Error("the gateway listed no model");
			paths.length = 0;
			// As the client merges it: bundled facts, `remoteCompaction` included, under the gateway's row.
			return buildModel({ remoteCompaction: served.remoteCompaction, ...row, transport: "pi-native" });
		},
		[Symbol.asyncDispose]: async () => {
			router.close();
			storage.close();
		},
	};
}

function preparation(): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [{ role: "user", content: "long history", timestamp: 1 }],
		turnPrefixMessages: [],
		recentMessages: [{ role: "user", content: "recent", timestamp: 2 }],
		isSplitTurn: false,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS },
	};
}

const runCompact = (model: Model<Api>, options: SummaryOptions, signal?: AbortSignal) =>
	compact(preparation(), model, "gateway-token", undefined, signal, options);

const compactionRequest = (model: Model<Api>) =>
	buildCompactionV2RequestFromBody(
		model,
		{ model: model.id, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] },
		{ retainedUserItems: [], retainedMessageBudget: 1_000 },
	);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Codex compaction behind a pi-native gateway", () => {
	test("compacts through the gateway and the next turn replays the compaction item unchanged", async () => {
		await using gw = await gateway(buildModel(codexSpec()));
		const model = await gw.discover();

		const result = await runCompact(model, { fetch: gw.fetch, sessionId: "session-1" });

		expect(gw.paths).toEqual([COMPACT_PATH]);
		expect(gw.upstream).toHaveLength(1);
		expect(JSON.stringify(gw.upstream[0].input)).toContain("long history");
		const stored = getCompactionV2PreserveData(result.preserveData);
		expect(stored?.provider).toBe("openai-codex");
		expect(stored?.replacementHistory.at(-1)).toEqual(COMPACTION_ITEM);

		const summary = createCompactionSummaryMessage(result.summary, result.tokensBefore, new Date(3).toISOString(), {
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai-codex",
				items: stored?.replacementHistory ?? [],
			},
		});
		const reply = await ai.completeSimple(
			model,
			{ messages: defaultConvertToLlm([summary, { role: "user", content: "next question", timestamp: 4 }]) },
			{ apiKey: "gateway-token", fetch: gw.fetch, sessionId: "session-1" },
		);

		expect(reply.stopReason).toBe("stop");
		expect(gw.paths).toEqual([COMPACT_PATH, "/v1/pi/stream"]);
		const replayed = gw.upstream[1].input;
		expect(replayed.filter(item => item.type === "compaction")).toEqual([COMPACTION_ITEM]);
		// The placeholder summary text must not go out next to the native history.
		expect(JSON.stringify(replayed)).not.toContain(JSON.stringify(result.summary).slice(1, -1));
		expect(JSON.stringify(replayed.at(-1))).toContain("next question");
	});

	test.each([
		{ name: "a Codex model of a gateway without the mark", spec: codexSpec() },
		{
			name: "an OpenAI model with V1 and V2 endpoints of its own",
			spec: codexSpec({
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://api.openai.test/v1",
				remoteCompaction: { enabled: true, v2StreamingEnabled: true, endpoint: "https://api.openai.test/compact" },
			}),
		},
	])("sends no native compaction request for $name", async ({ spec }) => {
		await using gw = await gateway(
			buildModel(spec),
			codexUpstream,
			({ gatewayCodexCompaction: _mark, ...row }) => row,
		);
		const model = await gw.discover();
		// The client still has its own idea of the direct endpoints; it must not count.
		expect(model.remoteCompaction).toBeDefined();

		expect(shouldUseCompactionV2Streaming(model)).toBe(false);
		expect(shouldUseOpenAiRemoteCompaction(model)).toBe(false);
		expect(shouldUseProviderNativeCompaction(model, { remoteEnabled: true })).toBe(false);

		await runCompact(model, { fetch: gw.fetch }).catch(() => undefined);
		expect(gw.paths.filter(path => path !== "/v1/pi/stream")).toEqual([]);
		expect(gw.upstream.some(body => JSON.stringify(body).includes("compaction_trigger"))).toBe(false);
	});

	test("a marked model compacts without local remoteCompaction facts, and `enabled: false` still opts out", async () => {
		await using gw = await gateway(buildModel(codexSpec()));
		const { remoteCompaction: _local, ...marked } = await gw.discover();

		expect(shouldUseCompactionV2Streaming(marked as Model<Api>)).toBe(true);
		expect(shouldUseCompactionV2Streaming({ ...marked, remoteCompaction: { enabled: false } } as Model<Api>)).toBe(
			false,
		);
	});

	test.each([
		{ status: 400, attempts: 1 },
		{ status: 503, attempts: 3 },
	])("an upstream $status reaches the client with its status after $attempts attempt(s)", async spec => {
		await using gw = await gateway(buildModel(codexSpec()), () =>
			Response.json(
				{ error: { message: "backend refused", type: "backend_error" } },
				// Past the provider client's own retry budget, so each client attempt is one upstream request.
				{ status: spec.status, headers: { "retry-after": "86400" } },
			),
		);
		const model = await gw.discover();

		const failure = await requestCompactionV2Streaming(model, "gateway-token", compactionRequest(model), undefined, {
			fetch: gw.fetch,
			retryWait: async () => {},
		}).catch((error: unknown) => error);

		expect(failure).toMatchObject({ status: spec.status, message: expect.stringContaining("backend refused") });
		expect(gw.paths).toEqual(Array(spec.attempts).fill(COMPACT_PATH));
	});

	test("a caller abort ends the compaction instead of retrying or falling back", async () => {
		const reached = Promise.withResolvers<void>();
		await using gw = await gateway(buildModel(codexSpec()), () => {
			reached.resolve();
			return new Response(new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } });
		});
		const model = await gw.discover();
		const caller = new AbortController();

		const pending = runCompact(model, { fetch: gw.fetch }, caller.signal);
		await reached.promise;
		caller.abort(new Error("user pressed escape"));

		await expect(pending).rejects.toThrow();
		expect(gw.paths).toEqual([COMPACT_PATH]);
	});
});
