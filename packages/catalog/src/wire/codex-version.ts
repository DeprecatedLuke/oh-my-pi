/**
 * Runtime-resolved OpenAI Codex client version.
 *
 * The ChatGPT backend gates `/models` and `/responses` on the client version
 * without rejecting old clients (see {@link CODEX_CLIENT_VERSION}), so a stale
 * pin silently hides new SKUs. Unlike Claude Code there is no "version too old"
 * error to adopt from, so the version tracks the `latest` npm dist-tag of
 * `@openai/codex` instead:
 *
 *  - The first read in a process loads the cache record
 *    (`$XDG_CACHE_HOME/omp/codex-client-version.json`, else `<agent-dir>/codex-client-version.json`)
 *    synchronously and keeps that value for the rest of the process. The
 *    version keys the model-cache namespace and must not move mid-process.
 *  - When the record is older than {@link REFRESH_INTERVAL_MS}, a background
 *    fetch rewrites it; the next process starts with the new version.
 *  - The result never drops below the pinned {@link CODEX_CLIENT_VERSION}.
 *
 * `PI_AI_CODEX_CLIENT_VERSION` pins the version explicitly and disables both
 * the disk record and the network refresh; so does running under `bun test`.
 */
import * as fs from "node:fs";
import { compareVersions, getCodexClientVersionPath, logger } from "@oh-my-pi/pi-utils";
import { CODEX_CLIENT_VERSION } from "./codex";

const NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;

interface VersionRecord {
	version: string;
	checkedAt: number;
}

let resolvedVersion: string | null = null;
let refreshStarted = false;
let refreshInFlight: Promise<void> | null = null;

function newerOf(candidate: string | undefined): string {
	if (!candidate || !SEMVER_PATTERN.test(candidate)) return CODEX_CLIENT_VERSION;
	return compareVersions(candidate, CODEX_CLIENT_VERSION) > 0 ? candidate : CODEX_CLIENT_VERSION;
}

function isDynamicResolutionDisabled(): boolean {
	return Boolean(process.env.PI_AI_CODEX_CLIENT_VERSION) || process.env.NODE_ENV === "test";
}

function readRecord(): VersionRecord | null {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(getCodexClientVersionPath(), "utf-8"));
		if (typeof parsed !== "object" || parsed === null) return null;
		const version = Reflect.get(parsed, "version");
		const checkedAt = Reflect.get(parsed, "checkedAt");
		if (typeof version !== "string" || typeof checkedAt !== "number") return null;
		return { version, checkedAt };
	} catch {
		return null;
	}
}

async function refreshRecord(): Promise<void> {
	try {
		const response = await fetch(NPM_LATEST_URL, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) return;
		const data: unknown = await response.json();
		const version = typeof data === "object" && data !== null ? Reflect.get(data, "version") : undefined;
		if (typeof version !== "string" || !SEMVER_PATTERN.test(version)) return;
		const record: VersionRecord = { version, checkedAt: Date.now() };
		const target = getCodexClientVersionPath();
		const temp = `${target}.${process.pid}.tmp`;
		await Bun.write(temp, JSON.stringify(record));
		fs.renameSync(temp, target);
	} catch (error) {
		logger.debug("codex client version refresh failed", { error: String(error) });
	}
}

/**
 * Codex client version to present on the wire and to key the model cache:
 * `PI_AI_CODEX_CLIENT_VERSION` → latest npm release recorded on disk (when newer
 * than the pin) → {@link CODEX_CLIENT_VERSION}. Stable for the life of the
 * process unless it calls {@link adoptLatestCodexClientVersion}.
 */
export function getCodexClientVersion(): string {
	const override = process.env.PI_AI_CODEX_CLIENT_VERSION;
	if (override) return override;
	if (resolvedVersion !== null) return resolvedVersion;
	if (isDynamicResolutionDisabled()) {
		resolvedVersion = CODEX_CLIENT_VERSION;
		return resolvedVersion;
	}
	const record = readRecord();
	resolvedVersion = newerOf(record?.version);
	if (!refreshStarted && (!record || Date.now() - record.checkedAt > REFRESH_INTERVAL_MS)) {
		refreshStarted = true;
		refreshInFlight = refreshRecord();
	}
	return resolvedVersion;
}

/**
 * For long-lived processes (the auth gateway): refresh a stale record now,
 * waiting for the lookup, and move this process onto the recorded version when
 * it is newer than the one in use. Without it a process that started before the
 * record existed (a fresh container) keeps the pin forever, and the backend
 * hides every SKU gated above it from `/models` and `/responses`. Resolves
 * whether the version moved; the model-cache namespace follows it, so the caller
 * must run Codex discovery again before serving the catalog.
 */
export async function adoptLatestCodexClientVersion(): Promise<boolean> {
	const current = getCodexClientVersion();
	if (process.env.PI_AI_CODEX_CLIENT_VERSION || isDynamicResolutionDisabled()) return false;
	// Let the lookup the first read started land before deciding the record is stale.
	await refreshInFlight;
	const record = readRecord();
	if (!record || Date.now() - record.checkedAt > REFRESH_INTERVAL_MS) await refreshRecord();
	const latest = newerOf(readRecord()?.version);
	if (compareVersions(latest, current) <= 0) return false;
	resolvedVersion = latest;
	return true;
}

/** Test-only: drop the memoized version and refresh latch so the next read re-resolves from disk. */
export function __resetCodexClientVersionCacheForTests(): void {
	resolvedVersion = null;
	refreshStarted = false;
	refreshInFlight = null;
}

/** Test-only: settle the background refresh a read may have started, instead of sleeping for it. */
export function __awaitCodexClientVersionRefreshForTests(): Promise<void> {
	return refreshInFlight ?? Promise.resolve();
}
