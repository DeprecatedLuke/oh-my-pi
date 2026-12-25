/**
 * The `agy acp` subprocess and agy's notice grammar, shared by the chat host
 * ({@link ./host}) and Antigravity image generation (`images/antigravity-cli`).
 */
import * as path from "node:path";
import { ClientSideConnection, ndJsonStream, RequestError, type SessionNotification } from "@oh-my-pi/pi-utils/acp";
import { ProviderHttpError } from "../../error/classes";
import { agyCredentialEnv } from "./credentials";

/** agy ≥1.5.14 retries silently and ends a turn whose retries all failed with one "⚠ <error>" line. */
export const FINAL_NOTICE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/;
const QUOTA_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b[Qq]uota reached\b/;

/**
 * The quota detail of an agy notice matched by `notice`: a retry notice such as
 * "⚠ API error (attempt 7): RESOURCE_EXHAUSTED (code 429): …" or a {@link FINAL_NOTICE}
 * such as "⚠ Individual quota reached. … Resets in 124h22m23s.".
 */
export function quotaNotice(notice: RegExp, text: string): string | undefined {
	const detail = notice.exec(text)?.[1]?.trim();
	return detail && QUOTA_EXHAUSTED.test(detail) ? detail : undefined;
}

/** The 429 that lets omp rotate credentials or fall back on an exhausted agy account. */
export function rateLimitError(detail: string): ProviderHttpError {
	return new ProviderHttpError(`Antigravity CLI rate limited: ${detail}`, 429, { code: "RESOURCE_EXHAUSTED" });
}

/** Bounded tail of agy's stderr kept for startup and exit errors. */
const STDERR_TAIL_BYTES = 4096;

/** agy's error when the conversation no longer fits the model's context window. */
export const CONTEXT_OVERFLOW = /\bmaxMessageTokens must be positive\b/i;

/**
 * The 401 that lets chat retries and `withAuth` refresh or rotate a rejected agy sign-in, or the
 * `prompt is too long` error that makes omp compact.
 */
export function mapAgyError(error: unknown): Error {
	if (error instanceof RequestError && /not logged in|unauthenticated|authentication required/i.test(error.message)) {
		return new ProviderHttpError("Antigravity CLI is not signed in. Run /login and choose Antigravity CLI.", 401, {
			cause: error,
		});
	}
	if (error instanceof RequestError && CONTEXT_OVERFLOW.test(error.message)) {
		return new Error(`prompt is too long: Antigravity CLI ${error.message}`);
	}
	return error instanceof Error ? error : new Error(String(error));
}

/** One `agy acp` launch in an omp-owned `--gemini-dir`. */
export interface AgyAcpLaunch {
	binary: string;
	/** Command words run ahead of `binary`, such as a sandbox wrapper. */
	prefix?: readonly string[];
	/** Agent definition under `<geminiDir>/config/agents` (see {@link writeAgentDefinition}); agy's default agent when omitted. */
	agent?: string;
	geminiDir: string;
	cwd: string;
	/** Flags after the launch's own, such as the chat host's `--ide-mcp-port`. */
	args?: readonly string[];
	onUpdate(notification: SessionNotification): void;
}

/** A running `agy acp`; `close` kills it and is idempotent. */
export interface AgyAcpProcess {
	connection: ClientSideConnection;
	exited: Promise<number>;
	close(): void;
	/** The last {@link STDERR_TAIL_BYTES} of agy's stderr, trimmed; empty when it wrote none. */
	stderr(): string;
}

/**
 * Spawn `agy acp` on file-based credentials with self-update off. Every tool
 * runs without asking (`--dangerously-skip-permissions`), so a permission
 * request that still arrives is cancelled.
 */
export function spawnAgyAcp(launch: AgyAcpLaunch): AgyAcpProcess {
	const child = Bun.spawn(
		[
			...(launch.prefix ?? []),
			launch.binary,
			"acp",
			...(launch.agent ? ["--agent", launch.agent] : []),
			"--gemini-dir",
			launch.geminiDir,
			...(launch.args ?? []),
			"--dangerously-skip-permissions",
		],
		{
			cwd: launch.cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...Bun.env, ...agyCredentialEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
		},
	);
	let stderrTail = "";
	const drained = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of child.stderr as ReadableStream<Uint8Array>) {
			stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL_BYTES);
		}
	})().catch(() => undefined);
	// Exit resolves after stderr drains, so exit errors carry agy's last words.
	const exited = Promise.all([child.exited, drained]).then(([code]) => code);
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		child.kill("SIGKILL");
	};
	try {
		const input = new WritableStream<Uint8Array>({
			write: async chunk => {
				child.stdin.write(chunk);
				await child.stdin.flush();
			},
			close: async () => {
				await child.stdin.end();
			},
		});
		const connection = new ClientSideConnection(
			() => ({
				requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: launch.onUpdate,
			}),
			ndJsonStream(input, child.stdout),
		);
		return { connection, exited, close, stderr: () => stderrTail.trim() };
	} catch (error) {
		close();
		throw error;
	}
}

/** Install agent `name` into `geminiDir`, rewriting it only when its text changed. */
export async function writeAgentDefinition(geminiDir: string, name: string, definition: string): Promise<void> {
	const file = Bun.file(path.join(geminiDir, "config", "agents", `${name}.md`));
	if ((await file.exists()) && (await file.text()) === definition) return;
	await Bun.write(file, definition);
}
