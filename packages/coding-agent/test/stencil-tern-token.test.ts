import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { stencilLiveSessionsUrl, stencilSocketHeaders } from "@oh-my-pi/pi-coding-agent/live/transport";
import { stencilVoiceUrl } from "@oh-my-pi/pi-coding-agent/live/voice-transport";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createSpotlightClient, spotlightSessionAccess } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { peekStencilAuth, StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import { ternStencilToken } from "@oh-my-pi/pi-coding-agent/stencil/tern";
import { searchParallel } from "@oh-my-pi/pi-coding-agent/web/search/providers/parallel";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "./tools/tern-fake-daemon";

let daemon: FakeDaemon | undefined;

afterEach(async () => {
	await daemon?.close();
	daemon = undefined;
});

/** A daemon whose welcome lists `ops` and that answers stencil requests with `stencil`. */
async function tern(stencil: (id: number) => FakeAnswer, ops = ["browser", "fork", "stencil"]): Promise<FakeDaemon> {
	daemon = await startFakeDaemon(() => null, { welcome: { ops }, stencil });
	return daemon;
}

function pane(fake: FakeDaemon): Record<string, string> {
	return { TERN_PANE_SOCKET: fake.socketPath, TERN_PANE: "5" };
}

/** Unix seconds `seconds` from now. */
function fromNow(seconds: number): number {
	return Math.floor(Date.now() / 1000) + seconds;
}

describe("ternStencilToken", () => {
	it("gets Tern's token once and reuses it", async () => {
		const fake = await tern(() => ({ ok: { token: "t1", expires: fromNow(3600) } }));
		const together = await Promise.all([ternStencilToken(pane(fake)), ternStencilToken(pane(fake))]);
		expect([...together, await ternStencilToken(pane(fake))]).toEqual(["t1", "t1", "t1"]);
		expect(fake.stencils).toHaveLength(1);
	});

	it("asks again for a token about to expire", async () => {
		let asked = 0;
		const fake = await tern(() => ({ ok: { token: `t${++asked}`, expires: fromNow(60) } }));
		expect(await ternStencilToken(pane(fake))).toBe("t1");
		expect(await ternStencilToken(pane(fake))).toBe("t2");
	});

	it("has none while Tern is signed out", async () => {
		const fake = await tern(() => ({ error: { kind: "signed_out", message: "Tern is signed out of Stencil" } }));
		expect(await ternStencilToken(pane(fake))).toBeNull();
	});

	it("never asks a Tern that does not offer it", async () => {
		const fake = await tern(() => ({ ok: { token: "t1", expires: fromNow(3600) } }), ["browser", "fork"]);
		expect(await ternStencilToken(pane(fake))).toBeNull();
		expect(fake.stencils).toHaveLength(0);
	});

	it("has none outside Tern", async () => {
		expect(await ternStencilToken({})).toBeNull();
	});
});

describe("Stencil service requests", () => {
	/** What would hand a test a real credential, another deployment, or other Spotlight settings. */
	const ISOLATED_ENV = [
		"PARALLEL_API_KEY",
		"PI_SPOTLIGHT_EXPERIMENT",
		"STENCIL_API_KEY",
		"STENCIL_CLOUD_URL",
		"STENCIL_SEARCH_URL",
		"STENCIL_SPOTLIGHT_URL",
		"TERN_PANE",
		"TERN_PANE_SOCKET",
	];
	const CLOUD = "https://cloud.stencil.so";
	const GATEWAY = "http://gateway.test/p/stencil";
	let savedEnv: Map<string, string | undefined>;
	let dir: TempDir;
	let storage: AuthStorage;
	/** Every HTTP request sent, as its URL and Authorization header. */
	let sent: { url: string; authorization: string | null }[];

	beforeEach(async () => {
		savedEnv = new Map(ISOLATED_ENV.map(name => [name, process.env[name]]));
		for (const name of ISOLATED_ENV) delete process.env[name];
		dir = TempDir.createSync("@pi-stencil-services-");
		storage = await AuthStorage.create(":memory:");
		sent = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) => {
				const url = String(input);
				sent.push({ url, authorization: new Headers(init?.headers).get("authorization") });
				if (init?.method !== "POST") return new Response(null, { status: 204 });
				return url.endsWith("/v1/search")
					? Response.json({ search_id: "search-1", results: [] })
					: Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
			}),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		storage.close();
		dir.removeSync();
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	/** Loads a models.yml that points the `stencil` provider at the gateway, with `apiKey` if given. */
	async function configureGateway(apiKey?: string): Promise<void> {
		const file = path.join(dir.path(), "models.yml");
		const key = apiKey === undefined ? "" : `    apiKey: "${apiKey}"\n`;
		await Bun.write(file, `providers:\n  stencil:\n    baseUrl: ${GATEWAY}\n${key}`);
		const models = new ModelRegistry(storage, file);
		expect(models.getError()).toBeUndefined();
	}

	async function logIn(expires = Date.now() + 3_600_000): Promise<void> {
		await storage.credentials.set("stencil", [
			{ type: "oauth", access: "login-token", refresh: "login-refresh", expires },
		]);
	}

	const spotlight = (overrides: Record<string, unknown> = {}) =>
		Settings.isolated({ "spotlight.experiment.enabled": true, ...overrides });

	const rank = (settings: Settings) =>
		createSpotlightClient(settings, { authStorage: storage }).rank({
			state: {},
			source: "read",
			items: ["x"],
			questions: { q: "?" },
		});

	/** Every Stencil service sends `token` to `origin`. */
	async function expectServices(origin: string, token: string): Promise<void> {
		sent.length = 0;
		await rank(spotlight());
		await searchParallel({ query: "query", fetch }, storage);

		const authorization = `Bearer ${token}`;
		expect(sent).toEqual([
			{ url: `${origin}/v1/spotlight`, authorization },
			{ url: `${origin}/v1/search`, authorization },
		]);
		// Live voice opens WebSockets, which take the same key to the same deployment.
		const socketOrigin = origin.replace(/^http/, "ws");
		expect(stencilLiveSessionsUrl(storage)).toBe(`${socketOrigin}/v1/live/sessions`);
		expect(stencilVoiceUrl(storage)).toStartWith(`${socketOrigin}/v1/realtime?`);
		expect((await stencilSocketHeaders(storage, "s1")).Authorization).toBe(authorization);
	}

	const cases: {
		name: string;
		/** The models.yml entry: its `baseUrl` is always the gateway. */
		yml?: { apiKey?: string };
		login?: boolean;
		env?: string;
		runtime?: string;
		origin: string;
		token: string;
	}[] = [
		{
			name: "a models.yml key before a login",
			yml: { apiKey: "gateway-key" },
			login: true,
			origin: GATEWAY,
			token: "gateway-key",
		},
		{ name: "a login alone", login: true, origin: CLOUD, token: "login-token" },
		{ name: "a login with a models.yml baseUrl", yml: {}, login: true, origin: GATEWAY, token: "login-token" },
		{
			name: "STENCIL_API_KEY before a models.yml key",
			yml: { apiKey: "gateway-key" },
			env: "env-key",
			origin: CLOUD,
			token: "env-key",
		},
		{
			name: "--api-key before a models.yml key",
			yml: { apiKey: "gateway-key" },
			runtime: "cli-key",
			origin: GATEWAY,
			token: "cli-key",
		},
		{ name: "--api-key with a models.yml baseUrl", yml: {}, runtime: "cli-key", origin: GATEWAY, token: "cli-key" },
	];
	it.each(cases)("use $name, at the endpoint it is for", async ({ yml, login, env, runtime, origin, token }) => {
		if (yml) await configureGateway(yml.apiKey);
		if (login) await logIn();
		if (env) process.env.STENCIL_API_KEY = env;
		if (runtime) storage.keys.setRuntime("stencil", runtime);
		await expectServices(origin, token);
	});

	it("send an extension's fallback key to its baseUrl when its login fails to refresh, also after a reload", async () => {
		await logIn(Date.now() - 60_000);
		const file = path.join(dir.path(), "models.yml");
		const models = new ModelRegistry(storage, file);
		let refreshes = 0;
		models.registerProvider(
			"stencil",
			{
				baseUrl: GATEWAY,
				apiKey: "extension-key",
				oauth: {
					name: "Gateway login",
					login: async () => ({ access: "unused", refresh: "unused", expires: 0 }),
					refreshToken: async () => {
						refreshes++;
						throw new Error("fetch failed: ECONNREFUSED");
					},
					getApiKey: credentials => credentials.access,
				},
			},
			"ext://gateway",
		);
		try {
			await expectServices(GATEWAY, "extension-key");
			expect(refreshes).toBeGreaterThan(0);
			expect(storage.credentials.get("stencil")?.type).toBe("oauth");

			// A refresh reads the config again only once the file changed.
			await Bun.write(file, "providers:\n  openai:\n    baseUrl: http://other.test/v1\n");
			await models.refresh("offline");
			expect(models.getProviderBaseUrl("openai")).toBe("http://other.test/v1");
			await expectServices(GATEWAY, "extension-key");
		} finally {
			models.unregisterProvider("stencil");
		}
	});

	it("rank at an explicit spotlight.url instead of the models.yml endpoint", async () => {
		await configureGateway("gateway-key");
		const url = "http://ranker.test/v1/spotlight";
		await rank(spotlight({ "spotlight.url": url }));
		expect(sent).toEqual([{ url, authorization: "Bearer gateway-key" }]);
	});

	it("find Spotlight granted once the gateway accepted the models.yml key", async () => {
		await configureGateway("probed-gateway-key");
		await logIn();
		const settings = spotlight();
		expect(peekStencilAuth(storage)).toEqual({ status: "present", token: undefined });
		expect(spotlightSessionAccess(settings, storage)).toBe("unknown");

		await createSpotlightClient(settings, { authStorage: storage }).probeAccess();

		expect(sent).toEqual([{ url: `${GATEWAY}/v1/spotlight`, authorization: "Bearer probed-gateway-key" }]);
		expect(spotlightSessionAccess(settings, storage)).toBe("granted");
	});

	it("never fall back to Tern's account for a gateway whose key does not resolve", async () => {
		const fake = await tern(() => ({ ok: { token: "tern-token", expires: fromNow(3600) } }));
		Object.assign(process.env, pane(fake));
		expect(await new StencilCredential(storage).resolve()).toBe("tern-token");
		await configureGateway("!false");
		expect(await new StencilCredential(storage).resolve()).toBeNull();
	});
});
