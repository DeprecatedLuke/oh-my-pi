/**
 * Contract: a provider that serializes whole messages (the auth gateway's pi-native transport)
 * gets no secret from the parts beside `content`; the session keeps its raw messages, and
 * unchanged tool-result details are not walked again on the next request.
 */
import { describe, expect, it } from "bun:test";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const SECRET = "raw-detail-value-7f31";

const redactor = () => new SecretObfuscator([{ type: "plain", content: SECRET }], "details-test-key-0123456789");

function toolResult(details: unknown, text = "ok"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "grep",
		content: [{ type: "text", text }],
		details,
		isError: false,
		timestamp: 1,
	};
}

const detailsOf = (context: Context, index = 0): unknown => (context.messages[index] as ToolResultMessage).details;

/** The request body the gateway receives for `context`. */
async function piNativeBody(context: Context): Promise<{ context: Context }> {
	let body = "";
	const model = buildModel({
		id: "claude-gateway",
		name: "Gateway",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "http://gateway.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 1024,
	}) as Model<"anthropic-messages">;
	await streamPiNative(model, context, {
		apiKey: "gateway-key",
		fetch: async (_url, init) => {
			body = String(init?.body);
			return new Response("{}", { status: 400 });
		},
	})
		.result()
		.catch(() => undefined);
	return JSON.parse(body);
}

describe("message parts beside the content", () => {
	it("sends the gateway redacted details with their structure, and leaves the session's message raw", async () => {
		const details = {
			diff: `-TOKEN=old\n+TOKEN=${SECRET}`,
			files: ["src/a.ts", `${SECRET}.txt`],
			fileMatches: [{ path: `${SECRET}.txt`, count: 2 }],
			totalLines: 12,
			truncated: true,
			meta: { source: { type: "path", value: `/tmp/${SECRET}/a.ts` }, truncation: { totalLines: 12 } },
		};
		const message = toolResult(details);
		const before = structuredClone(message);
		const secrets = redactor();
		const placeholder = secrets.obfuscate(SECRET);

		const body = await piNativeBody(obfuscateProviderContext(secrets, { messages: [message] }));

		expect(JSON.stringify(body)).not.toContain(SECRET);
		expect(detailsOf(body.context)).toEqual({
			diff: `-TOKEN=old\n+TOKEN=${placeholder}`,
			files: ["src/a.ts", `${placeholder}.txt`],
			fileMatches: [{ path: `${placeholder}.txt`, count: 2 }],
			totalLines: 12,
			truncated: true,
			meta: { source: { type: "path", value: `/tmp/${placeholder}/a.ts` }, truncation: { totalLines: 12 } },
		});
		expect(message).toEqual(before);
		expect(message.details).toBe(details);
	});

	it("sends no secret in error text, abort notes, steer origins or withdrawn tools", async () => {
		const failed: AssistantMessage = {
			...createAssistantMessage("partial"),
			stopReason: "aborted",
			errorMessage: `401 for ${SECRET}`,
			errorClassificationMessage: `401 for ${SECRET}`,
			toolCallAbortMessages: { "call-1": `stopped before ${SECRET}` },
		};
		const steer: Message = {
			role: "user",
			content: "Use the other token.",
			parentIrc: { from: "Main", body: `Use ${SECRET}` },
			timestamp: 1,
		};
		const withdrawn: Tool = {
			name: "deploy",
			description: `Deploys with ${SECRET}`,
			parameters: { type: "object", properties: {} },
		};
		const context: Context = { messages: [failed, steer], inactiveTools: [withdrawn] };
		const before = structuredClone(context);

		const body = await piNativeBody(obfuscateProviderContext(redactor(), context));

		expect(JSON.stringify(body)).not.toContain(SECRET);
		expect(body.context.messages).toHaveLength(2);
		expect(context).toEqual(before);
	});

	it("keeps media bytes in details identical", () => {
		// The secret is valid base64, so only knowing the field holds bytes keeps it.
		const bytes = "c2VjcmV0Ynl0ZXM=";
		const secrets = new SecretObfuscator([{ type: "plain", content: bytes }], "details-test-key-0123456789");
		const details = {
			images: [{ type: "image", data: bytes, mimeType: "image/png" }],
			preview: { data: bytes, mimeType: "video/mp4" },
			blob: { blob: bytes, mimeType: "application/pdf" },
			url: `data:image/png;base64,${bytes}`,
		};
		const context = obfuscateProviderContext(secrets, { messages: [toolResult({ ...details, note: bytes })] });
		expect(detailsOf(context)).toEqual({ ...details, note: secrets.obfuscate(bytes) });
	});
});

describe("tool-result details across requests", () => {
	/** Details counting how often they are walked. */
	function counted(text: string) {
		const reads = { count: 0 };
		const details = {
			get text() {
				reads.count++;
				return text;
			},
		};
		return { details, reads };
	}

	it.each([
		["with a secret", `uses ${SECRET}`],
		["without one", "nothing here"],
	])("walks unchanged details once, however the history grows (%s)", (_name, text) => {
		const secrets = redactor();
		secrets.obfuscate(SECRET);
		const { details, reads } = counted(text);
		const messages: Message[] = [toolResult(details)];
		const first = obfuscateProviderContext(secrets, { messages });
		expect(reads.count).toBeGreaterThan(0);
		reads.count = 0;

		const second = obfuscateProviderContext(secrets, {
			messages: [...messages, toolResult({ other: `more ${SECRET}` }, `more ${SECRET}`)],
		});

		expect(reads.count).toBe(0);
		expect(detailsOf(second)).toBe(detailsOf(first));
	});

	it("redacts a value registered after the details were found clean", () => {
		const secrets = redactor();
		const messages = [toolResult({ text: "found-later-0c55" })];
		obfuscateProviderContext(secrets, { messages });
		secrets.registerPlainSecrets([{ type: "plain", content: "found-later-0c55" }]);
		expect(JSON.stringify(obfuscateProviderContext(secrets, { messages }))).not.toContain("found-later-0c55");
	});

	it("walks details again once their owner edits them and invalidates the message", () => {
		const secrets = redactor();
		const details = { text: "clean" };
		const message = toolResult(details);
		obfuscateProviderContext(secrets, { messages: [message] });
		details.text = SECRET;
		invalidateMessageCache(message);
		expect(JSON.stringify(obfuscateProviderContext(secrets, { messages: [message] }))).not.toContain(SECRET);
	});
});
