/**
 * Contract: every session of a spawn tree redacts with its own instance, yet knows its
 * parent's configured secrets and every secret found at runtime anywhere in the tree.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { AnthropicCompactionPayload, Api, AssistantMessage, Context, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { obfuscateProviderStream } from "@oh-my-pi/pi-coding-agent/secrets/provider-stream";
import type { InheritedSecrets } from "@oh-my-pi/pi-coding-agent/secrets/runtime-secrets";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";

const CONFIGURED = "configured-parent-value-51c7";
const OPUS_ONLY = "opus-only-parent-value-88d2";
const FOUND = "found-by-reading-dotenv-3e90";
const GRANTED = "granted-by-the-user-19af";
const OPUS = { provider: "anthropic", id: "claude-opus-4-5" };

let root: TempDir;
let agentDir: string;
const open: SessionSecrets[] = [];

beforeEach(async () => {
	root = TempDir.createSync("@pi-spawn-tree-secrets-");
	agentDir = root.join("agent");
	await fs.mkdir(agentDir, { recursive: true });
});

afterEach(() => {
	for (const secrets of open.splice(0)) secrets.dispose();
	root.removeSync();
});

async function openSecrets(dir: string, inherited?: InheritedSecrets, settings: Record<string, unknown> = {}) {
	const cwd = root.join(dir);
	await fs.mkdir(cwd, { recursive: true });
	const secrets = new SessionSecrets(
		Settings.isolated({ "secrets.enabled": "on", ...settings }),
		agentDir,
		() => cwd,
		agentDir,
		undefined,
		inherited,
	);
	open.push(secrets);
	await secrets.load([]);
	return secrets;
}

async function openParent(settings?: Record<string, unknown>) {
	await Bun.write(root.join("project", ".omp", "secrets.yml"), `- { type: plain, content: "${CONFIGURED}" }\n`);
	return openSecrets("project", undefined, settings);
}

function redactorOf(secrets: SessionSecrets) {
	const redactor = secrets.obfuscator;
	if (!redactor) throw new Error("expected the session to redact");
	return redactor;
}

/** What `secrets`' provider would receive for a tool result holding `text`. */
function outbound(secrets: SessionSecrets, text: string): string {
	return JSON.stringify(
		obfuscateProviderContext(redactorOf(secrets), {
			messages: [
				{
					role: "toolResult",
					toolCallId: "task",
					toolName: "task",
					content: [{ type: "text", text }],
					isError: false,
					timestamp: 1,
				},
			],
		}),
	);
}

/** A finished native compaction reply holding `summary`, after `secrets`' session has scanned it. */
async function scannedCompaction(secrets: SessionSecrets, summary: string): Promise<AssistantMessage> {
	const inner = new AssistantMessageEventStream();
	const scanned = obfuscateProviderStream(redactorOf(secrets), inner);
	const message: AssistantMessage = { ...createAssistantMessage("done"), providerPayload: compaction(summary) };
	inner.push({ type: "done", reason: "stop", message });
	return await scanned.result();
}

function compaction(content: string): AnthropicCompactionPayload {
	return { type: "anthropicCompaction", provider: "anthropic", content, signature: "signed-summary" };
}

function endpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

describe("secrets across a spawn tree", () => {
	it("redacts in the parent a dotenv value its child read, before the child's result arrives", async () => {
		const parent = await openParent();
		const child = await openSecrets("worktree", redactorOf(parent).inheritable());
		await Bun.write(root.join("worktree", "nested", "prod.env"), `DEPLOY_TOKEN=${FOUND}\n`);
		const session: ToolSession = {
			cwd: root.join("worktree"),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getObfuscator: () => redactorOf(child),
			settings: child.settings,
		};
		expect(outbound(parent, FOUND)).toContain(FOUND);

		await new ReadTool(session).execute("read", { path: "nested/prod.env" });

		const result = outbound(parent, `The token is ${FOUND}.`);
		expect(result).not.toContain(FOUND);
		expect(outbound(child, `The token is ${FOUND}.`)).toBe(result);
		expect(redactorOf(parent).deobfuscate(result)).toContain(`The token is ${FOUND}.`);
	});

	it("shares a value the parent finds with its running children and grandchildren", async () => {
		const parent = await openParent();
		const child = await openSecrets("child", redactorOf(parent).inheritable());
		const grandchild = await openSecrets("grandchild", redactorOf(child).inheritable());

		redactorOf(parent).registerPlainSecrets([{ type: "plain", content: FOUND }]);

		expect(outbound(child, FOUND)).not.toContain(FOUND);
		expect(outbound(grandchild, FOUND)).not.toContain(FOUND);
		expect(outbound(grandchild, CONFIGURED)).toBe(outbound(parent, CONFIGURED));
		expect(outbound(grandchild, CONFIGURED)).not.toContain(CONFIGURED);
	});

	it("keeps the parent unaffected when the child is switched off, reconfigured or disposed", async () => {
		const parent = await openParent();
		const child = await openSecrets("child", redactorOf(parent).inheritable());
		const before = redactorOf(parent);
		expect(redactorOf(child)).not.toBe(before);

		redactorOf(child).setObfuscating(false);
		await child.reconfigure();
		expect(outbound(child, CONFIGURED)).not.toContain(CONFIGURED);
		child.dispose();

		expect(redactorOf(parent)).toBe(before);
		expect(outbound(parent, CONFIGURED)).not.toContain(CONFIGURED);
		before.registerPlainSecrets([{ type: "plain", content: FOUND }]);
		expect(outbound(parent, FOUND)).not.toContain(FOUND);
	});

	it("keeps runtime secrets when a session rebuilds its instance", async () => {
		const parent = await openParent();
		redactorOf(parent).registerPlainSecrets([{ type: "plain", content: FOUND }]);
		await parent.reconfigure();
		expect(outbound(parent, FOUND)).not.toContain(FOUND);
	});

	it("gives the child the parent's per-model sets", async () => {
		await Bun.write(path.join(agentDir, "opus.yml"), `- { type: plain, content: "${OPUS_ONLY}" }\n`);
		const parent = await openParent({ "secrets.modelFiles": { "*opus*": "opus.yml" } });
		const child = await openSecrets("child", redactorOf(parent).inheritable());

		const text = `${CONFIGURED} ${OPUS_ONLY}`;
		const opus = redactorOf(child).forModel(OPUS).obfuscate(text);
		expect(opus).not.toContain(CONFIGURED);
		expect(opus).not.toContain(OPUS_ONLY);
		expect(opus).toBe(redactorOf(parent).forModel(OPUS).obfuscate(text));
		expect(redactorOf(child).obfuscate(text)).toContain(OPUS_ONLY);
	});

	it("keeps a subagent's compaction summary that holds only a per-model word", async () => {
		await Bun.write(path.join(agentDir, "opus.yml"), `- { type: plain, content: "${OPUS_ONLY}" }\n`);
		const settings = { "secrets.modelFiles": { "*opus*": "opus.yml" } };
		const parent = await openParent(settings);
		// A session exposes the member for its active model, and a spawn inherits from that one.
		const child = await openSecrets("child", redactorOf(parent).forModel(OPUS).inheritable(), settings);

		const kept = `Goal: finish the ${OPUS_ONLY} work.`;
		expect((await scannedCompaction(child, kept)).providerPayload).toEqual(compaction(kept));
		expect((await scannedCompaction(child, `Uses ${CONFIGURED}.`)).providerPayload).toBeUndefined();

		// The list still applies to what the child sends that model.
		const request = obfuscateProviderContext(redactorOf(child).forModel(OPUS), {
			messages: [{ role: "user", content: kept, timestamp: 1 }],
		});
		expect(JSON.stringify(request)).not.toContain(OPUS_ONLY);
	});

	it("shares runtime secrets with a child on another thread, ahead of its result", async () => {
		type ParentApi = { finished: RpcMethod<[string], string> };
		type ChildApi = { spawn: RpcMethod<[InheritedSecrets], void> };
		const channel = new MessageChannel();
		const main = new RpcLink<ParentApi, ChildApi>(endpoint(channel.port1), { name: "main" });
		const worker = new RpcLink<ChildApi, ParentApi>(endpoint(channel.port2), { name: "worker" });
		try {
			const parent = await openParent();
			let child: SessionSecrets | undefined;
			worker.handle("spawn", async inherited => {
				child = await openSecrets("child", inherited);
			});
			main.handle("finished", text => outbound(parent, text));
			await main.call("spawn", redactorOf(parent).inheritable());
			if (!child) throw new Error("expected the child to open");
			expect(outbound(child, CONFIGURED)).toBe(outbound(parent, CONFIGURED));

			redactorOf(child).registerPlainSecrets([{ type: "plain", content: FOUND }]);
			expect(await worker.call("finished", FOUND)).not.toContain(FOUND);

			const later = "found-by-the-parent-later-77aa";
			redactorOf(parent).registerPlainSecrets([{ type: "plain", content: later }]);
			await worker.call("finished", "");
			expect(outbound(child, later)).not.toContain(later);

			await parent.register("deploy", GRANTED);
			await worker.call("finished", "");
			const sent = outbound(child, GRANTED);
			expect(sent).not.toContain(GRANTED);
			expect(redactorOf(child).deobfuscate(sent)).toBe(sent);
		} finally {
			main.close();
			worker.close();
			channel.port1.close();
			channel.port2.close();
		}
	});

	it.each(["on", "auto"])(
		"redacts a value granted after the children started, without passing on the grant (%s)",
		async mode => {
			const settings = { "secrets.enabled": mode };
			const parent = await openSecrets("project", undefined, settings);
			const child = await openSecrets("child", redactorOf(parent).inheritable(), settings);
			const grandchild = await openSecrets("grandchild", redactorOf(child).inheritable(), settings);
			const sibling = await openSecrets("sibling", redactorOf(parent).inheritable(), settings);

			const pasted = await child.register("pasted", GRANTED, { ephemeral: true });

			for (const other of [parent, grandchild, sibling]) {
				const sent = outbound(other, `Use ${GRANTED}.`);
				expect(sent).not.toContain(GRANTED);
				// Neither its own token nor the granted session's restores the value in its tool calls.
				expect(redactorOf(other).deobfuscate(sent)).toBe(sent);
				expect(redactorOf(other).deobfuscate(pasted.placeholder)).toBe(pasted.placeholder);
			}
			expect(redactorOf(child).deobfuscate(pasted.placeholder)).toBe(GRANTED);
		},
	);

	it("keeps a withdrawn value redacted in every session but the one whose user withdrew it", async () => {
		const parent = await openParent();
		const child = await openSecrets("child", redactorOf(parent).inheritable());
		const { placeholder } = await parent.register("deploy", GRANTED);
		// The child's user grants and withdraws it too; the parent's grant came first.
		await child.register("deploy", GRANTED);
		expect(redactorOf(child).deobfuscate(placeholder)).toBe(GRANTED);

		redactorOf(parent).removeNamedSecret("deploy");
		redactorOf(child).removeNamedSecret("deploy");
		await parent.reconfigure();

		expect(outbound(parent, GRANTED)).toContain(GRANTED);
		const sent = outbound(child, GRANTED);
		expect(sent).not.toContain(GRANTED);
		expect(redactorOf(child).deobfuscate(sent)).toBe(sent);
		expect(redactorOf(child).deobfuscate(placeholder)).toBe(placeholder);
	});

	it("restores a value granted to another session once a file read here holds it too", async () => {
		const parent = await openParent();
		const child = await openSecrets("child", redactorOf(parent).inheritable());
		await parent.register("deploy", GRANTED);
		const sent = redactorOf(child).obfuscate(GRANTED);
		redactorOf(child).registerPlainSecrets([{ type: "plain", content: GRANTED }]);
		expect(redactorOf(child).obfuscate(GRANTED)).toBe(sent);
		expect(redactorOf(child).deobfuscate(sent)).toBe(GRANTED);
	});

	it("redacts the parent's project and runtime secrets in a revived child's first request", async () => {
		const parent = await openParent();
		redactorOf(parent).registerPlainSecrets([{ type: "plain", content: FOUND }]);
		// The parent has moved since the spawn, so the child's cwd holds none of the parent's files.
		const cwd = root.join("elsewhere");
		await fs.mkdir(cwd, { recursive: true });
		const stored = SessionManager.create(cwd, root.join("sessions"));
		const sessionFile = stored.getSessionFile();
		if (!sessionFile) throw new Error("expected a persisted session file");
		stored.appendSessionInit({ systemPrompt: ["child prompt"], task: "deploy", tools: ["read", "yield"] });
		stored.appendMessage({ role: "user", content: `Use ${CONFIGURED} and ${FOUND}`, timestamp: 1 });
		stored.appendMessage(createAssistantMessage("done"));
		await stored.close();

		const contexts: Context[] = [];
		const api = "test-revived-child-secrets";
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() =>
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("continuing") }),
			);
			return stream;
		});
		const model = buildModel({
			// Claude models receive placeholders as minted; others see them as per-request `SEC` aliases.
			id: "claude-revived-child",
			name: "Revived child",
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"));
		const create = sdkModule.createAgentSession;
		// Only the model and agent directory are test doubles; every other option is the reviver's own.
		const spy = vi
			.spyOn(sdkModule, "createAgentSession")
			.mockImplementationOnce(options =>
				create({ ...options, agentDir, model, modelPattern: undefined, enableMCP: false, enableLsp: false }),
			);
		const ref = AgentRegistry.global().register({
			id: "revived-child",
			displayName: "Revived child",
			kind: "sub",
			parentId: "Main",
			status: "parked",
			session: null,
			sessionFile,
		});
		let revived: AgentSession | undefined;
		try {
			const revive = await createPersistedSubagentReviverFactory({
				session: {
					sessionManager: {
						getCwd: () => cwd,
						getArtifactManager: () => undefined,
						getSessionId: () => "root-session",
						getStorage: () => new FileSessionStorage(),
					},
					obfuscator: redactorOf(parent),
					effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
					getSessionAgents: () => [],
				} as unknown as AgentSession,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "compaction.enabled": false, "secrets.enabled": "on" }),
				enableLsp: false,
			})(ref);
			if (typeof revive !== "function") throw new Error("expected a persisted reviver");
			revived = localSession(await revive(ref));
			await revived.sendUserMessage("Continue.");

			const request = JSON.stringify(contexts[0]);
			for (const secret of [CONFIGURED, FOUND]) {
				expect(request).not.toContain(secret);
				expect(request).toContain(redactorOf(parent).obfuscate(secret));
			}
		} finally {
			spy.mockRestore();
			await revived?.dispose();
			clearCustomApis();
			AgentRegistry.resetGlobalForTests();
			authStorage.close();
		}
	});
});
