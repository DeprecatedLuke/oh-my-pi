import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { CHAT_MODEL_ROLE_IDS, MODEL_ROLE_IDS, MODEL_ROLES } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveUncensoredModelPattern } from "@oh-my-pi/pi-coding-agent/config/uncensored-model";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { executeRewrite, parseRewriteInstructions } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/rewrite";
import { createRewrittenSessionFile, readRewrittenTranscript, stageTranscriptWorkspace } from "../src/rewrite";

const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const FAKE_MODEL = getBundledModels("opencode-go").find(m => m.id === "deepseek-v4.1-flash")!;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("uncensored role & /rewrite command registration", () => {
	it("registers uncensored as a built-in chat model role and resolves it from settings", () => {
		expect(MODEL_ROLE_IDS).toContain("uncensored");
		expect(CHAT_MODEL_ROLE_IDS).toContain("uncensored");
		expect(MODEL_ROLES.uncensored.section).toBe("chat");

		const settings = Settings.isolated({});
		expect(resolveUncensoredModelPattern(settings)).toBeUndefined();
		settings.setModelRole("uncensored", "opencode-go/deepseek-v4.1-flash");
		expect(resolveUncensoredModelPattern(settings)).toBe("opencode-go/deepseek-v4.1-flash");
	});

	it("exposes /rewrite in the builtin slash-command registry accepting arguments", () => {
		const cmd = lookupBuiltinSlashCommand("rewrite");
		expect(cmd).toBeDefined();
		expect(cmd?.allowArgs).toBe(true);
		expect(cmd?.handle).toBeTypeOf("function");
		expect(cmd?.handleTui).toBeTypeOf("function");
	});
});

describe("parseRewriteInstructions", () => {
	it("unwraps a single outer double- or single-quoted instruction string", () => {
		expect(parseRewriteInstructions('  "remove all references of secret-proj"  ')).toBe(
			"remove all references of secret-proj",
		);
		expect(parseRewriteInstructions("'drop the failed attempts'")).toBe("drop the failed attempts");
		expect(parseRewriteInstructions('"replace \\"foo\\" with bar"')).toBe('replace "foo" with bar');
	});

	it("preserves multiple quoted phrases without stripping outer quotes", () => {
		expect(parseRewriteInstructions('"remove foo" and "keep bar"')).toBe('"remove foo" and "keep bar"');
		expect(parseRewriteInstructions("remove all references of foo")).toBe("remove all references of foo");
	});

	it("returns undefined for empty or blank arguments", () => {
		expect(parseRewriteInstructions("")).toBeUndefined();
		expect(parseRewriteInstructions("   ")).toBeUndefined();
		expect(parseRewriteInstructions('""')).toBeUndefined();
	});
});

describe("transcript workspace staging and reconstruction", () => {
	it("stages messages cleanly, applies plain file edits, strips replay signatures and stale details", async () => {
		const dir = await makeTempDir("omp-rewrite-ws-");
		const userMsg: UserMessage = {
			role: "user",
			content: "Please inspect secret-proj/main.ts",
			richText: ["Please inspect secret-proj/main.ts"],
			timestamp: 1000,
		};
		const assistantMsg: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Looking at secret-proj", thinkingSignature: "sig-poisoned" },
				{ type: "redactedThinking", data: "opaque-blob" },
				{ type: "text", text: "Reading secret-proj now." },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "secret-proj/main.ts" } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: ZERO_USAGE,
			stopReason: "toolUse",
			providerPayload: { type: "openaiResponsesHistory", items: [] },
			timestamp: 2000,
		};
		const toolResultMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "const project = 'secret-proj';" }],
			details: { raw: "secret-proj" },
			isError: false,
			timestamp: 3000,
		};

		const staged = await stageTranscriptWorkspace([userMsg, assistantMsg, toolResultMsg], dir);
		expect(staged.originalMessageCount).toBe(3);
		expect(await Bun.file(staged.indexPath).text()).toContain("secret-proj");

		// Unchanged read reports changed=false while still stripping replay-bound state.
		const unchanged = await readRewrittenTranscript(staged);
		expect(unchanged.changed).toBe(false);
		expect(unchanged.errors).toEqual([]);

		// Edit files in place as normal operations would.
		for (const file of staged.trackedFiles) {
			const full = path.join(staged.messagesDir, file);
			const text = await Bun.file(full).text();
			if (text.includes("secret-proj")) {
				await Bun.write(full, text.replaceAll("secret-proj", "demo-app"));
			}
		}

		const rewritten = await readRewrittenTranscript(staged);
		expect(rewritten.errors).toEqual([]);
		expect(rewritten.changed).toBe(true);
		expect(rewritten.stats.modifiedFiles).toBe(5);
		expect(rewritten.messages).toHaveLength(3);

		const nextUser = rewritten.messages[0] as UserMessage;
		expect(nextUser.content).toBe("Please inspect demo-app/main.ts");
		expect(nextUser.richText).toBeUndefined();

		const nextAssistant = rewritten.messages[1] as AssistantMessage;
		expect(nextAssistant.providerPayload).toBeUndefined();
		expect(nextAssistant.content.some(b => b.type === "redactedThinking")).toBe(false);
		const thinking = nextAssistant.content.find(b => b.type === "thinking");
		expect(thinking?.type === "thinking" && thinking.thinking).toBe("Looking at demo-app");
		expect(thinking?.type === "thinking" && thinking.thinkingSignature).toBeUndefined();
		const toolCall = nextAssistant.content.find(b => b.type === "toolCall");
		expect(toolCall?.type === "toolCall" && toolCall.id).toBe("call-1");
		expect(toolCall?.type === "toolCall" && toolCall.arguments).toEqual({ path: "demo-app/main.ts" });

		const nextResult = rewritten.messages[2] as ToolResultMessage;
		expect(nextResult.content).toEqual([{ type: "text", text: "const project = 'demo-app';" }]);
		expect(nextResult.details).toBeUndefined();
	});

	it("keeps toolCall and toolResult paired when either side is deleted and reports invalid toolCall JSON", async () => {
		const dir = await makeTempDir("omp-rewrite-pair-");
		const messages: AgentMessage[] = [
			{ role: "user", content: "Run both checks", timestamp: 1000 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call-a", name: "bash", arguments: { command: "echo a" } },
					{ type: "toolCall", id: "call-b", name: "read", arguments: { path: "b.txt" } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-opus-5-5",
				usage: ZERO_USAGE,
				stopReason: "toolUse",
				timestamp: 2000,
			},
			{
				role: "toolResult",
				toolCallId: "call-a",
				toolName: "bash",
				content: [{ type: "text", text: "a" }],
				isError: false,
				timestamp: 3000,
			},
			{
				role: "toolResult",
				toolCallId: "call-b",
				toolName: "read",
				content: [{ type: "text", text: "b" }],
				isError: false,
				timestamp: 4000,
			},
		];

		const staged = await stageTranscriptWorkspace(messages, dir);
		const callAFile = [...staged.trackedFiles].find(f => f.includes("toolcall-bash"))!;
		const resultBFile = [...staged.trackedFiles].find(f => f.includes("toolresult-read"))!;

		// Delete call-a and empty result-b -> both pairs must be removed, emptying the assistant message too.
		await fs.rm(path.join(staged.messagesDir, callAFile));
		await Bun.write(path.join(staged.messagesDir, resultBFile), "");

		const afterDeletes = await readRewrittenTranscript(staged);
		expect(afterDeletes.errors).toEqual([]);
		expect(afterDeletes.messages).toHaveLength(1);
		expect(afterDeletes.messages[0]?.role).toBe("user");

		// Now corrupt a toolCall JSON file and verify validation surfaces an actionable error.
		const dir2 = await makeTempDir("omp-rewrite-badjson-");
		const staged2 = await stageTranscriptWorkspace(messages, dir2);
		const callFile2 = [...staged2.trackedFiles].find(f => f.includes("toolcall-bash"))!;
		await Bun.write(path.join(staged2.messagesDir, callFile2), "{ broken json");

		const bad = await readRewrittenTranscript(staged2);
		expect(bad.errors.length).toBe(1);
		expect(bad.errors[0]).toContain(callFile2);
	});
});

describe("createRewrittenSessionFile and executeRewrite", () => {
	it("writes an independent session with no parentSession/promptCacheKey and switches to it", async () => {
		const cwd = await makeTempDir("omp-rewrite-cwd-");
		const sessionDir = await makeTempDir("omp-rewrite-sessions-");

		// Original poisoned session on disk.
		const original = SessionManager.create(cwd, sessionDir);
		await original.ensureOnDisk();
		original.appendModelChange("opencode-go/deepseek-v4.1-flash", "default");
		original.appendMessage({ role: "user", content: "Discuss poisoned-topic in detail", timestamp: 1000 });
		original.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Here are notes on poisoned-topic." }],
			api: "openai-completions",
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: 2000,
		});
		await original.flush();
		const originalFile = original.getSessionFile()!;
		const originalId = original.getSessionId();
		const originalMessages = original.buildSessionContext().messages;

		const settings = Settings.isolated({});
		settings.setModelRole("uncensored", "opencode-go/deepseek-v4.1-flash");

		let switchedFile: string | undefined;
		const steps: string[] = [];
		const fakeSession = {
			isStreaming: false,
			messages: originalMessages,
			model: FAKE_MODEL,
			thinkingLevel: "medium",
			configuredThinkingLevel: () => "medium",
			serviceTierByFamily: undefined,
			sessionManager: original,
			modelRegistry: {
				getAvailable: () => [FAKE_MODEL],
				getApiKey: async () => "test-key",
			},
		};

		const outcome = await executeRewrite({
			session: fakeSession as never,
			settings,
			instructions: '"remove all references of poisoned-topic"',
			ui: { step: line => steps.push(line), working: () => {} },
			switchToSession: async file => {
				switchedFile = file;
				return true;
			},
			editWorkspace: async staged => {
				for (const file of staged.trackedFiles) {
					const p = path.join(staged.messagesDir, file);
					const content = await Bun.file(p).text();
					await Bun.write(p, content.replaceAll("poisoned-topic", "clean-topic"));
				}
				return "Replaced poisoned-topic with clean-topic.";
			},
		});

		await original.close();

		expect(outcome.switched).toBe(true);
		expect(switchedFile).toBeDefined();
		expect(switchedFile).not.toBe(originalFile);

		// Open the new session file and verify it is completely independent and holds the rewritten context.
		const reopened = await SessionManager.open(switchedFile!, sessionDir);
		try {
			const header = reopened.getHeader();
			expect(header?.id).not.toBe(originalId);
			expect(header?.parentSession).toBeUndefined();
			expect(header?.forkTrigger).toBeUndefined();
			expect(header?.providerPromptCacheKey).toBeUndefined();

			const ctx = reopened.buildSessionContext();
			expect(ctx.messages).toHaveLength(2);
			expect((ctx.messages[0] as UserMessage).content).toBe("Discuss clean-topic in detail");
			const reply = ctx.messages[1] as AssistantMessage;
			expect(reply.content[0]?.type === "text" && reply.content[0].text).toBe("Here are notes on clean-topic.");
		} finally {
			await reopened.close();
		}
	});

	it("preserves compactionSummary entries when writing a rewritten session file", async () => {
		const cwd = await makeTempDir("omp-rewrite-comp-cwd-");
		const sessionDir = await makeTempDir("omp-rewrite-comp-sessions-");
		const { sessionFile } = await createRewrittenSessionFile({
			cwd,
			sessionDir,
			model: FAKE_MODEL,
			messages: [
				{ role: "compactionSummary", summary: "Clean earlier summary", tokensBefore: 5000, timestamp: 1000 },
				{ role: "user", content: "Continue from clean summary", timestamp: 2000 },
			],
		});

		const reopened = await SessionManager.open(sessionFile, sessionDir);
		try {
			const ctx = reopened.buildSessionContext();
			expect(ctx.messages).toHaveLength(2);
			expect(ctx.messages[0]?.role).toBe("compactionSummary");
			if (ctx.messages[0]?.role === "compactionSummary") {
				expect(ctx.messages[0].summary).toBe("Clean earlier summary");
			}
			expect((ctx.messages[1] as UserMessage).content).toBe("Continue from clean summary");
		} finally {
			await reopened.close();
		}
	});

	it("does not switch sessions when no transcript files changed", async () => {
		const cwd = await makeTempDir("omp-rewrite-noop-cwd-");
		const sessionDir = await makeTempDir("omp-rewrite-noop-sessions-");
		const original = SessionManager.create(cwd, sessionDir);
		await original.ensureOnDisk();
		original.appendMessage({ role: "user", content: "Nothing to remove here", timestamp: 1000 });
		await original.flush();

		const settings = Settings.isolated({});
		settings.setModelRole("uncensored", "opencode-go/deepseek-v4.1-flash");

		let switched = false;
		const outcome = await executeRewrite({
			session: {
				isStreaming: false,
				messages: original.buildSessionContext().messages,
				model: FAKE_MODEL,
				thinkingLevel: "medium",
				configuredThinkingLevel: () => "medium",
				serviceTierByFamily: undefined,
				sessionManager: original,
				modelRegistry: { getAvailable: () => [FAKE_MODEL], getApiKey: async () => "test-key" },
			} as never,
			settings,
			instructions: "remove nonexistent-thing",
			ui: { step: () => {}, working: () => {} },
			switchToSession: async () => {
				switched = true;
				return true;
			},
			editWorkspace: async () => "No matches found.",
		});

		await original.close();
		expect(outcome.switched).toBe(false);
		expect(switched).toBe(false);
	});
});
