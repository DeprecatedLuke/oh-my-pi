import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { drainAntigravityOneShotPool, withIsolatedAntigravitySession } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	AgyHost,
	type AgyConnection,
	type AgyTransport,
	type AgyTransportOptions,
	agyToolsKey,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { Context, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { testModel } from "./helpers/uai2";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

class FakeTransport implements AgyTransport {
	readonly exited = Promise.withResolvers<number>().promise;
	closed = false;

	constructor(readonly connection: AgyConnection) {}

	close(): void {
		this.closed = true;
	}
}

describe("antigravity-cli toolless one-shot hardening and recycling", () => {
	const tempDirs: string[] = [];

	function makeGeminiDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-oneshot-test-"));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		await drainAntigravityOneShotPool();
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("instructs against built-in tools and steers away any native tool_call on toolless requests", async () => {
		const geminiDir = makeGeminiDir();
		const model = testModel("antigravity-acp", "antigravity-cli", "gemini-4-hydrogen");
		const receivedMeta: Array<{ antigravity?: { systemPrompt?: { append?: string } } } | undefined> = [];
		const receivedPrompts: ContentBlock[][] = [];
		let promptCount = 0;

		const host = new AgyHost({
			startTransport: async (options: AgyTransportOptions) => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async (params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }) => {
						receivedMeta.push(params._meta);
						return { sessionId: crypto.randomUUID(), configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string; prompt: ContentBlock[] }) => {
						receivedPrompts.push(params.prompt);
						promptCount++;
						if (promptCount === 1) {
							// Simulate agy attempting a built-in workspace search tool on a toolless title prompt.
							options.onUpdate({
								sessionId: params.sessionId,
								update: {
									sessionUpdate: "tool_call",
									toolCallId: "native-1",
									title: "grep_search",
									kind: "search",
								},
							});
							return { stopReason: "cancelled" };
						}
						options.onUpdate({
							sessionId: params.sessionId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: "<title>Stabilization summary</title>" },
							},
						});
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				return new FakeTransport(connection);
			},
		});

		const writer = new StepWriter(model, new AssistantMessageEventStream());
		const context: Context = {
			systemPrompt: ["Generate a short title wrapped in <title> tags."],
			messages: [user("Summarize the preprocessing algorithm")],
		};
		await host.step(model, context, { geminiDir, cwd: "/tmp/work" }, writer);

		const append = receivedMeta[0]?.antigravity?.systemPrompt?.append;
		expect(append).toContain("No workspace or built-in tools are available");
		// First prompt was the user prompt; second prompt was the no-tools redirect steer.
		expect(receivedPrompts).toHaveLength(2);
		const steerText = receivedPrompts[1]
			?.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map(b => b.text)
			.join("\n");
		expect(steerText).toContain("No tools are available for this request");
		expect(writer.output.content).toEqual([{ type: "text", text: "<title>Stabilization summary</title>" }]);
		host.close();
	});

	it("recycles a warm ACP transport across one-shots with different system prompts and deletes ephemeral stores", async () => {
		const geminiDir = makeGeminiDir();
		const model = testModel("antigravity-acp", "antigravity-cli", "gemini-4-hydrogen");
		const transports: FakeTransport[] = [];
		const closedSessions: string[] = [];
		const newSessionMeta: string[] = [];

		const host = new AgyHost({
			startTransport: async (options: AgyTransportOptions) => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async (params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }) => {
						const sessionId = crypto.randomUUID();
						newSessionMeta.push(params._meta?.antigravity?.systemPrompt?.append ?? "");
						// Simulate agy writing an on-disk conversation db file.
						const dbPath = conversationStorePath(geminiDir, sessionId);
						fs.mkdirSync(path.dirname(dbPath), { recursive: true });
						fs.writeFileSync(dbPath, "ephemeral");
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async (params: { sessionId: string }) => {
						closedSessions.push(params.sessionId);
						return {};
					},
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "yes" } },
						});
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				transports.push(transport);
				return transport;
			},
		});

		const toolsKey = agyToolsKey(undefined);
		await host.step(
			model,
			{ systemPrompt: ["Judge whether the turn stopped unexpectedly."], messages: [user("check 1")] },
			{ geminiDir, cwd: "/tmp/work", credentialVersion: "v1" },
			new StepWriter(model, new AssistantMessageEventStream()),
		);
		const firstConvId = host.conversationId!;
		expect(fs.existsSync(conversationStorePath(geminiDir, firstConvId))).toBe(true);
		expect(host.matchesWarmProcess("/tmp/work", toolsKey, "v1")).toBe(true);
		expect(host.matchesWarmProcess("/tmp/other", toolsKey, "v1")).toBe(false);

		expect(await host.recycle()).toBe(true);
		expect(closedSessions).toEqual([firstConvId]);
		expect(fs.existsSync(conversationStorePath(geminiDir, firstConvId))).toBe(false);
		expect(host.conversationId).toBeUndefined();
		expect(transports).toHaveLength(1);
		expect(transports[0]!.closed).toBe(false);

		// Second one-shot has a completely different systemPrompt (title vs unexpected-stop) but same toolsKey/cwd.
		await host.step(
			model,
			{ systemPrompt: ["Generate a concise 3-word title."], messages: [user("check 2")] },
			{ geminiDir, cwd: "/tmp/work", credentialVersion: "v1" },
			new StepWriter(model, new AssistantMessageEventStream()),
		);
		// Must reuse the single warm ACP transport without respawning!
		expect(transports).toHaveLength(1);
		expect(newSessionMeta).toHaveLength(2);
		expect(newSessionMeta[0]).toContain("Judge whether the turn stopped unexpectedly.");
		expect(newSessionMeta[1]).toContain("Generate a concise 3-word title.");

		host.close();
		// Closed host cannot be recycled.
		expect(await host.recycle()).toBe(false);
	});

	it("withIsolatedAntigravitySession isolates concurrent ACP calls and passes non-ACP sessions through", async () => {
		const agyModel = testModel("antigravity-acp", "antigravity-cli", "gemini-4-hydrogen");
		const anthropicModel = testModel("anthropic-messages", "anthropic", "claude-haiku-5-5");
		const parentState = new Map<string, ProviderSessionState>();
		const released: string[] = [];
		const closed: string[] = [];

		// Non-ACP passes parent sessionId and providerSessionState through untouched.
		const passthrough = await withIsolatedAntigravitySession(
			anthropicModel,
			"judge",
			{ sessionId: "parent-1", providerSessionState: parentState },
			async overrides => overrides,
		);
		expect(passthrough.sessionId).toBe("parent-1");
		expect(passthrough.providerSessionState).toBe(parentState);

		// Concurrent ACP calls receive distinct isolated maps and sessionIds, and release/close in finally.
		const seenIds: string[] = [];
		const seenMaps: Array<Map<string, ProviderSessionState>> = [];
		await Promise.all([
			withIsolatedAntigravitySession(
				agyModel,
				"side:task-label",
				{ sessionId: "parent-1", providerSessionState: parentState },
				async overrides => {
					seenIds.push(overrides.sessionId!);
					seenMaps.push(overrides.providerSessionState!);
					overrides.providerSessionState!.set("k1", {
						close: () => closed.push("k1"),
						releaseSession: id => {
							released.push(id);
						},
					});
				},
			),
			withIsolatedAntigravitySession(
				agyModel,
				"side:unexpected-stop",
				{ sessionId: "parent-1", providerSessionState: parentState },
				async overrides => {
					seenIds.push(overrides.sessionId!);
					seenMaps.push(overrides.providerSessionState!);
					overrides.providerSessionState!.set("k2", {
						close: () => closed.push("k2"),
					});
				},
			),
		]);

		expect(seenIds).toHaveLength(2);
		expect(seenIds[0]).not.toBe("parent-1");
		expect(seenIds[1]).not.toBe("parent-1");
		expect(seenIds[0]).not.toBe(seenIds[1]);
		expect(seenMaps[0]).not.toBe(parentState);
		expect(seenMaps[1]).not.toBe(parentState);
		expect(seenMaps[0]).not.toBe(seenMaps[1]);
		expect(released).toEqual([seenIds[0]!]);
		expect(closed).toEqual(["k2"]);
	});
});
