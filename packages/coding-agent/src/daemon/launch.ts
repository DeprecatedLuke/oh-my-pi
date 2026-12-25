/**
 * Records in the runtime dir that keep clients from launching redundant
 * daemons: the handover record of a daemon re-exec'ing in place, and the
 * launch claim that admits one client's spawn at a time and then names the
 * daemon it spawned.
 */
import * as fs from "node:fs/promises";
import { errorMessage, type FileLockHandle, isEnoent, isRecord, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { isSameProcess, processStartTime } from "./children";
import { daemonHandoverPath, daemonLaunchClaimPath } from "./paths";

/** Attempts at the launch-claim lock, {@link CLAIM_LOCK_RETRY_MS} apart, before deferring to its holder. */
const CLAIM_LOCK_ATTEMPTS = 25;
const CLAIM_LOCK_RETRY_MS = 20;

/** A handover record older than this is stale even when its pid is alive. */
const HANDOVER_MAX_AGE_MS = 60_000;

/** How long clients wait for a launched daemon whose process runs but does not answer yet. */
const BOOT_MAX_MS = 30_000;

export interface Handover {
	pid: number;
	startedAt?: number;
	at: number;
}

async function readRecord(file: string): Promise<Handover | undefined> {
	try {
		const value: unknown = await Bun.file(file).json();
		if (!isRecord(value) || typeof value.pid !== "number" || typeof value.at !== "number") return undefined;
		return {
			pid: value.pid,
			startedAt: typeof value.startedAt === "number" ? value.startedAt : undefined,
			at: value.at,
		};
	} catch (error) {
		if (!isEnoent(error)) logger.debug("Unreadable daemon record", { file, error: errorMessage(error) });
		return undefined;
	}
}

/** The record in `file` when it is younger than `maxAgeMs` and the process it names runs. */
async function liveRecord(file: string, maxAgeMs: number): Promise<Handover | undefined> {
	const record = await readRecord(file);
	if (!record || Date.now() - record.at >= maxAgeMs) return undefined;
	return isSameProcess(record.pid, record.startedAt) ? record : undefined;
}

/** The handover record of a daemon still re-exec'ing in place: fresh, and its process is alive. */
export function liveHandover(): Promise<Handover | undefined> {
	return liveRecord(daemonHandoverPath(), HANDOVER_MAX_AGE_MS);
}

/**
 * Whether the daemon launched last is still loading: another one would only
 * compete with it for the CPU, then lose the lock. One that lost the lock itself
 * has exited, so it holds back nothing.
 */
export async function daemonIsBooting(): Promise<boolean> {
	return (await liveRecord(daemonLaunchClaimPath(), BOOT_MAX_MS)) !== undefined;
}

/** Name the daemon spawned under this process's launch claim. */
export async function recordDaemonLaunch(pid: number): Promise<void> {
	try {
		const record: Handover = { pid, startedAt: processStartTime(pid), at: Date.now() };
		await fs.writeFile(daemonLaunchClaimPath(), JSON.stringify(record), { mode: 0o600 });
	} catch (error) {
		// Without the record clients fall back to the claim's age.
		logger.debug("Could not record the daemon launch", { error: errorMessage(error) });
	}
}

/**
 * Claim the right to launch the daemon for `holdMs`. Every spawning client
 * shares the claim, so a daemon exit or a cold start launches one candidate
 * rather than one per attached client. A claim older than `holdMs` is stale:
 * its launch failed or lost the lock, and the next caller takes over.
 */
export async function claimDaemonLaunch(holdMs: number): Promise<boolean> {
	const file = daemonLaunchClaimPath();
	// The check and the takeover run under one OS-backed lock (released if this process dies),
	// so of the callers that see the same stale claim exactly one replaces it.
	let lock: FileLockHandle | null = null;
	try {
		// About half a second: holders keep the lock for one stat and one write.
		for (let attempt = 0; attempt < CLAIM_LOCK_ATTEMPTS; attempt++) {
			lock = tryAcquireFileLock(file);
			if (lock) break;
			await Bun.sleep(CLAIM_LOCK_RETRY_MS);
		}
	} catch (error) {
		// The lock itself is unusable (not merely held): coordination must never block recovery.
		logger.debug("Could not take the daemon launch claim lock", { error: errorMessage(error) });
		return true;
	}
	// Still held after the wait: another client is claiming, so this one does not launch now;
	// the caller retries its dial and rechecks on the next launch window.
	if (!lock) return false;
	try {
		let age: number | undefined;
		try {
			age = Date.now() - (await fs.stat(file)).mtimeMs;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		// The mtime may run a fraction of a millisecond ahead of `Date.now()`; a claim
		// further in the future than `holdMs` (the clock stepped back) is stale as well.
		if (age !== undefined && Math.abs(age) < holdMs) return false;
		await fs.writeFile(file, String(process.pid), { mode: 0o600 });
		return true;
	} catch (error) {
		// Without a claim this caller still launches: coordination must never block recovery.
		logger.debug("Could not take the daemon launch claim", { error: errorMessage(error) });
		return true;
	} finally {
		lock.release();
	}
}
