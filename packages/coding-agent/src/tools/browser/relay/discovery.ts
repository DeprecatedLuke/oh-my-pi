/** Per-user discovery for terminal clients; sidebar chats never publish an endpoint. */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBrowserRelayInstallRegistryFile } from "@oh-my-pi/pi-utils/dirs";
import { getWslNetworkingMode } from "./wsl-networking";

const LOOPBACK_IPV4_HEX = os.endianness() === "BE" ? "7F000001" : "0100007F";
const TCP_LISTEN_STATE = "0A";

export interface DiscoverRelayEndpointsOptions {
	dir?: string;
	procNetTcpPath?: string;
}

function discoveryDir(): string {
	return path.join(path.dirname(getBrowserRelayInstallRegistryFile()), "endpoints");
}

/**
 * Loopback IPv4 TCP ports in `TCP_LISTEN` on Linux, mapped to owning socket UIDs.
 * Used when `process.kill(pid, 0)` returns `ESRCH` because the caller runs in a
 * separate PID namespace sharing the host network namespace.
 */
async function readListeningLoopbackPorts(procNetTcpPath?: string): Promise<Map<number, Set<number>> | null> {
	if (process.platform !== "linux" && procNetTcpPath === undefined) return null;
	let content: string;
	try {
		content = await fs.readFile(procNetTcpPath ?? "/proc/net/tcp", "utf8");
	} catch {
		return null;
	}
	const ports = new Map<number, Set<number>>();
	for (const line of content.split("\n")) {
		const fields = line.trim().split(/\s+/);
		// Format: sl local_address rem_address st tx_queue:rx_queue tr:tm->when retrnsmt uid ...
		if (fields.length < 8 || fields[3]?.toUpperCase() !== TCP_LISTEN_STATE) continue;
		const local = fields[1];
		const uidStr = fields[7];
		if (!local || !uidStr) continue;
		const sep = local.indexOf(":");
		if (sep === -1 || local.slice(0, sep).toUpperCase() !== LOOPBACK_IPV4_HEX) continue;
		const port = Number.parseInt(local.slice(sep + 1), 16);
		const uid = Number.parseInt(uidStr, 10);
		if (!Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(uid)) continue;
		let uids = ports.get(port);
		if (!uids) {
			uids = new Set();
			ports.set(port, uids);
		}
		uids.add(uid);
	}
	return ports;
}

/** Publish an OS-assigned port for this host's lifetime. */
export async function publishRelayEndpoint(port: number): Promise<() => Promise<void>> {
	const file = path.join(discoveryDir(), `${process.pid}-${port}`);
	await Bun.write(file, "", { mode: 0o600 });
	return () => fs.unlink(file).catch(() => {});
}

// Mirrored loopback can reach Windows too. A live Linux PID is not proof that a
// record belongs to a Linux relay: both namespaces can assign the same PID.
async function wslLoopbackListeners(): Promise<Map<number, string>> {
	const listeners = new Map<number, string>();
	for (const row of (await fs.readFile("/proc/net/tcp", "utf8")).split("\n")) {
		const [, address, , state, , , , , , inode] = row.trim().split(/\s+/, 10);
		if (state === "0A" && address?.startsWith("0100007F:") && inode) {
			listeners.set(Number.parseInt(address.slice(9), 16), `socket:[${inode}]`);
		}
	}
	return listeners;
}

async function ownsListener(pid: number, socket: string): Promise<boolean> {
	const dir = `/proc/${pid}/fd`;
	for (const fd of await fs.readdir(dir)) {
		try {
			if ((await fs.readlink(path.join(dir, fd))) === socket) return true;
		} catch {
			// A descriptor can close between readdir and readlink.
		}
	}
	return false;
}

/** Discover live local relay hosts, preferring the most recently started. */
export async function discoverRelayEndpoints(options?: DiscoverRelayEndpointsOptions): Promise<string[]> {
	const dir = options?.dir ?? discoveryDir();
	let names: string[];
	let listeners: Map<number, string> | undefined;
	try {
		names = await fs.readdir(dir);
		if (names.length) {
			const mode = getWslNetworkingMode();
			if (mode !== undefined && !/^(?:wsl1|nat|bridged|none|virtioproxy|consomme)$/.test(mode)) {
				listeners = await wslLoopbackListeners();
			}
		}
	} catch {
		return [];
	}
	const live: { port: number; started: number; pidAlive: boolean }[] = [];
	let listeningPorts: Map<number, Set<number>> | null | undefined;
	for (const name of names) {
		const match = /^(\d+)-(\d+)$/.exec(name);
		if (!match) continue;
		const pid = Number(match[1]);
		const port = Number(match[2]);
		if (pid < 1 || port < 1 || port > 65535) continue;
		try {
			let pidAlive = true;
			if (listeners) {
				const socket = listeners.get(port);
				if (!socket || !(await ownsListener(pid, socket))) continue;
			} else {
				try {
					process.kill(pid, 0);
				} catch (error) {
					// ESRCH can mean a separate PID namespace sharing the host network namespace; verify via the listening socket below.
					if ((error as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") continue;
					pidAlive = false;
				}
			}
			const stat = await fs.stat(path.join(dir, name));
			if (!pidAlive) {
				if (listeningPorts === undefined)
					listeningPorts = await readListeningLoopbackPorts(options?.procNetTcpPath);
				if (!listeningPorts?.get(port)?.has(stat.uid)) continue;
			}
			live.push({ port, started: stat.mtimeMs, pidAlive });
		} catch {
			// The host may have exited or retired its record.
		}
	}
	return live
		.sort((a, b) => Number(b.pidAlive) - Number(a.pidAlive) || b.started - a.started)
		.map(({ port }) => `http://127.0.0.1:${port}`);
}

/** A relay URL without the whitespace and trailing slashes a setting or an `app` may carry. */
function trimRelayUrl(cdpUrl: string): string {
	return cdpUrl.trim().replace(/\/+$/, "");
}

/** Port of a loopback origin (`127.0.0.1`, `localhost`, `::1`), or null when `cdpUrl` is not one. */
function loopbackRelayPort(cdpUrl: string): number | null {
	try {
		const url = new URL(cdpUrl);
		const host = url.hostname;
		if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") return null;
		if (url.pathname !== "/" && url.pathname !== "") return null;
		const port = url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
		return port >= 1 && port <= 65535 ? port : null;
	} catch {
		return null;
	}
}

/**
 * The relay `cdpUrl` names, spelled as discovery lists it: the configured `browser.relayUrl`, or a live local host
 * (each Chrome profile running the omp extension serves one), where `localhost` and `127.0.0.1` for the same port
 * are the same relay. Undefined for any other URL, a browser to attach to.
 */
export async function relayEndpointFor(cdpUrl: string, configuredUrl?: string): Promise<string | undefined> {
	const url = trimRelayUrl(cdpUrl);
	if (!url) return undefined;
	const configured = configuredUrl?.trim();
	if (configured && trimRelayUrl(configured) === url) return url;
	const port = loopbackRelayPort(url);
	if (port === null) return undefined;
	return (await discoverRelayEndpoints()).find(endpoint => loopbackRelayPort(endpoint) === port);
}

/**
 * The relays an open with `target` looks for the page in: the configured `browser.relayUrl` alone (it names one
 * relay), otherwise every live local host, `preferred` (the relay a new tab opens in) first.
 */
export async function relayEndpointsToSearch(preferred: string, configuredUrl?: string): Promise<string[]> {
	const configured = configuredUrl?.trim();
	if (configured) return [trimRelayUrl(configured)];
	// Discovery spells each relay `http://127.0.0.1:<port>`; `preferred` may name the same one as `localhost` or with
	// a trailing slash, and listing it twice lists each of its tabs twice.
	const preferredPort = preferred ? loopbackRelayPort(trimRelayUrl(preferred)) : null;
	const others = (await discoverRelayEndpoints()).filter(
		endpoint => endpoint !== preferred && (preferredPort === null || loopbackRelayPort(endpoint) !== preferredPort),
	);
	return preferred ? [preferred, ...others] : others;
}
