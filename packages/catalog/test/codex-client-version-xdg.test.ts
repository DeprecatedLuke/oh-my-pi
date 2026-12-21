import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models/cache-provider-id";
import { CODEX_CLIENT_VERSION } from "@oh-my-pi/pi-catalog/wire/codex";
import {
	__awaitCodexClientVersionRefreshForTests,
	__resetCodexClientVersionCacheForTests,
	adoptLatestCodexClientVersion,
	getCodexClientVersion,
} from "@oh-my-pi/pi-catalog/wire/codex-version";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const ENV_KEYS = [
	"NODE_ENV",
	"PI_CONFIG_DIR",
	"PI_CODING_AGENT_DIR",
	"XDG_CACHE_HOME",
	"PI_AI_CODEX_CLIENT_VERSION",
] as const;
const xdgPlatform = process.platform === "linux" || process.platform === "darwin";

function stubFetch(version: string) {
	return spyOn(globalThis, "fetch").mockImplementation((async () =>
		Response.json({ version })) as unknown as typeof fetch);
}

describe("Codex client version cache", () => {
	let tempRoot = "";
	let configDir = "";
	let defaultAgentDir = "";
	let originalAgentDir = "";
	let originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		originalEnv = {};
		for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
		tempRoot = path.join(os.tmpdir(), "pi-catalog-codex-version", crypto.randomUUID());
		configDir = `.omp-codex-version-${crypto.randomUUID()}`;
		defaultAgentDir = path.join(os.homedir(), configDir, "agent");
		const xdgCache = path.join(tempRoot, "cache");
		await fs.mkdir(path.join(xdgCache, "omp"), { recursive: true });
		process.env.PI_CONFIG_DIR = configDir;
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_AI_CODEX_CLIENT_VERSION;
		process.env.XDG_CACHE_HOME = xdgCache;
		// bun test's NODE_ENV=test pins the version and would bypass the on-disk record.
		process.env.NODE_ENV = "production";
		// A fresh resolver is required because XDG roots are resolved and cached per DirResolver.
		setAgentDir(defaultAgentDir);
		__resetCodexClientVersionCacheForTests();
	});

	afterEach(async () => {
		for (const key of ENV_KEYS) {
			const value = originalEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		setAgentDir(originalAgentDir);
		__resetCodexClientVersionCacheForTests();
		await fs.rm(tempRoot, { recursive: true, force: true });
		await fs.rm(path.join(os.homedir(), configDir), { recursive: true, force: true });
	});

	it.skipIf(!xdgPlatform)("reads the recorded version from $XDG_CACHE_HOME/omp without refetching", async () => {
		const recordPath = path.join(process.env.XDG_CACHE_HOME!, "omp", "codex-client-version.json");
		await Bun.write(recordPath, JSON.stringify({ version: "99.0.0", checkedAt: Date.now() }));
		const fetch = stubFetch("1.0.0");
		try {
			expect(getCodexClientVersion()).toBe("99.0.0");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});

	it.skipIf(!xdgPlatform)("refreshes a stale record into $XDG_CACHE_HOME/omp, not the agent dir", async () => {
		const recordPath = path.join(process.env.XDG_CACHE_HOME!, "omp", "codex-client-version.json");
		const fetch = stubFetch("98.1.2");
		try {
			expect(getCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
			await __awaitCodexClientVersionRefreshForTests();
			expect(await Bun.file(recordPath).json()).toMatchObject({ version: "98.1.2" });
			expect(await Bun.file(path.join(defaultAgentDir, "codex-client-version.json")).exists()).toBe(false);

			__resetCodexClientVersionCacheForTests();
			expect(getCodexClientVersion()).toBe("98.1.2");
		} finally {
			fetch.mockRestore();
		}
	});

	it.skipIf(!xdgPlatform)("moves a long-lived process off the pin once the latest release is recorded", async () => {
		const fetch = stubFetch("98.1.2");
		try {
			// A fresh container: no record, so the first read falls back to the pin.
			expect(getCodexClientVersion()).toBe(CODEX_CLIENT_VERSION);
			expect(await adoptLatestCodexClientVersion()).toBe(true);
			expect(getCodexClientVersion()).toBe("98.1.2");
			// The Codex roster's cache namespace follows, so the next discovery pass refetches.
			expect(resolveModelCacheProviderId("openai-codex")).toBe("openai-codex:models-v2:98.1.2");
			expect(await adoptLatestCodexClientVersion()).toBe(false);
		} finally {
			fetch.mockRestore();
		}
	});

	it.skipIf(!xdgPlatform)("keeps the version when a fresh record is not newer, without refetching", async () => {
		const recordPath = path.join(process.env.XDG_CACHE_HOME!, "omp", "codex-client-version.json");
		await Bun.write(recordPath, JSON.stringify({ version: "99.0.0", checkedAt: Date.now() }));
		const fetch = stubFetch("1.0.0");
		try {
			expect(await adoptLatestCodexClientVersion()).toBe(false);
			expect(getCodexClientVersion()).toBe("99.0.0");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
});
