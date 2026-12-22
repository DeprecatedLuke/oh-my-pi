/**
 * Contract: values of dotenv files read in a session stay redacted when another process
 * resumes it, and the session file gains only the files' paths, never another copy of a value.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { Api, Context, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { DOTENV_SOURCES_CUSTOM_TYPE, recoverDotenvSecrets } from "@oh-my-pi/pi-coding-agent/secrets/dotenv-sources";
import type { InheritedSecrets } from "@oh-my-pi/pi-coding-agent/secrets/runtime-secrets";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type RpcEndpoint, type RpcFrame, RpcLink, type RpcMethod } from "@oh-my-pi/pi-coding-agent/thread/rpc";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

const READ = "value-in-the-rows-read-51c7";
const UNREAD = "value-outside-the-rows-read-88d2";
const API = "test-resumed-secrets";

let root: TempDir;
let cwd: string;
let dotenv: string;
let auth: AuthStorage;
let contexts: Context[];
let responses: MockResponse[];
const sessions: AgentSession[] = [];

beforeEach(async () => {
	root = TempDir.createSync("@pi-resume-secrets-");
	cwd = root.join("project");
	dotenv = root.join("elsewhere", "prod.env");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(root.join("agent"), { recursive: true });
	await Bun.write(dotenv, `DEPLOY_TOKEN=${READ}\nregistryION=west\nDB_PASSWORD=${UNREAD}\n`);
	auth = await AuthStorage.create(root.join("agent", "auth.db"));
	auth.keys.setRuntime("managed-primary", "test-key");
	contexts = [];
	responses = [];
	const mock = createMockModel({ handler: () => responses.shift() ?? { content: ["done"] } });
	registerCustomApi(API, (model, context, options) => {
		contexts.push(structuredClone(context));
		return mock.stream(model, context, options);
	});
});

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	clearCustomApis();
	auth.close();
	root.removeSync();
});

const settingsWith = (enabled: "on" | "off") =>
	Settings.isolated({ "compaction.enabled": false, "secrets.enabled": enabled });

async function open(sessionManager: SessionManager, enabled: "on" | "off" = "on"): Promise<AgentSession> {
	const agentDir = root.join("agent");
	const model = buildModel({
		// Claude models receive placeholders as minted; others see them as per-request `SEC` aliases.
		id: "claude-resumed-secrets",
		name: "Resumed secrets",
		api: API,
		provider: "managed-primary",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		sessionManager,
		authStorage: auth,
		modelRegistry: new ModelRegistry(auth, path.join(agentDir, "models.yml")),
		settings: settingsWith(enabled),
		model,
		toolNames: ["read"],
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	sessions.push(session);
	return session;
}

async function close(session: AgentSession): Promise<string> {
	const file = session.sessionManager.getSessionFile();
	if (!file) throw new Error("expected a persisted session file");
	await session.sessionManager.flush();
	sessions.splice(sessions.indexOf(session), 1);
	await session.dispose();
	return file;
}

const start = (enabled?: "on" | "off") => open(SessionManager.create(cwd, root.join("sessions")), enabled);

/** Has the model read `value` in a file whose name gives no hint, before anything registers it: it is saved raw. */
async function readNotes(session: AgentSession, value: string): Promise<void> {
	await Bun.write(path.join(cwd, "notes.txt"), `The password is ${value}\n`);
	responses.push({ content: [{ type: "toolCall", name: "read", arguments: { path: "notes.txt:raw" } }] });
	await session.prompt("Read the notes.");
}

/** Has the model read only the file's first row. */
async function readFirstRow(session: AgentSession): Promise<void> {
	responses.push({ content: [{ type: "toolCall", name: "read", arguments: { path: `${dotenv}:1-1:raw` } }] });
	await session.prompt("Read the deploy settings.");
}

/** The first request after opening `file` with nothing kept from the session that wrote it. */
async function firstRequestAfterResume(file: string, enabled: "on" | "off" = "on"): Promise<string> {
	contexts.length = 0;
	const session = await open(await SessionManager.open(file), enabled);
	await session.prompt("Continue.");
	await close(session);
	return JSON.stringify(contexts[0]);
}

const saved = (file: string) => Bun.file(file).text();
const copies = (text: string, value: string) => text.split(value).length - 1;

/** The saved source paths; the entries hold nothing else. */
async function savedSources(file: string): Promise<unknown[]> {
	const entries = (await saved(file))
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
	return entries.filter(entry => entry.customType === DOTENV_SOURCES_CUSTOM_TYPE).map(entry => entry.data);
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

/** A child session with `inherited` secrets reads the file. */
async function childReads(inherited: InheritedSecrets): Promise<SessionSecrets> {
	const agentDir = root.join("agent");
	const child = new SessionSecrets(settingsWith("on"), agentDir, () => cwd, agentDir, undefined, inherited);
	await child.load([]);
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getObfuscator: () => child.obfuscator,
		settings: child.settings,
	};
	await new ReadTool(session).execute("read", { path: dotenv });
	return child;
}

function inheritableOf(session: AgentSession): InheritedSecrets {
	const inherited = session.obfuscator?.inheritable();
	if (!inherited) throw new Error("expected the session to redact");
	return inherited;
}

describe("dotenv secrets of a resumed session", () => {
	it("redacts a value outside the rows read, from the unchanged file", async () => {
		const session = await start();
		await readNotes(session, UNREAD);
		await readFirstRow(session);
		const placeholder = session.obfuscator?.obfuscate(READ);
		const file = await close(session);
		const before = await saved(file);
		expect(copies(before, UNREAD)).toBeGreaterThan(0);
		expect(await savedSources(file)).toEqual([{ paths: [dotenv] }]);

		const request = await firstRequestAfterResume(file);
		expect(request).toContain("The password is ");
		expect(request).not.toContain(UNREAD);
		expect(request).not.toContain(READ);
		// The placeholder already in the transcript is not redacted a second time.
		expect(request).toContain(`DEPLOY_TOKEN=${placeholder}`);
		const after = await saved(file);
		expect(copies(after, UNREAD)).toBe(copies(before, UNREAD));
		expect(copies(after, READ)).toBe(copies(before, READ));
		expect(await savedSources(file)).toHaveLength(1);
	});

	it.each([":raw", ""])(
		"redacts a value saved while Hide Secrets was off, after the file is gone (read%s)",
		async selector => {
			const session = await start("off");
			responses.push({ content: [{ type: "toolCall", name: "read", arguments: { path: dotenv + selector } }] });
			await session.prompt("Read the deploy settings.");
			const file = await close(session);
			const before = copies(await saved(file), READ);
			expect(before).toBeGreaterThan(0);
			await fs.rm(dotenv);

			const request = await firstRequestAfterResume(file);
			expect(request).toContain("DEPLOY_TOKEN=");
			expect(request).not.toContain(READ);
			expect(request).not.toContain(UNREAD);
			expect(copies(await saved(file), READ)).toBe(before);
		},
	);

	it.each(["this thread", "a worker thread"])("redacts a value a child session on %s found", async thread => {
		const parent = await start();
		await readNotes(parent, READ);
		if (thread === "this thread") (await childReads(inheritableOf(parent))).dispose();
		else {
			type ChildApi = { spawn: RpcMethod<[InheritedSecrets], void> };
			const channel = new MessageChannel();
			const main = new RpcLink<Record<never, never>, ChildApi>(endpoint(channel.port1), { name: "main" });
			const worker = new RpcLink<ChildApi, Record<never, never>>(endpoint(channel.port2), { name: "worker" });
			try {
				let child: SessionSecrets | undefined;
				worker.handle("spawn", async inherited => {
					child = await childReads(inherited);
				});
				await main.call("spawn", inheritableOf(parent));
				child?.dispose();
			} finally {
				main.close();
				worker.close();
				channel.port1.close();
				channel.port2.close();
			}
		}
		const file = await close(parent);
		const before = copies(await saved(file), READ);
		expect(before).toBeGreaterThan(0);
		expect(await savedSources(file)).toEqual([{ paths: [dotenv] }]);

		const request = await firstRequestAfterResume(file);
		expect(request).toContain("The password is ");
		expect(request).not.toContain(READ);
		expect(copies(await saved(file), READ)).toBe(before);
	});

	it("neither records nor recovers while Hide Secrets is off, and recovers once it is switched on", async () => {
		const session = await start("off");
		await readFirstRow(session);
		const file = await close(session);
		expect(await firstRequestAfterResume(file, "off")).toContain(READ);
		expect(await savedSources(file)).toEqual([]);

		const manager = await SessionManager.open(file);
		const settings = Settings.isolated({});
		cfgSecretsEnabled.set(settings, "off");
		const agentDir = root.join("agent");
		const secrets = new SessionSecrets(settings, agentDir, () => cwd, agentDir, undefined, undefined, {
			branch: () => manager.getBranchView(),
			record: () => {},
		});
		try {
			await secrets.load(manager.getBranch());
			expect(secrets.obfuscator).toBeUndefined();
			cfgSecretsEnabled.set(settings, "on");
			await secrets.reconfigure();
			expect(secrets.obfuscator?.obfuscate(READ)).not.toContain(READ);
		} finally {
			secrets.dispose();
			await manager.close();
		}
	});

	it("rebuilds a multi-line value from numbered rows", async () => {
		const manager = SessionManager.inMemory(cwd);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			content: [
				{ type: "text", text: `[${dotenv}#A1B2]\n1:DEPLOY_TOKEN="first-line\n2:second-line"\n3:REGION=west` },
			],
			details: { resolvedPath: dotenv },
			isError: false,
			timestamp: 1,
		});
		await fs.rm(dotenv);
		const { entries } = await recoverDotenvSecrets(manager.getBranch());
		expect(entries.map(entry => entry.content)).toEqual(["first-line\nsecond-line"]);
	});

	it("redacts values from before a compaction", async () => {
		const session = await start();
		await readNotes(session, UNREAD);
		await readFirstRow(session);
		const file = await close(session);
		const manager = await SessionManager.open(file);
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("expected a leaf");
		manager.appendCompaction(`Deploy with ${READ} and ${UNREAD}.`, undefined, leaf, 1000);
		await manager.close();

		const request = await firstRequestAfterResume(file);
		expect(request).toContain("Deploy with ");
		expect(request).not.toContain(READ);
		expect(request).not.toContain(UNREAD);
	});
});
