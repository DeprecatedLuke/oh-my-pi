import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";
import { expandTilde, getSecretPlaceholderKeyPath, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { YAML } from "bun";
import { matchModelGlob } from "../config/model-glob";
import { type NamedSecretEntry, type SecretEntry, SecretObfuscator } from "./obfuscator";
import { CONNECTION_URL_PASSWORD_RE, CREDENTIAL_PATTERNS, SECRET_ENV_PATTERNS } from "./patterns";
import type { SecretsModelFiles } from "./settings";
import { sanitizeSecretFriendlyName, secretEntriesNeedPlaceholderKey } from "./placeholder";
import { compileSecretRegex } from "./regex";
import { regexHasUnresolvableShortMatchFallback } from "./replacement";
import { type InheritedSecrets, RuntimeSecrets } from "./runtime-secrets";
export * from "./find-refusal-state";

const PLACEHOLDER_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const cachedPlaceholderKeys = new Map<string, string>();

/**
 * Per-install secret key for the placeholder digest. Persisted under XDG state
 * and never sent to a provider, so model-visible placeholders cannot be reversed
 * by dictionary-hashing candidate secrets. Stable across sessions so persisted
 * transcripts deobfuscate consistently. Defaults to `getSecretPlaceholderKeyPath()`
 * — `$XDG_STATE_HOME/omp/secret-placeholder.key` (or `~/.omp/agent/secret-placeholder.key`
 * without XDG), per docs/secrets.md.
 */
export async function getSecretPlaceholderKey(keyDir?: string): Promise<string> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;

	const existing = await readPlaceholderKeyFile(keyPath, false);
	if (existing !== undefined) {
		cachedPlaceholderKeys.set(keyPath, existing);
		return existing;
	}

	const generated = crypto.randomBytes(32).toString("base64url");
	await fs.promises.mkdir(path.dirname(keyPath), { recursive: true });
	try {
		await fs.promises.writeFile(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		// Another process won the create race but may still be mid-write: `wx`
		// creates the file empty before the bytes land. Wait for non-empty content
		// instead of caching an empty key (which would be a known, dictionaryable
		// key and would not match tokens other processes persist with the real key).
		const winner = await readPlaceholderKeyFile(keyPath, true);
		if (winner === undefined) {
			throw new Error(`secret placeholder key at ${keyPath} exists but is empty or unreadable`);
		}
		cachedPlaceholderKeys.set(keyPath, winner);
		return winner;
	}
}

/** Return an existing placeholder key for redaction without creating a new key file. */
export async function getExistingSecretPlaceholderKey(keyDir?: string): Promise<string | undefined> {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	// Redaction-only: this key is loaded solely to redact an existing key file from
	// provider-visible tool output, never to mint placeholders. A truncated/corrupt
	// or unreadable key must NOT block startup for replace-only/no-secret sessions —
	// an invalid key is not a usable HMAC anyway, and a tool reading the same file
	// gets the same bytes, so there is nothing sensitive to redact.
	let existing: string | undefined;
	try {
		existing = await readPlaceholderKeyFile(keyPath, true);
	} catch {
		return undefined;
	}
	if (existing !== undefined) cachedPlaceholderKeys.set(keyPath, existing);
	return existing;
}

// Process-stable fallback for the sync lazy path when the key file cannot be
// persisted (e.g. unwritable config root on a headless run). Memoized so
// re-obfuscation within the process stays idempotent; placeholders simply lose
// cross-session stability, matching `defaultPlaceholderKey()` in obfuscator.ts.
let ephemeralSyncPlaceholderKey: string | undefined;

/**
 * Synchronous variant of `getSecretPlaceholderKey` for the lazy key provider
 * `SecretObfuscator` invokes inside its synchronous `obfuscate()` path when a
 * built-in credential-pattern entry first matches session content. Never
 * throws: an unreadable or unwritable key file degrades to a process-ephemeral
 * key (with a warning) instead of breaking the session.
 */
export function getSecretPlaceholderKeySync(keyDir?: string): string {
	const keyPath = keyDir ? path.join(keyDir, "secret-placeholder.key") : getSecretPlaceholderKeyPath();
	const cached = cachedPlaceholderKeys.get(keyPath);
	if (cached !== undefined) return cached;
	try {
		const existing = fs.readFileSync(keyPath, "utf8").trim();
		if (PLACEHOLDER_KEY_RE.test(existing)) {
			cachedPlaceholderKeys.set(keyPath, existing);
			return existing;
		}
	} catch {
		// Missing or unreadable — attempt creation below.
	}
	const generated = crypto.randomBytes(32).toString("base64url");
	try {
		fs.mkdirSync(path.dirname(keyPath), { recursive: true });
		fs.writeFileSync(keyPath, generated, { flag: "wx", mode: 0o600 });
		cachedPlaceholderKeys.set(keyPath, generated);
		return generated;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			// Another process won the create race; accept its key if valid.
			try {
				const winner = fs.readFileSync(keyPath, "utf8").trim();
				if (PLACEHOLDER_KEY_RE.test(winner)) {
					cachedPlaceholderKeys.set(keyPath, winner);
					return winner;
				}
			} catch {
				// Fall through to the ephemeral key.
			}
		}
		logger.warn("Could not persist secret placeholder key, using a process-ephemeral key", {
			path: keyPath,
			error: String(err),
		});
		ephemeralSyncPlaceholderKey ??= crypto.randomBytes(32).toString("base64url");
		return ephemeralSyncPlaceholderKey;
	}
}

/** Read and validate the key file, optionally retrying briefly until a valid key lands. */
async function readPlaceholderKeyFile(keyPath: string, retry: boolean): Promise<string | undefined> {
	const attempts = retry ? 50 : 1;
	let invalidValue: string | undefined;
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (attempt > 0) await Bun.sleep(10);
		try {
			const value = (await Bun.file(keyPath).text()).trim();
			if (PLACEHOLDER_KEY_RE.test(value)) return value;
			if (value.length > 0) invalidValue = value;
		} catch (err) {
			if (isEnoent(err)) return undefined;
			throw err;
		}
	}
	if (invalidValue !== undefined) {
		throw new Error(`secret placeholder key at ${keyPath} is invalid`);
	}
	return undefined;
}

type RawSecretEntry = Omit<SecretEntry, "friendlyName"> & { friendlyName?: unknown };

/** Hand-authored secrets file basename (`<scope>/secrets.yml`). */
const SECRETS_BASENAME = "secrets.yml";
/** Managed secrets file basename; older `/fix-refusal` versions wrote it, and it still loads. */
const MANAGED_SECRETS_BASENAME = "secrets-managed.yml";

export * from "./detect";
export * from "./id";
export {
	deobfuscateToolArguments,
	obfuscateMessages,
	obfuscateProviderContext,
	obfuscateToolResult,
	obfuscateToolArguments,
	redactToolResult,
	type ToolDetailsRedaction,
} from "./message-transform";
export { type NamedSecretEntry, type SecretEntry, SecretObfuscator, type SecretPlaceholderInfo } from "./obfuscator";
export * from "./patterns";
export { secretEntriesNeedPlaceholderKey, secretEntryNeedsPlaceholderKey } from "./placeholder";
export * from "./store";

/**
 * Load secrets from global/project hand-authored files and their managed
 * `secrets-managed.yml` siblings. Later scopes override earlier entries with
 * matching content. `globalFiles`, when given, replaces the two agent-dir
 * files (a `secrets.modelFiles` entry); project files always load.
 */
export async function loadSecrets(
	cwd: string,
	agentDir: string,
	globalFiles?: readonly string[],
): Promise<SecretEntry[]> {
	const loaded = new Map<string, Promise<SecretEntry[]>>();
	const load = (filePath: string): Promise<SecretEntry[]> => {
		const normalizedPath = path.resolve(filePath);
		let promise = loaded.get(normalizedPath);
		if (!promise) {
			promise =
				path.basename(normalizedPath) === MANAGED_SECRETS_BASENAME
					? loadManagedSecretsFile(normalizedPath)
					: loadSecretsFile(normalizedPath);
			loaded.set(normalizedPath, promise);
		}
		return promise;
	};
	const globals = globalFiles ?? [
		path.join(agentDir, SECRETS_BASENAME),
		path.join(agentDir, MANAGED_SECRETS_BASENAME),
	];
	const files = [
		...globals,
		path.join(cwd, ".omp", SECRETS_BASENAME),
		path.join(cwd, ".omp", MANAGED_SECRETS_BASENAME),
	].map(load);
	const groups = await Promise.all(files);
	const byContent = new Map<string, SecretEntry>();
	for (const group of groups) {
		for (const entry of group) byContent.set(entry.content, entry);
	}
	return [...byContent.values()];
}

/** Minimum env var value length to consider as a secret. */
const MIN_ENV_VALUE_LENGTH = 8;

/** Collect environment variable values that look like secrets. */
export function collectEnvSecrets(): SecretEntry[] {
	const entries: SecretEntry[] = [];
	collectSecretsFromEnvRecord(process.env, entries, new Set());
	return entries;
}

/** Dotenv templates hold placeholder values, never real secrets. */
const DOTENV_TEMPLATE_RE = /\.(?:example|sample|template|dist|defaults?)$/i;

/**
 * Whether a file's base name is dotenv-shaped, so its values may be secrets:
 * `.env`, `.env.<mode>` (`.env.local`, `.env.production`, …), or `<name>.env`.
 */
export function isDotenvSecretsFile(name: string): boolean {
	if (name !== ".env" && !name.startsWith(".env.") && !name.endsWith(".env")) return false;
	return !DOTENV_TEMPLATE_RE.test(name);
}

/**
 * Collect secret-looking values from the dotenv files directly inside `cwd`
 * (non-recursive): `.env`, `.env.*`, and `*.env`, skipping templates such as
 * `.env.example`. Values pass the same filter as process environment
 * variables — secret-shaped names plus connection-URL passwords — so ordinary
 * config (`NODE_ENV=development`, `PORT=3000`) is never obfuscated.
 */
export async function collectDotenvFileSecrets(cwd: string): Promise<SecretEntry[]> {
	let names: string[];
	try {
		const dirents = await fs.promises.readdir(cwd, { withFileTypes: true });
		names = dirents.filter(d => d.isFile() && isDotenvSecretsFile(d.name)).map(d => d.name);
	} catch (err) {
		if (isEnoent(err)) return [];
		logger.warn("Failed to scan cwd for dotenv files", { cwd, error: String(err) });
		return [];
	}
	names.sort();
	const records = await Promise.all(
		names.map(async name => {
			const filePath = path.join(cwd, name);
			try {
				return parseEnv(await Bun.file(filePath).text());
			} catch (err) {
				logger.warn("Failed to read dotenv file for secrets", { path: filePath, error: String(err) });
				return {};
			}
		}),
	);
	const entries: SecretEntry[] = [];
	const seen = new Set<string>();
	for (const record of records) collectSecretsFromEnvRecord(record, entries, seen);
	return entries;
}

/**
 * Secret entries for already-read dotenv text, using the same selection as the
 * startup dotenv scan. Callers that read a dotenv file during a session pass
 * the full raw text here and register the result with the live obfuscator.
 */
export function collectDotenvSecrets(text: string): SecretEntry[] {
	const entries: SecretEntry[] = [];
	collectSecretsFromEnvRecord(parseEnv(text), entries, new Set());
	return entries;
}

/** Append secret-looking values from `env` to `entries`, skipping values already in `seen`. */
function collectSecretsFromEnvRecord(
	env: Record<string, string | undefined>,
	entries: SecretEntry[],
	seen: Set<string>,
): void {
	for (const [name, value] of Object.entries(env)) {
		if (!value || value.length < MIN_ENV_VALUE_LENGTH) continue;
		if (!SECRET_ENV_PATTERNS.test(name)) continue;
		if (seen.has(value)) continue;
		seen.add(value);
		entries.push({ type: "plain", content: value, mode: "obfuscate" });
	}
	// Second pass: extract passwords embedded in connection-URL values
	// (e.g. scheme://user:password@host) regardless of the variable name.
	for (const value of Object.values(env)) {
		const match = CONNECTION_URL_PASSWORD_RE.exec(value ?? "");
		if (!match) continue;
		const password = match[1];
		if (password.length >= MIN_ENV_VALUE_LENGTH && !seen.has(password)) {
			seen.add(password);
			entries.push({ type: "plain", content: password, mode: "obfuscate" });
		}
		try {
			const decoded = decodeURIComponent(password);
			if (decoded !== password && decoded.length >= MIN_ENV_VALUE_LENGTH && !seen.has(decoded)) {
				seen.add(decoded);
				entries.push({ type: "plain", content: decoded, mode: "obfuscate" });
			}
		} catch {
			// Malformed percent-encoding — the raw password is already registered.
		}
	}
}

/**
 * Built-in entries covering the credential-shaped tokens declared in
 * `patterns.ts` (GitHub/GitLab/OpenAI-style API keys and other vendor-prefixed
 * credentials) that are NOT configured via secrets.yml or the environment. Without
 * these, such a token in a tool result falls through to pi-ai's irreversible
 * provider-boundary redaction (`[openai_token_redacted]`); the model then echoes
 * that placeholder into edit-tool `old_string`, which can never match the real
 * bytes on disk (issue #6968). Routing the same shapes through the obfuscator
 * mints reversible keyed placeholders that `deobfuscateToolArguments` restores
 * before tool execution, keeping exact-match edits working while the credential
 * bytes still never reach the provider. Unlike the pi-ai redaction there is no
 * entropy gate here — a false positive only over-obfuscates, which stays
 * transparent because the round trip is lossless.
 */
export function builtinCredentialSecretEntries(): SecretEntry[] {
	return CREDENTIAL_PATTERNS.map(pattern => ({
		type: "regex",
		content: pattern.source,
		flags: pattern.flags,
		mode: "obfuscate",
		friendlyName: pattern.name,
		literalPrefixes: pattern.literalPrefixes,
	}));
}

export interface BuildSecretObfuscatorOptions {
	cwd: string;
	agentDir: string;
	/** Explicit agent directory for the placeholder key; otherwise use the default state directory. */
	keyDir?: string;
	includeScanner: boolean;
	/** Only secrets the user has introduced in this session. */
	namedSecrets?: readonly NamedSecretEntry[];
	/**
	 * `secrets.modelFiles`: model glob → secrets files used for that model instead of the
	 * agent-dir ones. Applies only with the scanner on.
	 */
	modelFiles?: SecretsModelFiles;
	/** Parent session's configured entries, redacted here too: the child's `cwd` can lack the files holding them. */
	inherited?: Pick<InheritedSecrets, "entries" | "byModel">;
	/** Secrets found while the session runs; shared by every instance built for it. */
	runtime?: RuntimeSecrets;
}

/**
 * Build a session's obfuscator without loading any other named secrets. Explicit
 * entries that need stable tokens force key creation; built-in patterns resolve
 * the key lazily. The scanner also reads secret-shaped values from dotenv files in
 * `cwd`. With `modelFiles`, each model glob gets its own transformer, linked into
 * one group (see {@link SecretObfuscator.linkModelGroup}); the returned member
 * serves models no glob matches.
 */
export async function buildSecretObfuscator(
	source: BuildSecretObfuscatorOptions,
): Promise<SecretObfuscator | undefined> {
	// One set for the whole group, also without a session to own it.
	const options = { ...source, runtime: source.runtime ?? new RuntimeSecrets() };
	const { agentDir, includeScanner, modelFiles = {}, inherited } = options;
	const keys = includeScanner
		? [...new Set([...Object.keys(modelFiles), ...Object.keys(inherited?.byModel ?? {})])]
		: [];
	if (keys.length === 0) return await buildOne(options, undefined, inherited?.entries);
	const resolveFiles = (key: string): string[] | undefined => {
		// A glob only the parent configures keeps this session's own global files.
		if (!Object.hasOwn(modelFiles, key)) return undefined;
		const value = modelFiles[key];
		const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
		return list
			.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
			.map(entry => path.resolve(agentDir, expandTilde(entry.trim())));
	};
	const [base, ...perKey] = await Promise.all([
		buildOne(options, undefined, inherited?.entries),
		...keys.map(key => buildOne(options, resolveFiles(key), inherited?.byModel[key] ?? inherited?.entries)),
	]);
	const scope = { runtime: options.runtime, keyDir: options.keyDir };
	// Every model needs a transformer to select, even when its file set holds nothing.
	const fallback = base ?? new SecretObfuscator([], undefined, scope);
	const byKey = new Map<string, SecretObfuscator>();
	keys.forEach((key, index) => byKey.set(key, perKey[index] ?? new SecretObfuscator([], undefined, scope)));
	const select = (model: { provider: string; id: string }): SecretObfuscator => {
		const key = matchModelGlob(keys, model);
		return key === undefined ? fallback : byKey.get(key)!;
	};
	for (const member of [fallback, ...byKey.values()]) member.linkModelGroup(fallback, byKey, select);
	return fallback;
}

/** One transformer; `globalFiles` replaces the agent-dir secrets files (a `secrets.modelFiles` entry). */
async function buildOne(
	{ cwd, agentDir, keyDir, includeScanner, namedSecrets, runtime }: BuildSecretObfuscatorOptions,
	globalFiles: readonly string[] | undefined,
	inherited: readonly SecretEntry[] = [],
): Promise<SecretObfuscator | undefined> {
	const entries: SecretEntry[] = [];
	if (includeScanner) {
		const [fileEntries, dotenvEntries] = await Promise.all([
			logger.time("loadSecrets", loadSecrets, cwd, agentDir, globalFiles),
			collectDotenvFileSecrets(cwd),
		]);
		const envEntries = collectEnvSecrets();
		// Bun autoloads `.env` into the process environment, so drop values already collected there.
		const envValues = new Set(envEntries.map(entry => entry.content));
		entries.push(...envEntries, ...dotenvEntries.filter(entry => !envValues.has(entry.content)), ...fileEntries);
		// The parent's entry wins for a value both configure, so both mint the same placeholder.
		const parentContents = new Set(inherited.map(entry => entry.content));
		const own = entries.splice(0).filter(entry => !parentContents.has(entry.content));
		const builtins = new Set(CREDENTIAL_PATTERNS.map(pattern => pattern.source));
		entries.push(...inherited.filter(entry => entry.type === "plain" || !builtins.has(entry.content)), ...own);
	}
	const placeholderKey =
		namedSecrets?.length ||
		runtime?.known.redacted.length ||
		secretEntriesNeedPlaceholderKey([...entries, ...(runtime?.known.entries ?? [])])
			? await getSecretPlaceholderKey(keyDir)
			: await getExistingSecretPlaceholderKey(keyDir);
	// Built-in credential-pattern entries come last so user-configured entries
	// (plain literals, custom regexes) take precedence in the scan order.
	if (includeScanner) entries.push(...builtinCredentialSecretEntries());
	else if (entries.length === 0 && !namedSecrets?.length && placeholderKey !== undefined) {
		entries.push({ type: "plain", mode: "replace", content: placeholderKey });
	}

	if (entries.length === 0 && !namedSecrets?.length) return undefined;
	const obfuscator = new SecretObfuscator(entries, placeholderKey ?? (() => getSecretPlaceholderKeySync(keyDir)), {
		runtime,
		keyDir,
	});
	for (const entry of namedSecrets ?? []) obfuscator.registerNamedSecret(entry.id, entry.value, entry);
	return obfuscator;
}

/**
 * Read a managed secrets file under its file lock: omp processes older than the
 * `/find-refusal` rename may still append to it while this one reads.
 */
async function loadManagedSecretsFile(filePath: string): Promise<SecretEntry[]> {
	const parentDir = path.dirname(filePath);
	if (!(await isExistingDirectory(parentDir))) return [];
	try {
		return await withFileLock(filePath, async () => await loadSecretsFile(filePath));
	} catch (err) {
		if (isEnoent(err) || !(await isExistingDirectory(parentDir))) return [];
		throw err;
	}
}

async function isExistingDirectory(directory: string): Promise<boolean> {
	try {
		return (await fs.promises.stat(directory)).isDirectory();
	} catch (err) {
		if (isEnoent(err)) return false;
		logger.warn("Failed to access managed secrets parent directory", {
			path: directory,
			error: String(err),
		});
		return false;
	}
}

async function loadSecretsFile(filePath: string): Promise<SecretEntry[]> {
	try {
		const text = await Bun.file(filePath).text();
		const raw = YAML.parse(text);
		if (!Array.isArray(raw)) {
			logger.warn("secrets.yml must be a YAML array", { path: filePath });
			return [];
		}
		const entries: SecretEntry[] = [];
		for (let i = 0; i < raw.length; i++) {
			const entry = raw[i];
			if (!validateEntry(entry, filePath, i)) continue;
			const friendlyName = loadFriendlyName(entry, filePath, i);
			entries.push({
				type: entry.type,
				content: entry.content,
				mode: entry.mode ?? "obfuscate",
				replacement: entry.replacement,
				flags: entry.flags,
				friendlyName,
			});
		}
		return entries;
	} catch (err) {
		if (isEnoent(err)) return [];
		logger.warn("Failed to load secrets.yml", { path: filePath, error: String(err) });
		return [];
	}
}

// Validates the friendlyName but returns it UNSANITIZED: `SecretObfuscator`'s
// own `#createPlaceholder` sanitizes it again and, critically, needs the raw
// string for `#friendlyNameCollidesWithSecret`'s regex-collision check — a
// case-sensitive/punctuated regex pattern (e.g. `tok_[a-z0-9]+`) only matches
// the label as it was actually written, not an already-uppercased,
// separator-stripped rendering of it. Pre-sanitizing here would silently
// defeat that check for every `secrets.yml`-loaded entry.
function loadFriendlyName(entry: RawSecretEntry, filePath: string, index: number): string | undefined {
	if (entry.friendlyName === undefined) return undefined;
	if (typeof entry.friendlyName !== "string") {
		logger.warn(`secrets.yml[${index}]: friendlyName must be a string`, { path: filePath });
		return undefined;
	}
	if (sanitizeSecretFriendlyName(entry.friendlyName) === undefined) {
		logger.warn(`secrets.yml[${index}]: friendlyName must contain at least one letter or digit`, { path: filePath });
		return undefined;
	}
	return entry.friendlyName;
}

function validateEntry(entry: unknown, filePath: string, index: number): entry is RawSecretEntry {
	if (entry === null || typeof entry !== "object") {
		logger.warn(`secrets.yml[${index}]: entry must be an object`, { path: filePath });
		return false;
	}
	const e = entry as Record<string, unknown>;
	if (e.type !== "plain" && e.type !== "regex") {
		logger.warn(`secrets.yml[${index}]: type must be "plain" or "regex"`, { path: filePath });
		return false;
	}
	if (typeof e.content !== "string" || e.content.length === 0) {
		logger.warn(`secrets.yml[${index}]: content must be a non-empty string`, { path: filePath });
		return false;
	}
	if (e.mode !== undefined && e.mode !== "obfuscate" && e.mode !== "replace") {
		logger.warn(`secrets.yml[${index}]: mode must be "obfuscate" or "replace"`, { path: filePath });
		return false;
	}
	if (e.replacement !== undefined && typeof e.replacement !== "string") {
		logger.warn(`secrets.yml[${index}]: replacement must be a string`, { path: filePath });
		return false;
	}
	if (e.flags !== undefined && typeof e.flags !== "string") {
		logger.warn(`secrets.yml[${index}]: flags must be a string`, { path: filePath });
		return false;
	}
	if (e.type === "regex") {
		let regex: RegExp;
		try {
			regex = compileSecretRegex(e.content as string, e.flags as string | undefined);
		} catch (error) {
			logger.warn(`secrets.yml[${index}]: invalid regex pattern`, {
				path: filePath,
				pattern: e.content,
				error: String(error),
			});
			return false;
		}
		const mode = (e.mode as "obfuscate" | "replace" | undefined) ?? "obfuscate";
		if (mode === "replace" && e.replacement === undefined && regexHasUnresolvableShortMatchFallback(regex)) {
			logger.warn(
				`secrets.yml[${index}]: regex matches every 1-2 character candidate with no custom replacement, so a match can never be redacted distinctly from itself`,
				{ path: filePath, pattern: e.content },
			);
			return false;
		}
	}
	return true;
}
